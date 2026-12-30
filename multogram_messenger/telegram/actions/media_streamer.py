"""
Lazy HTTP range proxy for Telegram media.

Pairs an HTML5 ``<video>`` element with a same-origin HTTP endpoint
that streams Telegram media on demand. Bytes leave Telegram only when
the browser actually issues a ``Range`` request, and only the chunks
that overlap the requested range — plus a single chunk of read-ahead
so the next sequential request isn't a hard miss.

Why this shape:

* **Cache space.** A 1 GB video the user closes after five seconds
  occupies ~5 MB on disk, not 1 GB.
* **FLOOD_WAIT discipline.** Telegram throttles per-account fetch
  bursts. We never read bytes the browser hasn't asked for, and we
  coalesce overlapping reads so two concurrent ``Range`` requests for
  the same chunk fire one ``upload.getFile`` instead of two.
* **Seek without backfill.** A jump to minute 30 of a long video does
  not fetch minutes 0..30 first — the HTTP handler reads from the
  exact requested offset by re-positioning Telegram's cursor.
* **Concurrency.** A single ``<video>`` may open up to six parallel
  ``Range`` fetches. Per-chunk locks coalesce them onto one Telegram
  request per chunk; the per-DC connection pool keeps the wire
  concurrency capped.

The companion piece in ``media_download`` still owns the disk-backed
cache (``MediaDownloadCache``) and the per-DC connection pool. This
module adds:

  - :class:`MediaStream` — one cache_key's lazy byte source.
  - :class:`MediaStreamRegistry` — process-wide registry keyed by
    cache_key.
  - :class:`MediaHttpServer` — embedded aiohttp server on a free
    local port; serves ``GET/HEAD /media/<cache_key>``.
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional, Set, Tuple

from aiohttp import web

from multogram_messenger.telegram.tgnet.tl.message_parser import FILELESS_MEDIA

from multogram_messenger.telegram.actions.media_download import (
    PEER_PHOTO_SIDE, _CHUNK_BYTES, _coerce_int64, _normalized_key,
    _predetermined_ext_mime, _download_chunk, build_location,
    get_dc_connection, get_download_cache, get_download_pool,
    select_peer_photo_variant, select_thumb,
)

log = logging.getLogger(__name__)


# ----------------------------------------------------------------------
# Tunables
# ----------------------------------------------------------------------

# Bytes a single ``GET`` may return at once. Browsers typically request
# the whole file with ``Range: bytes=0-`` and the server is allowed to
# close the response early; we cap the response body at this many
# bytes so the lazy fetcher doesn't end up streaming a 1 GB video to
# the browser in one shot. The browser will follow up with another
# ``Range`` for the next slab. Tuned so a 4 MB ceiling matches what
# Chrome's media element pulls in a single request on average.
_RESPONSE_SLAB_BYTES = 4 * 1024 * 1024

# When the browser asks for ``[start, end]`` we round ``end`` up to the
# next chunk boundary and prefetch this many additional chunks so the
# next sequential request doesn't stall on a fresh round-trip. Set to
# 0 to disable read-ahead (pure on-demand).
_READAHEAD_CHUNKS = 1

# Eagerly fetched payload ceiling — anything at or below this size is
# pulled inline by ``download_media`` instead of going through the
# HTTP path. Used for tiny preview thumbs where the frontend wants
# the bytes right inside the ``download_media`` response.
EAGER_FETCH_BYTES = 64 * 1024

# Loopback host the HTTP server binds to. Same-origin fetches from the
# web client always come from ``127.0.0.1``; binding to anything else
# would expose Telegram session bytes on the LAN.
_HTTP_BIND_HOST = "127.0.0.1"

# Range header parser. Accepts ``bytes=N-`` (open-ended), ``bytes=N-M``
# (closed), and ``bytes=-N`` (suffix range — last N bytes).
_RANGE_RE = re.compile(r"^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$")


# ----------------------------------------------------------------------
# Per-stream state
# ----------------------------------------------------------------------


class MediaStream:
    """One cache_key's lazy byte source.

    Owns the sparse on-disk file, the bitmap of present chunks, and a
    per-chunk lock map that coalesces concurrent fetches. Created by
    :meth:`MediaStreamRegistry.register` when ``download_media`` mints
    a URL; lives until the stream is abandoned (``cancel_download``)
    or the messenger shuts down.

    Concurrency model: every blocking MTProto operation runs in the
    default executor — the event loop never sees a sync ``send``.
    Per-chunk in-flight tracking is done with ``asyncio.Future``
    objects, so multiple HTTP handlers awaiting the same chunk wake
    up together when one of them lands the bytes.
    """

    def __init__(self, *,
                 cache_key: str,
                 media: Dict[str, Any],
                 thumb_size: str,
                 thumb_letter: str,
                 total_size: int,
                 file_path: Path,
                 ext: str,
                 mime: str,
                 file_dc_id: int,
                 home_conn: Any,
                 session_path: str,
                 home_conn_lock: Optional[threading.Lock]):
        self.cache_key = cache_key
        self.media = media
        self.thumb_size = thumb_size
        self.thumb_letter = thumb_letter
        self.total_size = int(total_size or 0)
        self.file_path = file_path
        self.ext = ext
        self.mime = mime
        self.file_dc_id = int(file_dc_id or 0)
        self.home_conn = home_conn
        self.session_path = session_path
        self.home_conn_lock = home_conn_lock

        self.created_at = time.time()
        self.last_accessed = self.created_at

        # Cached InputFileLocation bytes — built once and reused for
        # every chunk fetch. Avoids re-encoding the descriptor 1024
        # times for a 1 GB video.
        self._location_bytes: Optional[bytes] = None

        # Set of chunk indices currently on disk.
        self._chunks_present: Set[int] = set()
        # In-flight chunk fetches: chunk_idx -> Future. Multiple HTTP
        # handlers awaiting the same chunk all wait on the same
        # future so we never double-fetch.
        self._chunk_futures: Dict[int, "asyncio.Future[None]"] = {}
        # Asyncio lock guarding ``_chunk_futures`` and one-shot
        # initialisation steps (file allocation, DC migration).
        self._state_lock = asyncio.Lock()
        # Threading lock around file writes from the executor.
        self._file_lock = threading.Lock()

        # Lifecycle flags.
        self._abandoned = False
        # File pre-allocated to total_size? Done lazily on first fetch.
        self._file_ready = False
        # Cross-DC migration done? Lazy — skipped when home DC matches.
        self._migrated = False

    # -- introspection ----------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        """JSON-safe view of the stream's current state."""
        return {
            "cache_key": self.cache_key,
            "total_size": self.total_size,
            "bytes_ready": self.bytes_on_disk(),
            "abandoned": self._abandoned,
            "mime": self.mime,
            "ext": self.ext,
            "thumb_size": self.thumb_size,
            "media_type": (self.media.get("type") or "document"),
            "media_id": str(_coerce_int64(self.media.get("id"))),
            "dc_id": self.file_dc_id,
            "created_at": int(self.created_at * 1000),
            "last_accessed": int(self.last_accessed * 1000),
        }

    def bytes_on_disk(self) -> int:
        """Total bytes currently materialised on disk (sum of present
        chunks). Used for cache accounting + frontend progress.
        """
        if not self._chunks_present:
            return 0
        # Each present chunk contributes its full size except the last.
        if self.total_size <= 0:
            return len(self._chunks_present) * _CHUNK_BYTES
        last_idx = self.chunk_count() - 1
        size = 0
        for idx in self._chunks_present:
            if idx == last_idx:
                size += self._chunk_length(idx)
            else:
                size += _CHUNK_BYTES
        return size

    def chunk_count(self) -> int:
        if self.total_size <= 0:
            return 0
        return (self.total_size + _CHUNK_BYTES - 1) // _CHUNK_BYTES

    @property
    def is_abandoned(self) -> bool:
        return self._abandoned

    # -- lifecycle --------------------------------------------------

    def abandon(self) -> None:
        """Cancel every in-flight chunk fetch and refuse new ones.

        The on-disk file is intentionally left in place — LRU eviction
        is the single source of truth for cache space. Callers serving
        an active HTTP response will see :class:`asyncio.CancelledError`
        on their next ``ensure_chunk`` and close the response.
        """
        self._abandoned = True
        for fut in list(self._chunk_futures.values()):
            if not fut.done():
                fut.cancel()
        self._chunk_futures.clear()

    # -- byte access ------------------------------------------------

    def _location(self) -> bytes:
        if self._location_bytes is None:
            self._location_bytes = build_location(
                self.media, self.thumb_letter,
            )
        return self._location_bytes

    def _chunk_offset(self, idx: int) -> int:
        return idx * _CHUNK_BYTES

    def _chunk_length(self, idx: int) -> int:
        if self.total_size <= 0:
            return _CHUNK_BYTES
        offset = self._chunk_offset(idx)
        return min(_CHUNK_BYTES, max(0, self.total_size - offset))

    async def ensure_chunk(self, idx: int) -> None:
        """Pull chunk ``idx`` to disk if it isn't already there.

        Concurrent callers requesting the same chunk wait on a single
        future — only one ``upload.getFile`` is issued per chunk per
        process. Raises :class:`asyncio.CancelledError` when the
        stream has been abandoned.
        """
        if self._abandoned:
            raise asyncio.CancelledError()
        if idx in self._chunks_present:
            return
        if self.total_size > 0 and idx >= self.chunk_count():
            return  # past EOF — nothing to fetch

        async with self._state_lock:
            if idx in self._chunks_present:
                return
            if self._abandoned:
                raise asyncio.CancelledError()
            existing = self._chunk_futures.get(idx)
            if existing is not None:
                fut = existing
                spawn = False
            else:
                fut = asyncio.get_event_loop().create_future()
                self._chunk_futures[idx] = fut
                spawn = True

        if spawn:
            asyncio.ensure_future(self._drive_chunk(idx, fut))

        await fut

    async def _drive_chunk(self, idx: int,
                           fut: "asyncio.Future[None]") -> None:
        """Run the blocking chunk fetch in a worker thread and resolve
        the future on completion.

        The future is cleared from the in-flight map regardless of
        success so a retry by another caller triggers a fresh fetch
        instead of replaying the cached error.
        """
        loop = asyncio.get_event_loop()
        try:
            if self._abandoned:
                raise asyncio.CancelledError()

            # One-shot: pre-allocate the sparse file + run cross-DC
            # migration if the file lives outside the session's home DC.
            if not self._file_ready:
                await loop.run_in_executor(None, self._ensure_file_locked)
                self._file_ready = True
            if not self._migrated:
                await loop.run_in_executor(None, self._do_migration)
                self._migrated = True

            await loop.run_in_executor(None, self._sync_fetch_chunk, idx)

            if self._abandoned:
                raise asyncio.CancelledError()

            self._chunks_present.add(idx)
            self.last_accessed = time.time()

            # Refresh the cache index so LRU sees the access. We push
            # the bytes-on-disk total in so a partially fetched stream
            # competes with completed entries on equal footing.
            try:
                cache = get_download_cache()
                cache.update_lazy_progress(
                    self.cache_key,
                    bytes_on_disk=self.bytes_on_disk(),
                    finalized=self._is_fully_present(),
                )
            except Exception as e:
                log.debug("update_lazy_progress failed: %s", e)

            fut.set_result(None)
        except BaseException as exc:
            if not fut.done():
                fut.set_exception(exc)
        finally:
            # Drop ourselves from the in-flight map so a retry path
            # gets a fresh future.
            self._chunk_futures.pop(idx, None)

    def _ensure_file_locked(self) -> None:
        """Allocate the sparse cache file. Run from the executor.

        Truncating to ``total_size`` reserves the byte range without
        actually writing zeroes (the OS leaves the gaps as holes).
        That makes the file safe for random-offset writes from the
        chunk fetchers without races on the file size.
        """
        with self._file_lock:
            self.file_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                cur = self.file_path.stat().st_size
            except OSError:
                cur = -1
            if cur < 0:
                # File missing — create empty.
                with open(self.file_path, "wb") as fh:
                    if self.total_size > 0:
                        fh.truncate(self.total_size)
                return
            if self.total_size > 0 and cur != self.total_size:
                with open(self.file_path, "r+b") as fh:
                    fh.truncate(self.total_size)

    def _do_migration(self) -> None:
        """Prime the cross-DC auth_key cache for ``file_dc_id``. No-op
        when the file lives on the session's home DC.
        """
        try:
            get_dc_connection(
                self.home_conn, self.session_path, self.file_dc_id,
                home_conn_lock=self.home_conn_lock,
            )
        except Exception as exc:
            raise RuntimeError(
                f"Failed to migrate to DC {self.file_dc_id}: {exc}"
            ) from exc

    def _sync_fetch_chunk(self, idx: int) -> None:
        """Pull one chunk off the wire and write it to ``file_path``.

        Holds a connection from the per-DC pool for the duration of the
        request only — released back as soon as the bytes land. The
        per-DC pool is shared with other download pathways so a video
        stream stops naturally when six other requests are in flight.
        """
        offset = self._chunk_offset(idx)
        length = self._chunk_length(idx)
        # Always ask for the maximum allowed. Telegram returns short
        # only on EOF; we then use ``length`` to clip the trailing
        # zero-pad off the response.
        limit = _CHUNK_BYTES

        pool = get_download_pool(
            self.session_path, self.file_dc_id, self.home_conn,
        )
        conn = pool.acquire()
        healthy = True
        try:
            _stype, data = _download_chunk(
                conn, self._location(), offset, limit,
            )
            if length and len(data) > length:
                data = data[:length]
            if not data:
                return
            with self._file_lock:
                with open(self.file_path, "r+b") as fh:
                    fh.seek(offset)
                    fh.write(data)
        except Exception:
            healthy = False
            raise
        finally:
            pool.release(conn, healthy=healthy)

    def _is_fully_present(self) -> bool:
        if self.total_size <= 0:
            return False
        return len(self._chunks_present) >= self.chunk_count()

    def fetch_complete(self) -> bytes:
        """Download a file whose size is not known in advance in one
        ``upload.getFile`` and return its bytes. Blocking — run it from a
        worker thread, before the stream is registered.

        A profile photo comes with no size, and the Range proxy cannot
        serve a file of unknown length. Such files are small (a 640 px
        JPEG at most), so the first request already returns all of it;
        the stream then knows its size and serves the bytes from disk
        like any completed file. A reply that fills the whole request
        means the file is larger than assumed, and is refused rather than
        cut.
        """
        self._do_migration()
        self._migrated = True

        pool = get_download_pool(
            self.session_path, self.file_dc_id, self.home_conn,
        )
        conn = pool.acquire()
        healthy = True
        try:
            _stype, data = _download_chunk(
                conn, self._location(), 0, _CHUNK_BYTES,
            )
        except Exception:
            healthy = False
            raise
        finally:
            pool.release(conn, healthy=healthy)

        if not data:
            raise RuntimeError("upload.getFile returned no bytes")
        if len(data) >= _CHUNK_BYTES:
            raise RuntimeError(
                "File exceeds a single request; it needs a known size"
            )

        with self._file_lock:
            self.file_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.file_path, "wb") as fh:
                fh.write(data)
        self.total_size = len(data)
        self._chunks_present = {0}
        self._file_ready = True
        self.last_accessed = time.time()
        return data

    # -- bulk helpers ----------------------------------------------

    async def read_inline(self, max_bytes: int) -> bytes:
        """Eagerly fetch up to ``max_bytes`` and return them. Used by
        the ``download_media`` fast path for tiny preview thumbs.
        Raises ``ValueError`` if the descriptor's ``total_size`` is
        unknown (we never inline an open-ended stream).
        """
        if self.total_size <= 0:
            raise ValueError("inline fetch requires a known total_size")
        target = min(int(max_bytes), self.total_size)
        if target <= 0:
            return b""
        chunks_needed = (target + _CHUNK_BYTES - 1) // _CHUNK_BYTES
        for idx in range(chunks_needed):
            await self.ensure_chunk(idx)
        with self._file_lock:
            with open(self.file_path, "rb") as fh:
                fh.seek(0)
                return fh.read(target)


