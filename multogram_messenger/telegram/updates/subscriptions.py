"""Updates subscription registry — listener creation / teardown.

A single :class:`UpdatesListener` per session multiplexes Telegram's push
events to every interested frontend client; the mixin owns the
``session_id -> listener`` and ``session_id -> {client_id -> websocket}``
maps plus the helpers that resolve a request to its session, attach a
listener on first subscriber, drop subscribers, and stop listeners that
have lost every consumer.
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, List, Optional, Tuple

from multogram_messenger.telegram.session.model import TelegramSession


class UpdatesSubscriptionMixin:
    """Listener / subscriber registry for live updates."""

    def _resolve_subscription_session(
        self, params: Dict[str, Any],
    ) -> Tuple[Optional['TelegramSession'], Optional[str]]:
        """The (session, session_id) pair of an updates request, or
        ``(None, None)`` when that session is not open."""
        sid = params.get('session_id')
        sess = None
        if sid:
            sess = self._get_session(sid)
        return (sess, sid) if sess else (None, None)

    def _ensure_updates_listener(
        self, sess: 'TelegramSession',
    ):
        """Get or lazily create the listener for ``sess``.

        Caller must hold ``self._updates_lock`` so listener creation is
        serialised against subscriber registry changes.
        """
        from multogram_messenger.telegram.tgnet.updates_listener import (
            UpdatesListener,
        )

        listener = self._updates_listeners.get(sess.session_id)
        if listener is not None:
            return listener

        loop = self._loop or asyncio.get_event_loop()
        dispatch = self._build_listener_dispatch(sess.session_id)
        listener = UpdatesListener(
            session_id=sess.session_id,
            session_file=sess.session_file,
            profile=getattr(sess.conn, 'profile', None),
            proxy_config=sess.proxy_config,
            dispatch=dispatch,
            loop=loop,
        )
        self._updates_listeners[sess.session_id] = listener
        listener.start()
        self.logger.info(
            f"[telegram] updates listener started for session "
            f"{sess.session_id}"
        )
        return listener

    def _build_listener_dispatch(self, session_id: str):
        """Build the dispatch callback handed to ``UpdatesListener``.

        The listener calls this from its dedicated worker thread for
        every parsed update. The callback first pre-populates the
        per-session message cache from the payload (synchronously, on
        the listener thread) so that when several messages arrive in
        the same diff and one replies to another, the reply enrichment
        finds the parent regardless of broadcast ordering on the
        asyncio loop. It then dispatches a coroutine onto the event
        loop that fans the payload out to every registered
        subscriber websocket.
        """
        loop = self._loop

        def _dispatch(payload: Dict[str, Any], raw: bytes) -> None:
            target_loop = loop or self._loop
            if target_loop is None or target_loop.is_closed():
                return
            # Dedup: the diff-poll backstop re-fetches everything since
            # the last advanced ``pts``, so any message that was already
            # delivered via the live push path will appear in the next
            # diff response too. Skip the diff event when every
            # ``updateNew*`` it carries is already in the per-session
            # message cache (i.e. we have already broadcasted it).
            # Edit / non-message updates always pass through so
            # frontends still see them.
            if self._all_new_messages_already_dispatched(
                session_id, payload,
            ):
                return
            # Pre-cache the payload synchronously on the listener
            # thread. The broadcast layer runs on the asyncio loop and
            # can interleave events, so without this pre-pass a reply
            # dispatched before its parent would miss the cache and
            # fall back to RPC. ``MessageCache`` is thread-safe so the
            # listener-side write races neither the broadcast-side
            # read nor any concurrent action.
            try:
                self._cache_messages_from_payload(session_id, payload)
            except Exception as exc:
                self.logger.debug(
                    "[telegram] listener-side cache prefill failed for "
                    f"session {session_id}: {exc}"
                )
            try:
                asyncio.run_coroutine_threadsafe(
                    self._broadcast_update(session_id, payload, raw),
                    target_loop,
                )
            except RuntimeError:
                # Loop has been torn down — no-op so the worker thread
                # can wind down on its own without raising.
                pass

        return _dispatch

    def _all_new_messages_already_dispatched(
        self, session_id: str, payload: Dict[str, Any],
    ) -> bool:
        """Return True when every ``updateNew*`` in ``payload`` is
        already cached for the session.

        Used by the listener-side dedup to skip a diff-poll event whose
        every new-message update was already broadcast via the live
        push path. Returns False conservatively for any payload that
        carries a non-``updateNew*`` update (edits, deletes, typing,
        ...) so non-message events always reach the frontend, and for
        any payload missing the fields needed to check the cache.
        Cheap — pure synchronous dict / cache lookups.
        """
        if not isinstance(payload, dict):
            return False
        updates = payload.get('updates') or []
        if not updates:
            return False

        sess = self._get_session(session_id)
        if sess is None or not getattr(sess, 'message_cache', None):
            return False

        has_new = False
        for upd in updates:
            if not isinstance(upd, dict):
                return False
            ut = upd.get('update_type') or ''
            if ut not in ('updateNewMessage', 'updateNewChannelMessage'):
                return False
            data = upd.get('data')
            if not isinstance(data, dict):
                return False
            peer_id = data.get('peer_id')
            msg_id = data.get('id')
            if (not isinstance(peer_id, int) or peer_id == 0
                    or not isinstance(msg_id, int) or msg_id <= 0):
                return False
            if sess.message_cache.get(peer_id, msg_id) is None:
                return False
            has_new = True
        return has_new

    def _unregister_updates_subscriber(
        self, session_id: str, client_id: str,
    ) -> bool:
        """Remove a single subscriber. Returns ``True`` when removed."""
        with self._updates_lock:
            bucket = self._updates_subscribers.get(session_id)
            if not bucket:
                return False
            removed = bucket.pop(client_id, None) is not None
            if not bucket:
                self._updates_subscribers.pop(session_id, None)
        return removed

    def _maybe_stop_listener(self, session_id: str) -> None:
        """Tear down the listener for ``session_id`` if no subscribers
        remain. Idempotent."""
        with self._updates_lock:
            if self._updates_subscribers.get(session_id):
                return
            listener = self._updates_listeners.pop(session_id, None)
        if listener is None:
            return
        try:
            listener.stop()
        except Exception as exc:
            self.logger.error(
                f"[telegram] error stopping updates listener for "
                f"{session_id}: {exc}", exc_info=True,
            )
        else:
            self.logger.info(
                f"[telegram] updates listener stopped for session "
                f"{session_id}"
            )

    def _drop_client_subscriptions(self, client_id: Optional[str]) -> None:
        """Remove every subscription owned by ``client_id`` and stop
        any listener that has no remaining subscribers."""
        if not client_id:
            return
        with self._updates_lock:
            sessions_to_check: List[str] = []
            for sid, bucket in list(self._updates_subscribers.items()):
                if client_id in bucket:
                    bucket.pop(client_id, None)
                    if not bucket:
                        self._updates_subscribers.pop(sid, None)
                    sessions_to_check.append(sid)
        for sid in sessions_to_check:
            self._maybe_stop_listener(sid)
        # Also drop the focused-chat tracker so a reconnecting client
        # under the same id doesn't inherit a stale focus set.
        self._drop_open_chats_for_client(client_id)

    # ------------------------------------------------------------------
    # Focused-chat registry — populated by ``notify_chat_opened`` /
    # ``notify_chat_closed``. The module keeps one set per
    # (client_id, session_id) so per-client cleanup on disconnect can
    # release peer-specific bookkeeping without affecting siblings
    # that happen to share the session.
    # ------------------------------------------------------------------

    def _open_chats_state(self) -> Dict[str, Dict[str, set]]:
        """Lazily-created store: client_id -> session_id -> set of
        ``(peer_type, peer_id)`` tuples."""
        state = getattr(self, '_open_chats', None)
        if state is None:
            state = {}
            self._open_chats = state
        return state

    def _drop_open_chats_for_client(
        self, client_id: Optional[str],
    ) -> None:
        if not client_id:
            return
        with self._updates_lock:
            state = self._open_chats_state()
            state.pop(client_id, None)

    def _drop_session_subscriptions(self, session_id: str) -> None:
        """Drop every subscription for a destroyed session and stop the
        listener immediately. Used by ``_close_session``."""
        if not session_id:
            return
        with self._updates_lock:
            self._updates_subscribers.pop(session_id, None)
            listener = self._updates_listeners.pop(session_id, None)
        if listener is not None:
            try:
                listener.stop()
            except Exception as exc:
                self.logger.error(
                    f"[telegram] error stopping listener on session "
                    f"{session_id} destroy: {exc}", exc_info=True,
                )

    def _handle_get_updates_status(
        self, params: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Snapshot of every active updates listener.

        Reports the subscriber count and runtime stats per session so
        the frontend can build a debug panel without poking internals.
        """
        with self._updates_lock:
            listeners_snapshot = [
                {
                    **listener.snapshot(),
                    'subscribers': len(
                        self._updates_subscribers.get(sid, {})
                    ),
                }
                for sid, listener in self._updates_listeners.items()
            ]
        return {
            'ok': True,
            'listeners': listeners_snapshot,
            'total': len(listeners_snapshot),
        }
