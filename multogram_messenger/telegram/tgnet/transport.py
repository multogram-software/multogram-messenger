"""
TCP transport: **obfuscated2 wrapper around a framing protocol**.

Inside the obfuscation sits one of the three framing schemes MTProto
understands; the client declares its choice with four identical bytes at
positions 56-59 of the initial packet (``jni/tgnet/ConnectionSocket.cpp``):

``intermediate`` (``0xEEEEEEEE``)
    Frame length in four bytes, then the body.
``padded`` (``0xDDDDDDDD``)
    The same, but 0-15 random bytes are appended to the body and the length
    counts them too. Frame sizes stop being multiples of four and stop
    revealing the payload length to an observer. What the official clients
    use behind an MTProto proxy whose secret asks for it (``dd...``).
``abridged`` (``0xEFEFEFEF``)
    Length in one byte (or four on a long frame). The default scheme: the
    one both official applications open a direct or SOCKS connection with
    -- Telegram Android sets ``ProtocolTypeEF`` whenever no MTProto proxy
    secret is in use (``Connection::sendData``), Telegram Desktop builds
    ``Protocol::Version0`` for an empty secret
    (``TcpConnection::Protocol::Create``).

The scheme is a connection fingerprint visible to the server on every
connection: a client that frames differently from the application differs
from it before any ``initConnection`` field is read. Which scheme a client
uses is a property of the application (see :mod:`tgnet.platforms`).

Some Telegram-owned addresses refuse an un-obfuscated ``0xEEEEEEEE`` stream,
so obfuscation is always on, even when talking to a production DC directly.
"""

from __future__ import annotations

import os
import socket

from Crypto.Cipher import AES
from Crypto.Util import Counter
from Crypto.Util.number import bytes_to_long

from multogram_messenger.telegram.tgnet.datacenter import Datacenter


# Default connect / I/O timeout in seconds.
_DEFAULT_TIMEOUT = 20


# Framing scheme -> marker of the initial packet.
FRAMINGS = {
    "intermediate": b"\xee\xee\xee\xee",
    "padded":       b"\xdd\xdd\xdd\xdd",
    "abridged":     b"\xef\xef\xef\xef",
}

#: Default scheme -- the one the official applications use (see above).
DEFAULT_FRAMING = "abridged"


def framing_names() -> list:
    """Names of the available framing schemes."""
    return sorted(FRAMINGS)