# ----------------------------------------------------------------------
# Registry
# ----------------------------------------------------------------------


class MediaStreamRegistry:
    """Process-wide registry of :class:`MediaStream` objects.

    Keyed by ``cache_key`` so concurrent ``download_media`` calls for
    the same media descriptor coalesce on a single stream. Each
    registry entry is created by :meth:`register` and removed only on
    explicit :meth:`abandon` — the on-disk cache is the source of
    truth for byte residency, and a future ``download_media`` call
    will re-create a fresh stream backed by whatever survived the LRU
    pass.
    """

    def __init__(self) -> None:
        self._streams: Dict[str, MediaStream] = {}
        self._lock = threading.Lock()

    def get(self, cache_key: str) -> Optional[MediaStream]:
        with self._lock:
            return self._streams.get(cache_key)

    def register(self, stream: MediaStream) -> MediaStream:
        """Insert (or replace) the stream for ``stream.cache_key``.

        If a non-abandoned stream already exists for the same key —
        e.g. the frontend re-issued ``download_media`` while a previous
        URL is still being served — the existing stream is returned
        unchanged so HTTP responses already in flight stay valid.
        Abandoned entries are replaced.
        """
        with self._lock:
            existing = self._streams.get(stream.cache_key)
            if existing is not None and not existing.is_abandoned:
                return existing
            self._streams[stream.cache_key] = stream
            return stream

    def abandon(self, cache_key: str) -> Optional[MediaStream]:
        """Mark the stream abandoned and remove it from the registry.

        The disk file survives — LRU is the single owner of cache
        space. Returns the removed stream so the caller can include
        its last-known status in the response.
        """
        with self._lock:
            stream = self._streams.pop(cache_key, None)
        if stream is not None:
            stream.abandon()
        return stream

    def abandon_session(self, session_path: str) -> int:
        """Abandon every stream tied to ``session_path``. Used when a
        session is destroyed so dangling streams don't keep poking at
        a closed MTProto connection.
        """
        norm = str(session_path)
        with self._lock:
            keys = [
                k for k, s in self._streams.items()
                if s.session_path == norm
            ]
            removed = [self._streams.pop(k) for k in keys]
        for stream in removed:
            stream.abandon()
        return len(removed)

    def abandon_all(self) -> int:
        with self._lock:
            removed = list(self._streams.values())
            self._streams.clear()
        for stream in removed:
            stream.abandon()
        return len(removed)


