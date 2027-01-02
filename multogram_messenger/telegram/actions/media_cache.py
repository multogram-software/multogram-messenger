"""
Media file cache with integrity verification.

Converts media files to Telegram-compatible formats and caches the results
to avoid repeated conversions. Cache is keyed by a hash of file metadata
(path, size, mtime) to detect modifications.

The cache directory is cleaned on start-up.
"""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
import struct
import subprocess
import threading
from pathlib import Path
from typing import Dict, Optional, Tuple

from multogram_messenger import paths

log = logging.getLogger(__name__)

# Telegram format constraints
PHOTO_MAX_SIDE = 2560

CACHE_DIR = paths.CACHE_DIR / "uploads"


def _file_fingerprint(path: str) -> str:
    """Generate a deterministic fingerprint from file metadata.

    Uses absolute path + size + mtime to detect any modifications.
    This prevents serving stale cached conversions when the source
    file is replaced or modified.
    """
    p = Path(path).resolve()
    stat = p.stat()
    raw = f"{p}|{stat.st_size}|{stat.st_mtime_ns}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:32]


def _ensure_cache_dir() -> Path:
    """Create cache directory if it doesn't exist."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    return CACHE_DIR


class MediaCache:
    """Thread-safe media file converter and cache manager."""

    def __init__(self):
        self._lock = threading.Lock()
        self._index: Dict[str, Path] = {}
        _ensure_cache_dir()
        self._load_index()

    def _load_index(self):
        """Rebuild in-memory index from cache directory contents."""
        if not CACHE_DIR.exists():
            return
        for f in CACHE_DIR.iterdir():
            if f.is_file() and not f.name.startswith("."):
                key = f.stem.split("_")[0] if "_" in f.stem else f.stem
                self._index[key] = f

    def clear(self):
        """Remove all cached files (called on start-up).

        Only this cache's own files -- the ones directly in ``CACHE_DIR``.
        Subfolders belong to other caches: ``downloads/`` is the download
        cache, which is meant to survive restarts.
        """
        with self._lock:
            _ensure_cache_dir()
            for entry in CACHE_DIR.iterdir():
                if entry.is_file():
                    try:
                        entry.unlink()
                    except OSError as e:
                        log.debug("Could not remove cached file %s: %s", entry, e)
            self._index.clear()
            log.info("Media cache cleared")

    def get_photo(self, source_path: str) -> Tuple[Path, int, int]:
        """Get a Telegram-compatible photo (JPEG, max 2560px side).

        Returns (cached_path, width, height).
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"Photo not found: {source}")

        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_photo"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                w, h = _get_image_dimensions(str(cached))
                return cached, w, h

        # Convert outside lock (I/O heavy)
        result = _convert_photo(source, cache_key)

        with self._lock:
            self._index[cache_key] = result
        w, h = _get_image_dimensions(str(result))
        return result, w, h

    def get_video(self, source_path: str) -> Tuple[Path, float, int, int]:
        """Get a Telegram-compatible video (MP4 H.264).

        Returns (cached_path, duration, width, height).
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"Video not found: {source}")

        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_video"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                dur, w, h = _get_video_info(str(cached))
                return cached, dur, w, h

        result = _convert_video(source, cache_key)

        with self._lock:
            self._index[cache_key] = result
        dur, w, h = _get_video_info(str(result))
        return result, dur, w, h

    def get_audio(self, source_path: str) -> Tuple[Path, int]:
        """Resolve a music / audio file for upload as a regular audio
        track (NOT a voice message — see :meth:`get_voice` for that).

        ``.mp3`` / ``.m4a`` / ``.aac`` / ``.flac`` sources are handed
        back untouched — every modern Telegram client plays them
        natively. ``.ogg`` / ``.opus`` are transcoded to MP3 because
        the Telegram server otherwise auto-classifies short OGG
        documents as **voice messages**, which can't ship inside a
        ``messages.sendMultiMedia`` album (the server rejects the
        request with ``MEDIA_EMPTY``). Transcoding gives us a
        plain audio document the server treats as a music track.
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"Audio file not found: {source}")

        # Native music formats — pass through, only need duration.
        if source.suffix.lower() in (".mp3", ".m4a", ".aac",
                                     ".flac", ".wav"):
            return source, _get_audio_duration(str(source))

        # OGG / Opus / etc. — transcode to MP3 so the server's
        # voice-message auto-classifier never fires.
        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_audio"
        dest = CACHE_DIR / f"{cache_key}.mp3"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                return cached, _get_audio_duration(str(cached))

        result = _convert_audio_to_mp3(source, cache_key)
        with self._lock:
            self._index[cache_key] = result
        return result, _get_audio_duration(str(result))

    def get_voice(self, source_path: str,
                  waveform: Optional[bytes] = None) -> Tuple[Path, int, bytes]:
        """Get a Telegram-compatible voice message (OGG Opus) plus
        its waveform bytes (5-bit-per-sample packed little-endian,
        100 samples — same encoding the official clients emit).

        Returns ``(cached_path, duration_seconds, waveform_bytes)``.
        The waveform is computed once and cached side-by-side with
        the OGG, so re-sends of the same source pay the ffmpeg
        cost only on the first conversion. Sources that ffmpeg
        can't decode (or systems without ffmpeg on PATH) return an
        empty ``waveform_bytes`` — the voice still sends, just
        with the legacy flat-bar UI.

        ``waveform`` comes with a voice message the messenger recorded
        itself: that file is already what Telegram wants, so it is sent
        as it is — no second lossy encoding and no need for ffmpeg.
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"Voice file not found: {source}")

        if waveform and _is_voice_recording(source):
            from multogram_messenger.telegram.actions.media_metadata import (
                read_media_info,
            )
            seconds = read_media_info(str(source)).duration
            return source, max(1, round(seconds)), waveform

        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_voice"
        wav_path = CACHE_DIR / f"{cache_key}.waveform"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                dur = _get_audio_duration(str(cached))
                waveform = b""
                if wav_path.exists():
                    try:
                        waveform = wav_path.read_bytes()
                    except Exception:
                        waveform = b""
                return cached, dur, waveform

        result = _convert_voice(source, cache_key)
        # Compute the waveform from the *converted* Opus output so
        # the bars line up exactly with what the recipient actually
        # plays back (not the original mp3 — Opus's voip mode does
        # noise suppression and would otherwise produce mismatched
        # bars vs. amplitude).
        waveform = _compute_waveform(result)
        if waveform:
            try:
                wav_path.write_bytes(waveform)
            except Exception:
                # Cache write is best-effort — the in-memory return
                # value is still valid.
                pass

        with self._lock:
            self._index[cache_key] = result
        dur = _get_audio_duration(str(result))
        return result, dur, waveform

    def get_gif(self, source_path: str) -> Tuple[Path, float, int, int]:
        """Resolve an animated GIF for Telegram upload.

        Telegram doesn't accept ``.gif`` payloads as such — every
        official client transcodes them to silent MP4 / H.264 and
        tags the document with ``documentAttributeAnimated``. We
        mirror that pipeline here so the recipient sees an
        autoplaying GIF bubble rather than a "download file"
        attachment.

        Returns ``(cached_path, duration, width, height)``.
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"GIF not found: {source}")

        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_gif"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                dur, w, h = _get_video_info(str(cached))
                return cached, dur, w, h

        result = _convert_gif(source, cache_key)

        with self._lock:
            self._index[cache_key] = result
        dur, w, h = _get_video_info(str(result))
        return result, dur, w, h

    def get_video_note(self, source_path: str, recorded: bool = False
                       ) -> Tuple[Path, float, int, int]:
        """Get a Telegram-compatible video message (square MP4).

        Returns (cached_path, duration, width, height).

        ``recorded`` marks a message the messenger recorded itself: that
        file is already what Telegram wants, so it is sent as it is. Its
        frame may be taller than it is wide -- it holds the pictures of two
        cameras then (see :mod:`tgnet.tl.video_message`).
        """
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"Video note not found: {source}")

        if recorded and _is_video_recording(source):
            from multogram_messenger.telegram.actions.media_metadata import (
                read_media_info,
            )
            return (source, *read_media_info(str(source)).as_tuple())

        fp = _file_fingerprint(str(source))
        cache_key = f"{fp}_videonote"

        with self._lock:
            cached = self._index.get(cache_key)
            if cached and cached.exists():
                dur, w, _ = _get_video_info(str(cached))
                return cached, dur, w, w

        result = _convert_video_note(source, cache_key)

        with self._lock:
            self._index[cache_key] = result
        dur, w, _ = _get_video_info(str(result))
        return result, dur, w, w

    def get_file(self, source_path: str) -> Path:
        """Get a file as-is (no conversion, just validate existence)."""
        source = paths.sendable(source_path)
        if not source.exists():
            raise FileNotFoundError(f"File not found: {source}")
        return source


