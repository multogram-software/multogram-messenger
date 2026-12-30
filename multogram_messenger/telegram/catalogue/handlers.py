"""The account list and what surrounds a session: ``web_*`` messages.

Every message type lives here as a ``_web_*`` coroutine, routed by
:meth:`handle_web_message`.
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

from multogram_messenger.telegram.catalogue.lifecycle import (
    PROFILE_REFRESH_TIMEOUT,
)
from multogram_messenger.telegram.catalogue.validator import SessionValidator


# Message types this mixin accepts. Anything with the ``web_`` prefix
# but missing from the dispatch table is rejected with UNKNOWN_TYPE so
# typos surface immediately rather than silently no-oping.
WEB_MESSAGE_TYPES = frozenset({
    'web_list_sessions',
    'web_get_session',
    'web_create_session',
    'web_update_session',
    'web_delete_session',
    'web_validate_session',
    'web_start_session',
    'web_stop_session',
    'web_get_active_sessions',
    'web_subscribe_updates',
    'web_unsubscribe_updates',
    'web_get_updates_status',
    'web_get_account_info',
    'web_get_cache_info',
    'web_clear_cache',
    'web_get_statistics',
    'web_speech_status',
    'web_speech_download',
    'web_speech_pause',
    'web_speech_remove',
    'web_speech_recognize',
    'web_speech_stop',
})


class WebHandlersMixin:
    """``web_*`` message router and per-type handlers."""

    @staticmethod
    def is_web_message(message_type: str) -> bool:
        return bool(message_type) and message_type.startswith('web_')

    async def handle_web_message(
        self,
        data: Dict[str, Any],
        websocket,
    ) -> Dict[str, Any]:
        """Route a ``web_*`` payload to its handler."""
        request_id = data.get('request_id')
        message_type = data.get('type', '')

        if message_type not in WEB_MESSAGE_TYPES:
            return self._error_response(
                request_id, 'UNKNOWN_TYPE',
                f'Unknown web message type: {message_type}',
            )

        handlers = {
            'web_list_sessions': self._web_list_sessions,
            'web_get_session': self._web_get_session,
            'web_create_session': self._web_create_session,
            'web_update_session': self._web_update_session,
            'web_delete_session': self._web_delete_session,
            'web_validate_session': self._web_validate_session,
            'web_start_session': self._web_start_session,
            'web_stop_session': self._web_stop_session,
            'web_get_active_sessions': self._web_get_active_sessions,
            'web_subscribe_updates': self._web_subscribe_updates,
            'web_unsubscribe_updates': self._web_unsubscribe_updates,
            'web_get_updates_status': self._web_get_updates_status,
            'web_get_account_info': self._web_get_account_info,
            'web_get_cache_info': self._web_get_cache_info,
            'web_clear_cache': self._web_clear_cache,
            'web_get_statistics': self._web_get_statistics,
            # Speech to text: the messenger's speech module answers (web.speech)
            'web_speech_status': self._web_speech,
            'web_speech_download': self._web_speech,
            'web_speech_pause': self._web_speech,
            'web_speech_remove': self._web_speech,
            'web_speech_recognize': self._web_speech,
            'web_speech_stop': self._web_speech,
        }

        handler = handlers[message_type]
        try:
            return await handler(data, websocket)
        except ValueError as exc:
            # ValueError is the canonical "bad input" signal raised by
            # the validator / DAO. Surface it as a user-facing error
            # rather than a server-side handler crash.
            return self._error_response(
                request_id, 'INVALID_PARAM', str(exc),
            )
        except Exception as exc:
            self.logger.error(
                f'web handler error for {message_type}: {exc}',
                exc_info=True,
            )
            return self._error_response(
                request_id, 'HANDLER_ERROR', str(exc),
            )

    # ------------------------------------------------------------------
    # SQLite-backed session catalogue (CRUD)
    # ------------------------------------------------------------------

    async def _web_list_sessions(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Return every stored session, ordered by recency."""
        request_id = data.get('request_id')
        sessions = await self._sessions_db.list_sessions()
        return self._success_response(request_id, {
            'sessions': sessions,
            'total_count': len(sessions),
        })

    async def _web_get_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        sid = payload.get('id')
        if not sid:
            return self._error_response(
                request_id, 'MISSING_PARAM', 'id is required',
            )
        record = await self._sessions_db.get_session(sid)
        if record is None:
            return self._error_response(
                request_id, 'SESSION_NOT_FOUND',
                f'No stored session with id {sid}',
            )
        return self._success_response(request_id, {'session': record})

    async def _web_create_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Insert a new entry into the SQLite catalogue.

        The payload is validated first (so we surface "file not found"
        before writing the row), then inserted. Validation warnings are
        echoed alongside the created record so the frontend can show
        them without an extra round-trip.
        """
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        report = await SessionValidator.validate(payload)
        if not report.ok:
            return self._error_response(
                request_id, 'VALIDATION_FAILED',
                report.errors[0] if report.errors
                else 'Session file is invalid',
                description='; '.join(report.errors) or None,
            )

        # Normalise the path back into the payload so the DB and the
        # filesystem agree on the canonical representation.
        payload['session_file'] = report.session_file

        try:
            record = await self._sessions_db.create_session(payload)
        except ValueError as exc:
            return self._error_response(
                request_id, 'INVALID_PARAM', str(exc),
            )

        return self._success_response(request_id, {
            'session': record,
            'warnings': report.warnings,
        })

    async def _web_update_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Patch an existing catalogue entry. Only fields present in
        the payload are touched; everything else is preserved."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        sid = payload.get('id')
        if not sid:
            return self._error_response(
                request_id, 'MISSING_PARAM', 'id is required',
            )

        patch = {
            k: v for k, v in payload.items()
            if k != 'id'
        }

        # If the caller is updating the file path, re-validate it.
        if 'session_file' in patch:
            report = await SessionValidator.validate(patch)
            if not report.ok:
                return self._error_response(
                    request_id, 'VALIDATION_FAILED',
                    report.errors[0] if report.errors
                    else 'Session file is invalid',
                    description='; '.join(report.errors) or None,
                )
            patch['session_file'] = report.session_file

        try:
            record = await self._sessions_db.update_session(sid, patch)
        except ValueError as exc:
            return self._error_response(
                request_id, 'INVALID_PARAM', str(exc),
            )

        if record is None:
            return self._error_response(
                request_id, 'SESSION_NOT_FOUND',
                f'No stored session with id {sid}',
            )
        return self._success_response(request_id, {'session': record})

    async def _web_delete_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Remove a catalogue entry and optionally stop the running
        MTProto session that uses the same file."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        sid = payload.get('id')
        if not sid:
            return self._error_response(
                request_id, 'MISSING_PARAM', 'id is required',
            )

        record = await self._sessions_db.get_session(sid)
        if record is None:
            return self._error_response(
                request_id, 'SESSION_NOT_FOUND',
                f'No stored session with id {sid}',
            )

        # Optional: let go of the MTProto session running from the same
        # file so the picker stays in sync with reality.
        stop_running = bool(payload.get('stop_running', True))
        stopped_session_id: Optional[str] = None
        if stop_running:
            stopped_session_id = await asyncio.to_thread(
                self._release_running_session_for_file,
                record['session_file'],
                getattr(websocket, '_client_id', None),
            )

        removed = await self._sessions_db.delete_session(sid)
        if not removed:
            return self._error_response(
                request_id, 'SESSION_NOT_FOUND',
                f'No stored session with id {sid}',
            )

        return self._success_response(request_id, {
            'deleted': True,
            'id': sid,
            'stopped_session_id': stopped_session_id,
        })

    def _release_running_session_for_file(
        self, session_file: str, client_id: Optional[str],
    ) -> Optional[str]:
        """Release ``client_id``'s hold on the MTProto session running
        from ``session_file`` and return its ``session_id`` when that
        closed it.

        The session closes only when no other tab holds it (see
        ``_handle_destroy_session``). Best-effort — failures are logged
        and swallowed so the catalogue delete can still succeed."""
        try:
            from pathlib import Path
            norm = str(Path(session_file).resolve())
        except Exception:
            norm = session_file
        with self._sessions_lock:
            sid = self._file_index.get(norm)
        if not sid:
            return None
        try:
            result = self._handle_destroy_session(
                {'session_id': sid}, client_id)
            return sid if result.get('destroyed') else None
        except Exception as exc:
            self.logger.warning(
                f'failed to release running session {sid} '
                f'while deleting catalogue entry: {exc}'
            )
            return None

    async def _web_validate_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Run the cheap filesystem-only validator on a payload without
        persisting anything."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        report = await SessionValidator.validate(payload)
        return self._success_response(request_id, report.to_dict())

    # ------------------------------------------------------------------
    # MTProto session lifecycle
    # ------------------------------------------------------------------

    async def _web_start_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Start an MTProto session for a catalogue entry.

        The web client identifies the session it wants by its DB id;
        the device profile and proxy stored on the record become the
        defaults, and may be overridden inline via ``proxy`` /
        ``proxy_url`` / ``proxy_*``.
        """
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        client_id = getattr(websocket, '_client_id', None)
        if not client_id:
            return self._error_response(
                request_id, 'NO_CLIENT_ID',
                'web_start_session requires a websocket client',
            )

        db_id = payload.get('id')
        if not db_id:
            return self._error_response(
                request_id, 'MISSING_PARAM',
                'id (catalogue session id) is required',
            )

        record = await self._sessions_db.get_session(db_id)
        if record is None:
            return self._error_response(
                request_id, 'SESSION_NOT_FOUND',
                f'No stored session with id {db_id}',
            )

        # The frontend may inline-override proxy settings without
        # persisting them. Collect the override keys verbatim so
        # ``ProxyConfig.from_params`` can parse any of the supported
        # shapes (dict, URL, flattened fields).
        proxy_override: Dict[str, Any] = {}
        for key in (
            'proxy', 'proxy_url',
            'proxy_type', 'proxy_host', 'proxy_port',
            'proxy_username', 'proxy_password',
        ):
            if key in payload:
                proxy_override[key] = payload[key]

        try:
            result = await self.web_start_session(
                client_id=client_id,
                db_record=record,
                proxy_override=proxy_override or None,
            )
        except ValueError as exc:
            # api_data parsing / resolution failed before any MTProto
            # I/O — surface as a dedicated error code so the frontend
            # can prompt the user to fix the API descriptor instead of
            # blaming the session file.
            return self._error_response(
                request_id, 'INVALID_API_DATA', str(exc),
            )

        if not result.get('ok'):
            # A start failure often arrives as a raw MTProto error
            # ("messages.getDialogs: 406 AUTH_KEY_DUPLICATED"); the
            # builder recovers the stable code so the client can tell a
            # duplicated auth key from a dead network.
            return self._error_response_from_result(
                request_id, result, default_code='START_SESSION_ERROR',
            )

        # One-shot dynamic profile fetch. Default ON for the start
        # path so the picker has fresh display values without an
        # extra round-trip; the frontend can suppress this with
        # ``refresh_profile: false`` when it knows it will refresh
        # later (e.g. session reuse on a freshly opened tab).
        #
        # It is also what tells a signed-in session from one Telegram
        # no longer honours: starting a session opens a connection with
        # the stored auth key and asks nothing, so a revoked or expired
        # authorization only shows on the first request — this one.
        refresh = payload.get('refresh_profile', True)
        profile_snapshot: Optional[Dict[str, Any]] = None
        if refresh and result.get('session_id'):
            try:
                profile_snapshot = await self._refresh_account_profile(
                    db_id, result['session_id'],
                )
            except Exception as exc:
                return await self._refuse_unauthorized_start(
                    request_id, client_id, result, exc,
                )

        # Bump ``last_used_at`` so the picker can sort by recency.
        # Best-effort — failures are logged and do not block the
        # client.
        try:
            await self._sessions_db.touch_last_used(db_id)
        except Exception as exc:
            self.logger.debug(
                f'touch_last_used failed for {db_id}: {exc}'
            )

        # Prime the per-session global-reaction catalog so the
        # frontend can render the user-chat reaction picker without
        # a follow-up round-trip. Best-effort: failures are logged
        # and the session continues to operate with
        # ``available_reactions = None`` on the user-scope
        # ``get_entity_info`` response.
        if result.get('session_id'):
            asyncio.create_task(
                self._refresh_available_reactions(result['session_id'])
            )
            # Same treatment for the client-side ``help.getAppConfig``
            # snapshot — needed to resolve the global
            # ``reactions_uniq_max`` default when a peer hasn't
            # configured a custom ``reactions_limit``.
            asyncio.create_task(
                self._refresh_app_config(result['session_id'])
            )

        return self._success_response(request_id, {
            'id': db_id,
            'session_id': result.get('session_id'),
            'session_file': result.get('session_file'),
            'reused': result.get('reused', False),
            'proxy': result.get('proxy'),
            'profile': profile_snapshot,
            'api_data_source': result.get('_api_data_source'),
        })

    async def _refuse_unauthorized_start(
        self,
        request_id: Optional[str],
        client_id: Optional[str],
        result: Dict[str, Any],
        exc: Exception,
    ) -> Dict[str, Any]:
        """Answer a start whose session Telegram does not honour.

        The answer carries Telegram's code (``SESSION_REVOKED``,
        ``AUTH_KEY_UNREGISTERED``, …) so the client can tell the account
        is signed out from a network that failed. The session this
        start opened is stopped: it can answer nothing, and leaving it
        bound to the client would keep a dead connection per attempt. A
        session the start only reused belongs to whoever started it and
        is left to them.
        """
        session_id = result.get('session_id')
        self.logger.info(
            f'session {session_id} is not signed in, start refused: {exc}'
        )
        if session_id and not result.get('reused'):
            try:
                await self.web_stop_session(client_id, session_id)
            except Exception as stop_exc:
                self.logger.warning(
                    f'failed to stop session {session_id} after a refused '
                    f'start: {stop_exc}'
                )
        return self._error_response_from_result(
            request_id, {'ok': False, 'error': str(exc)},
            default_code='START_SESSION_ERROR',
        )

    async def _web_stop_session(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Stop a running MTProto session. Accepts either the runtime
        ``session_id`` produced by ``web_start_session`` or the DB
        ``id``; the latter is resolved to the live session via the
        file index."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        client_id = getattr(websocket, '_client_id', None)

        session_id = payload.get('session_id')
        if not session_id and payload.get('id'):
            record = await self._sessions_db.get_session(payload['id'])
            if record is None:
                return self._error_response(
                    request_id, 'SESSION_NOT_FOUND',
                    f'No stored session with id {payload["id"]}',
                )
            session_id = await asyncio.to_thread(
                self._resolve_session_id_for_file,
                record['session_file'],
            )

        if not session_id:
            return self._error_response(
                request_id, 'MISSING_PARAM',
                'session_id or id is required',
            )

        result = await self.web_stop_session(client_id, session_id)
        if not result.get('ok'):
            return self._error_response(
                request_id,
                result.get('error_code', 'DESTROY_SESSION_ERROR'),
                result.get('error', 'Unknown error'),
            )
        # ``destroyed: false`` -- the client let go, but another tab still
        # holds the session, so it keeps running.
        return self._success_response(request_id, {
            'stopped': True,
            'session_id': session_id,
            'destroyed': bool(result.get('destroyed', True)),
            'shared': bool(result.get('shared', False)),
        })

    def _resolve_session_id_for_file(
        self, session_file: str,
    ) -> Optional[str]:
        try:
            from pathlib import Path
            norm = str(Path(session_file).resolve())
        except Exception:
            norm = session_file
        with self._sessions_lock:
            return self._file_index.get(norm)

    async def _web_get_active_sessions(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """List every running MTProto session, with optional filtering
        to only the ones owned by the calling web client."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        only_mine = bool(payload.get('only_mine', False))
        client_id = getattr(websocket, '_client_id', None)

        own_ids = set()
        if only_mine and client_id:
            with self._sessions_lock:
                own_ids = set(self._client_sessions.get(client_id, set()))

        sessions = []
        for sid, sess in list(self.sessions.items()):
            if not sess.active:
                continue
            if only_mine and sid not in own_ids:
                continue
            sessions.append(self._summarize_session(sess))
        return self._success_response(request_id, {
            'sessions': sessions,
            'total_count': len(sessions),
            'client_id': client_id,
        })

    # ------------------------------------------------------------------
    # Updates — delegate to the existing subscription registry
    # ------------------------------------------------------------------

    async def _web_subscribe_updates(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Subscribe the calling tab to push updates of a running session:
        a single listener per session, fanned out to every tab."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        sess, sid = self._resolve_subscription_session(payload)
        if not sess or not sid:
            return self._error_response(
                request_id, 'NO_SESSION',
                'This account is not open',
            )

        client_id = getattr(websocket, '_client_id', None)
        if not client_id:
            return self._error_response(
                request_id, 'NO_CLIENT_ID',
                'web_subscribe_updates requires a websocket client',
            )

        try:
            with self._updates_lock:
                listener_was_new = sid not in self._updates_listeners
                self._ensure_updates_listener(sess)
                self._updates_subscribers.setdefault(sid, {})[client_id] = websocket
        except Exception as exc:
            self.logger.error(
                f'web_subscribe_updates failed for session {sid}: {exc}',
                exc_info=True,
            )
            return self._error_response(
                request_id, 'SUBSCRIBE_FAILED', str(exc),
            )

        # Warm the peer cache so reply enrichment has access_hashes ready
        # for the first push burst.
        if listener_was_new:
            asyncio.create_task(self._seed_resolver_for_updates(sess))

        return self._success_response(request_id, {
            'subscribed': True,
            'session_id': sid,
            'client_id': client_id,
        })

    async def _web_unsubscribe_updates(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Stop pushing updates for a session to this web client.

        ``all: true`` shortcuts the per-session lookup and drops every
        subscription owned by this client — used when the frontend
        navigates away or logs out."""
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        client_id = getattr(websocket, '_client_id', None)
        if not client_id:
            return self._error_response(
                request_id, 'NO_CLIENT_ID',
                'web_unsubscribe_updates requires a websocket client',
            )

        if payload.get('all'):
            self._drop_client_subscriptions(client_id)
            return self._success_response(request_id, {
                'unsubscribed': True,
                'client_id': client_id,
                'all': True,
            })

        _, sid = self._resolve_subscription_session(payload)
        if not sid:
            return self._error_response(
                request_id, 'NO_SESSION',
                'session_id is required (or pass "all": true)',
            )

        removed = self._unregister_updates_subscriber(sid, client_id)
        self._maybe_stop_listener(sid)
        return self._success_response(request_id, {
            'unsubscribed': removed,
            'session_id': sid,
            'client_id': client_id,
        })

    async def _web_get_updates_status(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        result = self._handle_get_updates_status(payload)
        return self._success_response(request_id, {
            'listeners': result.get('listeners', []),
            'total': result.get('total', 0),
        })

    # ------------------------------------------------------------------
    # Dynamic profile fetch — refreshes the cached display fields
    # against a live MTProto session.
    # ------------------------------------------------------------------

    async def _web_get_account_info(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Fetch the current account profile from Telegram and persist
        it as the catalogue's cached display fields.

        Accepts either:
          * ``session_id`` — the runtime id returned by
            ``web_start_session``.
          * ``id`` — the catalogue id; resolved to the running session
            via the file index. Returns ``NO_SESSION`` when the
            catalogue entry is not currently live.

        The handler always returns the freshly parsed profile fields,
        and updates the SQLite row when a catalogue id is in scope.
        """
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}

        db_id = payload.get('id')
        runtime_id = payload.get('session_id')

        if not runtime_id and db_id:
            record = await self._sessions_db.get_session(db_id)
            if record is None:
                return self._error_response(
                    request_id, 'SESSION_NOT_FOUND',
                    f'No stored session with id {db_id}',
                )
            runtime_id = await asyncio.to_thread(
                self._resolve_session_id_for_file,
                record['session_file'],
            )

        if not runtime_id:
            return self._error_response(
                request_id, 'NO_SESSION',
                'No running session for this account. '
                'Use web_start_session first.',
            )

        try:
            profile = await self.web_fetch_account_profile(runtime_id)
        except Exception as exc:
            self.logger.warning(
                f'web_get_account_info failed for {runtime_id}: {exc}'
            )
            return self._error_response(
                request_id, 'PROFILE_FETCH_FAILED', str(exc),
            )

        record_after: Optional[Dict[str, Any]] = None
        if db_id and profile:
            try:
                record_after = await self._sessions_db.apply_profile_snapshot(
                    db_id, profile,
                )
            except Exception as exc:
                self.logger.warning(
                    f'failed to persist profile snapshot for {db_id}: {exc}'
                )

        return self._success_response(request_id, {
            'id': db_id,
            'session_id': runtime_id,
            'profile': profile,
            'session': record_after,
        })

    async def _refresh_available_reactions(
        self, runtime_session_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Fetch ``messages.getAvailableReactions`` once and cache the
        result on the session.

        Used by ``_web_start_session`` to prime the global reaction
        catalog so the user-chat reaction picker doesn't have to wait
        for the round-trip when the frontend opens the first private
        DM. Best-effort — any failure is swallowed and logged at
        ``info`` level so the rest of the session start stays
        unaffected. Returns the cached envelope (the
        ``ChatReactions``-style ``{type, reactions}`` shape) so
        callers can use it immediately.
        """
        sess = self.sessions.get(runtime_session_id)
        if sess is None:
            return None

        def _fetch() -> Optional[Dict[str, Any]]:
            from multogram_messenger.telegram.actions.available_reactions import (
                get_available_reactions,
            )
            try:
                with sess.lock:
                    return get_available_reactions(sess.conn, hash_val=0)
            except Exception as exc:
                self.logger.info(
                    f"available reactions prime skipped for "
                    f"{runtime_session_id}: {exc}"
                )
                return None

        envelope = await asyncio.to_thread(_fetch)
        if envelope is None:
            return None

        # ``not_modified`` is meaningless on the very first fetch
        # (hash=0). Treat it as an empty list so the session caches
        # something rather than ``None``.
        if envelope.get("not_modified"):
            envelope = {"type": "some", "reactions": []}

        # Drop the not-yet-meaningful constructor / hash bookkeeping
        # before caching — the user-side response only cares about
        # the ``{type, reactions}`` envelope.
        cached = {
            "type":      envelope.get("type", "some"),
            "reactions": list(envelope.get("reactions") or []),
        }
        sess.available_reactions = cached
        self.logger.info(
            f"[telegram] available reactions cached for "
            f"{runtime_session_id}: {len(cached['reactions'])} entries"
        )
        return cached

    async def _refresh_app_config(
        self, runtime_session_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Fetch ``help.getAppConfig`` once and cache the relevant
        numeric defaults on the session.

        Used by ``_web_start_session`` to prime the global reaction
        cap (``reactions_uniq_max``) so the
        ``get_entity_info`` response can fall back to it when a
        channel hasn't configured a custom ``reactions_limit``.
        Best-effort — any failure is swallowed and the session keeps
        ``sess.app_config = None``; the entity handler will lazily
        retry on the first call that needs it.
        """
        sess = self.sessions.get(runtime_session_id)
        if sess is None:
            return None

        def _fetch() -> Optional[Dict[str, Any]]:
            from multogram_messenger.telegram.actions.app_config import (
                get_app_config,
            )
            try:
                with sess.lock:
                    return get_app_config(sess.conn, hash_val=0)
            except Exception as exc:
                self.logger.info(
                    f"app_config prime skipped for "
                    f"{runtime_session_id}: {exc}"
                )
                return None

        envelope = await asyncio.to_thread(_fetch)
        if envelope is None or envelope.get("not_modified"):
            # Nothing usable to cache — let the lazy refresh path
            # handle it on the next entity lookup.
            return None
        sess.app_config = envelope
        self.logger.info(
            f"[telegram] app_config cached for {runtime_session_id}: "
            f"reactions_uniq_max="
            f"{envelope.get('reactions_uniq_max', '?')}"
        )
        return envelope

    async def _refresh_account_profile(
        self, db_id: str, runtime_session_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Best-effort dynamic profile fetch invoked from
        ``web_start_session``. Failures are logged and swallowed —
        the user can still operate the session, and an explicit
        ``web_get_account_info`` call will surface any persistent
        issue.

        "Best-effort" covers a fetch that stalls as much as one that
        raises: this call sits in the start response path, and a
        datacentre that stops answering would otherwise hold the whole
        login open (see :data:`PROFILE_REFRESH_TIMEOUT`).

        The one failure that is not swallowed is an authorization error
        (``actions.error_registry.AUTHORIZATION_ERRORS``): the fetch is
        the session's first request, and Telegram refusing it for want
        of a sign-in means the session cannot be operated at all. It is
        raised for the start to report.
        """
        try:
            profile = await asyncio.wait_for(
                self.web_fetch_account_profile(runtime_session_id),
                timeout=PROFILE_REFRESH_TIMEOUT,
            )
        except asyncio.TimeoutError:
            # Only the wait ends here. The RPC runs on a worker thread
            # that cannot be cancelled, so it is left to finish or fail
            # on its own; the session it belongs to stays usable.
            self.logger.info(
                f'auto-refresh of account profile timed out for '
                f'{runtime_session_id} after {PROFILE_REFRESH_TIMEOUT}s'
            )
            return None
        except Exception as exc:
            from multogram_messenger.telegram.actions.error_registry import (
                is_authorization_error, parse_error_code,
            )
            if is_authorization_error(parse_error_code(str(exc))):
                raise
            self.logger.info(
                f'auto-refresh of account profile skipped for '
                f'{runtime_session_id}: {exc}'
            )
            return None
        if profile and db_id:
            try:
                await self._sessions_db.apply_profile_snapshot(db_id, profile)
            except Exception as exc:
                self.logger.warning(
                    f'failed to persist auto-refresh snapshot for '
                    f'{db_id}: {exc}'
                )
        return profile

    # ------------------------------------------------------------------
    # Cache — delegate to the existing media cache handlers
    # ------------------------------------------------------------------

    async def _web_get_cache_info(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        result = await asyncio.to_thread(
            self._handle_get_cache_info, payload,
        )
        if result.get('ok'):
            result.pop('ok', None)
            return self._success_response(request_id, result)
        return self._error_response_from_result(
            request_id, result, default_code='CACHE_INFO_ERROR',
        )

    async def _web_clear_cache(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        request_id = data.get('request_id')
        payload = data.get('payload', {}) or {}
        result = await asyncio.to_thread(
            self._handle_clear_cache, payload,
        )
        if result.get('ok'):
            result.pop('ok', None)
            return self._success_response(request_id, result)
        return self._error_response_from_result(
            request_id, result, default_code='CLEAR_CACHE_ERROR',
        )

    # ------------------------------------------------------------------
    # Stats
    # ------------------------------------------------------------------

    async def _web_get_statistics(
        self, data: Dict[str, Any], websocket,
    ) -> Dict[str, Any]:
        """Catalogue size, live sessions and the updates registry."""
        request_id = data.get('request_id')
        stored = await self._sessions_db.list_sessions()
        with self._updates_lock:
            updates_info = {
                'listeners': len(self._updates_listeners),
                'subscribed_sessions': len(self._updates_subscribers),
                'total_subscribers': sum(
                    len(b) for b in self._updates_subscribers.values()
                ),
            }
        return self._success_response(request_id, {
            'stored_sessions': len(stored),
            'active_sessions': len(self.sessions),
            'total_created': self.total_created,
            'total_destroyed': self.total_destroyed,
            'updates': updates_info,
        })
