"""Media — lazy range proxy and cache management.

``download_media`` resolves a media descriptor and returns a same-origin
HTTP URL the browser plugs into ``<video src=...>`` or ``<img src=...>``.
Bytes leave Telegram only when the browser issues a Range request
against that URL — see ``actions/media_streamer.py`` for the proxy
itself.

Two fast paths short-circuit the URL flow:

  * Tiny preview thumbs (``thumb_size`` other than ``full``, expected
    size below ``EAGER_FETCH_BYTES``) are pulled synchronously and
    inlined as base64 so the virtualized list can render the placeholder
    without an extra round-trip.
  * Already-cached complete files (``complete: true, lazy: false`` in
    the cache index) skip the fetch and just return the URL pointing at
    the existing file.

Cache info / clear / cancel handlers also live here because they share
the same registries (download cache, upload cache, stream registry).
"""

from __future__ import annotations

import asyncio
import base64
import json
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from multogram_messenger import paths
from multogram_messenger.telegram.session.model import TelegramSession


class MediaHandlersMixin:
    """Lazy media URL minting + cache / stream lifecycle."""

    @staticmethod
    def _resolve_media_descriptor(messages: List[Dict[str, Any]],
                                  media_index: int
                                  ) -> Optional[Dict[str, Any]]:
        """Pick the requested media slot from a parsed message slice.

        Albums / grouped media surface as ``message.media`` being a
        list — ``media_index`` selects which entry to download. A bare
        dict (single-media message) is returned regardless of the index
        so a frontend that always sends ``0`` does not need to
        special-case non-album messages.
        """
        if not messages:
            return None
        msg_media = messages[0].get('media')
        if not msg_media:
            return None
        if isinstance(msg_media, dict):
            return msg_media
        if isinstance(msg_media, list):
            if not msg_media:
                return None
            if media_index < 0 or media_index >= len(msg_media):
                return None
            return msg_media[media_index]
        return None

    def _handle_download_media_unlocked(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Resolve the session and dispatch ``download_media`` without
        acquiring the session-wide MTProto lock.

        :meth:`_execute_sync` routes ``download_media`` through this
        method so a quick burst of mint requests (e.g. a virtualized
        list dumping 30 messages in one render pass) doesn't freeze the
        rest of the action queue. The mint itself is pure bookkeeping —
        no MTProto traffic — except when an eager thumb fetch is
        triggered, which acquires the session lock only for the
        duration of the small ``upload.getFile`` round-trip.
        """
        sess = None
        sid = params.get('session_id')
        if sid:
            sess = self._get_session(sid)
        if not sess:
            return {
                'ok': False,
                'error': 'This account is not open',
                'error_code': 'NO_SESSION',
            }

        if params.get('_cancelled'):
            return {
                'ok': False,
                'error': 'Action cancelled by client',
                'error_code': 'ACTION_CANCELLED',
            }

        sess.touch()

        result = self._action_download_media(sess, params)

        if isinstance(result, dict) and 'ok' in result:
            ok_val = result.pop('ok')
            if 'success' not in result:
                result['success'] = ok_val
        return self._sanitize_result(result)

    def _handle_save_to_disk_unlocked(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Resolve the session and run ``save_to_disk`` without
        holding the session-wide MTProto lock — same rationale as
        :meth:`_handle_download_media_unlocked`. The action borrows
        connections from the per-DC pool, so the only point it ever
        needs ``sess.conn`` is the cross-DC migration export, which
        the helper acquires the lock around internally.
        """
        sess = None
        sid = params.get('session_id')
        if sid:
            sess = self._get_session(sid)
        if not sess:
            return {
                'ok': False,
                'error': 'This account is not open',
                'error_code': 'NO_SESSION',
            }
        if params.get('_cancelled'):
            return {
                'ok': False,
                'error': 'Action cancelled by client',
                'error_code': 'ACTION_CANCELLED',
            }
        sess.touch()

        result = self._action_save_to_disk(sess, params)
        if isinstance(result, dict) and 'ok' in result:
            ok_val = result.pop('ok')
            if 'success' not in result:
                result['success'] = ok_val
        return self._sanitize_result(result)

    def _action_download_media(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        """Mint a same-origin HTTP URL for a media descriptor.

        The action accepts either a precomputed ``media`` descriptor
        (the same shape ``parse_messages`` already returns) or a
        ``target`` + ``msg_id`` pair, in which case the message is
        re-fetched on the fly so callers can recover from an expired
        ``file_reference`` without a separate round-trip.

        ``thumb_size`` selects which variant to expose:
          - ``preview`` / ``small`` / ``medium`` / ``large`` / ``huge``
            — pick the smallest cached/server thumb with a box ≥ the
            target pixel size. Best for virtualized list rendering.
          - ``full`` / ``original`` — the underlying file (default).
          - A bare Telegram size letter (``s``, ``m``, ``x``, ...) —
            forces that exact thumbnail.

        Returns a dict carrying ``cache_key``, ``media_url`` and the
        descriptor's metadata (``mime``, ``ext``, ``total_size``,
        ``width``, ``height``, ``duration``, ``file_name``). The
        browser uses ``media_url`` directly with native ``<video>``
        / ``<img>`` elements; Range requests against that URL stream
        only the bytes the player asks for.
        """
        from multogram_messenger.telegram.actions.media_streamer import (
            EAGER_FETCH_BYTES, build_media_url, get_http_server,
            resolve_media_descriptor,
        )
        from multogram_messenger.telegram.actions.media_download import (
            CACHE_ROOT, get_download_cache,
        )

        media = params.get('media')
        if isinstance(media, str):
            try:
                media = json.loads(media)
            except (ValueError, TypeError):
                media = None

        if not isinstance(media, dict):
            target = params.get('target', '')
            msg_id = int(params.get('msg_id', 0) or 0)
            if not target or msg_id <= 0:
                return {
                    'ok': False,
                    'error': 'Either media descriptor or (target, msg_id) '
                             'is required',
                    'error_code': 'MISSING_PARAM',
                }
            from multogram_messenger.telegram.actions.parse_data import (
                get_message,
            )
            try:
                with sess.lock:
                    fetch = get_message(
                        sess.conn, target, msg_id=msg_id,
                        resolver=sess.resolver,
                        enrich_replies=False, include_read_marks=False,
                    )
            except Exception as e:
                self.logger.error(
                    f"download_media: failed to refetch message: {e}",
                    exc_info=True,
                )
                return self._build_error_info(e)
            media = self._resolve_media_descriptor(
                fetch.get('messages') or [],
                int(params.get('media_index', 0) or 0),
            )
            if not media:
                return {
                    'ok': False,
                    'error': 'Message has no downloadable media at the '
                             'requested index',
                    'error_code': 'NO_MEDIA',
                }

        media_type = (media.get('type') or 'document').lower()
        # A peer's profile photo is addressed by peer + photo id; every
        # other descriptor needs its own access hash.
        if not media.get('id') or (media_type != 'peer_photo'
                                   and not media.get('access_hash')):
            return {
                'ok': False,
                'error': 'Media descriptor lacks id/access_hash — '
                         're-fetch the message via parse_messages',
                'error_code': 'INVALID_MEDIA',
            }

        thumb_size = str(params.get('thumb_size')
                         or params.get('size')
                         or 'full').strip().lower() or 'full'

        try:
            (cache_key, thumb_letter, expected_size,
             chosen_w, chosen_h, ext, mime) = resolve_media_descriptor(
                media, thumb_size,
            )
        except ValueError as e:
            return {
                'ok': False, 'error': str(e),
                'error_code': 'INVALID_MEDIA',
            }

        file_dc_id = int(media.get('dc_id') or 0)
        cache = get_download_cache()
        cache_dir = CACHE_ROOT
        cache_dir.mkdir(parents=True, exist_ok=True)
        file_path = cache_dir / f"{cache_key}.{ext}"

        # Cache hit — fully downloaded and persisted across a previous
        # run. Surface the URL and skip everything else.
        cached = cache.lookup(cache_key)
        if cached and cached.get('size'):
            self._ensure_cache_stream(
                cache_key=cache_key, media=media,
                thumb_size=thumb_size, thumb_letter=thumb_letter,
                expected_size=int(cached.get('size')
                                  or expected_size or 0),
                file_path=Path(cached.get('path') or file_path),
                ext=ext, mime=mime, file_dc_id=file_dc_id,
                home_conn=sess.conn,
                session_path=sess.session_file,
                home_conn_lock=sess.lock,
                fully_present=True,
            )
            try:
                http_server = get_http_server()
                media_url = build_media_url(http_server, cache_key)
            except RuntimeError as e:
                return {
                    'ok': False, 'error': str(e),
                    'error_code': 'STREAM_SERVER_DOWN',
                }
            result = self._build_media_url_response(
                cache_key=cache_key, media_url=media_url,
                mime=mime, ext=ext,
                thumb_size=thumb_letter or thumb_size,
                expected_size=int(cached.get('size')
                                  or expected_size or 0),
                chosen_w=chosen_w, chosen_h=chosen_h,
                media=media, from_cache=True,
            )
            if media_type == 'peer_photo':
                self._attach_inline_bytes(result, cache.read_bytes(cache_key))
            return result

        # A profile photo has no known size, so it cannot be streamed
        # lazily: it is fetched whole, right now, in one small request.
        if media_type == 'peer_photo':
            return self._fetch_complete_media(
                sess=sess, media=media, cache_key=cache_key,
                thumb_size=thumb_size, thumb_letter=thumb_letter,
                file_path=file_path, ext=ext, mime=mime,
                file_dc_id=file_dc_id,
                chosen_w=chosen_w, chosen_h=chosen_h,
            )

        # Eager fetch fast path — small preview thumbs that round-trip
        # the bytes inline so the virtualized list can paint without
        # waiting for the HTTP server. Hard-capped at EAGER_FETCH_BYTES;
        # ``full`` / ``original`` is never inlined regardless of size.
        eager_eligible = (
            thumb_letter
            and 0 < expected_size <= EAGER_FETCH_BYTES
            and thumb_size not in ('full', 'original')
        )
        try:
            stream = self._ensure_cache_stream(
                cache_key=cache_key, media=media,
                thumb_size=thumb_size, thumb_letter=thumb_letter,
                expected_size=expected_size,
                file_path=file_path,
                ext=ext, mime=mime, file_dc_id=file_dc_id,
                home_conn=sess.conn,
                session_path=sess.session_file,
                home_conn_lock=sess.lock,
                fully_present=False,
            )
        except Exception as e:
            self.logger.error(
                f"download_media: failed to register stream: {e}",
                exc_info=True,
            )
            return self._build_error_info(e)

        try:
            http_server = get_http_server()
            media_url = build_media_url(http_server, cache_key)
        except RuntimeError as e:
            return {
                'ok': False, 'error': str(e),
                'error_code': 'STREAM_SERVER_DOWN',
            }

        result = self._build_media_url_response(
            cache_key=cache_key, media_url=media_url,
            mime=mime, ext=ext,
            thumb_size=thumb_letter or thumb_size,
            expected_size=expected_size,
            chosen_w=chosen_w, chosen_h=chosen_h,
            media=media, from_cache=False,
        )

        if eager_eligible:
            try:
                blob = self._eager_fetch_bytes(stream, expected_size)
            except Exception as e:
                # Eager fetch failed — fall back to URL-only. The
                # browser can still pull bytes via the HTTP path.
                self.logger.warning(
                    f"eager fetch failed for {cache_key}: {e}",
                )
            else:
                self._attach_inline_bytes(result, blob)

        return result

    @staticmethod
    def _attach_inline_bytes(result: Dict[str, Any],
                             blob: Optional[bytes]) -> None:
        """Inline ``blob`` as base64 into a ``download_media`` result when
        it is small enough for the eager path (``EAGER_FETCH_BYTES``)."""
        from multogram_messenger.telegram.actions.media_streamer import (
            EAGER_FETCH_BYTES,
        )

        if not blob or len(blob) > EAGER_FETCH_BYTES:
            return
        result['encoding'] = 'base64'
        result['data'] = base64.b64encode(blob).decode('ascii')
        result['inline'] = True

    def _fetch_complete_media(self, *, sess: TelegramSession,
                              media: Dict[str, Any], cache_key: str,
                              thumb_size: str, thumb_letter: str,
                              file_path: Path, ext: str, mime: str,
                              file_dc_id: int,
                              chosen_w: int, chosen_h: int
                              ) -> Dict[str, Any]:
        """Download a small file of unknown size whole, keep it as a
        complete cache entry and answer like a cache hit, bytes inlined.

        Used for profile photos: one ``upload.getFile`` returns the whole
        JPEG. The per-key lock makes concurrent requests for the same
        photo share that one request — the second finds the stored file.
        """
        from multogram_messenger.telegram.actions.media_download import (
            get_download_cache,
        )
        from multogram_messenger.telegram.actions.media_streamer import (
            MediaStream, build_media_url, get_http_server, get_stream_registry,
        )

        cache = get_download_cache()
        from_cache = False
        with cache.get_key_lock(cache_key):
            cached = cache.lookup(cache_key)
            if cached and cached.get('size'):
                from_cache = True
                blob = cache.read_bytes(cache_key) or b''
                self._ensure_cache_stream(
                    cache_key=cache_key, media=media,
                    thumb_size=thumb_size, thumb_letter=thumb_letter,
                    expected_size=int(cached.get('size')),
                    file_path=Path(cached.get('path') or file_path),
                    ext=ext, mime=mime, file_dc_id=file_dc_id,
                    home_conn=sess.conn,
                    session_path=sess.session_file,
                    home_conn_lock=sess.lock,
                    fully_present=True,
                )
            else:
                stream = MediaStream(
                    cache_key=cache_key, media=media,
                    thumb_size=thumb_size, thumb_letter=thumb_letter,
                    total_size=0, file_path=file_path,
                    ext=ext, mime=mime, file_dc_id=file_dc_id,
                    home_conn=sess.conn,
                    session_path=sess.session_file,
                    home_conn_lock=sess.lock,
                )
                try:
                    blob = stream.fetch_complete()
                except Exception as e:
                    self.logger.warning(
                        f"download_media: complete fetch failed for "
                        f"{cache_key}: {e}",
                    )
                    return self._build_error_info(e)
                # Indexed only once the bytes are on disk: a lookup from
                # another request drops entries whose file is missing, so
                # an entry made before the download could vanish under it.
                cache.register_partial(cache_key, file_path, {
                    'ext': ext,
                    'mime': mime,
                    'thumb_size': thumb_letter or thumb_size,
                    'thumb_request': thumb_size,
                    'media_type': (media.get('type') or '').lower(),
                    'media_id': str(media.get('id') or ''),
                    'dc_id': file_dc_id,
                    'width': chosen_w,
                    'height': chosen_h,
                })
                cache.finalize(cache_key)
                get_stream_registry().register(stream)

        try:
            media_url = build_media_url(get_http_server(), cache_key)
        except RuntimeError as e:
            return {
                'ok': False, 'error': str(e),
                'error_code': 'STREAM_SERVER_DOWN',
            }
        result = self._build_media_url_response(
            cache_key=cache_key, media_url=media_url,
            mime=mime, ext=ext,
            thumb_size=thumb_letter or thumb_size,
            expected_size=len(blob),
            chosen_w=chosen_w, chosen_h=chosen_h,
            media=media, from_cache=from_cache,
        )
        self._attach_inline_bytes(result, blob)
        return result

    def _build_media_url_response(self, *,
                                  cache_key: str, media_url: str,
                                  mime: str, ext: str,
                                  thumb_size: str,
                                  expected_size: int,
                                  chosen_w: int, chosen_h: int,
                                  media: Dict[str, Any],
                                  from_cache: bool) -> Dict[str, Any]:
        """Compose the JSON envelope returned by ``download_media``.

        Single source of truth for the response shape so the eager fast
        path and the URL-only path produce identical structure.
        """
        media_type = (media.get('type') or 'document').lower()
        result: Dict[str, Any] = {
            'ok': True,
            'cache_key': cache_key,
            'media_url': media_url,
            'mime': mime,
            'ext': ext,
            'thumb_size': thumb_size,
            'media_type': media_type,
            'media_id': str(media.get('id') or ''),
            'dc_id': int(media.get('dc_id') or 0),
            'total_size': int(expected_size or 0),
            'from_cache': bool(from_cache),
            'inline': False,
        }
        if chosen_w:
            result['width'] = chosen_w
        if chosen_h:
            result['height'] = chosen_h
        duration = media.get('duration')
        if duration is not None:
            result['duration'] = duration
        file_name = media.get('file_name')
        if file_name:
            result['file_name'] = file_name
        return result

    def _ensure_cache_stream(self, *, cache_key: str,
                             media: Dict[str, Any],
                             thumb_size: str,
                             thumb_letter: str,
                             expected_size: int,
                             file_path: Path,
                             ext: str, mime: str,
                             file_dc_id: int,
                             home_conn: Any,
                             session_path: str,
                             home_conn_lock: threading.Lock,
                             fully_present: bool):
        """Register (or refresh) the :class:`MediaStream` for
        ``cache_key`` and return it.

        Concurrent ``download_media`` calls for the same key coalesce on
        the registry: the first call wins, subsequent calls reuse the
        existing stream so HTTP responses already in flight stay valid.
        A previously abandoned stream is replaced.

        ``fully_present`` is set when the cache entry shows the file as
        a complete cache hit; the stream marks every chunk as already
        present so HTTP requests serve straight off disk without
        touching Telegram.
        """
        from multogram_messenger.telegram.actions.media_streamer import (
            MediaStream, get_stream_registry,
        )
        from multogram_messenger.telegram.actions.media_download import (
            get_download_cache,
        )

        registry = get_stream_registry()
        existing = registry.get(cache_key)
        if existing is not None and not existing.is_abandoned:
            return existing

        stream = MediaStream(
            cache_key=cache_key, media=media,
            thumb_size=thumb_size, thumb_letter=thumb_letter,
            total_size=expected_size,
            file_path=file_path,
            ext=ext, mime=mime, file_dc_id=file_dc_id,
            home_conn=home_conn,
            session_path=session_path,
            home_conn_lock=home_conn_lock,
        )
        if fully_present and stream.chunk_count() > 0:
            stream._chunks_present.update(range(stream.chunk_count()))
            stream._file_ready = True

        registry.register(stream)

        # Make sure the cache index has a lazy entry for the LRU pass.
        # Skip when the cache already has a complete entry for this key
        # (the cache hit path) — overwriting it with a partial would
        # lose the persisted state.
        cache = get_download_cache()
        existing_entry = cache.lookup(cache_key, include_partial=True)
        if existing_entry is None:
            cache.register_lazy(cache_key, file_path, {
                'ext': ext,
                'mime': mime,
                'thumb_size': thumb_letter or thumb_size,
                'thumb_request': thumb_size,
                'media_type': (media.get('type') or 'document').lower(),
                'media_id': str(media.get('id') or ''),
                'dc_id': file_dc_id,
                'expected_size': expected_size,
                'width': stream.media.get('width') or 0,
                'height': stream.media.get('height') or 0,
            })
        return stream

    def _eager_fetch_bytes(self, stream, expected_size: int) -> bytes:
        """Run the stream's eager-fetch helper from a worker thread.

        ``MediaStream.read_inline`` is async (it needs the event loop
        to coalesce in-flight chunk fetches), so we hop onto the
        running loop via ``run_coroutine_threadsafe``. When
        the loop is unreachable we drive the coroutine on a
        one-shot temporary loop instead — bytes still flow.

        Concurrent eager fetches are bounded by
        :attr:`_eager_fetch_semaphore`; bursts that exceed the
        concurrency cap queue rather than slamming Telegram with
        parallel ``upload.getFile`` calls (which earn a
        ``FLOOD_WAIT_X`` very quickly).
        """
        from multogram_messenger.telegram.actions.media_streamer import (
            EAGER_FETCH_BYTES,
        )

        target = min(int(expected_size or 0), EAGER_FETCH_BYTES)
        if target <= 0:
            return b''

        async def _bounded():
            sem = self._eager_fetch_semaphore
            if sem is None:
                return await stream.read_inline(target)
            async with sem:
                return await stream.read_inline(target)

        loop = self._loop
        if loop is not None and loop.is_running():
            future = asyncio.run_coroutine_threadsafe(_bounded(), loop)
            return future.result(timeout=60.0)

        return asyncio.run(_bounded())

    def _handle_cancel_download(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Mark a streaming ``cache_key`` as abandoned.

        Stops every in-flight chunk fetch for that key and closes any
        active HTTP Range responses serving it (the browser sees a
        terminated connection). The cache file on disk is preserved —
        LRU is the single owner of cache space, and a future
        ``download_media`` for the same key may reuse the partial
        bytes.
        """
        cache_key = params.get('cache_key')
        if not cache_key:
            return {
                'ok': False,
                'error': 'cache_key is required',
                'error_code': 'MISSING_PARAM',
            }

        from multogram_messenger.telegram.actions.media_streamer import (
            get_stream_registry,
        )

        registry = get_stream_registry()
        stream = registry.abandon(str(cache_key))
        return {
            'ok': True,
            'cache_key': cache_key,
            'cancelled': bool(stream is not None),
            'found': bool(stream is not None),
        }

    def _handle_get_cache_info(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Cache statistics — both the download cache (web-client
        previews / on-demand media) and the upload cache (transcoded
        outgoing media). Both are local to the messenger and do not
        contain anything from the user's persistent library."""
        from multogram_messenger.telegram.actions.media_download import (
            get_download_cache,
        )

        detailed = self._parse_bool(
            params.get('detailed', False), default=False
        )
        downloads = get_download_cache().info()
        uploads = self._upload_cache_info()
        if not detailed:
            downloads.pop('entries', None)
            uploads.pop('entries', None)
        return {
            'ok': True,
            'downloads': downloads,
            'uploads': uploads,
        }

    def _handle_clear_cache(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Clear cached media. Targets the download cache by default;
        ``kind="uploads"`` clears the outgoing media cache,
        ``kind="all"`` clears both.

        When ``keys`` is supplied, only the listed download cache
        entries are removed (the upload cache is left untouched in that
        case — it is keyed by source-file fingerprint, not by the same
        cache_key the frontend tracks).
        """
        from multogram_messenger.telegram.actions.media_download import (
            get_download_cache,
        )
        from multogram_messenger.telegram.actions.media_cache import (
            get_media_cache,
        )
        from multogram_messenger.telegram.actions.media_streamer import (
            get_stream_registry,
        )

        kind = str(params.get('kind') or 'downloads').strip().lower()
        if kind == 'download':
            kind = 'downloads'
        elif kind == 'upload':
            kind = 'uploads'
        if kind not in ('downloads', 'uploads', 'all'):
            return {
                'ok': False,
                'error': f'Unknown kind {kind!r}; '
                         f'expected downloads / uploads / all',
                'error_code': 'INVALID_PARAM',
            }

        keys = params.get('keys') or params.get('cache_keys')
        if isinstance(keys, str):
            keys = [k.strip() for k in keys.split(',') if k.strip()]

        result: Dict[str, Any] = {'ok': True, 'kind': kind}
        registry = get_stream_registry()

        if kind in ('downloads', 'all'):
            download_cache = get_download_cache()
            if isinstance(keys, list) and kind == 'downloads':
                removed = 0
                for key in keys:
                    registry.abandon(str(key))
                    if download_cache.remove(str(key)):
                        removed += 1
                result['downloads'] = {
                    'removed_count': removed,
                    'requested_count': len(keys),
                }
            else:
                registry.abandon_all()
                result['downloads'] = download_cache.clear()

        if kind in ('uploads', 'all'):
            before = self._upload_cache_info()
            try:
                get_media_cache().clear()
            except Exception as e:
                self.logger.warning(f"upload cache clear failed: {e}")
            result['uploads'] = {
                'removed_count': before.get('count', 0),
                'freed_bytes': before.get('size_bytes', 0),
            }

        return result

    @staticmethod
    def _upload_cache_info() -> Dict[str, Any]:
        """Snapshot of the outgoing-media cache (transcoded uploads)."""
        from multogram_messenger.telegram.actions.media_cache import CACHE_DIR

        entries: List[Dict[str, Any]] = []
        total = 0
        if CACHE_DIR.exists():
            for path in CACHE_DIR.iterdir():
                if not path.is_file() or path.name.startswith('.'):
                    continue
                try:
                    stat = path.stat()
                except OSError:
                    continue
                total += stat.st_size
                entries.append({
                    'name': path.name,
                    'size': stat.st_size,
                    'modified_at': int(stat.st_mtime * 1000),
                })
        return {
            'directory': str(CACHE_DIR),
            'count': len(entries),
            'size_bytes': total,
            'entries': entries,
        }

    # ------------------------------------------------------------------
    # save_to_disk — download a media descriptor straight to the
    # user's filesystem (bypasses the download cache).
    # ------------------------------------------------------------------

    # Per-call download cadence. The pool already caps concurrent
    # ``upload.getFile`` calls per DC, so we just pick a parallelism
    # that saturates a typical home link without burning the whole
    # connection budget on a single save_to_disk call. Four workers
    # gives ~4 MB / round-trip latency throughput while leaving room
    # in the pool for other (e.g. preview-thumb) downloads to slip
    # through.
    _SAVE_TO_DISK_PARALLELISM = 4
    _SAVE_TO_DISK_CHUNK_BYTES = 1024 * 1024     # 1 MiB per getFile call

    def _action_save_to_disk(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        """Download a media descriptor and write it to a path on disk.

        Accepts the same ``media`` shape that ``parse_messages`` and
        ``download_media`` use — every recognised media type
        (``photo`` / ``video`` / ``audio`` / ``voice`` /
        ``video_note`` / ``document``) routes through the same
        ``upload.getFile`` path, so a single handler covers every
        download category the frontend exposes.

        Request shape::

            {
              "media":  {... descriptor from parse_messages ...},
              "path":     "C:/path/to/save.ext",   # full file path OR
              "file_name":"override.ext",          # name only — path
                                                   # falls back to ~/Downloads
              "overwrite":true,                    # default: true
              "thumb_size": "full"                 # optional, default
                                                   # 'full' / original
            }

        Returns ``{success, path, bytes_written, size, dc_id, mime,
        duration?, width?, height?}``.

        Implementation: rents N connections from the per-DC pool and
        downloads 1 MiB chunks in parallel, writing them to the
        target file in offset order. Photo / document MIME comes
        from the descriptor; ``upload.getFile`` confirms the
        on-disk extension on the first chunk so callers that
        omitted ``file_name`` still get a sensible default.
        """
        import time
        import os
        from concurrent.futures import ThreadPoolExecutor, as_completed
        from multogram_messenger.telegram.actions.media_download import (
            build_location, get_dc_connection, get_download_pool,
            _download_chunk,
        )

        # ---- 1. parse / validate input ----
        media = params.get('media')
        if isinstance(media, str):
            try:
                media = json.loads(media)
            except (ValueError, TypeError):
                media = None
        if not isinstance(media, dict):
            return {
                'success': False,
                'error': 'media descriptor is required',
                'error_code': 'MISSING_MEDIA',
            }
        if not media.get('id') or not media.get('access_hash'):
            return {
                'success': False,
                'error': 'media.id and media.access_hash are required '
                         '(re-fetch via parse_messages if expired)',
                'error_code': 'INVALID_MEDIA',
            }

        # ---- 2. resolve target path ----
        raw_path = params.get('path') or ''
        if not raw_path:
            return {
                'success': False,
                'error': '"path" is required',
                'error_code': 'MISSING_PATH',
            }
        # Only a place the page has reserved for a download.
        target = paths.downloadable(raw_path)

        overwrite = self._parse_bool(
            params.get('overwrite', True), default=True
        )
        if target.exists() and not overwrite:
            return {
                'success': False,
                'error': f'file already exists: {target}',
                'error_code': 'FILE_EXISTS',
                'path': str(target),
            }
        target.parent.mkdir(parents=True, exist_ok=True)

        # ---- 3. build location & resolve DC ----
        thumb_size = str(
            params.get('thumb_size') or 'full'
        ).strip().lower() or 'full'
        # For non-photo media we always want the ORIGINAL document —
        # the thumb_size letter only applies to photo location boxing.
        thumb_letter = ""
        if media.get('type') == 'photo':
            # Pick the largest available size letter.
            sizes = media.get('sizes') or []
            for s in reversed(sizes):
                letter = s.get('type') if isinstance(s, dict) else None
                if letter and isinstance(letter, str) and len(letter) <= 4:
                    thumb_letter = letter
                    break
            if not thumb_letter:
                thumb_letter = 'y'  # Telegram's "largest" photo size

        try:
            location_bytes = build_location(media, thumb_letter)
        except ValueError as exc:
            return {
                'success': False,
                'error': str(exc),
                'error_code': 'INVALID_MEDIA',
            }

        file_dc_id = int(media.get('dc_id') or 0) or sess.conn.dc.id
        expected_size = int(media.get('size') or 0)

        # Migrate authorisation to the target DC if it isn't the home
        # DC. ``get_dc_connection`` is a no-op for the home DC.
        try:
            get_dc_connection(
                home_conn=sess.conn,
                session_path=sess.session_file,
                target_dc=file_dc_id,
                home_conn_lock=sess.lock,
            )
        except Exception as exc:
            self.logger.error(
                f"save_to_disk: DC migration failed: {exc}",
                exc_info=True,
            )
            return self._build_error_info(exc)

        pool = get_download_pool(
            sess.session_file, file_dc_id, sess.conn,
        )

        # ---- 4. download chunks (parallel) ----
        chunk_size = self._SAVE_TO_DISK_CHUNK_BYTES
        parallelism = max(1, int(self._SAVE_TO_DISK_PARALLELISM))

        t0 = time.monotonic()
        bytes_written = 0
        try:
            # Pre-allocate the target file. For known sizes we can
            # sparse-truncate to the final length so concurrent writes
            # at different offsets never collide on file-extension
            # growth. For unknown sizes (server returns less than
            # expected_size sometimes) we just append linearly.
            with open(target, "wb") as f:
                if expected_size:
                    try:
                        f.truncate(expected_size)
                    except OSError:
                        pass

                if expected_size and expected_size > chunk_size:
                    bytes_written = self._save_parallel(
                        f=f, pool=pool, location_bytes=location_bytes,
                        expected_size=expected_size,
                        chunk_size=chunk_size,
                        parallelism=parallelism,
                    )
                else:
                    bytes_written = self._save_sequential(
                        f=f, pool=pool, location_bytes=location_bytes,
                        expected_size=expected_size,
                        chunk_size=chunk_size,
                    )

                # If we sparse-truncated but the server delivered
                # fewer bytes than expected (rare — usually a
                # re-encoded thumbnail), shrink to the actual size.
                if expected_size and bytes_written < expected_size:
                    try:
                        f.truncate(bytes_written)
                    except OSError:
                        pass
        except Exception as exc:
            # Clean up the half-written file so a re-try doesn't
            # mistake a corrupt partial for a complete download.
            try:
                if target.exists():
                    os.unlink(target)
            except OSError:
                pass
            self.logger.error(
                f"save_to_disk: chunk download failed: {exc}",
                exc_info=True,
            )
            return self._build_error_info(exc)

        elapsed = time.monotonic() - t0

        # ---- 5. response ----
        out: Dict[str, Any] = {
            'success': True,
            'path': str(target),
            'file_name': target.name,
            'bytes_written': bytes_written,
            'size': expected_size or bytes_written,
            'dc_id': file_dc_id,
            'mime_type': media.get('mime_type'),
            'elapsed_seconds': round(elapsed, 3),
        }
        for k in ('duration', 'width', 'height', 'voice', 'round'):
            if media.get(k) is not None:
                out[k] = media.get(k)
        return out

    # Per-chunk retry policy. The download pool can hand out a
    # connection whose remote side has been quietly closed (idle
    # NAT eviction, server-side timeout) — the first wire send
    # works but the recv hangs for the full socket timeout
    # (~15 s in ``AuthConnection._recv``). Without a retry the
    # whole save_to_disk fails after that one stuck chunk. Three
    # attempts per chunk, each on a freshly-borrowed (healthy)
    # connection, recover from this without ever giving up on a
    # transient stall.
    _CHUNK_MAX_ATTEMPTS = 3

    # Transient exception types that should ALWAYS trigger a
    # retry-with-fresh-connection. Socket timeouts arrive as
    # ``TimeoutError`` (Py 3.10+) but also occasionally as plain
    # ``OSError("timed out")`` on Windows; ``ConnectionError``
    # covers reset / closed-by-peer cases that surface through
    # ``AuthConnection._recv``.
    @staticmethod
    def _is_transient_download_error(exc: BaseException) -> bool:
        # ``socket.timeout`` is an alias for ``TimeoutError`` since
        # Py 3.10, but we accept either spelling defensively.
        import socket
        if isinstance(exc, (TimeoutError, socket.timeout,
                            ConnectionError)):
            return True
        msg = str(exc).lower()
        # ``RuntimeError("upload.getFile failed: ... timed out")``
        # is the shape ``_download_chunk`` raises when the wire
        # returns a service-level error string; we match on the
        # marker rather than the type so any future renaming of
        # the wrapper preserves the retry.
        return any(token in msg for token in (
            "timed out", "timeout", "connection reset",
            "broken pipe", "transport closed",
        ))

    def _fetch_chunk_with_retry(self, *, pool, location_bytes: bytes,
                                offset: int, chunk_size: int) -> bytes:
        """Fetch one ``upload.getFile`` chunk with transient-error
        retry. The pool hands out re-usable connections; if one
        turns out to be stale (idle NAT eviction, server-side
        timeout) the first send works but the recv stalls until
        the socket timeout fires. Catching the timeout here, marking
        the connection dead, and retrying on a fresh one is the
        difference between "save_to_disk fails after ~20 s" and
        "save_to_disk recovers in <1 s on the next chunk attempt".

        The actual ``upload.getFile`` byte fetch is idempotent — the
        server accepts the same (location, offset, limit) tuple any
        number of times — so a re-issue is safe.
        """
        import time as _time
        from multogram_messenger.telegram.actions.media_download import (
            _download_chunk,
        )

        last_exc: Optional[BaseException] = None
        for attempt in range(1, self._CHUNK_MAX_ATTEMPTS + 1):
            conn = pool.acquire()
            try:
                _storage, chunk = _download_chunk(
                    conn, location_bytes, offset, chunk_size,
                )
            except Exception as exc:
                # Always treat the connection as suspect — a stale
                # MTProto session never recovers mid-flight, and the
                # pool will replace it with a fresh worker on the
                # next acquire.
                pool.release(conn, healthy=False)
                last_exc = exc
                if not self._is_transient_download_error(exc):
                    raise
                if attempt < self._CHUNK_MAX_ATTEMPTS:
                    self.logger.warning(
                        "save_to_disk: chunk offset=%d attempt %d/%d "
                        "failed (%s: %s) — retrying on a fresh "
                        "connection",
                        offset, attempt, self._CHUNK_MAX_ATTEMPTS,
                        type(exc).__name__, exc,
                    )
                    # Brief backoff — long enough to dodge a tight
                    # FLOOD_WAIT_1 / timed-out loop, short enough
                    # not to noticeably delay a healthy recovery.
                    _time.sleep(0.25 * attempt)
                    continue
                # Out of attempts — propagate the original error so
                # the outer handler can clean up the partial file.
                raise
            pool.release(conn)
            return chunk

        # Defensive: the loop above either returns or raises.
        if last_exc is not None:
            raise last_exc
        raise RuntimeError("save_to_disk: chunk retry exhausted")

    def _save_sequential(self, *, f, pool, location_bytes: bytes,
                         expected_size: int, chunk_size: int) -> int:
        """Sequential chunk download. Used for small files where
        the threadpool overhead outweighs any concurrency win.

        Each chunk is fetched with per-chunk retry on transient
        failures (socket timeout / reset / stale connection): the
        offending connection is closed via ``release(healthy=False)``
        and the next attempt borrows a fresh one from the pool. The
        offset cursor only advances on a successful read, so retries
        re-issue the same ``upload.getFile`` range — Telegram
        treats that as idempotent.
        """
        offset = 0
        bytes_written = 0
        while True:
            chunk = self._fetch_chunk_with_retry(
                pool=pool, location_bytes=location_bytes,
                offset=offset, chunk_size=chunk_size,
            )
            if not chunk:
                break

            f.seek(offset)
            f.write(chunk)
            bytes_written += len(chunk)

            if len(chunk) < chunk_size:
                break
            offset += chunk_size
            if expected_size and offset >= expected_size:
                break
        return bytes_written

    def _save_parallel(self, *, f, pool, location_bytes: bytes,
                       expected_size: int, chunk_size: int,
                       parallelism: int) -> int:
        """Parallel chunk download. Splits the file into N chunks of
        ``chunk_size`` and runs them across borrowed pool
        connections. Writes land at their offset via ``pwrite`` /
        ``seek``+``write`` so the order in which chunks return
        doesn't affect the result. Sparse-truncate before this is
        called so concurrent writes never have to grow the file.

        Each chunk fetch passes through :meth:`_fetch_chunk_with_retry`
        so a single stale pool connection doesn't bring the whole
        download down — only the offending chunk re-issues, on a
        fresh connection.
        """
        import threading
        from concurrent.futures import ThreadPoolExecutor, as_completed

        # The file handle isn't thread-safe under the GIL once
        # ``seek`` + ``write`` are split across threads. Serialise
        # the write step with a short lock — the chunk fetch itself
        # stays parallel.
        write_lock = threading.Lock()

        n_chunks = (expected_size + chunk_size - 1) // chunk_size
        total_written = 0

        def _fetch(offset: int) -> int:
            chunk = self._fetch_chunk_with_retry(
                pool=pool, location_bytes=location_bytes,
                offset=offset, chunk_size=chunk_size,
            )
            if not chunk:
                return 0
            with write_lock:
                f.seek(offset)
                f.write(chunk)
            return len(chunk)

        offsets = [i * chunk_size for i in range(n_chunks)]
        with ThreadPoolExecutor(
            max_workers=min(parallelism, max(1, n_chunks)),
            thread_name_prefix="tg-save",
        ) as ex:
            futures = [ex.submit(_fetch, off) for off in offsets]
            for fut in as_completed(futures):
                total_written += fut.result()
        return total_written
