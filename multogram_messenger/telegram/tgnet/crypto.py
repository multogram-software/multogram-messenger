"""
All cryptographic primitives used by tgnet.  Direct Python bindings to
the same C routines libtmessages.so invokes internally:

    AES-256-IGE, AES-256-CTR   via tgcrypto (Pyrogram's extension)
    RSA                        textbook ``pow(m, e, n)``
    SHA-1 / SHA-256            hashlib
    PQ factorisation           Pollard-Brent (tgnet/MTProtoScheme.cpp::FactorizeP_Q)
"""

from __future__ import annotations

import math
import secrets

import tgcrypto
from Crypto.Util.number import bytes_to_long, long_to_bytes


class Crypto:
    """Stateless thin layer, mirrors the free functions tgnet's C code calls."""

    # -- AES ---------------------------------------------------------------
    @staticmethod
    def ige_encrypt(data: bytes, key: bytes, iv: bytes) -> bytes:
        return tgcrypto.ige256_encrypt(data, key, iv)

    @staticmethod
    def ige_decrypt(data: bytes, key: bytes, iv: bytes) -> bytes:
        return tgcrypto.ige256_decrypt(data, key, iv)

    # -- RSA (raw textbook, used for MTProto handshake) -------------------
    @staticmethod
    def rsa_encrypt(plaintext: bytes, n: int, e: int) -> bytes:
        """Raw RSA on the 256-byte integer m; pads result back to 256 bytes."""
        return long_to_bytes(pow(bytes_to_long(plaintext), e, n), 256)

    # -- Pollard-Brent rho, transliterated from tgnet ---------------------
    @staticmethod
    def pq_factorize(pq: int):
        if pq <= 3:
            return 1, pq
        if pq % 2 == 0:
            return 2, pq // 2
        while True:
            y  = secrets.randbelow(pq - 2) + 1
            c  = secrets.randbelow(pq - 2) + 1
            m_ = secrets.randbelow(pq - 2) + 1
            g = r = q = 1
            x = ys = 0
            while g == 1:
                x = y
                for _ in range(r):
                    y = (y * y + c) % pq
                k = 0
                while k < r and g == 1:
                    ys = y
                    for _ in range(min(m_, r - k)):
                        y = (y * y + c) % pq
                        q = (q * abs(x - y)) % pq
                    g = math.gcd(q, pq)
                    k += m_
                r *= 2
            if g == pq:
                while True:
                    ys = (ys * ys + c) % pq
                    g = math.gcd(abs(x - ys), pq)
                    if g > 1:
                        break
            if g != pq:
                p, q_ = g, pq // g
                return (p, q_) if p < q_ else (q_, p)
