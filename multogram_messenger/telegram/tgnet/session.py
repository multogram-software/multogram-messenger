"""
Encrypted MTProto 2.0 session.

Mirrors ``jni/tgnet/ConnectionSession.cpp`` plus the msg-key KDF from
``jni/tgnet/MTProtoScheme.cpp``.  Responsible for all traffic after the
handshake has produced an ``auth_key``.
"""

from __future__ import annotations

import hashlib
import os
import secrets
import time

from multogram_messenger.telegram.tgnet.crypto import Crypto
from multogram_messenger.telegram.tgnet.handshake import (
    HandshakeResult, gen_msg_id,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL, TLReader
from multogram_messenger.telegram.tgnet.transport import ObfuscatedTransport


class Session:
    def __init__(self, handshake: HandshakeResult, transport: ObfuscatedTransport):
        self.auth_key    = handshake.auth_key
        self.auth_key_id = handshake.auth_key_id
        self.server_salt = handshake.server_salt
        self.time_diff   = handshake.time_diff
        self.session_id  = secrets.token_bytes(8)
        self.tr          = transport
        self._seq_no     = 0
        # Last message id this session sent; ids must strictly increase.
        self._last_msg_id = 0
        # Message id of the most recent frame the server sent. Its high
        # 32 bits are the server UNIX time, which is the only clock
        # reference available for correcting ``time_diff``.
        self.last_server_msg_id: int = 0

    # -- sequence number (MTProto spec s. 4.1) ----------------------------
    def _next_seq(self, content_related: bool = True) -> int:
        seq = (self._seq_no * 2) + (1 if content_related else 0)
        if content_related:
            self._seq_no += 1
        return seq

    # -- envelope framing --------------------------------------------------
    def send(self, body: bytes) -> int:
        """Wrap, encrypt and send ``body`` over the transport.

        Returns the freshly minted MTProto ``msg_id`` so the caller can
        correlate the eventual ``rpc_result`` with its originating
        request. Without this correlation a stale response from a
        previous request that was abandoned mid-recv could be picked
        up as the answer to the next send and silently corrupt the
        wire-level contract — the ``boolTrue`` bug we see when an
        ``account.updateStatus`` / ``channels.readHistory`` response
        is delivered after its caller's recv had already exited.
        """
        msg_id = self._next_msg_id()
        inner = (
            TL.int64(self.server_salt) + self.session_id
            + TL.int64(msg_id) + TL.int32(self._next_seq())
            + TL.int32(len(body)) + body
        )
        # Pad to 16 bytes total; MTProto 2.0 requires 12..1024 bytes of padding.
        pad_len = (-len(inner) - 12) % 16 + 12
        inner += os.urandom(pad_len)
        msg_key_large = hashlib.sha256(self.auth_key[88:88 + 32] + inner).digest()
        msg_key = msg_key_large[8:24]
        aes_key, aes_iv = self._kdf(msg_key, to_server=True)
        self.tr.send(self.auth_key_id + msg_key
                     + Crypto.ige_encrypt(inner, aes_key, aes_iv))
        return msg_id

    def recv(self) -> bytes:
        frame = self.tr.recv()
        if frame[:8] != self.auth_key_id:
            raise RuntimeError("auth_key_id mismatch on recv")
        msg_key = frame[8:24]
        aes_key, aes_iv = self._kdf(msg_key, to_server=False)
        plain = Crypto.ige_decrypt(frame[24:], aes_key, aes_iv)
        r = TLReader(plain)
        r.int64()                       # salt
        r._read(8)                      # session_id
        self.last_server_msg_id = r.int64()
        r.uint32()                      # seq_no
        return r._read(r.uint32())

    def _next_msg_id(self) -> int:
        """Mint the next client message id.

        MTProto requires the client's message ids to increase strictly within
        a session. The clock alone does not guarantee it: two sends inside
        one clock tick mint the same id, and a corrected time offset (whole
        seconds, see :meth:`update_time_offset`) can step the clock back. An
        id that would not increase continues from the last one instead.
        """
        msg_id = gen_msg_id(self.time_diff)
        if msg_id <= self._last_msg_id:
            msg_id = self._last_msg_id + 4
        self._last_msg_id = msg_id
        return msg_id

    # -- clock offset ------------------------------------------------------
    def update_time_offset(self, server_msg_id: int) -> int:
        """Re-derive :attr:`time_diff` from a message id the server minted.

        The high 32 bits of any server message id are that server UNIX
        time, so a single received frame is enough to measure how far the
        local clock has drifted. Subsequent sends mint their ids against
        the corrected offset instead of against the local clock.
        """
        server_time = server_msg_id >> 32
        self.time_diff = int(server_time - time.time())
        return self.time_diff

    # -- MTProto 2.0 AES-256 KDF ------------------------------------------
    def _kdf(self, msg_key: bytes, to_server: bool):
        x = 0 if to_server else 8
        a = hashlib.sha256(msg_key + self.auth_key[x:x + 36]).digest()
        b = hashlib.sha256(self.auth_key[40 + x:40 + x + 36] + msg_key).digest()
        return (a[:8] + b[8:24] + a[24:32],
                b[:8] + a[8:24] + b[24:32])
