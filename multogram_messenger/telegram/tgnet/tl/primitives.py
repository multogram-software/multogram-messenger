"""
Minimal TL wire-format primitives.

Mirrors just the subset of ``org.telegram.tgnet.{NativeByteBuffer,
SerializedData}`` that the bootstrap flow needs.  Full spec:
<https://core.telegram.org/mtproto/TL>.
"""

from __future__ import annotations

from typing import List


# Global, well-known TL constructor identifiers used in more than one place.
VECTOR_MAGIC      = 0x1CB5C415        # vector#1cb5c415
BOOL_TRUE_CID     = 0x997275B5
BOOL_FALSE_CID    = 0xBC799737


class TL:
    """Stateless helpers that produce wire bytes."""

    # -- Primitives --------------------------------------------------------
    @staticmethod
    def int32(x: int) -> bytes:
        return int(x).to_bytes(4, "little", signed=x < 0)

    @staticmethod
    def int64(x: int) -> bytes:
        return int(x).to_bytes(8, "little", signed=x < 0)

    @staticmethod
    def uint64(x: int) -> bytes:
        return int(x).to_bytes(8, "little", signed=False)

    @staticmethod
    def int128(x: bytes) -> bytes:
        if len(x) != 16:
            raise ValueError("int128 must be 16 bytes")
        return x

    @staticmethod
    def int256(x: bytes) -> bytes:
        if len(x) != 32:
            raise ValueError("int256 must be 32 bytes")
        return x

    # -- Strings -----------------------------------------------------------
    @staticmethod
    def string(data) -> bytes:
        if isinstance(data, str):
            data = data.encode("utf-8")
        ln = len(data)
        if ln <= 253:
            buf = bytes([ln]) + data
        else:
            buf = b"\xfe" + ln.to_bytes(3, "little") + data
        while len(buf) % 4:
            buf += b"\x00"
        return buf

    @staticmethod
    def bool(v: bool) -> bytes:
        return TL.int32(BOOL_TRUE_CID if v else BOOL_FALSE_CID)

    # -- Boxed vector (as emitted by ``Vector.serialize``) -----------------
    @staticmethod
    def vector(items: List[bytes]) -> bytes:
        return (TL.int32(VECTOR_MAGIC)
                + TL.int32(len(items))
                + b"".join(items))


class RawTL:
    """Wrap raw bytes as a TL-serializable object."""
    __slots__ = ("_data",)

    def __init__(self, data: bytes):
        self._data = data

    def serialize(self) -> bytes:
        return self._data


class TLReader:
    """Streaming reader, counterpart of ``InputSerializedData``."""

    def __init__(self, buf: bytes):
        self.buf, self.pos = buf, 0

    def _read(self, n: int) -> bytes:
        r = self.buf[self.pos:self.pos + n]
        if len(r) != n:
            raise ValueError(f"TL underflow: need {n}, have {len(r)}")
        self.pos += n
        return r

    def int32(self) -> int:
        return int.from_bytes(self._read(4), "little", signed=True)

    def uint32(self) -> int:
        return int.from_bytes(self._read(4), "little", signed=False)

    def int64(self) -> int:
        return int.from_bytes(self._read(8), "little", signed=True)

    def int128(self) -> bytes:
        return self._read(16)

    def int256(self) -> bytes:
        return self._read(32)

    def string(self) -> bytes:
        first = self._read(1)[0]
        if first == 254:
            ln = int.from_bytes(self._read(3), "little")
            pad = (-ln) % 4
        else:
            ln = first
            pad = (-(ln + 1)) % 4
        data = self._read(ln)
        self._read(pad)
        return data
