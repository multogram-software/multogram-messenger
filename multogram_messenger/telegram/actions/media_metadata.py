"""Read what a media file says about itself, without an external tool.

Telegram is told the duration and the frame size of every video, audio
track and round message we upload — they are fields of the document's
attributes, not something the server infers for us. When the numbers are
missing the server fills in what it can and quietly drops what it cannot:
a document declared 0x0 is not accepted as a round message and arrives as
an ordinary square video instead.

Until now those numbers came only from ``ffprobe``. On a machine without
ffmpeg on PATH the probe returns nothing and every upload went out
declaring ``duration=0, w=0, h=0`` — silently, because a missing external
binary is not an error the caller ever sees.

Containers carry the answer themselves, so this module reads it directly:

* ISO base media (``.mp4`` / ``.m4a`` / ``.mov`` / ``.3gp``) — ``mvhd``
  for the duration, each video ``tkhd`` for the frame size
* MP3 — Xing/Info or VBRI header when present, otherwise the first frame
  header and the file length
* Ogg / Opus — the granule position of the last page
* WAV — the ``fmt``/``data`` chunk pair

``ffprobe`` remains a fallback for anything these cannot read, so nothing
that worked before stops working.
"""

from __future__ import annotations

import logging
import struct
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

log = logging.getLogger(__name__)

# How much of a file we are willing to walk looking for its header.
_MAX_SCAN_BYTES = 8 * 1024 * 1024

_MPEG_BITRATES_V1_L3 = (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160,
                        192, 224, 256, 320, 0)
_MPEG_BITRATES_V2_L3 = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96,
                        112, 128, 144, 160, 0)
_MPEG_RATES = {
    3: (44100, 48000, 32000),               # MPEG-1
    2: (22050, 24000, 16000),               # MPEG-2
    0: (11025, 12000, 8000),                # MPEG-2.5
}


class MediaInfo:
    """What a container reports about itself.

    ``duration`` is in seconds, ``width`` / ``height`` in pixels. A field
    left at zero means the container did not state it — that is a
    different thing from stating zero, and callers that must not ship a
    zero (round messages) can tell the difference through :attr:`known`.
    """

    __slots__ = ("duration", "width", "height", "source")

    def __init__(self, duration: float = 0.0, width: int = 0,
                 height: int = 0, source: str = "none"):
        self.duration = float(duration or 0.0)
        self.width = int(width or 0)
        self.height = int(height or 0)
        self.source = source

    @property
    def known(self) -> bool:
        """True when at least one field was actually read."""
        return bool(self.duration or self.width or self.height)

    def as_tuple(self) -> Tuple[float, int, int]:
        return self.duration, self.width, self.height

    def __repr__(self) -> str:                          # pragma: no cover
        return (f"MediaInfo(duration={self.duration}, w={self.width}, "
                f"h={self.height}, source={self.source!r})")


# ===================================================================
# ISO base media (MP4 / M4A / MOV / 3GP)
# ===================================================================

def _iter_boxes(data: bytes, start: int, end: int):
    """Yield ``(kind, payload_start, payload_end)`` for boxes in a span."""
    pos = start
    while pos + 8 <= end:
        size = struct.unpack_from(">I", data, pos)[0]
        kind = data[pos + 4:pos + 8]
        header = 8
        if size == 1:                       # 64-bit extended size
            if pos + 16 > end:
                return
            size = struct.unpack_from(">Q", data, pos + 8)[0]
            header = 16
        elif size == 0:                     # runs to the end of the span
            size = end - pos
        if size < header or pos + size > end:
            return
        yield kind, pos + header, pos + size
        pos += size


def _find_box(data: bytes, start: int, end: int, path: Tuple[bytes, ...]):
    """Return the payload span of a nested box, or ``None``."""
    if not path:
        return start, end
    head, rest = path[0], path[1:]
    for kind, body_start, body_end in _iter_boxes(data, start, end):
        if kind == head:
            found = _find_box(data, body_start, body_end, rest)
            if found:
                return found
    return None


def _read_mvhd(data: bytes, start: int, end: int) -> float:
    """Duration in seconds from an ``mvhd`` payload."""
    if start + 4 > end:
        return 0.0
    version = data[start]
    if version == 1:
        if start + 28 > end:
            return 0.0
        timescale = struct.unpack_from(">I", data, start + 20)[0]
        duration = struct.unpack_from(">Q", data, start + 24)[0]
    else:
        if start + 20 > end:
            return 0.0
        timescale = struct.unpack_from(">I", data, start + 12)[0]
        duration = struct.unpack_from(">I", data, start + 16)[0]
    if not timescale:
        return 0.0
    # 0xFFFFFFFF is the "unknown duration" marker of the format.
    if duration in (0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF):
        return 0.0
    return duration / float(timescale)


