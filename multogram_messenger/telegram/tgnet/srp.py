"""
tgnet.srp
=========

Telegram 2FA SRP password check — pure Python implementation.

Mirrors ``SRPHelper.startCheck()`` of Telegram for Android.

Protocol:
  1. ``account.getPassword`` -> server returns algo (g, p, salt1, salt2) + srp_id + srp_B
  2. Compute x = H(salt1 | H(salt1 | password | salt1) | salt2) via PBKDF2
  3. SRP-6a: compute A, M1, send via ``auth.checkPassword``

Usage::

    from tgnet.srp import compute_srp_check
    srp_bytes = compute_srp_check(raw_password_response, "mypassword")
    # srp_bytes = TL_inputCheckPasswordSRP serialized
"""

from __future__ import annotations

import hashlib
import os
from typing import Optional

from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl import schema


# ---------------------------------------------------------------------------
# TL reader for Telegram binary format (local, minimal)
# ---------------------------------------------------------------------------
class _TLReader:
    def __init__(self, buf: bytes):
        self.buf = buf
        self.pos = 0

    def int32(self) -> int:
        v = int.from_bytes(self.buf[self.pos:self.pos+4], "little", signed=True)
        self.pos += 4
        return v

    def uint32(self) -> int:
        v = int.from_bytes(self.buf[self.pos:self.pos+4], "little", signed=False)
        self.pos += 4
        return v

    def int64(self) -> int:
        v = int.from_bytes(self.buf[self.pos:self.pos+8], "little", signed=True)
        self.pos += 8
        return v

    def bytes_field(self) -> bytes:
        """Read TL bytes/string field."""
        first = self.buf[self.pos]; self.pos += 1
        if first == 254:
            ln = int.from_bytes(self.buf[self.pos:self.pos+3], "little")
            self.pos += 3
            pad = (-ln) % 4
        else:
            ln = first
            pad = (-(ln + 1)) % 4
        data = self.buf[self.pos:self.pos + ln]
        self.pos += ln + pad
        return data

    def string(self) -> str:
        return self.bytes_field().decode("utf-8", "replace")


# ---------------------------------------------------------------------------
# SRP computation (mirrors SRPHelper.java)
# ---------------------------------------------------------------------------
def _sha256(*parts: bytes) -> bytes:
    h = hashlib.sha256()
    for p in parts:
        h.update(p)
    return h.digest()


def _pbkdf2(password: bytes, salt: bytes,
             iterations: int = 100000) -> bytes:
    return hashlib.pbkdf2_hmac("sha512", password, salt, iterations, dklen=64)


def _pad256(data: bytes) -> bytes:
    """Pad or trim to exactly 256 bytes (2048 bits)."""
    if len(data) > 256:
        return data[len(data) - 256:]
    if len(data) < 256:
        return b"\x00" * (256 - len(data)) + data
    return data


def _big_int_bytes(n: int) -> bytes:
    """Convert big integer to 256-byte big-endian representation."""
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big")
    return _pad256(raw)


def _compute_x(password: bytes, salt1: bytes, salt2: bytes) -> bytes:
    """Compute x = SHA256(salt2 | PBKDF2(SHA256(salt2 | SHA256(salt1 | password | salt1) | salt2), salt1) | salt2)"""
    inner_hash = _sha256(salt1, password, salt1)
    outer_hash = _sha256(salt2, inner_hash, salt2)
    pbkdf = _pbkdf2(outer_hash, salt1)
    return _sha256(salt2, pbkdf, salt2)


def _compute_srp(password_bytes: bytes, g: int, p: bytes,
                 salt1: bytes, salt2: bytes,
                 srp_id: int, srp_B: bytes) -> Optional[bytes]:
    """Compute SRP-6a and return serialized TL_inputCheckPasswordSRP.

    Returns constructor(4) + srp_id(8) + A(TL bytes) + M1(TL bytes).
    """
    p_int = int.from_bytes(p, "big")
    g_int = g
    B_int = int.from_bytes(srp_B, "big")

    if B_int <= 0 or B_int >= p_int:
        return None

    g_bytes = _pad256(_big_int_bytes(g_int))
    k = int.from_bytes(_sha256(p, g_bytes), "big")

    x = int.from_bytes(_compute_x(password_bytes, salt1, salt2), "big")

    # Random a (256 bytes)
    a_bytes = os.urandom(256)
    a_int = int.from_bytes(a_bytes, "big")

    # A = g^a mod p
    A_int = pow(g_int, a_int, p_int)
    A_bytes = _pad256(_big_int_bytes(A_int))

    # u = SHA256(A | B)
    B_bytes = _pad256(srp_B)
    u = int.from_bytes(_sha256(A_bytes, B_bytes), "big")
    if u == 0:
        return None

    # S = (B - k * g^x mod p) ^ (a + u * x) mod p
    g_x = pow(g_int, x, p_int)
    diff = (B_int - k * g_x % p_int) % p_int
    if diff <= 0:
        diff += p_int

    exp = (a_int + u * x) % (p_int - 1)
    S = pow(diff, exp, p_int)
    S_bytes = _pad256(_big_int_bytes(S))
    K = _sha256(S_bytes)

    # M1 = SHA256(H(p) xor H(g) | H(salt1) | H(salt2) | A | B | K)
    h_p = _sha256(p)
    h_g = _sha256(g_bytes)
    p_xor_g = bytes(a ^ b for a, b in zip(h_p, h_g))

    M1 = _sha256(p_xor_g, _sha256(salt1), _sha256(salt2),
                 A_bytes, B_bytes, K)

    # Serialize TL_inputCheckPasswordSRP#d27ff082
    # constructor (-763367294 = 0xD27FF082) + srp_id(int64) + A(bytes) + M1(bytes)
    return (TL.int32(schema.INPUT_CHECK_PASSWORD_SRP)
            + TL.int64(srp_id)
            + TL.string(A_bytes)
            + TL.string(M1))