# ===================================================================
# Conversion helpers (use ffmpeg/ffprobe if available, fallback to PIL)
# ===================================================================

def _ffmpeg_available() -> bool:
    try:
        subprocess.run(["ffmpeg", "-version"], capture_output=True,
                       timeout=5, creationflags=_creation_flags())
        return True
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return False


def _creation_flags() -> int:
    """Return CREATE_NO_WINDOW flag on Windows to hide console."""
    if os.name == "nt":
        return 0x08000000
    return 0


def _ffprobe_json(path: str) -> dict:
    """Run ffprobe and return parsed JSON output."""
    import json
    try:
        result = subprocess.run(
            ["ffprobe", "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", path],
            capture_output=True, text=True, timeout=30,
            creationflags=_creation_flags(),
        )
        return json.loads(result.stdout) if result.stdout else {}
    except (FileNotFoundError, subprocess.TimeoutExpired, ValueError):
        return {}


def _get_image_dimensions(path: str) -> Tuple[int, int]:
    """Get image width and height."""
    try:
        from PIL import Image
        with Image.open(path) as img:
            return img.size
    except ImportError:
        # Fallback: try reading JPEG header
        return _jpeg_dimensions(path)


def _jpeg_dimensions(path: str) -> Tuple[int, int]:
    """Read JPEG dimensions from file header."""
    try:
        with open(path, "rb") as f:
            f.read(2)  # SOI
            while True:
                marker = f.read(2)
                if len(marker) < 2:
                    break
                if marker[0] != 0xFF:
                    break
                if marker[1] in (0xC0, 0xC1, 0xC2):
                    f.read(3)  # length + precision
                    h = struct.unpack(">H", f.read(2))[0]
                    w = struct.unpack(">H", f.read(2))[0]
                    return w, h
                length = struct.unpack(">H", f.read(2))[0]
                f.read(length - 2)
    except Exception:
        pass
    return 0, 0