def _read_tkhd_size(data: bytes, start: int, end: int) -> Tuple[int, int]:
    """Display width / height from a ``tkhd`` payload (16.16 fixed).

    Layout after the 4-byte version/flags word: the timestamps and
    duration (20 bytes at version 0, 32 at version 1), then 8 reserved,
    layer + alternate_group (4), volume + reserved (4) and the 36-byte
    matrix — 52 bytes — before width and height.
    """
    version = data[start] if start < end else 0
    offset = start + 4 + (32 if version == 1 else 20) + 52
    if offset + 8 > end:
        return 0, 0
    width = struct.unpack_from(">I", data, offset)[0] >> 16
    height = struct.unpack_from(">I", data, offset + 4)[0] >> 16
    return width, height


def _read_iso_bmff(data: bytes) -> Optional[MediaInfo]:
    """Parse an ISO base media file. Returns ``None`` if it is not one."""
    top = list(_iter_boxes(data, 0, len(data)))
    kinds = {kind for kind, _, _ in top}
    if b"ftyp" not in kinds and b"moov" not in kinds:
        return None

    moov = None
    for kind, body_start, body_end in top:
        if kind == b"moov":
            moov = (body_start, body_end)
            break
    if not moov:
        # A file whose moov sits after mdat and past our scan window.
        return MediaInfo(source="iso-bmff/no-moov")

    duration = 0.0
    header = _find_box(data, moov[0], moov[1], (b"mvhd",))
    if header:
        duration = _read_mvhd(data, header[0], header[1])

    width = height = 0
    for kind, body_start, body_end in _iter_boxes(data, moov[0], moov[1]):
        if kind != b"trak":
            continue
        track = _find_box(data, body_start, body_end, (b"tkhd",))
        if not track:
            continue
        t_width, t_height = _read_tkhd_size(data, track[0], track[1])
        # A sound track reports 0x0; the video track is the one with a
        # frame size, and the largest wins when there are several.
        if t_width * t_height > width * height:
            width, height = t_width, t_height

    return MediaInfo(duration, width, height, "iso-bmff")


# ===================================================================
# MP3
# ===================================================================

def _read_id3_size(data: bytes) -> int:
    """Length of a leading ID3v2 tag, or 0."""
    if len(data) < 10 or data[:3] != b"ID3":
        return 0
    size = 0
    for byte in data[6:10]:
        size = (size << 7) | (byte & 0x7F)
    return size + 10


def _read_mp3(data: bytes, file_size: int) -> Optional[MediaInfo]:
    """Parse an MPEG audio stream. Returns ``None`` if it is not one.

    An MPEG frame is recognised by an 11-bit sync word, which turns up by
    chance inside any compressed payload — so this reader refuses files
    that already identified themselves as something else, rather than
    reporting a duration read out of Ogg packet data.
    """
    if data[:4] in (b"OggS", b"RIFF", b"fLaC") or data[4:8] in (
            b"ftyp", b"moov", b"mdat"):
        return None
    pos = _read_id3_size(data)
    limit = min(len(data) - 4, pos + 64 * 1024)
    while pos <= limit:
        if data[pos] == 0xFF and (data[pos + 1] & 0xE0) == 0xE0:
            header = struct.unpack_from(">I", data, pos)[0]
            version = (header >> 19) & 0x3
            layer = (header >> 17) & 0x3
            bitrate_index = (header >> 12) & 0xF
            rate_index = (header >> 10) & 0x3
            if version != 1 and layer == 1 and rate_index != 3 \
                    and bitrate_index not in (0, 15):
                rates = _MPEG_RATES.get(version)
                if not rates:
                    return None
                sample_rate = rates[rate_index]
                table = (_MPEG_BITRATES_V1_L3 if version == 3
                         else _MPEG_BITRATES_V2_L3)
                bitrate = table[bitrate_index] * 1000
                samples = 1152 if version == 3 else 576

                # Xing / Info (CBR-safe) frame count, when present.
                side = 32 if version == 3 else 17
                tag_at = pos + 4 + side
                if data[tag_at:tag_at + 4] in (b"Xing", b"Info"):
                    flags = struct.unpack_from(">I", data, tag_at + 4)[0]
                    if flags & 0x1:
                        frames = struct.unpack_from(
                            ">I", data, tag_at + 8)[0]
                        if frames:
                            return MediaInfo(
                                frames * samples / float(sample_rate),
                                source="mp3/xing")
                if data[pos + 4 + 32:pos + 4 + 36] == b"VBRI":
                    frames = struct.unpack_from(
                        ">I", data, pos + 4 + 46)[0]
                    if frames:
                        return MediaInfo(
                            frames * samples / float(sample_rate),
                            source="mp3/vbri")

                if bitrate:
                    payload = max(file_size - pos, 0)
                    return MediaInfo(payload * 8 / float(bitrate),
                                     source="mp3/cbr")
                return None
        pos += 1
    return None


