"""
MTProto 2.1 auth-key handshake.

Three round-trips mirror ``org.telegram.tgnet.Handshake`` (Java) and
``jni/tgnet/HandshakeActions.cpp`` (native):

    req_pq_multi       -> resPQ
    req_DH_params      -> server_DH_params_ok
    set_client_DH_params -> dh_gen_ok

Produces a 256-byte ``auth_key`` + an 8-byte signed ``server_salt``.
"""

from __future__ import annotations

import hashlib
import os
import secrets
import time
from dataclasses import dataclass
from typing import Tuple

from Crypto.Util.number import bytes_to_long, long_to_bytes

from multogram_messenger.telegram.tgnet.crypto import Crypto
from multogram_messenger.telegram.tgnet.datacenter import Datacenter, RSAKey
from multogram_messenger.telegram.tgnet.tl.primitives import (
    TL, TLReader, VECTOR_MAGIC,
)
from multogram_messenger.telegram.tgnet.transport import ObfuscatedTransport


# ---------------------------------------------------------------------------
# Unencrypted envelope helpers (auth_key_id = 0).  Handshake only.
# ---------------------------------------------------------------------------
def gen_msg_id(time_diff: int = 0) -> int:
    """Mint an MTProto message id from the current time.

    ``time_diff`` is the server-minus-client clock offset in seconds. The
    server refuses a message id derived from a clock that disagrees with
    its own by more than a few seconds — it answers ``bad_msg_notification``
    instead of the requested result — so every id minted on an established
    session carries the offset learned for that session. The handshake
    itself has nobody to learn an offset from yet and passes none.
    """
    now = time.time() + time_diff
    return (int(now) << 32) | (int((now - int(now)) * 2 ** 32) & ~3)


def wrap_unencrypted(body: bytes) -> bytes:
    return TL.int64(0) + TL.int64(gen_msg_id()) + TL.int32(len(body)) + body


def unwrap_unencrypted(frame: bytes) -> bytes:
    r = TLReader(frame)
    if r.int64() != 0:
        raise RuntimeError("expected unencrypted envelope (auth_key_id=0)")
    r.int64()                                           # msg_id
    return r._read(r.uint32())


# ---------------------------------------------------------------------------
@dataclass
class HandshakeResult:
    auth_key:    bytes     # 256 bytes
    auth_key_id: bytes     # SHA1(auth_key)[-8:]
    server_salt: int       # signed int64
    time_diff:   int       # server - client, in seconds