def _get_video_info(path: str) -> Tuple[float, int, int]:
    """Get video duration, width, height.

    ffprobe answers when ffmpeg is installed; the container itself
    answers when it is not. Whatever the first source leaves at zero is
    taken from the second, because a video uploaded declaring 0x0 loses
    the attributes that depend on those numbers — a round message stops
    being round — and a missing external binary is not an
    error anyone would otherwise see.
    """
    info = _ffprobe_json(path)
    duration = 0.0
    width = height = 0
    if "format" in info:
        duration = float(info["format"].get("duration", 0))
    for stream in info.get("streams", []):
        if stream.get("codec_type") == "video":
            width = int(stream.get("width", 0))
            height = int(stream.get("height", 0))
            if not duration:
                duration = float(stream.get("duration", 0))
            break

    if duration and width and height:
        return duration, width, height

    from multogram_messenger.telegram.actions.media_metadata import (
        merge_media_info, read_media_info,
    )
    return merge_media_info(
        {"duration": duration, "width": width, "height": height},
        read_media_info(path),
    )


def _get_audio_duration(path: str) -> int:
    """Get audio duration in seconds, from ffprobe or the container."""
    info = _ffprobe_json(path)
    if "format" in info:
        duration = float(info["format"].get("duration", 0))
        if duration:
            return int(duration)

    from multogram_messenger.telegram.actions.media_metadata import (
        read_media_info,
    )
    return int(read_media_info(path).duration)