# ===================================================================
# Ogg / Opus
# ===================================================================

def _read_ogg(data: bytes, tail: bytes) -> Optional[MediaInfo]:
    """Duration of an Ogg stream from its last granule position."""
    if data[:4] != b"OggS":
        return None

    # Opus always runs at 48 kHz; Vorbis states its rate in the header.
    sample_rate = 48000
    idx = data.find(b"\x01vorbis")
    if idx != -1 and idx + 16 <= len(data):
        rate = struct.unpack_from("<I", data, idx + 12)[0]
        if rate:
            sample_rate = rate

    last = tail.rfind(b"OggS")
    while last != -1:
        if last + 14 <= len(tail):
            granule = struct.unpack_from("<q", tail, last + 6)[0]
            if granule > 0:
                return MediaInfo(granule / float(sample_rate),
                                 source="ogg")
        last = tail.rfind(b"OggS", 0, last)
    return MediaInfo(source="ogg/no-granule")


# ===================================================================
# WAV
# ===================================================================

def _read_wav(data: bytes) -> Optional[MediaInfo]:
    """Duration of a RIFF/WAVE stream."""
    if data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return None
    pos = 12
    byte_rate = 0
    while pos + 8 <= len(data):
        chunk = data[pos:pos + 4]
        size = struct.unpack_from("<I", data, pos + 4)[0]
        body = pos + 8
        if chunk == b"fmt " and body + 16 <= len(data):
            byte_rate = struct.unpack_from("<I", data, body + 8)[0]
        elif chunk == b"data" and byte_rate:
            return MediaInfo(size / float(byte_rate), source="wav")
        pos = body + size + (size & 1)
    return MediaInfo(source="wav/incomplete")


# ===================================================================
# Entry point
# ===================================================================

# Signature-bearing formats are tried first; MP3 is last because it is
# recognised by a bit pattern rather than a magic number.
_READERS = (
    ("iso", lambda head, tail, size: _read_iso_bmff(head)),
    ("ogg", lambda head, tail, size: _read_ogg(head, tail)),
    ("wav", lambda head, tail, size: _read_wav(head)),
    ("mp3", lambda head, tail, size: _read_mp3(head, size)),
)


def read_media_info(path: str) -> MediaInfo:
    """Return what the container at ``path`` states about itself.

    Never raises: an unreadable or unrecognised file comes back as an
    empty :class:`MediaInfo` whose :attr:`~MediaInfo.known` is ``False``,
    which is the signal for the caller to try another source.
    """
    try:
        file = Path(path)
        size = file.stat().st_size
        with file.open("rb") as handle:
            head = handle.read(min(size, _MAX_SCAN_BYTES))
            if size > _MAX_SCAN_BYTES:
                handle.seek(max(size - 64 * 1024, 0))
                tail = handle.read(64 * 1024)
            else:
                tail = head
    except OSError as exc:
        log.debug("Cannot read media header for %s: %s", path, exc)
        return MediaInfo()

    for name, reader in _READERS:
        try:
            info = reader(head, tail, size)
        except Exception as exc:                        # noqa: BLE001
            log.debug("%s reader failed for %s: %s", name, path, exc)
            continue
        if info is not None and info.known:
            return info
    return MediaInfo()


def merge_media_info(primary: Dict[str, Any],
                     fallback: MediaInfo) -> Tuple[float, int, int]:
    """Fill the gaps of a probe result from the container's own numbers.

    ``primary`` is a ``{"duration", "width", "height"}`` mapping from
    whatever ran first (typically ffprobe). Each field it left at zero is
    taken from ``fallback`` instead, so the two sources add up rather
    than one shadowing the other.
    """
    duration = float(primary.get("duration") or 0.0) or fallback.duration
    width = int(primary.get("width") or 0) or fallback.width
    height = int(primary.get("height") or 0) or fallback.height
    return duration, width, height