_registry_lock = threading.Lock()
_registry: Optional[MediaStreamRegistry] = None


def get_stream_registry() -> MediaStreamRegistry:
    """Return the process-wide stream registry, creating it on demand."""
    global _registry
    if _registry is None:
        with _registry_lock:
            if _registry is None:
                _registry = MediaStreamRegistry()
    return _registry


# ----------------------------------------------------------------------
# Descriptor → MediaStream
# ----------------------------------------------------------------------


def resolve_media_descriptor(media: Dict[str, Any], thumb_size: str
                             ) -> Tuple[str, str, int, int, int, str, str]:
    """Pick the concrete variant to stream for ``media`` + ``thumb_size``.

    Returns ``(cache_key, thumb_letter, expected_size, width, height,
    ext, mime)``. Centralises the thumb-letter / mime selection so
    every entry point that needs to translate a Telegram descriptor
    into a stable cache key produces the same answer.
    """
    if not media or not isinstance(media, dict):
        raise ValueError("media descriptor is required")

    media_type = (media.get("type") or "document").lower()
    if media_type in FILELESS_MEDIA:
        raise ValueError(
            f"Media of type {media_type!r} cannot be downloaded"
        )

    if media_type == "peer_photo":
        # A peer's profile photo: no size is known up front (the caller
        # fetches it whole, see ``MediaStream.fetch_complete``), and the
        # variant stands in for the thumb letter.
        if (not _coerce_int64(media.get("id"))
                or not _coerce_int64(media.get("peer_id"))):
            raise ValueError(
                "Profile photo descriptor is missing id/peer_id"
            )
        variant = select_peer_photo_variant(thumb_size)
        side = PEER_PHOTO_SIDE[variant]
        ext, mime = _predetermined_ext_mime(media, variant)
        return (_normalized_key(media, variant), variant, 0,
                side, side, ext, mime)

    file_id = _coerce_int64(media.get("id"))
    access_hash = _coerce_int64(media.get("access_hash"))
    if not file_id or not access_hash:
        raise ValueError(
            "Media descriptor is missing id/access_hash — "
            "the message likely needs to be re-fetched"
        )

    requested = (thumb_size or "full").strip().lower() or "full"
    thumb_letter = ""
    expected_size = 0
    chosen_w = chosen_h = 0

    if media_type == "photo":
        chosen = select_thumb(list(media.get("sizes") or []), requested)
        if chosen is None:
            raise ValueError("No downloadable size available for this photo")
        thumb_letter = chosen.get("type") or ""
        expected_size = int(chosen.get("size") or 0)
        chosen_w = int(chosen.get("w") or 0)
        chosen_h = int(chosen.get("h") or 0)
    elif requested in ("full", "original"):
        expected_size = int(media.get("size") or 0)
        chosen_w = int(media.get("width") or 0)
        chosen_h = int(media.get("height") or 0)
    else:
        chosen = select_thumb(list(media.get("thumbs") or []), requested)
        if chosen is None:
            expected_size = int(media.get("size") or 0)
            chosen_w = int(media.get("width") or 0)
            chosen_h = int(media.get("height") or 0)
        else:
            thumb_letter = chosen.get("type") or ""
            expected_size = int(chosen.get("size") or 0)
            chosen_w = int(chosen.get("w") or 0)
            chosen_h = int(chosen.get("h") or 0)

    cache_key = _normalized_key(media, thumb_letter or requested)
    ext, mime = _predetermined_ext_mime(media, thumb_letter)
    return (cache_key, thumb_letter, expected_size,
            chosen_w, chosen_h, ext, mime)