def _convert_photo(source: Path, cache_key: str) -> Path:
    """Convert image to JPEG with Telegram-compatible dimensions.

    Fast-path: when the source is already a baseline JPEG within the
    side-length cap, we return the source untouched — no PIL decode,
    no re-encode, no copy. Re-encoding a 2 MB JPEG with
    ``optimize=True`` takes 500 ms+ and produces a near-identical
    file; skipping it is the single biggest cold-cache speedup for
    album sends, since the conversion ran inside the per-item
    upload thread and gated the whole album on the slowest decode.
    """
    if source.suffix.lower() in (".jpg", ".jpeg"):
        w, h = _jpeg_dimensions(str(source))
        if 0 < w <= PHOTO_MAX_SIDE and 0 < h <= PHOTO_MAX_SIDE:
            # Source already meets Telegram's photo constraints —
            # nothing to do, hand it back unmodified so callers stream
            # bytes straight off disk into the upload pipeline.
            return source

    dest = CACHE_DIR / f"{cache_key}.jpg"

    try:
        from PIL import Image
        with Image.open(source) as img:
            if img.mode in ("RGBA", "P", "LA"):
                img = img.convert("RGB")
            elif img.mode != "RGB":
                img = img.convert("RGB")

            # Resize if any side exceeds limit
            w, h = img.size
            if w > PHOTO_MAX_SIDE or h > PHOTO_MAX_SIDE:
                ratio = min(PHOTO_MAX_SIDE / w, PHOTO_MAX_SIDE / h)
                new_w = int(w * ratio)
                new_h = int(h * ratio)
                img = img.resize((new_w, new_h), Image.LANCZOS)

            # ``optimize=True`` adds a second Huffman-table pass that
            # easily costs >500 ms on 2 MB+ photos for ~3 % size gain
            # — never worth it on the hot upload path. The Telegram
            # server further recompresses the image anyway.
            img.save(str(dest), "JPEG", quality=87, optimize=False)
            return dest
    except ImportError:
        pass

    # Fallback: ffmpeg
    if _ffmpeg_available():
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-vf", f"scale='min({PHOTO_MAX_SIDE},iw)':min'({PHOTO_MAX_SIDE},ih)'"
                    ":force_original_aspect_ratio=decrease",
             "-q:v", "3", str(dest)],
            capture_output=True, timeout=60,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Last resort: copy as-is
    shutil.copy2(source, dest)
    return dest


def _convert_video(source: Path, cache_key: str) -> Path:
    """Convert video to MP4 H.264 for Telegram."""
    dest = CACHE_DIR / f"{cache_key}.mp4"

    # If already MP4 with H.264, just copy
    if source.suffix.lower() == ".mp4":
        info = _ffprobe_json(str(source))
        for stream in info.get("streams", []):
            if (stream.get("codec_type") == "video"
                    and stream.get("codec_name") == "h264"):
                shutil.copy2(source, dest)
                return dest

    if _ffmpeg_available():
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-c:v", "libx264", "-preset", "fast", "-crf", "23",
             "-c:a", "aac", "-b:a", "128k",
             "-movflags", "+faststart",
             "-max_muxing_queue_size", "1024",
             str(dest)],
            capture_output=True, timeout=300,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Fallback: copy as-is
    shutil.copy2(source, dest)
    return dest


