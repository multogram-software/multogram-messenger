"""
Media download primitives + disk-backed LRU cache.

Backs the web client's media surface — thumbnails for virtualized
message lists and on-demand video / audio / document streaming —
without ever spilling files into the user's library folder. The cache
is internal staging only; ``clear_cache`` wipes it without touching
anything the user owns.

The module owns three layers:

1.  **Wire helpers.** ``_download_chunk`` issues a single
    ``upload.getFile`` and returns the raw bytes; ``build_location``
    serializes a media descriptor into the right
    ``InputFileLocation``; ``select_thumb`` picks the best variant
    for a given size request.
2.  **Per-DC connection pool** (:class:`DcConnectionPool`). Mirrors
    the Android client's ``Connection.ConnectionTypeDownload`` pool
    so chunk fetches reuse warm MTProto sessions and we stay below
    Telegram's per-account ``FLOOD_WAIT_X`` rate limit. Cross-DC
    auth_keys are cached in ``_DC_CONNECTION_REGISTRY`` and reused
    across worker connections within a DC.
3.  **Disk-backed LRU cache** (:class:`MediaDownloadCache`). Tracks
    materialised files keyed by a stable ``(media_id, dc_id,
    thumb_size)`` hash; oldest-accessed entries are evicted when the
    budget is crossed. The index is persisted to JSON on every
    mutation so a restart preserves cache hits.

The byte fetcher itself lives in :mod:`media_streamer` — that module
holds the lazy range proxy that drives ``upload.getFile`` only when
the browser actually issues a ``Range`` request.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from multogram_messenger import paths

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.upload import GetFile
from multogram_messenger.telegram.tgnet.tl.primitives import TLReader
from multogram_messenger.telegram.tgnet.tl.types import (
    InputDocumentFileLocation, InputPeerPhotoFileLocation,
    InputPhotoFileLocation,
)

log = logging.getLogger(__name__)

# ----------------------------------------------------------------------
# upload.getFile constraints (mirror Telegram's wire-protocol rules).
# ----------------------------------------------------------------------

# upload.getFile 'limit' must divide 1 MB and be a multiple of 1 KB.
# 1 MB is the largest allowed slice per call.
_CHUNK_BYTES = 1024 * 1024


_BOX_SIZE = {
    "s": 100, "m": 320, "x": 800, "y": 1280, "w": 2560,
    "a": 160, "b": 320, "c": 640, "d": 1280,
    "i": 160, "j": 320, "f": 1280, "n": 640, "u": 100,
    "v": 1280, "z": 100,
}


# ----------------------------------------------------------------------
# Cache on disk
# ----------------------------------------------------------------------

CACHE_ROOT = paths.CACHE_DIR / "downloads"
INDEX_FILE = CACHE_ROOT / "index.json"

# Public-facing cache budget in bytes — overridden by
# ``MediaDownloadCache.set_max_bytes`` from the module config at start.
DEFAULT_MAX_BYTES = 512 * 1024 * 1024  # 512 MB


def _ensure_cache_dir() -> None:
    CACHE_ROOT.mkdir(parents=True, exist_ok=True)


def _coerce_int64(value: Any) -> int:
    """Parse an int64 that may arrive as int, str (decimal or 0x-hex),
    or float-by-mistake. Frontend speaks JSON over WebSocket and JS
    can't represent values past ``Number.MAX_SAFE_INTEGER`` exactly,
    so the module emits ids/access_hashes as decimal strings — this
    helper normalises whatever the caller actually sent.
    """
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        # A float-encoded int64 is already corrupted (lost the last
        # ~3 decimal digits), but we let the caller see the corrupted
        # value rather than silently substitute 0 — the resulting
        # download will simply 400 with INPUT_CONSTRUCTOR_INVALID
        # which is the right signal that the wire transport rounded
        # the value off.
        return int(value)
    s = str(value).strip()
    if not s:
        return 0
    try:
        if s.lower().startswith("0x"):
            return int(s, 16)
        return int(s)
    except (TypeError, ValueError):
        return 0


def _normalized_key(media: Dict[str, Any], thumb_size: str) -> str:
    """Stable cache key for a media descriptor + size variant.

    The descriptor's mutable fields (``file_reference``, ``access_hash``)
    are deliberately excluded — both rotate frequently for the same
    underlying file, which would otherwise pollute the cache with
    duplicate downloads of identical bytes.
    """
    media_type = str(media.get("type") or "document")
    file_id = _coerce_int64(media.get("id"))
    dc_id = _coerce_int64(media.get("dc_id"))
    raw = f"{media_type}|{dc_id}|{file_id}|{thumb_size or 'full'}".encode("utf-8")
    return hashlib.sha1(raw).hexdigest()[:32]


class MediaDownloadCache:
    """Thread-safe disk-backed cache for downloaded Telegram media.

    The store is meant to be used as a process-wide singleton via
    :func:`get_download_cache`. It reads the index from disk on first
    use, prunes stale entries (file deleted out of band, or larger
    than the current budget), and persists every mutation back so a
    restart doesn't trigger a re-download of every visible message.
    """

    def __init__(self, max_bytes: int = DEFAULT_MAX_BYTES):
        self._lock = threading.RLock()
        self._key_locks: Dict[str, threading.Lock] = {}
        self._key_locks_lock = threading.Lock()
        self._index: Dict[str, Dict[str, Any]] = {}
        self._max_bytes = int(max_bytes)
        _ensure_cache_dir()
        self._load_index()
        self._reconcile()

    # -- configuration -------------------------------------------------

    def set_max_bytes(self, max_bytes: int) -> None:
        """Update the cache budget and evict if the current size exceeds it."""
        with self._lock:
            self._max_bytes = max(0, int(max_bytes))
            self._evict_locked(self._max_bytes)
            self._save_index_locked()

    @property
    def max_bytes(self) -> int:
        return self._max_bytes

    # -- index persistence --------------------------------------------

    def _load_index(self) -> None:
        if not INDEX_FILE.exists():
            return
        try:
            with open(INDEX_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
        except Exception as e:
            log.warning("Failed to load download cache index: %s", e)
            return
        if isinstance(data, dict):
            self._index = {str(k): v for k, v in data.items()
                           if isinstance(v, dict)}

    def _save_index_locked(self) -> None:
        try:
            tmp = INDEX_FILE.with_suffix(".json.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._index, f, separators=(",", ":"))
            os.replace(tmp, INDEX_FILE)
        except Exception as e:
            log.warning("Failed to persist download cache index: %s", e)

    def _reconcile(self) -> None:
        """Drop index entries whose backing file is gone, then evict
        down to the byte budget.

        Two kinds of entries are dropped:

        * Mid-flight downloads (``complete: false`` and not lazy) —
          leftovers from a previous run; the worker is gone so
          the bytes are useless.
        * Lazy stream partials (``lazy: true``) — their per-chunk
          bitmap lives in memory only, so we cannot trust the sparse
          file across restarts. The next ``download_media`` will
          allocate a fresh stream.
        """
        with self._lock:
            stale: List[str] = []
            for key, entry in self._index.items():
                if (not entry.get("complete", True)
                        or entry.get("lazy", False)):
                    stale.append(key)
                    continue
                path = entry.get("path")
                if not path or not Path(path).exists():
                    stale.append(key)
                    continue
                try:
                    actual_size = Path(path).stat().st_size
                except OSError:
                    stale.append(key)
                    continue
                if int(entry.get("size") or 0) != actual_size:
                    entry["size"] = actual_size
            for key in stale:
                entry = self._index.pop(key, None)
                if entry:
                    p = entry.get("path")
                    if p:
                        try:
                            Path(p).unlink()
                        except OSError:
                            pass
            self._evict_locked(self._max_bytes)
            self._save_index_locked()

    # -- per-key locks for download coalescing -------------------------

    def get_key_lock(self, key: str) -> threading.Lock:
        with self._key_locks_lock:
            lock = self._key_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._key_locks[key] = lock
            return lock

    # -- read paths ----------------------------------------------------

    def lookup(self, key: str,
               *, include_partial: bool = False) -> Optional[Dict[str, Any]]:
        """Return the cache entry for ``key``, refreshing its access
        timestamp.

        Returns ``None`` when the key is missing, the backing file has
        vanished, or the entry is a lazily-streamed partial. Callers
        that want partial-coverage entries pass
        ``include_partial=True``; that path is used by the streaming
        proxy when re-creating a :class:`MediaStream` over an existing
        sparse file.
        """
        with self._lock:
            entry = self._index.get(key)
            if not entry:
                return None
            path = entry.get("path")
            if not path or not Path(path).exists():
                self._index.pop(key, None)
                self._save_index_locked()
                return None
            is_partial = (
                not entry.get("complete", True)
                or bool(entry.get("lazy", False))
            )
            if is_partial and not include_partial:
                return None
            entry["accessed_at"] = int(time.time() * 1000)
            self._save_index_locked()
            return dict(entry)

    def read_bytes(self, key: str) -> Optional[bytes]:
        entry = self.lookup(key)
        if entry is None:
            return None
        try:
            with open(entry["path"], "rb") as f:
                return f.read()
        except OSError as e:
            log.warning("Failed to read cached file %s: %s", entry.get("path"), e)
            return None

    # -- write path ---------------------------------------------------

    def register_lazy(self, key: str, file_path: Path,
                      metadata: Dict[str, Any]) -> Dict[str, Any]:
        """Create / replace an index entry for a lazily-streamed file.

        Mirrors :meth:`register_partial` but flags the entry as a
        sparse stream (``lazy: true``). The on-disk file is opened
        with ``total_size`` reserved up front; only the chunks the
        browser actually requests are written. ``size`` is updated in
        place via :meth:`update_lazy_progress` so the LRU pass sees
        accurate accounting against the byte budget — abandoned
        streams compete for eviction on equal terms with completed
        entries.
        """
        with self._lock:
            existing = self._index.pop(key, None)
            if existing:
                old_path = existing.get("path")
                if (old_path and old_path != str(file_path)
                        and Path(old_path).exists()):
                    try:
                        Path(old_path).unlink()
                    except OSError:
                        pass
            now_ms = int(time.time() * 1000)
            entry: Dict[str, Any] = dict(metadata)
            entry["path"] = str(file_path)
            entry["size"] = 0
            entry["complete"] = False
            entry["lazy"] = True
            entry["created_at"] = now_ms
            entry["accessed_at"] = now_ms
            self._index[key] = entry
            self._save_index_locked()
            return dict(entry)

    def update_lazy_progress(self, key: str, *,
                             bytes_on_disk: int,
                             finalized: bool = False
                             ) -> Optional[Dict[str, Any]]:
        """Refresh ``size`` + ``accessed_at`` for an in-progress lazy
        stream so the LRU pass sees accurate disk usage.

        ``finalized=True`` flips the entry to a regular cached file
        (``complete: true, lazy: false``) — used when every chunk has
        landed on disk and the file is identical to a synchronous
        download's output. Reconcile keeps such entries across
        restarts; mid-flight lazy entries are dropped on startup
        because their per-chunk bitmap lives in memory only.
        """
        with self._lock:
            entry = self._index.get(key)
            if entry is None:
                return None
            entry["size"] = max(0, int(bytes_on_disk))
            entry["accessed_at"] = int(time.time() * 1000)
            if finalized:
                entry["complete"] = True
                entry["lazy"] = False
            self._evict_locked(self._max_bytes)
            self._save_index_locked()
            return dict(entry)

    def register_partial(self, key: str, file_path: Path,
                         metadata: Dict[str, Any]) -> Dict[str, Any]:
        """Create / replace an index entry for an in-progress download.

        Used by callers that materialise the whole file before
        finalising (e.g. eager small-thumb fetches). ``complete`` is
        set to ``false`` so a crashed run drops the partial bytes on
        the next ``_reconcile``; :meth:`finalize` flips the entry to
        ``true`` once the bytes are fully written.
        """
        with self._lock:
            existing = self._index.pop(key, None)
            if existing:
                old_path = existing.get("path")
                if (old_path and old_path != str(file_path)
                        and Path(old_path).exists()):
                    try:
                        Path(old_path).unlink()
                    except OSError:
                        pass
            now_ms = int(time.time() * 1000)
            entry: Dict[str, Any] = dict(metadata)
            entry["path"] = str(file_path)
            entry["size"] = 0
            entry["complete"] = False
            entry["created_at"] = now_ms
            entry["accessed_at"] = now_ms
            self._index[key] = entry
            self._save_index_locked()
            return dict(entry)

    def finalize(self, key: str, *,
                 extra_metadata: Optional[Dict[str, Any]] = None
                 ) -> Optional[Dict[str, Any]]:
        """Flip a partial entry to ``complete: true`` and refresh size.

        ``extra_metadata`` (e.g. updated ``mime``/``ext`` after the
        first chunk's ``storage.FileType`` arrived) is merged in.
        Returns the finalised entry, or ``None`` when the key has been
        evicted between download start and end.
        """
        with self._lock:
            entry = self._index.get(key)
            if not entry:
                return None
            if extra_metadata:
                entry.update(extra_metadata)
            try:
                size = Path(entry["path"]).stat().st_size
            except OSError:
                size = int(entry.get("size") or 0)
            entry["size"] = size
            entry["complete"] = True
            entry["accessed_at"] = int(time.time() * 1000)
            self._evict_locked(self._max_bytes)
            self._save_index_locked()
            return dict(entry)

    def store(self, key: str, source_path: Path, metadata: Dict[str, Any]
              ) -> Dict[str, Any]:
        """Move ``source_path`` into the cache under ``key``.

        ``metadata`` is merged into the persisted entry — typical fields
        are ``mime``, ``ext``, ``size``, ``width``, ``height``,
        ``duration``, ``thumb_size``, ``original_id``, ``dc_id``.

        The existing entry (if any) is replaced and its old file is
        removed. Used by callers that download into a temp location
        first; the streaming download path uses
        :meth:`register_partial` + :meth:`finalize` instead.
        """
        ext = str(metadata.get("ext") or "bin").lstrip(".")
        dest = CACHE_ROOT / f"{key}.{ext}"

        with self._lock:
            # Remove any prior file so the move below is atomic on Windows.
            existing = self._index.pop(key, None)
            if existing:
                old_path = existing.get("path")
                if old_path and Path(old_path).exists():
                    try:
                        Path(old_path).unlink()
                    except OSError:
                        pass
            try:
                if dest.exists():
                    dest.unlink()
                shutil.move(str(source_path), str(dest))
            except Exception as e:
                log.error("Failed to move %s into cache: %s",
                          source_path, e)
                raise

            try:
                size = dest.stat().st_size
            except OSError:
                size = int(metadata.get("size") or 0)

            now_ms = int(time.time() * 1000)
            entry: Dict[str, Any] = dict(metadata)
            entry["path"] = str(dest)
            entry["size"] = size
            entry["complete"] = True
            entry["created_at"] = now_ms
            entry["accessed_at"] = now_ms
            self._index[key] = entry
            self._evict_locked(self._max_bytes)
            self._save_index_locked()
            return dict(entry)

    # -- maintenance --------------------------------------------------

    def info(self) -> Dict[str, Any]:
        """JSON-safe snapshot of cache totals + each entry's metadata.

        Lazy stream entries are reported as ``lazy: true`` and
        contribute their on-disk byte total (not their advertised
        full size) to ``size_bytes``.
        """
        with self._lock:
            entries = []
            total = 0
            partial_count = 0
            lazy_count = 0
            for key, entry in self._index.items():
                size = int(entry.get("size") or 0)
                complete = bool(entry.get("complete", True))
                lazy = bool(entry.get("lazy", False))
                if self._is_evictable(entry):
                    total += size
                if not complete and not lazy:
                    partial_count += 1
                if lazy:
                    lazy_count += 1
                entries.append({
                    "key": key,
                    "size": size,
                    "complete": complete,
                    "lazy": lazy,
                    "ext": entry.get("ext"),
                    "mime": entry.get("mime"),
                    "thumb_size": entry.get("thumb_size"),
                    "media_type": entry.get("media_type"),
                    "media_id": entry.get("media_id"),
                    "dc_id": entry.get("dc_id"),
                    "created_at": entry.get("created_at"),
                    "accessed_at": entry.get("accessed_at"),
                })
            return {
                "directory": str(CACHE_ROOT),
                "max_bytes": self._max_bytes,
                "size_bytes": total,
                "free_bytes": max(0, self._max_bytes - total),
                "count": len(entries),
                "partial_count": partial_count,
                "lazy_count": lazy_count,
                "entries": entries,
            }

    def clear(self) -> Dict[str, Any]:
        """Remove every cached file and reset the index."""
        with self._lock:
            count = len(self._index)
            total = sum(int(e.get("size") or 0)
                        for e in self._index.values())
            self._index.clear()
            try:
                if CACHE_ROOT.exists():
                    shutil.rmtree(CACHE_ROOT, ignore_errors=True)
            finally:
                _ensure_cache_dir()
            self._save_index_locked()
        return {"removed_count": count, "freed_bytes": total}

    def remove(self, key: str) -> bool:
        with self._lock:
            entry = self._index.pop(key, None)
            if not entry:
                return False
            path = entry.get("path")
            if path:
                try:
                    Path(path).unlink()
                except OSError:
                    pass
            self._save_index_locked()
            return True

    @staticmethod
    def _is_evictable(entry: Dict[str, Any]) -> bool:
        """An entry is evictable when its bytes are persistable: a
        completed cached file, or a lazy stream whose on-disk size we
        can account for accurately. Mid-flight non-lazy partials
        (the eager-fetch path's intermediate state) are skipped so
        the worker doesn't write into a deleted inode.
        """
        if entry.get("complete", True):
            return True
        return bool(entry.get("lazy", False))

    def _evict_locked(self, target_bytes: int) -> None:
        """Drop oldest-accessed entries until the total size fits the
        budget. Caller must hold ``self._lock``.

        Lazy stream entries are evicted alongside completed files —
        they own the file on disk, so removing the index entry plus
        unlinking is enough; the in-memory :class:`MediaStream` will
        see the file disappear on its next chunk write and surface
        the failure to the active HTTP response.
        """
        if target_bytes <= 0:
            # Special case: budget=0 means "keep nothing on disk".
            for key in list(self._index.keys()):
                entry = self._index.get(key)
                if not entry or not self._is_evictable(entry):
                    continue
                self._index.pop(key, None)
                path = entry.get("path")
                if path:
                    try:
                        Path(path).unlink()
                    except OSError:
                        pass
            return

        total = sum(int(e.get("size") or 0)
                    for e in self._index.values()
                    if self._is_evictable(e))
        if total <= target_bytes:
            return

        # Oldest-accessed evicted first.
        ordered = sorted(
            ((k, e) for k, e in self._index.items()
             if self._is_evictable(e)),
            key=lambda kv: int(kv[1].get("accessed_at") or 0),
        )
        for key, entry in ordered:
            if total <= target_bytes:
                break
            size = int(entry.get("size") or 0)
            path = entry.get("path")
            if path:
                try:
                    Path(path).unlink()
                except OSError:
                    pass
            self._index.pop(key, None)
            total -= size


# Module-level singleton.
_cache_instance: Optional[MediaDownloadCache] = None
_cache_singleton_lock = threading.Lock()


def get_download_cache(max_bytes: Optional[int] = None
                       ) -> MediaDownloadCache:
    """Return the process-wide download cache, creating it on demand."""
    global _cache_instance
    if _cache_instance is None:
        with _cache_singleton_lock:
            if _cache_instance is None:
                _cache_instance = MediaDownloadCache(
                    max_bytes if max_bytes is not None else DEFAULT_MAX_BYTES
                )
    if max_bytes is not None and _cache_instance.max_bytes != max_bytes:
        _cache_instance.set_max_bytes(max_bytes)
    return _cache_instance


# ----------------------------------------------------------------------
# Cross-DC connection cache
# ----------------------------------------------------------------------
#
# Telegram stores files on multiple datacenters. A session authorised
# against DC ``A`` cannot fetch a file located on DC ``B`` without
# first migrating its credentials via
# ``auth.exportAuthorization`` → ``auth.importAuthorization``. The
# migration is stateful and slow (one extra round-trip on the home
# DC, a fresh DH handshake against the target DC, then a token
# redemption on it), so the resulting connections are cached per
# ``(session_path, target_dc)`` and reused across chunk fetches.
# Workers downloading parallel chunks each open their own migrated
# connection so they do not share a single MTProto session — the
# upload path has the same constraint.
# ----------------------------------------------------------------------

_DC_CONNECTION_REGISTRY: Dict[Tuple[str, int], AuthConnection] = {}
_DC_REGISTRY_LOCK = threading.Lock()
_DC_KEY_LOCKS: Dict[Tuple[str, int], threading.Lock] = {}
_DC_KEY_LOCKS_LOCK = threading.Lock()


def _dc_key_lock(key: Tuple[str, int]) -> threading.Lock:
    with _DC_KEY_LOCKS_LOCK:
        lock = _DC_KEY_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _DC_KEY_LOCKS[key] = lock
        return lock


def _connection_alive(conn: AuthConnection) -> bool:
    try:
        return bool(getattr(conn, "is_connected", False))
    except Exception:
        return False


def get_dc_connection(home_conn: AuthConnection,
                      session_path: str,
                      target_dc: int,
                      *,
                      home_conn_lock: Optional[threading.Lock] = None,
                      ) -> AuthConnection:
    """Return a connection authorised against ``target_dc``.

    Returns ``home_conn`` itself when the file lives on the same DC
    as the session. Otherwise opens (or reuses) a migrated connection
    that holds its own DC-specific auth_key and routes through
    whatever proxy the home connection was opened with.

    The lookup is keyed by the session file path because a single
    process may hold several sessions, each with its own home DC.

    ``home_conn_lock`` — when provided — is acquired only around the
    one-shot ``auth.exportAuthorization`` round-trip on ``home_conn``.
    Cache hits never touch the home connection, so they don't block
    on the lock. This lets the module run many parallel
    ``download_media`` calls without serializing them all on the
    session-wide MTProto lock.
    """
    home_dc = home_conn.dc.id
    target = int(target_dc or 0)
    if not target or target == home_dc:
        return home_conn

    key = (str(session_path), target)
    with _DC_REGISTRY_LOCK:
        cached = _DC_CONNECTION_REGISTRY.get(key)
    if cached is not None and _connection_alive(cached):
        return cached

    # Per-key lock so concurrent downloads coalesce on a single
    # migration handshake.
    with _dc_key_lock(key):
        with _DC_REGISTRY_LOCK:
            cached = _DC_CONNECTION_REGISTRY.get(key)
        if cached is not None and _connection_alive(cached):
            return cached

        log.info("Migrating session %s authorisation to DC %d",
                 Path(session_path).name if session_path else "<unknown>",
                 target)
        # ``open_migrated_connection`` calls ``home_conn.send`` for the
        # exportAuthorization step — that's the single point where the
        # home connection's MTProto session is touched and where a
        # session-wide lock matters.
        if home_conn_lock is not None:
            with home_conn_lock:
                new_conn = home_conn.open_migrated_connection(target)
        else:
            new_conn = home_conn.open_migrated_connection(target)

        with _DC_REGISTRY_LOCK:
            stale = _DC_CONNECTION_REGISTRY.get(key)
            if stale is not None and stale is not new_conn:
                try:
                    stale.close()
                except Exception:
                    pass
            _DC_CONNECTION_REGISTRY[key] = new_conn
        return new_conn


def _open_worker_for_dc(session_path: str, target_dc: int,
                        home_conn: AuthConnection
                        ) -> AuthConnection:
    """Open a fresh worker connection bound to ``target_dc``.

    Workers must not share an MTProto session — Telegram serialises
    requests on the same session at the wire level and that would
    defeat parallel chunked downloads. So:

      - On the home DC the session's own authorization serves; the worker
        opens from the live connection (``open_parallel``) so it keeps the
        session's device profile and proxy -- reaching the authorization
        from a second address gets it revoked (AUTH_KEY_DUPLICATED).
      - On a remote DC we **reuse** the auth_key obtained by the
        cached migrated connection. Repeating
        ``exportAuthorization`` + a DH handshake +
        ``importAuthorization`` for every worker would
        (a) serialise every worker on the home connection and
        (b) burn one cross-DC round-trip per worker — which is
        exactly what defeated the parallel-download path before.
        Reusing the auth_key means each worker only opens its own
        TCP socket and inherits the already-authorised credentials.
    """
    if not target_dc or int(target_dc) == home_conn.dc.id:
        return home_conn.open_parallel()

    target = int(target_dc)
    key = (str(session_path), target)
    with _DC_REGISTRY_LOCK:
        cached = _DC_CONNECTION_REGISTRY.get(key)

    if cached is not None and getattr(cached, "_auth_key", None):
        return AuthConnection.from_auth_key(
            dc_id=target,
            auth_key=cached._auth_key,
            auth_key_id=cached._auth_key_id,
            server_salt=getattr(cached, "_server_salt", 0),
            time_diff=getattr(cached, "_time_diff", 0),
            profile=home_conn.profile,
            proxy=home_conn._proxy,
            framing=home_conn.framing,
        )

    # Fallback: cache was wiped between primary migration and worker
    # spawn (very rare). Run a fresh migration synchronously — the
    # caller is already inside the per-key lock above.
    return home_conn.open_migrated_connection(target)


def reset_dc_connections(session_path: Optional[str] = None) -> int:
    """Close and forget cached cross-DC connections.

    Pass ``session_path`` to wipe entries belonging to a single
    session (typically when the session is being destroyed). Without
    an argument every cached connection is closed — used by the
    module's cleanup path on shutdown.
    """
    closed = 0
    with _DC_REGISTRY_LOCK:
        keys = [
            k for k in _DC_CONNECTION_REGISTRY
            if session_path is None or k[0] == str(session_path)
        ]
        for k in keys:
            conn = _DC_CONNECTION_REGISTRY.pop(k, None)
            if conn is None:
                continue
            try:
                conn.close()
            except Exception:
                pass
            closed += 1
    if session_path is not None:
        # Clear the per-session per-key locks so the keys can be
        # reused cleanly on a future session resume.
        with _DC_KEY_LOCKS_LOCK:
            for k in [k for k in _DC_KEY_LOCKS if k[0] == str(session_path)]:
                _DC_KEY_LOCKS.pop(k, None)
    # Pools depend on the cross-DC auth_keys we just dropped, so wipe
    # them in the same call.
    closed += reset_download_pools(session_path)
    return closed


# ----------------------------------------------------------------------
# Per-DC download connection pool
# ----------------------------------------------------------------------
#
# The Android Telegram client maintains a fixed-size pool of
# *long-lived* "DOWNLOAD" connections per datacenter (typically four)
# and reuses them across every ``upload.getFile`` request. Opening a
# new TCP + MTProto session for every chunk burst is exactly what
# triggers Telegram's per-account ``FLOOD_WAIT_X`` rate-limit when a
# user is scrolling fast: the server sees N initConnection wrappers
# in a short window and pumps the brakes.
#
# This pool mirrors that behaviour. Each ``(session_path, target_dc)``
# pair gets its own pool, capped by a semaphore. Acquiring blocks
# when every connection is busy — which is the right back-pressure
# signal for the worker queue. Released connections are kept warm
# in the pool so the *next* request reuses them with no handshake
# and no initConnection re-wrap.
# ----------------------------------------------------------------------

# Default: 4 download connections per (session, dc). Matches the
# Android client's ``Connection.ConnectionTypeDownload`` slot count.
_POOL_SIZE = 4

# How long ``acquire`` waits for a free connection before raising.
# Generous so the frontend's quick-scroll bursts queue gracefully
# instead of throwing partway through a virtualized list refresh.
_POOL_ACQUIRE_TIMEOUT = 60.0

# Cap on the FLOOD_WAIT auto-retry — anything longer than this is
# surfaced to the caller so the frontend can show a real banner.
_FLOOD_WAIT_AUTO_RETRY_MAX = 10
_FLOOD_WAIT_RE = re.compile(r"FLOOD_WAIT_(\d+)")


class DcConnectionPool:
    """Reusable, semaphore-bounded pool of MTProto connections.

    A single pool serves one ``(session_path, target_dc)`` pair. The
    semaphore caps concurrent in-flight requests at :data:`_POOL_SIZE`;
    inside the cap, connections are reused — released connections
    return to ``_available`` and the next acquire picks them up
    without a fresh handshake.

    Connections that fail mid-request are released with
    ``healthy=False`` so they're closed rather than handed to the
    next caller.
    """

    def __init__(self, session_path: str, target_dc: int,
                 home_conn: AuthConnection,
                 max_size: int = _POOL_SIZE):
        self.session_path = str(session_path) if session_path else ""
        self.target_dc = int(target_dc) if target_dc else 0
        self._home_conn = home_conn
        self.max_size = int(max_size)
        self._semaphore = threading.BoundedSemaphore(self.max_size)
        self._lock = threading.Lock()
        self._available: List[AuthConnection] = []
        self._all: Set[AuthConnection] = set()
        self._closed = False

    def acquire(self,
                timeout: float = _POOL_ACQUIRE_TIMEOUT) -> AuthConnection:
        """Block until a connection is free; return it ready to send.

        Raises :class:`TimeoutError` if no slot frees up within
        ``timeout`` and :class:`RuntimeError` if the pool has been
        closed (e.g., by ``reset_download_pools``).
        """
        if self._closed:
            raise RuntimeError(f"download pool dc={self.target_dc} closed")
        if not self._semaphore.acquire(timeout=timeout):
            raise TimeoutError(
                f"download pool dc={self.target_dc} exhausted "
                f"after {timeout}s"
            )
        try:
            with self._lock:
                if self._closed:
                    raise RuntimeError(
                        f"download pool dc={self.target_dc} closed"
                    )
                while self._available:
                    candidate = self._available.pop()
                    if self._is_usable(candidate):
                        return candidate
                    # Stale — drop it and let the spawn path below
                    # build a fresh connection in its place.
                    self._all.discard(candidate)
                    try:
                        candidate.close()
                    except Exception:
                        pass

            # No usable connection in the pool — open a fresh one.
            # Done outside the lock because the spawn touches
            # network / disk and we don't want to serialise other
            # acquires behind it.
            conn = self._spawn()
            with self._lock:
                if self._closed:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    raise RuntimeError(
                        f"download pool dc={self.target_dc} closed"
                    )
                self._all.add(conn)
            return conn
        except Exception:
            self._semaphore.release()
            raise

    def release(self, conn: Optional[AuthConnection], *,
                healthy: bool = True) -> None:
        """Return a connection to the pool.

        ``healthy=False`` closes and discards the connection — used
        when a request raised on the wire and the connection's
        MTProto session is suspect.
        """
        if conn is None:
            self._semaphore.release()
            return
        try:
            with self._lock:
                if self._closed or not healthy or not self._is_usable(conn):
                    self._all.discard(conn)
                    try:
                        conn.close()
                    except Exception:
                        pass
                else:
                    self._available.append(conn)
        finally:
            self._semaphore.release()

    def close(self) -> int:
        """Close every connection in the pool; future acquires raise.

        Returns the number of connections actually closed (handy for
        cleanup logging).
        """
        with self._lock:
            if self._closed:
                return 0
            self._closed = True
            conns = list(self._all)
            self._all.clear()
            self._available.clear()
        closed = 0
        for c in conns:
            try:
                c.close()
                closed += 1
            except Exception:
                pass
        return closed

    def _spawn(self) -> AuthConnection:
        """Open a fresh connection bound to the target DC.

        Relies on :func:`_open_worker_for_dc` — for the home DC this
        loads credentials from the session file; for foreign DCs it
        reuses the cached migrated auth_key (which must be primed by
        :func:`get_dc_connection` before the pool is ever used).
        """
        return _open_worker_for_dc(
            self.session_path, self.target_dc, self._home_conn,
        )

    @staticmethod
    def _is_usable(conn: AuthConnection) -> bool:
        try:
            return bool(getattr(conn, "is_connected", False))
        except Exception:
            return False


_DOWNLOAD_POOLS: Dict[Tuple[str, int], DcConnectionPool] = {}
_DOWNLOAD_POOLS_LOCK = threading.Lock()


def get_download_pool(session_path: str, target_dc: int,
                      home_conn: AuthConnection
                      ) -> DcConnectionPool:
    """Look up — or lazily create — the pool for ``(session, dc)``.

    Pools are kept process-wide, so a long-lived web client warms
    the pool once and then reuses the connections for the remainder
    of the session. Closing the pool is the responsibility of
    :func:`reset_download_pools`, called when the session is
    destroyed or the module shuts down.
    """
    key = (str(session_path), int(target_dc) if target_dc else 0)
    with _DOWNLOAD_POOLS_LOCK:
        pool = _DOWNLOAD_POOLS.get(key)
        if pool is None:
            pool = DcConnectionPool(session_path, target_dc, home_conn)
            _DOWNLOAD_POOLS[key] = pool
        return pool


def reset_download_pools(session_path: Optional[str] = None) -> int:
    """Close and forget download pools.

    Mirrors :func:`reset_dc_connections`: pass ``session_path`` to
    wipe pools for one session, omit it to wipe everything.
    """
    closed = 0
    with _DOWNLOAD_POOLS_LOCK:
        keys = [
            k for k in _DOWNLOAD_POOLS
            if session_path is None or k[0] == str(session_path)
        ]
        pools = [_DOWNLOAD_POOLS.pop(k) for k in keys]
    for pool in pools:
        try:
            closed += pool.close()
        except Exception:
            pass
    return closed


# ----------------------------------------------------------------------
# Thumb selection
# ----------------------------------------------------------------------

# Frontend-friendly aliases for the ``thumb_size`` request parameter.
# Each maps to a *target box size* — the actual telegram thumb letter
# is picked dynamically from the sizes vector based on availability.
_SIZE_ALIASES = {
    "preview": 100,    # smallest blurred placeholder
    "small":   320,
    "medium":  640,
    "large":   1280,
    "huge":    2560,
    "original": -1,    # no scaling — use the largest entry available
    "full":     -1,    # equivalent to ``original``
}


# The two variants Telegram serves of a peer's profile photo
# (``inputPeerPhotoFileLocation.big``), with their side in pixels. The
# small one is what every chat list shows; the big one backs a profile
# card or a full-screen view.
PEER_PHOTO_SMALL = "small"
PEER_PHOTO_BIG = "big"
PEER_PHOTO_SIDE = {PEER_PHOTO_SMALL: 160, PEER_PHOTO_BIG: 640}

# ``thumb_size`` requests that ask for the big variant; anything else
# gets the small one.
_PEER_PHOTO_BIG_REQUESTS = frozenset({
    PEER_PHOTO_BIG, "medium", "large", "huge", "original", "full",
})


def select_peer_photo_variant(request: str) -> str:
    """Map a ``thumb_size`` request onto a profile photo variant."""
    wanted = (request or "").strip().lower()
    return PEER_PHOTO_BIG if wanted in _PEER_PHOTO_BIG_REQUESTS else PEER_PHOTO_SMALL


def select_thumb(sizes: List[Dict[str, Any]], request: str
                 ) -> Optional[Dict[str, Any]]:
    """Pick the best thumb entry from a sizes/thumbs vector.

    ``request`` may be a Telegram size letter (``"s"``, ``"x"``, ...),
    a frontend alias (``"small"``, ``"medium"``, ``"large"``,
    ``"original"``, ``"full"``, ``"preview"``), or empty / ``"full"``
    to mean "the largest concrete entry".

    Inline-bytes entries (``stripped`` / ``path``) are never returned
    here — the caller surfaces those via ``inline_thumb_hex`` instead.
    """
    if not sizes:
        return None

    # Filter to entries that are downloadable (have a real ``type`` letter).
    downloadable = [
        s for s in sizes
        if s.get("kind") in ("photo", "progressive", "cached")
        and s.get("type")
    ]
    if not downloadable:
        return None

    # Direct letter match wins.
    if request and len(request) == 1:
        for s in downloadable:
            if s.get("type") == request:
                return s

    target = _SIZE_ALIASES.get(request, _SIZE_ALIASES["full"])

    # ``original`` / ``full`` — pick the entry with the largest pixel area.
    if target < 0:
        return max(downloadable,
                   key=lambda s: (int(s.get("w") or 0)
                                  * int(s.get("h") or 0)))

    # Otherwise pick the smallest entry whose box meets/exceeds the
    # target. If none qualify, fall back to the largest available.
    sorted_by_box = sorted(
        downloadable,
        key=lambda s: _BOX_SIZE.get(s.get("type"), max(
            int(s.get("w") or 0), int(s.get("h") or 0)
        )),
    )
    for s in sorted_by_box:
        box = _BOX_SIZE.get(s.get("type"), max(
            int(s.get("w") or 0), int(s.get("h") or 0)
        ))
        if box >= target:
            return s
    return sorted_by_box[-1]


def build_location(media: Dict[str, Any], thumb_letter: str) -> bytes:
    """Build serialized ``InputFileLocation`` bytes for ``upload.getFile``.

    For photos a thumb letter is mandatory; passing ``""`` defaults to
    the largest size's letter when the caller supplied one inside the
    ``media`` dict (i.e. ``thumb`` requested but the caller already
    chose the size). For documents the empty string means "the original
    file"; any non-empty value targets the thumbnail.

    ``id`` and ``access_hash`` accept int *or* string — see
    :func:`_coerce_int64`. The string path is the recommended one
    when the descriptor was round-tripped through the JS frontend,
    where ``Number.MAX_SAFE_INTEGER`` would otherwise mangle int64s.

    A ``peer_photo`` descriptor (a peer's ``avatar``) is addressed by the
    peer and the photo id instead; ``thumb_letter`` is then the variant,
    :data:`PEER_PHOTO_SMALL` or :data:`PEER_PHOTO_BIG`.
    """
    media_type = media.get("type") or "document"
    if media_type == "peer_photo":
        return _build_peer_photo_location(media, thumb_letter)

    file_id = _coerce_int64(media.get("id"))
    access_hash = _coerce_int64(media.get("access_hash"))

    if not file_id or not access_hash:
        raise ValueError(
            "Media descriptor is missing id/access_hash — re-fetch the "
            "message via parse_messages (the descriptor is normally "
            "round-tripped as decimal strings to preserve int64 precision)"
        )

    file_ref_hex = media.get("file_reference") or ""
    if isinstance(file_ref_hex, (bytes, bytearray)):
        file_ref = bytes(file_ref_hex)
    else:
        try:
            file_ref = bytes.fromhex(str(file_ref_hex))
        except ValueError:
            file_ref = b""

    if media_type == "photo":
        # Photos always go through InputPhotoFileLocation; the empty
        # thumb letter is a backend bug here — refuse to silently
        # download zero bytes.
        if not thumb_letter:
            raise ValueError(
                "Photo download requires a non-empty thumb size letter"
            )
        loc = InputPhotoFileLocation(
            photo_id=file_id, access_hash=access_hash,
            file_reference=file_ref, thumb_size=thumb_letter,
        )
        return loc.serialize()

    # Documents (incl. videos / audio / voice / video notes / files).
    loc = InputDocumentFileLocation(
        document_id=file_id, access_hash=access_hash,
        file_reference=file_ref, thumb_size=thumb_letter or "",
    )
    return loc.serialize()


def _build_peer_photo_location(media: Dict[str, Any], variant: str) -> bytes:
    """Serialize ``inputPeerPhotoFileLocation`` for an ``avatar``
    descriptor (see :func:`actions._peer_lookup.build_avatar`)."""
    from multogram_messenger.telegram.actions.peer import ResolvedPeer

    photo_id = _coerce_int64(media.get("id"))
    peer_id = _coerce_int64(media.get("peer_id"))
    peer_type = str(media.get("peer_type") or "")
    if not photo_id or not peer_id or peer_type not in ("user", "chat", "channel"):
        raise ValueError(
            "Profile photo descriptor needs id, peer_type and peer_id — "
            "take the ``avatar`` block as the backend returned it"
        )
    peer = ResolvedPeer(peer_type=peer_type, id=peer_id,
                        access_hash=_coerce_int64(media.get("access_hash")))
    loc = InputPeerPhotoFileLocation(
        peer_bytes=peer.to_input_peer(), photo_id=photo_id,
        big=variant == PEER_PHOTO_BIG,
    )
    return loc.serialize()


# ----------------------------------------------------------------------
# Wire-level chunk download
# ----------------------------------------------------------------------

def _parse_upload_file(raw: bytes) -> Tuple[int, bytes]:
    """Parse ``upload.file#096a18d5`` into ``(storage_type, bytes)``.

    Wire shape: ``upload.file#096a18d5 type:storage.FileType mtime:int
    bytes:bytes``. ``storage.FileType`` is a TL constructor id of one
    of the singleton ``storage.*`` types, which is what gets surfaced
    as the ``storage_type`` here.

    Raises ``RuntimeError`` for ``upload.fileCdnRedirect`` since the
    CDN branch is intentionally unsupported (the use case is a hot
    in-memory web preview, not a long-lived browser session that
    would benefit from CDN re-keying).
    """
    if not raw or len(raw) < 8:
        raise RuntimeError("Empty upload.getFile response")

    r = TLReader(raw)
    cid = r.uint32()
    if cid == schema.UPLOAD_FILE_CDN_REDIRECT:
        raise RuntimeError(
            "Server returned upload.fileCdnRedirect — CDN downloads are "
            "not supported for this transport"
        )
    if cid != schema.UPLOAD_FILE:
        raise RuntimeError(
            f"Unexpected upload.getFile constructor 0x{cid:08X}"
        )

    storage_type = r.uint32()    # storage.FileType subtype constructor
    r.int32()                    # mtime — informational only
    data = r.string()
    return storage_type, data


def _download_chunk(conn: AuthConnection,
                    location_bytes: bytes,
                    offset: int, limit: int,
                    precise: bool = False
                    ) -> Tuple[int, bytes]:
    """Issue a single ``upload.getFile`` and parse the result.

    Auto-handles short ``FLOOD_WAIT_X`` responses (≤ ten seconds —
    the kind Telegram sprays when a client briefly outpaces it) by
    sleeping and retrying *once*. Longer flood-waits surface to the
    caller so the frontend can render an explicit cool-down state.

    Returns ``(storage_file_type, bytes)``.
    """
    req_bytes = GetFile(
        location_bytes=location_bytes,
        offset=offset, limit=limit,
        precise=precise,
    ).serialize()

    for attempt in range(2):
        result = conn.send(req_bytes)
        if "error_code" not in result:
            raw = result.get("raw") or b""
            return _parse_upload_file(raw)

        msg = result.get("error_message", "")
        flood = _FLOOD_WAIT_RE.search(str(msg))
        if attempt == 0 and flood:
            wait = int(flood.group(1))
            if wait <= _FLOOD_WAIT_AUTO_RETRY_MAX:
                # +50 ms safety margin so we don't race the server's
                # cooldown bookkeeping.
                log.warning(
                    "FLOOD_WAIT_%d on upload.getFile chunk (offset=%d) — "
                    "sleeping then retrying",
                    wait, offset,
                )
                time.sleep(wait + 0.05)
                continue
        raise RuntimeError(
            f"upload.getFile failed: {result.get('error_code')} {msg}"
        )

    # Unreachable — the loop above either returns or raises.
    raise RuntimeError("upload.getFile: unexpected fall-through")


# ----------------------------------------------------------------------
# Pre-determining the on-disk extension
# ----------------------------------------------------------------------
#
# The streaming proxy writes chunks directly into the final cache
# file at fixed offsets — no rename on completion — so the HTTP
# handler can hit the same path for the entire lifetime of the
# entry. That requires picking an extension before the first byte
# arrives; ``storage.FileType`` from the first ``upload.file`` reply
# is too late. The mapping below mirrors what the Android Telegram
# client does: photos and document thumbnails are always JPEG;
# everything else maps from the document's ``mime_type``.
# ----------------------------------------------------------------------


_MIME_TO_EXT = {
    "image/jpeg":      "jpg",
    "image/jpg":       "jpg",
    "image/png":       "png",
    "image/gif":       "gif",
    "image/webp":      "webp",
    "image/bmp":       "bmp",
    "image/tiff":      "tif",
    "video/mp4":       "mp4",
    "video/quicktime": "mov",
    "video/webm":      "webm",
    "video/x-matroska": "mkv",
    "video/x-msvideo": "avi",
    "audio/mpeg":      "mp3",
    "audio/ogg":       "ogg",
    "audio/opus":      "opus",
    "audio/wav":       "wav",
    "audio/x-wav":     "wav",
    "audio/flac":      "flac",
    "audio/mp4":       "m4a",
    "application/pdf": "pdf",
    "application/zip": "zip",
    "application/x-rar-compressed": "rar",
    "application/x-7z-compressed":  "7z",
    "text/plain":      "txt",
}


def _predetermined_ext_mime(media: Dict[str, Any],
                            thumb_letter: str) -> Tuple[str, str]:
    """Return ``(ext, mime)`` for the file we're about to download.

    Photos and document thumbnails are always JPEG. For document
    bodies we walk a mime-type table first, then fall back to the
    extension on ``file_name``, then to ``application/octet-stream``.
    """
    media_type = (media.get("type") or "document").lower()
    if media_type == "photo" or thumb_letter:
        return "jpg", "image/jpeg"

    mime = str(media.get("mime_type") or "").lower()
    ext = _MIME_TO_EXT.get(mime)
    if ext:
        return ext, mime
    file_name = str(media.get("file_name") or "")
    if "." in file_name:
        candidate = file_name.rsplit(".", 1)[-1].lower()
        if 1 <= len(candidate) <= 6 and candidate.isalnum():
            return candidate, mime or "application/octet-stream"
    return "bin", mime or "application/octet-stream"