class ObfuscatedTransport:

    def __init__(self, sock: socket.socket, enc, dec,
                 framing: str = DEFAULT_FRAMING):
        self._s, self._enc, self._dec = sock, enc, dec
        self._framing = framing

    # ---------------------------------------------------------------------
    @classmethod
    def connect(cls, dc: Datacenter, proxy=None,
                framing: str = DEFAULT_FRAMING) -> "ObfuscatedTransport":
        """Open an obfuscated2 connection to a datacenter.

        When ``proxy`` is provided (a ``python_socks.sync.Proxy`` instance),
        the underlying TCP connection is tunnelled through the proxy server
        so the local IP is never exposed to Telegram; a refusal the proxy
        recovers from is retried and the rest raise
        :class:`~tgnet.proxy.ProxyUnavailable` (see
        :func:`~tgnet.proxy.open_tunnel`). Otherwise a direct TCP
        connection is opened.

        ``framing`` selects the framing scheme inside the obfuscation.
        """
        if framing not in FRAMINGS:
            raise ValueError(
                f"unknown framing scheme {framing!r}; available: "
                f"{', '.join(framing_names())}")
        if proxy is not None:
            from multogram_messenger.telegram.tgnet.proxy import open_tunnel
            s = open_tunnel(proxy, dc.ip, dc.port, _DEFAULT_TIMEOUT)
            s.settimeout(_DEFAULT_TIMEOUT)
        else:
            s = socket.create_connection(
                (dc.ip, dc.port), timeout=_DEFAULT_TIMEOUT)
        nonce = cls._build_init_packet(dc.id, framing)
        enc_key, enc_iv = bytes(nonce[8:40]), bytes(nonce[40:56])
        rev = bytes(nonce[55:7:-1])
        dec_key, dec_iv = rev[:32], rev[32:48]

        enc = AES.new(enc_key, AES.MODE_CTR,
                      counter=Counter.new(128, initial_value=bytes_to_long(enc_iv)))
        dec = AES.new(dec_key, AES.MODE_CTR,
                      counter=Counter.new(128, initial_value=bytes_to_long(dec_iv)))

        # The first 56 bytes go out verbatim; bytes 56..64 are encrypted
        # so the server can recognise the obfuscation handshake.
        encrypted = enc.encrypt(bytes(nonce))
        s.sendall(bytes(nonce[:56]) + encrypted[56:64])
        return cls(s, enc, dec, framing)

    @staticmethod
    def _build_init_packet(dc_id: int,
                           framing: str = DEFAULT_FRAMING) -> bytearray:
        """64 random bytes + transport marker.  Retries until the
        header avoids collisions with other transports."""
        while True:
            n = bytearray(os.urandom(64))
            if n[0] == 0xEF:
                continue
            head4 = int.from_bytes(n[:4], "little")
            head8 = int.from_bytes(n[:8], "little")
            if head4 in (0x44414548, 0x54534F50, 0x20544547,
                         0x4954504F, 0xDDDDDDDD, 0xEEEEEEEE):
                continue
            if head8 == 0:
                continue
            break
        n[56:60] = FRAMINGS[framing]
        n[60:62] = int(dc_id).to_bytes(2, "little", signed=True)
        return n

    # ---------------------------------------------------------------------
    def send(self, payload: bytes) -> None:
        self._s.sendall(self._enc.encrypt(self._frame(payload)))

    def _frame(self, payload: bytes) -> bytes:
        """Wrap a body into a frame of the selected scheme."""
        if self._framing == "abridged":
            words = len(payload) // 4
            if words < 0x7F:
                return bytes([words]) + payload
            return b"\x7f" + words.to_bytes(3, "little") + payload
        if self._framing == "padded":
            # 0-15 random bytes: the frame length stops revealing the body
            # length.
            pad = os.urandom(os.urandom(1)[0] % 16)
            body = payload + pad
            return len(body).to_bytes(4, "little") + body
        return len(payload).to_bytes(4, "little") + payload

    def recv(self) -> bytes:
        if self._framing == "abridged":
            return self._recv_abridged()
        ln_raw = self._dec.decrypt(self._readn(4))
        ln = int.from_bytes(ln_raw, "little", signed=True)
        if ln <= 0:
            raise ConnectionError(f"transport frame error (len={ln})")
        if ln == 4:
            err = int.from_bytes(self._dec.decrypt(self._readn(4)),
                                 "little", signed=True)
            raise ConnectionError(f"transport error {err}")
        body = self._dec.decrypt(self._readn(ln))
        return self._unpad(body) if self._framing == "padded" else body

    @staticmethod
    def _unpad(body: bytes) -> bytes:
        """Strip the padding the sender appended.

        In this scheme the frame length includes 0-15 random bytes, so it
        cannot be taken as the message length: MTProto would unpack garbage.
        The real length follows from the message itself, and both of its forms
        allow that.

        * An unencrypted message (the handshake) starts with ``auth_key_id =
          0``, followed by ``msg_id`` and a length field -- that is the answer.
        * An encrypted one is ``auth_key_id`` (8) + ``msg_key`` (16) plus a
          body that is a multiple of 16 bytes, so the length rounds down to
          the nearest fitting size.

        Trimming "to a multiple of four" is not enough: seven bytes of padding
        would leave four behind and break the parse.
        """
        if len(body) < 20:
            return body
        if int.from_bytes(body[:8], "little") == 0:
            length = int.from_bytes(body[16:20], "little")
            end = 20 + length
            return body[:end] if 0 < end <= len(body) else body
        usable = len(body) - 24
        return body[:24 + usable - (usable % 16)] if usable >= 16 else body

    def _recv_abridged(self) -> bytes:
        head = self._dec.decrypt(self._readn(1))[0]
        if head == 0x7F:
            words = int.from_bytes(self._dec.decrypt(self._readn(3)), "little")
        else:
            words = head
        ln = words * 4
        if ln <= 0:
            raise ConnectionError(f"transport frame error (len={ln})")
        if ln == 4:
            err = int.from_bytes(self._dec.decrypt(self._readn(4)),
                                 "little", signed=True)
            raise ConnectionError(f"transport error {err}")
        return self._dec.decrypt(self._readn(ln))

    def _readn(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            chunk = self._s.recv(n - len(out))
            if not chunk:
                raise ConnectionError("peer closed connection")
            out += chunk
        return out

    def settimeout(self, seconds: float) -> None:
        self._s.settimeout(seconds)

    def close(self) -> None:
        try:
            self._s.close()
        except OSError:
            pass