# ---------------------------------------------------------------------------
class Handshake:
    # TL constructors exchanged in the handshake.
    REQ_PQ_MULTI         = 0xBE7E8EF1
    RES_PQ               = 0x05162463
    P_Q_INNER_DATA_DC    = 0xA9F55F95
    REQ_DH_PARAMS        = 0xD712E4BE
    SERVER_DH_PARAMS_OK  = 0xD0E8075C
    SERVER_DH_INNER_DATA = 0xB5890DBA
    CLIENT_DH_INNER_DATA = 0x6643B654
    SET_CLIENT_DH_PARAMS = 0xF5045F1F
    DH_GEN_OK            = 0x3BCBF734

    def __init__(self, dc: Datacenter, transport: ObfuscatedTransport):
        self.dc, self.tr  = dc, transport
        self._new_nonce: bytes     = b""
        self._server_nonce: bytes  = b""

    # ---------------------------------------------------------------------
    def execute(self) -> HandshakeResult:
        nonce = secrets.token_bytes(16)
        server_nonce, pq, key = self._req_pq(nonce)
        g, dh_prime, g_a, srv_time = self._req_dh(
            nonce, server_nonce, pq, key)
        auth_key, new_nonce = self._set_client_dh(
            nonce, server_nonce, g, dh_prime, g_a)

        auth_key_id = hashlib.sha1(auth_key).digest()[-8:]
        salt_bytes  = bytes(a ^ b for a, b in
                            zip(new_nonce[:8], server_nonce[:8]))
        server_salt = int.from_bytes(salt_bytes, "little", signed=True)
        return HandshakeResult(auth_key, auth_key_id, server_salt,
                               srv_time - int(time.time()))

    # -- step 1: req_pq_multi / resPQ -------------------------------------
    def _req_pq(self, nonce: bytes) -> Tuple[bytes, int, RSAKey]:
        self.tr.send(wrap_unencrypted(
            TL.int32(self.REQ_PQ_MULTI) + TL.int128(nonce)))
        r = TLReader(unwrap_unencrypted(self.tr.recv()))
        if r.uint32() != self.RES_PQ:
            raise RuntimeError("expected resPQ")
        if r.int128() != nonce:
            raise RuntimeError("nonce mismatch in resPQ")
        server_nonce = r.int128()
        pq = int.from_bytes(r.string(), "big")
        if r.uint32() != VECTOR_MAGIC:
            raise RuntimeError("expected vector<long> of fingerprints")
        fps = [int.from_bytes(r._read(8), "little", signed=False)
               for _ in range(r.uint32())]
        key = self.dc.key_for_fingerprint(fps)
        if key is None:
            raise RuntimeError(f"no known RSA key matches server fps {fps}")
        return server_nonce, pq, key

    # -- step 2: req_DH_params / server_DH_params_ok ----------------------
    def _req_dh(self, nonce, server_nonce, pq, key: RSAKey):
        p, q = Crypto.pq_factorize(pq)
        p_b = p.to_bytes((p.bit_length() + 7) // 8, "big")
        q_b = q.to_bytes((q.bit_length() + 7) // 8, "big")
        self._new_nonce    = secrets.token_bytes(32)
        self._server_nonce = server_nonce

        inner = (
            TL.int32(self.P_Q_INNER_DATA_DC)
            + TL.string(pq.to_bytes((pq.bit_length() + 7) // 8, "big"))
            + TL.string(p_b) + TL.string(q_b)
            + TL.int128(nonce) + TL.int128(server_nonce)
            + TL.int256(self._new_nonce)
            + TL.int32(self.dc.id)
        )
        encrypted_data = self._rsa_pad_encrypt(inner, key)

        self.tr.send(wrap_unencrypted(
            TL.int32(self.REQ_DH_PARAMS)
            + TL.int128(nonce) + TL.int128(server_nonce)
            + TL.string(p_b) + TL.string(q_b)
            + TL.uint64(key.fingerprint)
            + TL.string(encrypted_data)
        ))

        r = TLReader(unwrap_unencrypted(self.tr.recv()))
        cid = r.uint32()
        if cid != self.SERVER_DH_PARAMS_OK:
            raise RuntimeError(f"server_DH_params failure, got {cid:#x}")
        if r.int128() != nonce:        raise RuntimeError("nonce mismatch")
        if r.int128() != server_nonce: raise RuntimeError("server_nonce mismatch")
        enc = r.string()

        key_aes, iv_aes = self._tmp_aes(self._new_nonce, server_nonce)
        plain = Crypto.ige_decrypt(enc, key_aes, iv_aes)
        # plain := SHA1(inner) || inner || padding
        ir = TLReader(plain[20:])
        if ir.uint32() != self.SERVER_DH_INNER_DATA:
            raise RuntimeError("expected server_DH_inner_data")
        if ir.int128() != nonce:        raise RuntimeError("nonce mismatch in inner")
        if ir.int128() != server_nonce: raise RuntimeError("server_nonce mismatch")
        g        = ir.uint32()
        dh_prime = int.from_bytes(ir.string(), "big")
        g_a      = int.from_bytes(ir.string(), "big")
        srv_time = ir.uint32()
        return g, dh_prime, g_a, srv_time

    # -- step 3: set_client_DH_params / dh_gen_ok -------------------------
    def _set_client_dh(self, nonce, server_nonce, g, dh_prime, g_a):
        b     = int.from_bytes(secrets.token_bytes(256), "big")
        g_b   = pow(g, b, dh_prime)
        auth_key_int = pow(g_a, b, dh_prime)
        auth_key     = long_to_bytes(auth_key_int, 256)

        inner = (
            TL.int32(self.CLIENT_DH_INNER_DATA)
            + TL.int128(nonce) + TL.int128(server_nonce)
            + TL.int64(0)                                   # retry_id
            + TL.string(long_to_bytes(g_b, (g_b.bit_length() + 7) // 8))
        )
        payload = hashlib.sha1(inner).digest() + inner
        payload += os.urandom((-len(payload)) % 16)
        key_aes, iv_aes = self._tmp_aes(self._new_nonce, server_nonce)
        enc_payload = Crypto.ige_encrypt(payload, key_aes, iv_aes)

        self.tr.send(wrap_unencrypted(
            TL.int32(self.SET_CLIENT_DH_PARAMS)
            + TL.int128(nonce) + TL.int128(server_nonce)
            + TL.string(enc_payload)
        ))
        r = TLReader(unwrap_unencrypted(self.tr.recv()))
        cid = r.uint32()
        if cid != self.DH_GEN_OK:
            raise RuntimeError(f"set_client_DH_params failure: {cid:#x}")
        return auth_key, self._new_nonce

    # -- helpers ----------------------------------------------------------
    @staticmethod
    def _rsa_pad_encrypt(data: bytes, key: RSAKey) -> bytes:
        """MTProto 2.1 RSA_PAD (``HandshakeActions.cpp::rsaEncrypt``)."""
        if len(data) > 144:
            raise RuntimeError("p_q_inner_data_dc too big for RSA_PAD")
        while True:
            padded  = data + os.urandom(192 - len(data))
            rev     = padded[::-1]
            tmp     = os.urandom(32)
            enc     = Crypto.ige_encrypt(
                rev + hashlib.sha256(tmp + padded).digest(),
                tmp, b"\x00" * 32)
            key_xor = bytes(a ^ b for a, b in
                            zip(tmp, hashlib.sha256(enc).digest()))
            blob = key_xor + enc
            if bytes_to_long(blob) < key.n:
                break
        return Crypto.rsa_encrypt(blob, key.n, key.e)

    @staticmethod
    def _tmp_aes(new_nonce: bytes, server_nonce: bytes):
        sha1 = hashlib.sha1
        key = (sha1(new_nonce + server_nonce).digest()
               + sha1(server_nonce + new_nonce).digest()[:12])
        iv  = (sha1(server_nonce + new_nonce).digest()[12:]
               + sha1(new_nonce + new_nonce).digest()
               + new_nonce[:4])
        return key, iv