def build_media_url(http_server: "MediaHttpServer",
                    cache_key: str) -> str:
    """Compose the same-origin URL the browser hits for ``cache_key``."""
    base = http_server.base_url
    if not base:
        raise RuntimeError("HTTP server is not running")
    return f"{base}/media/{cache_key}"


# ----------------------------------------------------------------------
# HTTP server
# ----------------------------------------------------------------------


class MediaHttpServer:
    """Embedded aiohttp server serving ``GET/HEAD /media/<cache_key>``.

    A single instance per process; bound to ``127.0.0.1`` on a
    dynamically allocated free port. The ``base_url`` returned to the
    frontend is the only handle the browser ever sees — every fetched
    byte traverses this server.

    Started and stopped by the messenger service.
    """

    def __init__(self, host: str = _HTTP_BIND_HOST):
        self._host = host
        self._port: Optional[int] = None
        self._app: Optional[web.Application] = None
        self._runner: Optional[web.AppRunner] = None
        self._site: Optional[web.TCPSite] = None
        self._lock = asyncio.Lock()

    @property
    def host(self) -> str:
        return self._host

    @property
    def port(self) -> Optional[int]:
        return self._port

    @property
    def base_url(self) -> Optional[str]:
        if self._port is None:
            return None
        return f"http://{self._host}:{self._port}"

    @property
    def is_running(self) -> bool:
        return self._site is not None

    async def start(self, preferred_port: Optional[int] = None) -> int:
        """Bind the server and return the listening port.

        ``preferred_port`` is honoured when the OS still has it free —
        otherwise the kernel picks any free port. A dynamic port is
        the safer default: a fixed one may be taken.
        """
        async with self._lock:
            if self._site is not None:
                return self._port  # already running

            self._app = web.Application()
            # ``add_get`` registers both GET and HEAD by default —
            # HEAD reuses the GET handler to emit headers without a
            # body, which matches what we want for media probes.
            self._app.router.add_get(
                "/media/{cache_key}", self._handle_media)
            self._app.router.add_options(
                "/media/{cache_key}", self._handle_options)

            self._runner = web.AppRunner(
                self._app, access_log=None, handle_signals=False,
            )
            await self._runner.setup()

            port = int(preferred_port) if preferred_port else 0
            self._site = web.TCPSite(
                self._runner, self._host, port,
                reuse_address=True,
            )
            try:
                await self._site.start()
            except OSError:
                # Preferred port busy — fall back to any free port.
                self._site = web.TCPSite(
                    self._runner, self._host, 0,
                    reuse_address=True,
                )
                await self._site.start()

            sock = self._site._server.sockets[0]  # type: ignore[union-attr]
            self._port = sock.getsockname()[1]
            log.info(
                "Telegram media HTTP server LISTEN on %s:%d",
                self._host, self._port,
            )
            return self._port

    async def stop(self) -> None:
        async with self._lock:
            if self._runner is None:
                return
            try:
                if self._site is not None:
                    await self._site.stop()
                await self._runner.cleanup()
            except Exception as e:
                log.debug("Telegram media HTTP server stop error: %s", e)
            finally:
                self._site = None
                self._runner = None
                self._app = None
                port = self._port
                self._port = None
                if port is not None:
                    log.info(
                        "Telegram media HTTP server CLOSED on %s:%d",
                        self._host, port,
                    )

    # -- handlers ----------------------------------------------------

    @staticmethod
    def _cors_headers() -> Dict[str, str]:
        return {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "Range, Content-Type",
            "Access-Control-Expose-Headers":
                "Content-Length, Content-Range, Accept-Ranges",
        }

    async def _handle_options(self, request: web.Request) -> web.Response:
        return web.Response(status=204, headers=self._cors_headers())

    async def _handle_media(self, request: web.Request
                            ) -> web.StreamResponse:
        cache_key = request.match_info.get("cache_key", "").strip()
        registry = get_stream_registry()
        stream = registry.get(cache_key) if cache_key else None
        if stream is None or stream.is_abandoned:
            return web.Response(
                status=404, text="cache_key not found",
                headers=self._cors_headers(),
            )
        stream.last_accessed = time.time()

        if stream.total_size <= 0:
            # We don't support streaming for files of unknown size —
            # the frontend has to ask for ``download_media`` again
            # once metadata is fixed up upstream.
            return web.Response(
                status=409, text="total_size unknown for this descriptor",
                headers=self._cors_headers(),
            )

        rng = request.headers.get("Range")
        start, end = _parse_range(rng, stream.total_size)
        if start is None:
            return web.Response(
                status=416, text="Range Not Satisfiable",
                headers={
                    **self._cors_headers(),
                    "Content-Range": f"bytes */{stream.total_size}",
                },
            )

        # Cap the response at one slab — the browser will follow up
        # with the next Range. Keeps a single response from monopolising
        # the connection pool for a multi-GB video.
        slab_end = min(end, start + _RESPONSE_SLAB_BYTES - 1)

        # Clip to the file size so we never advertise more bytes than
        # we can deliver.
        slab_end = min(slab_end, stream.total_size - 1)
        if slab_end < start:
            return web.Response(
                status=416, text="Range Not Satisfiable",
                headers={
                    **self._cors_headers(),
                    "Content-Range": f"bytes */{stream.total_size}",
                },
            )

        content_length = slab_end - start + 1
        is_partial = bool(rng) or content_length < stream.total_size

        resp = web.StreamResponse(
            status=206 if is_partial else 200,
            headers={
                **self._cors_headers(),
                "Accept-Ranges": "bytes",
                "Content-Type": stream.mime or "application/octet-stream",
                "Cache-Control": "no-store",
                "Content-Length": str(content_length),
            },
        )
        if is_partial:
            resp.headers["Content-Range"] = (
                f"bytes {start}-{slab_end}/{stream.total_size}"
            )

        # HEAD: emit headers, no body.
        if request.method == "HEAD":
            await resp.prepare(request)
            return resp

        await resp.prepare(request)

        first_chunk = start // _CHUNK_BYTES
        last_chunk = slab_end // _CHUNK_BYTES

        # Fire read-ahead for the next chunk past the slab so the
        # subsequent Range request hits a warm cache. Best-effort —
        # failures are swallowed.
        readahead_target = last_chunk + _READAHEAD_CHUNKS
        readahead_target = min(
            readahead_target, max(0, stream.chunk_count() - 1)
        )

        cursor = start
        try:
            for idx in range(first_chunk, last_chunk + 1):
                if stream.is_abandoned:
                    raise asyncio.CancelledError()
                await stream.ensure_chunk(idx)
                if stream.is_abandoned:
                    raise asyncio.CancelledError()

                chunk_offset = idx * _CHUNK_BYTES
                chunk_end = chunk_offset + stream._chunk_length(idx) - 1
                read_start = max(cursor, chunk_offset)
                read_end = min(slab_end, chunk_end)
                read_len = read_end - read_start + 1
                if read_len <= 0:
                    continue

                # Bytes are in the file at the absolute offset.
                with stream._file_lock:
                    with open(stream.file_path, "rb") as fh:
                        fh.seek(read_start)
                        data = fh.read(read_len)
                if not data:
                    break
                await resp.write(data)
                cursor = read_start + len(data)

            # Kick off (but do not await) read-ahead for the next chunk.
            if (readahead_target > last_chunk
                    and not stream.is_abandoned):
                asyncio.ensure_future(
                    _readahead(stream, last_chunk + 1, readahead_target)
                )

            await resp.write_eof()
        except asyncio.CancelledError:
            # Browser closed early or stream was abandoned. Drop the
            # response — the client already saw the bytes we wrote.
            try:
                await resp.write_eof()
            except Exception:
                pass
            raise
        except Exception as e:
            log.warning(
                "Range read failed for %s [%d-%d]: %s",
                cache_key, start, slab_end, e,
            )
            try:
                await resp.write_eof()
            except Exception:
                pass
        return resp