def _convert_audio_to_mp3(source: Path, cache_key: str) -> Path:
    """Transcode any audio source to MP3 for the *music* upload path.

    Why MP3 instead of keeping OGG: the Telegram server inspects
    uploaded documents and auto-sets the ``voice`` flag on short
    Opus / OGG audio, which makes ``messages.sendMultiMedia``
    reject the document with ``MEDIA_EMPTY`` (voice messages can't
    ship inside an album). Re-encoding to MP3 hands the server a
    document with an unambiguous music profile so it stays in the
    audio track lane.

    Metadata (title / performer ID3 tags) is preserved so the
    recipient client picks them up if the caller didn't pass an
    explicit override.
    """
    dest = CACHE_DIR / f"{cache_key}.mp3"

    if _ffmpeg_available():
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-vn",
             "-c:a", "libmp3lame", "-b:a", "192k",
             "-id3v2_version", "3",
             "-map_metadata", "0",
             str(dest)],
            capture_output=True, timeout=180,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Fallback: copy as-is (server will likely auto-classify as
    # voice but at least the document uploads).
    shutil.copy2(source, dest)
    return dest


def _is_voice_recording(path: Path) -> bool:
    """Whether the file is one mono Opus stream in an Ogg container."""
    with open(path, "rb") as file:
        head = file.read(64)
    at = head.find(b"OpusHead")
    return head[:4] == b"OggS" and 0 < at < 55 and head[at + 9] == 1


def _convert_voice(source: Path, cache_key: str) -> Path:
    """Convert audio to OGG Opus for Telegram voice messages.

    The output uses libopus at a low bitrate with the ``voip``
    application profile — the exact tuning the official mobile
    clients use when recording a voice note. Crucially we always
    re-encode (even from an existing ``.ogg`` source) so the file
    ends up with a *single* Opus stream Telegram's server will
    accept as a voice message; some sources are Vorbis-in-OGG or
    multi-stream Opus, both of which the server rejects as
    ``DOCUMENT_INVALID`` when sent with the ``voice=true`` audio
    attribute.
    """
    dest = CACHE_DIR / f"{cache_key}.ogg"

    if _ffmpeg_available():
        # ``-vn`` strips any embedded cover art (album art on an mp3
        # otherwise sneaks into the Opus stream and the recipient
        # client refuses to render the waveform). ``-ac 1`` forces
        # mono — voice messages are always single-channel.
        # ``-ar 48000`` matches Telegram's Opus sample rate so the
        # decoder never re-samples on playback.
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-vn",
             "-c:a", "libopus", "-b:a", "32k",
             "-ac", "1", "-ar", "48000",
             "-vbr", "on", "-compression_level", "10",
             "-application", "voip",
             "-map_metadata", "-1",
             str(dest)],
            capture_output=True, timeout=120,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Fallback: copy
    shutil.copy2(source, dest)
    return dest