# ---------------------------------------------------------------------------
# Parse account.password response
# ---------------------------------------------------------------------------
# Constructor IDs (from schema)
KDF_ALGO_CID = schema.KDF_ALGO_SHA256


def _parse_password_response(raw: bytes):
    """Parse TL account.password response.

    Extracts: algo (g, p, salt1, salt2), srp_id, srp_B.
    """
    r = _TLReader(raw)
    cid = r.uint32()

    # account.password has flags + complex structure
    # Let's parse field by field
    result = {}

    if cid not in (0x957B50FB, 0x185B184F):
        # Try to find algo inside anyway
        pass

    flags = r.int32()
    result["flags"] = flags
    result["has_recovery"] = bool(flags & 1)
    result["has_secure_values"] = bool(flags & 2)
    result["has_password"] = bool(flags & 4)

    # current_algo (flags.2)
    if flags & 4:
        algo_cid = r.uint32()
        if algo_cid == KDF_ALGO_CID:
            result["salt1"] = r.bytes_field()
            result["salt2"] = r.bytes_field()
            result["g"] = r.int32()
            result["p"] = r.bytes_field()
        else:
            result["algo_unknown"] = f"0x{algo_cid:08X}"

    # srp_B (flags.2)
    if flags & 4:
        result["srp_B"] = r.bytes_field()

    # srp_id (flags.2)
    if flags & 4:
        result["srp_id"] = r.int64()

    # hint (flags.3)
    if flags & 8:
        result["hint"] = r.string()

    # email_unconfirmed_pattern (flags.4)
    if flags & 16:
        result["email_pattern"] = r.string()

    # new_algo is a mandatory field (not behind a flag) and follows
    # email_unconfirmed_pattern directly. Verified against
    # TL_account$TL_password.readParams in 12.10.1/70381. These are the
    # parameters needed to SET a password: current_algo describes the one that
    # already exists.
    try:
        new_algo_cid = r.uint32()
        if new_algo_cid == KDF_ALGO_CID:
            result["new_salt1"] = r.bytes_field()
            result["new_salt2"] = r.bytes_field()
            result["new_g"] = r.int32()
            result["new_p"] = r.bytes_field()
        else:
            result["new_algo_unknown"] = f"0x{new_algo_cid:08X}"
        if new_algo_cid in (KDF_ALGO_CID, schema.KDF_ALGO_UNKNOWN):
            _read_password_tail(r, flags, result)
    except Exception:
        # The tail of the response did not parse. Checking an existing
        # password is unaffected; only setting a new one breaks.
        pass

    return result


def _read_password_tail(r: "_TLReader", flags: int, result: dict) -> None:
    """The fields of ``account.password`` after ``new_algo``:
    ``new_secure_algo``, ``secure_random``, ``pending_reset_date``
    (flags.5) and ``login_email_pattern`` (flags.6).

    An unknown secure-values algorithm leaves the rest unread: its length is
    not known, so nothing after it can be found.
    """
    secure_cid = r.uint32()
    if secure_cid in (schema.SECURE_KDF_ALGO_PBKDF2,
                      schema.SECURE_KDF_ALGO_SHA512):
        r.bytes_field()                      # salt
    elif secure_cid != schema.SECURE_KDF_ALGO_UNKNOWN:
        return
    r.bytes_field()                          # secure_random
    if flags & 32:
        result["pending_reset_date"] = r.int32()
    if flags & 64:
        result["login_email_pattern"] = r.string()


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------
def compute_srp_check(raw_response: bytes, password: str) -> Optional[bytes]:
    """Parse account.password response and compute SRP check.

    Returns serialized TL_inputCheckPasswordSRP bytes, or None on error.
    """
    try:
        pwd = _parse_password_response(raw_response)
    except Exception as e:
        print(f"\033[91m    [srp] Failed to parse password response: "
              f"{e}\033[0m")
        return None

    if not pwd.get("has_password"):
        print(f"\033[93m    [srp] Account has no 2FA password set\033[0m")
        return None

    if "salt1" not in pwd:
        print(f"\033[91m    [srp] Unknown KDF algorithm: "
              f"{pwd.get('algo_unknown')}\033[0m")
        return None

    if pwd.get("hint"):
        print(f"\033[90m    [srp] Password hint: {pwd['hint']}\033[0m")

    password_bytes = password.encode("utf-8")
    result = _compute_srp(
        password_bytes,
        pwd["g"], pwd["p"], pwd["salt1"], pwd["salt2"],
        pwd["srp_id"], pwd["srp_B"],
    )

    if result is None:
        print(f"\033[91m    [srp] SRP computation failed\033[0m")
    else:
        print(f"\033[90m    [srp] SRP computed: A={len(pwd.get('srp_B', b''))*8} bits, "
              f"srp_id={pwd['srp_id']}\033[0m")

    return result