async def _readahead(stream: MediaStream, first: int, last: int) -> None:
    """Best-effort prefetch of chunks ``[first, last]`` after the
    current Range response. Errors are logged at debug only — a
    failed read-ahead just means the next request takes one more
    round-trip.
    """
    for idx in range(first, last + 1):
        if stream.is_abandoned:
            return
        try:
            await stream.ensure_chunk(idx)
        except asyncio.CancelledError:
            return
        except Exception as e:
            log.debug(
                "read-ahead chunk %d for %s failed: %s",
                idx, stream.cache_key, e,
            )
            return


def _parse_range(header: Optional[str], total_size: int
                 ) -> Tuple[Optional[int], Optional[int]]:
    """Parse a single-range ``Range: bytes=...`` header.

    Returns ``(start, end)`` inclusive or ``(None, None)`` for a
    malformed / unsatisfiable range. Multi-range requests
    (``bytes=0-99,200-299``) are not supported — the browser only
    sends them for byte-serving APIs we don't pretend to be.

    When the header is missing, the whole file is served (start=0,
    end=total_size-1).
    """
    if not header:
        return 0, max(0, total_size - 1)

    m = _RANGE_RE.match(header)
    if not m:
        return None, None

    raw_start, raw_end = m.group(1), m.group(2)
    if raw_start == "" and raw_end == "":
        return None, None

    try:
        if raw_start == "":
            # Suffix range: ``bytes=-N`` → last N bytes.
            suffix = int(raw_end)
            if suffix <= 0 or total_size <= 0:
                return None, None
            start = max(0, total_size - suffix)
            end = total_size - 1
        else:
            start = int(raw_start)
            end = int(raw_end) if raw_end else total_size - 1
    except ValueError:
        return None, None

    if start < 0 or end < start:
        return None, None
    if total_size > 0 and start >= total_size:
        return None, None
    if total_size > 0:
        end = min(end, total_size - 1)
    return start, end


# ----------------------------------------------------------------------
# Singleton accessor for the HTTP server
# ----------------------------------------------------------------------

_http_server_lock = threading.Lock()
_http_server: Optional[MediaHttpServer] = None


def get_http_server() -> MediaHttpServer:
    """Return the process-wide HTTP server, creating it on demand.

    The server is *not* started here — the caller must invoke
    ``await server.start()`` to actually bind a port. Lifecycle is
    explicit so the service runs start/stop in the
    asyncio event loop where it belongs.
    """
    global _http_server
    if _http_server is None:
        with _http_server_lock:
            if _http_server is None:
                _http_server = MediaHttpServer()
    return _http_server


async def shutdown_http_server() -> None:
    """Stop the HTTP server and clear the singleton.

    Used when the service stops, so a subsequent re-initialization
    in tests starts from a clean state.
    """
    global _http_server
    server = _http_server
    if server is None:
        return
    try:
        await server.stop()
    finally:
        with _http_server_lock:
            _http_server = None