def _compute_waveform(audio_path: Path,
                      n_samples: int = 100) -> bytes:
    """Compute a Telegram-compatible 5-bit-per-sample waveform.

    Telegram clients render the wave bars next to a voice message
    by reading the ``waveform:flags.2?bytes`` field of
    ``documentAttributeAudio``. Without it the bubble shows a flat
    bar — exactly what the user is reporting on converted mp3
    voices. The encoding is 5 bits per sample, packed little-endian
    into ``ceil(n_samples * 5 / 8)`` bytes. We use 100 samples to
    match the resolution the official clients emit.

    Returns an empty ``bytes`` when ffmpeg isn't available or the
    decode failed — the caller treats the waveform as optional so
    the voice still sends, just without bars (the legacy
    behaviour).
    """
    if not _ffmpeg_available():
        return b""
    try:
        result = subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(audio_path),
             "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
            capture_output=True, timeout=60,
            creationflags=_creation_flags(),
        )
        pcm = result.stdout
        if not pcm or len(pcm) < 2:
            return b""

        n_total = len(pcm) // 2
        bucket = max(1, n_total // n_samples)

        peaks: list[int] = []
        for i in range(n_samples):
            start = i * bucket * 2
            end = min(len(pcm), start + bucket * 2)
            if start >= end:
                peaks.append(0)
                continue
            chunk = pcm[start:end]
            n_in = len(chunk) // 2
            if n_in == 0:
                peaks.append(0)
                continue
            samples = struct.unpack(f"<{n_in}h",
                                    chunk[:n_in * 2])
            peaks.append(max(abs(s) for s in samples))

        max_peak = max(peaks) or 1
        # ``v / max_peak * 31`` followed by an int() truncation is
        # the same mapping every Telegram client uses to decode
        # the field, so the round-trip is lossless modulo the 5-bit
        # quantisation.
        normalized = [
            min(31, int(p * 31 / max_peak)) for p in peaks
        ]

        bit_buffer = 0
        bit_count = 0
        out = bytearray()
        for v in normalized:
            bit_buffer |= (v & 0x1F) << bit_count
            bit_count += 5
            while bit_count >= 8:
                out.append(bit_buffer & 0xFF)
                bit_buffer >>= 8
                bit_count -= 8
        if bit_count > 0:
            out.append(bit_buffer & 0xFF)
        return bytes(out)
    except Exception as exc:
        log.warning("Voice waveform computation failed: %s", exc)
        return b""


def _convert_gif(source: Path, cache_key: str) -> Path:
    """Transcode a GIF to silent MP4 / H.264, matching the official
    clients' GIF pipeline.

    Telegram's autoplaying GIF UI is internally an MP4 with the
    ``documentAttributeAnimated`` marker; sending the original
    ``.gif`` bytes makes the recipient see a static "open file"
    document. ffmpeg's ``-pix_fmt yuv420p`` keeps the result
    compatible with H.264 baseline / Telegram's iOS decoder, and
    the ``scale=...:floor(...)`` filter rounds the height down to
    an even number (H.264 requires even dimensions).
    """
    dest = CACHE_DIR / f"{cache_key}.mp4"

    if _ffmpeg_available():
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,"
                    "format=yuv420p",
             "-c:v", "libx264", "-preset", "fast", "-crf", "23",
             "-movflags", "+faststart",
             "-an",                            # silent
             str(dest)],
            capture_output=True, timeout=120,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Fallback: copy as-is (recipient will see it as a regular file).
    shutil.copy2(source, dest)
    return dest


def _is_video_recording(path: Path) -> bool:
    """Whether the file is an MP4 with H.264 in it and its index in front,
    so it plays while it loads."""
    with open(path, "rb") as file:
        head = file.read(4096)
    # The list of brands at the very start may say "avc1" as well.
    index = head.find(b"moov")
    return (head[4:8] == b"ftyp" and index > 0
            and head.find(b"avc1", index) > 0)


def _convert_video_note(source: Path, cache_key: str) -> Path:
    """Convert video to round video note (square, 384px, MP4 H.264)."""
    dest = CACHE_DIR / f"{cache_key}.mp4"

    if _ffmpeg_available():
        # Crop to square and scale to 384px
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(source),
             "-vf", "crop=min(iw\\,ih):min(iw\\,ih),scale=384:384",
             "-c:v", "libx264", "-preset", "fast", "-crf", "23",
             "-c:a", "aac", "-b:a", "64k",
             "-movflags", "+faststart",
             "-t", "60",  # Max 60 seconds
             str(dest)],
            capture_output=True, timeout=300,
            creationflags=_creation_flags(),
        )
        if dest.exists():
            return dest

    # Fallback: copy as-is
    shutil.copy2(source, dest)
    return dest


# Singleton instance
_cache_instance: Optional[MediaCache] = None
_cache_lock = threading.Lock()


def get_media_cache() -> MediaCache:
    """Get or create the global MediaCache singleton."""
    global _cache_instance
    if _cache_instance is None:
        with _cache_lock:
            if _cache_instance is None:
                _cache_instance = MediaCache()
    return _cache_instance
