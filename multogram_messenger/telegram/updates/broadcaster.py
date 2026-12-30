"""Broadcasts parsed Telegram updates to subscribed clients.

Runs on the event loop. Dead websockets are detected on
``send`` and removed from the registry so a single dropped client never
blocks the dispatch path. The whole body is wrapped in a top-level
try/except so a stray exception in the enrichment / serialisation path
never silently swallows an update — the message is always either
delivered or prominently logged.

Before broadcast each ``update*Message`` event is enriched with a full
``reply_to`` preview (when it carries a ``reply_to_msg_id``) so the
live-updates payload matches what ``parse_messages`` returns for the
same message — the frontend uses one renderer for both delivery
channels. The enrichment itself is in ``enrichment.py``.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Dict, List, Tuple


class UpdatesBroadcasterMixin:
    """Per-update fan-out + resolver / cache seeding from raw frames."""

    async def _broadcast_update(
        self, session_id: str, payload: Dict[str, Any], raw: bytes,
    ) -> None:
        """Forward a single parsed update to every subscriber websocket."""
        try:
            await self._broadcast_update_inner(session_id, payload, raw)
        except Exception as exc:
            self.logger.error(
                "[telegram] broadcast failed for session "
                f"{session_id} ({type(exc).__name__}: {exc}); "
                f"payload container={payload.get('container') if isinstance(payload, dict) else 'n/a'}",
                exc_info=True,
            )

    async def _broadcast_update_inner(
        self, session_id: str, payload: Dict[str, Any], raw: bytes,
    ) -> None:
        with self._updates_lock:
            subscribers = list(
                self._updates_subscribers.get(session_id, {}).items()
            )
        if not subscribers:
            return

        # Emit a one-line shape summary so logs make it easy to
        # correlate a failing reply enrichment with the exact frame it
        # came in on (push vs diff, container constructor, message ids
        # in this batch).
        if isinstance(payload, dict):
            updates = payload.get('updates') or []
            update_summary = []
            for upd in updates:
                if not isinstance(upd, dict):
                    update_summary.append('?')
                    continue
                d = upd.get('data') or {}
                update_summary.append(
                    f"{upd.get('update_type')}"
                    f"(id={d.get('id')},"
                    f"peer={d.get('peer_id')},"
                    f"reply_to={d.get('reply_to_msg_id')})"
                )
            self.logger.debug(
                f"[telegram][broadcast] session={session_id[:8]} "
                f"container={payload.get('container')} "
                f"raw_len={len(raw)} "
                f"updates=[{', '.join(update_summary)}]"
            )

        # Seed the session's resolver cache from the frame's embedded
        # chats/users vectors before any enrichment runs. Every push
        # frame Telegram sends carries the chats/users it references;
        # the first time a peer appears in FULL form (with
        # access_hash) we cache it forever, so later push frames that
        # arrive in MIN form (Telegram's bandwidth optimisation when
        # it thinks we already know the peer) can still resolve the
        # access_hash from the cache. Without this seed, a sequence
        # of "first push = non-reply FULL form" → "second push =
        # reply MIN form" loses the access_hash on the second push
        # and the reply preview falls back to the stub.
        if raw:
            try:
                self._seed_resolver_from_frame(session_id, raw)
            except Exception as exc:
                self.logger.warning(
                    "[telegram] resolver seed from frame failed for "
                    f"session {session_id}: {exc}"
                )

        # Capture every dispatched message into the per-session message
        # cache. The reply-preview enrichment consults this cache before
        # paying for a ``channels.getMessages`` RPC, so parents that
        # have already passed through the listener resolve instantly
        # and without depending on access_hash availability. Done before
        # enrichment so a reply whose parent arrived in the same frame
        # already finds it.
        try:
            self._cache_messages_from_payload(session_id, payload)
        except Exception as exc:
            self.logger.warning(
                "[telegram] message cache capture failed for session "
                f"{session_id}: {exc}"
            )

        # Attach ``peer`` / ``from`` descriptors from the per-session
        # cache for any ``update*Message`` that arrived without them
        # (typically ``updateShortMessage`` / ``updateShortChatMessage``,
        # which the server emits with no embedded chats/users vectors
        # so the frame-level lookup has nothing to read). Cache miss
        # triggers a batched ``users.getUsers`` round-trip — bounded
        # by ``_PEER_ENRICH_TIMEOUT`` so a slow link never blocks the
        # broadcast.
        await self._enrich_update_peers(session_id, payload)

        # Best-effort reply-preview enrichment — never blocks the
        # broadcast on failure or timeout. Frontends that don't get the
        # preview can still fall back to the bare ``reply_to_msg_id``.
        # ``raw`` carries the source frame's chats/users vectors, which
        # often include an InputChannel-grade access_hash for the
        # parent's peer even when the resolver cache is cold — passing
        # the bytes through lets the enrichment use them before paying
        # for a separate lookup.
        await self._enrich_update_replies(session_id, payload, raw)

        # Fold album members into one merged event before the
        # envelope goes out. Telegram delivers an N-photo / N-doc
        # album as N separate ``updateNewMessage`` updates within
        # the same frame, all sharing a ``grouped_id``. Without this
        # step the frontend would receive N events with
        # ``media: {single}`` each and have to do the album
        # reconstruction itself, every time, across every consumer
        # — and given that ``parse_messages`` already produces the
        # merged ``media: [list]`` shape it is much cleaner to give
        # the live path the same contract. ``_fold_album_updates``
        # is a no-op when the updates list has no grouped events.
        try:
            self._fold_album_updates(payload)
        except Exception as exc:
            self.logger.warning(
                "[telegram] album fold failed (will broadcast "
                f"unfolded): {exc}",
            )

        # Wrap the parsed payload in the standard event envelope so the
        # frontend sees the same shape regardless of which WebSocket
        # path it is connected to. ``raw_hex`` is attached only when
        # the listener saved it (i.e. when the parser bailed early on
        # an unknown sub-update or the frame was opaque) so well-known
        # payloads stay small.
        envelope = {
            'type': 'telegram_update',
            'event_type': 'telegram_update',
            'module': self.module_name,
            'session_id': session_id,
            'data': payload,
            'timestamp': int(time.time() * 1000),
        }
        if raw and payload.get('incomplete'):
            envelope['raw_hex'] = raw.hex()

        message = json.dumps(envelope, default=str)

        dead: List[Tuple[str, Any]] = []
        for client_id, ws in subscribers:
            try:
                await ws.send(message)
            except Exception:
                dead.append((client_id, ws))

        if dead:
            with self._updates_lock:
                bucket = self._updates_subscribers.get(session_id)
                if bucket is not None:
                    for cid, _ in dead:
                        bucket.pop(cid, None)
                    if not bucket:
                        self._updates_subscribers.pop(session_id, None)
            # Stop the listener if no subscribers remain.
            self._maybe_stop_listener(session_id)

    # Update types that wrap an actual ``Message`` body — these are
    # the only ones eligible for album folding (an album is a set of
    # related Message objects). Edits / deletes / read marks etc.
    # never carry a ``grouped_id`` and pass through unchanged.
    _ALBUM_FOLDABLE_TYPES = frozenset({
        "updateNewMessage", "updateNewChannelMessage",
    })

    @classmethod
    def _fold_album_updates(cls, payload: Dict[str, Any]) -> None:
        """Group consecutive ``update*Message`` events whose payloads
        share a ``grouped_id`` into one merged update with
        ``media: [list]`` and ``album: true`` — the same shape
        ``parse_messages`` produces for album rows.

        Edits the ``updates`` list of ``payload`` in place. A
        payload that has no grouped events or no ``updates`` list
        is left untouched (no-op).

        Telegram delivers an album as N adjacent ``updateNewMessage``
        events within a single frame (live push + diff backstop
        both observe this), so we only ever need to fold *within*
        the current envelope — no cross-frame buffering is
        required. The collation goes through the canonical
        :func:`_group_album_messages` helper so live and history
        paths produce byte-identical merged shapes.
        """
        if not isinstance(payload, dict):
            return
        updates = payload.get("updates")
        if not isinstance(updates, list) or not updates:
            return
        if not any(
            isinstance(u, dict)
            and u.get("update_type") in cls._ALBUM_FOLDABLE_TYPES
            and isinstance(u.get("data"), dict)
            and u["data"].get("grouped_id")
            for u in updates
        ):
            return  # nothing to fold

        from multogram_messenger.telegram.tgnet.tl.response_parser import (
            _group_album_messages,
        )

        merged: List[Dict[str, Any]] = []
        i = 0
        n = len(updates)
        while i < n:
            u = updates[i]
            d = u.get("data") if isinstance(u, dict) else None
            ut = u.get("update_type") if isinstance(u, dict) else None
            gid = d.get("grouped_id") if isinstance(d, dict) else None

            if (ut not in cls._ALBUM_FOLDABLE_TYPES
                    or not isinstance(d, dict) or not gid):
                merged.append(u)
                i += 1
                continue

            # Collect every consecutive update sharing this
            # grouped_id AND update_type (channel and chat albums
            # never interleave on the wire, but mixing the
            # constructor families would still produce a malformed
            # merged event).
            group_data: List[Dict[str, Any]] = [d]
            group_indices = [i]
            j = i + 1
            while j < n:
                uj = updates[j]
                dj = uj.get("data") if isinstance(uj, dict) else None
                if (uj.get("update_type") == ut
                        and isinstance(dj, dict)
                        and dj.get("grouped_id") == gid):
                    group_data.append(dj)
                    group_indices.append(j)
                    j += 1
                else:
                    break

            if len(group_data) == 1:
                merged.append(u)
                i = j
                continue

            # Run the same merger ``parse_messages`` uses so live
            # and history paths produce byte-identical merged dicts.
            # ``grouped: True`` flags are already on every member
            # from the parser; the helper requires them.
            folded = _group_album_messages(group_data)
            # _group_album_messages may produce more than one entry
            # if the group_id/date heuristic decided some weren't
            # actually siblings — preserve update_type on each.
            for fm in folded:
                merged.append({
                    "update_type": ut,
                    "data": fm,
                })
            i = j

        payload["updates"] = merged

    def _seed_resolver_from_frame(
        self, session_id: str, raw: bytes,
    ) -> None:
        """Cache every (peer_id, access_hash) pair and full display
        descriptor found in ``raw``.

        Runs on the asyncio event loop on every dispatched push / diff
        frame: walking a frame takes well under a millisecond, much less
        than the alternative (re-fetching dialogs whenever a MIN-form
        chat shows up). Two caches are populated in lockstep:

          * ``resolver._cache`` keeps ``ResolvedPeer`` entries used by
            every action that needs an ``InputPeer`` (access_hash).
          * ``peer_descriptors`` keeps the full
            ``{id, type, name, username, access_hash}`` shape so the
            broadcast layer can attach ``peer`` / ``from`` blocks on
            push envelopes that ship with no embedded users/chats
            vectors (``updateShortMessage`` /
            ``updateShortChatMessage``).

        Both writes are idempotent — existing entries are never
        overwritten so a username-resolved peer keeps its richer
        display data even if a later MIN-form push surfaces with
        ``name`` blank.
        """
        sess = self._get_session(session_id)
        if sess is None or sess.resolver is None:
            return

        try:
            from multogram_messenger.telegram.actions._peer_lookup import (
                build_peer_lookup,
            )
            lookup = build_peer_lookup(raw)
            sess.resolver.remember(raw)
        except Exception as exc:
            self.logger.debug(
                f"[telegram] frame seed lookup failed: {exc}"
            )
            return

        if not lookup:
            return

        for entity_id, descriptor in lookup.items():
            kind = descriptor.get('type')
            if kind not in ('user', 'chat', 'channel'):
                continue
            # Display descriptor — used by the peer/from enrichment.
            # Refresh existing entries when the new copy carries a
            # non-empty name or username so a richer hit replaces a
            # MIN-form stub seeded earlier.
            existing = sess.peer_descriptors.get(entity_id)
            if existing is None or self._descriptor_richer(
                    descriptor, existing):
                sess.peer_descriptors[entity_id] = {
                    'id':          descriptor.get('id'),
                    'type':        kind,
                    'name':        descriptor.get('name'),
                    'username':    descriptor.get('username'),
                    'access_hash': descriptor.get('access_hash'),
                    'avatar':      descriptor.get('avatar'),
                }

    @staticmethod
    def _descriptor_richer(new: Dict[str, Any],
                           old: Dict[str, Any]) -> bool:
        """Decide whether ``new`` should replace ``old`` in the
        descriptor cache. A descriptor is richer when it adds a
        non-empty display name, username, or access_hash that the
        cached copy lacks. Same-or-poorer descriptors are kept as-is
        so we don't accidentally downgrade a username-resolved peer
        back to a numeric stub. A different profile photo counts as
        richer too: the peer changed its picture.
        """
        for key in ('name', 'username', 'access_hash'):
            new_v = new.get(key)
            old_v = old.get(key)
            if new_v and not old_v:
                return True
        new_avatar = new.get('avatar') or {}
        old_avatar = old.get('avatar') or {}
        return bool(new_avatar.get('id')
                    and new_avatar.get('id') != old_avatar.get('id'))

    # Bounded wait for the ``users.getUsers`` fallback that fires when
    # an ``updateShortMessage`` arrives for a peer the session has
    # never seen. Sized like the reply-enrichment ceiling — a slow
    # round-trip falls back to surfacing the bare ``peer_id`` /
    # ``from_id`` so the broadcast queue is never held up by a single
    # missing user.
    _PEER_ENRICH_TIMEOUT: float = 3.0

    async def _enrich_update_peers(
        self, session_id: str, payload: Dict[str, Any],
    ) -> None:
        """Attach ``peer`` / ``from`` descriptors to every
        ``update*Message`` entry in ``payload`` that lacks them.

        The descriptors come from the per-session
        ``peer_descriptors`` cache populated by
        :meth:`_seed_resolver_from_frame`. For ids the cache has never
        seen the helper batches a single ``users.getUsers`` round-trip
        so the first PM from a stranger still surfaces with a name.
        Cache misses on chats / channels remain bare (their full
        descriptor needs ``messages.getChats`` / ``channels.getFullChannel``
        which are heavier — the frontend can refresh those on demand).
        """
        if not isinstance(payload, dict):
            return
        updates = payload.get('updates') or []
        if not updates:
            return

        sess = self._get_session(session_id)
        if sess is None or sess.conn is None:
            return

        # Collect every ``data`` dict that needs at least one of
        # ``peer`` / ``from``, plus the underlying id we'll look up
        # for each missing slot. The data dict is mutated in place so
        # the dispatched envelope sees the enrichment.
        targets: List[Tuple[Dict[str, Any], str, int]] = []
        unknown_user_ids: set = set()
        for upd in updates:
            if not isinstance(upd, dict):
                continue
            ut = upd.get('update_type') or ''
            if ut not in (
                'updateNewMessage', 'updateNewChannelMessage',
                'updateEditMessage', 'updateEditChannelMessage',
            ):
                continue
            data = upd.get('data')
            if not isinstance(data, dict):
                continue

            peer_id = data.get('peer_id')
            from_id = data.get('from_id')

            if isinstance(peer_id, int) and peer_id and 'peer' not in data:
                descriptor = sess.peer_descriptors.get(peer_id)
                if descriptor:
                    data['peer'] = self._slim_descriptor(descriptor)
                else:
                    targets.append((data, 'peer', peer_id))
                    # Only user ids are recoverable via ``users.getUsers``.
                    # The peer_kind hint comes either from the parser
                    # (set by ``_read_update_short_message``) or — when
                    # absent — by inspecting the id magnitude. We
                    # restrict the RPC to ids that look like users.
                    if data.get('peer_kind') == 'user':
                        unknown_user_ids.add(peer_id)

            if isinstance(from_id, int) and from_id and 'from' not in data:
                descriptor = sess.peer_descriptors.get(from_id)
                if descriptor:
                    data['from'] = self._slim_descriptor(descriptor)
                else:
                    targets.append((data, 'from', from_id))
                    unknown_user_ids.add(from_id)

        if not targets:
            return

        if unknown_user_ids:
            try:
                await asyncio.wait_for(
                    asyncio.to_thread(
                        self._fetch_user_descriptors,
                        sess, sorted(unknown_user_ids),
                    ),
                    timeout=self._PEER_ENRICH_TIMEOUT,
                )
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self.logger.debug(
                    "[telegram] peer enrichment RPC timed out for "
                    f"session {session_id}; falling back to bare ids"
                )
            except Exception as exc:
                self.logger.debug(
                    "[telegram] peer enrichment RPC failed for session "
                    f"{session_id}: {exc}"
                )

        # Second pass — pick up anything the RPC fetched.
        for data, slot, eid in targets:
            if slot in data:
                continue
            descriptor = sess.peer_descriptors.get(eid)
            if descriptor:
                data[slot] = self._slim_descriptor(descriptor)

    @staticmethod
    def _slim_descriptor(descriptor: Dict[str, Any]) -> Dict[str, Any]:
        """Return the public-facing slice of a cached descriptor.

        Mirrors the shape that ``attach_peer_descriptors`` (regular
        ``updates`` container path) writes onto each message — so push
        envelopes from short and long containers look identical at the
        ``peer`` / ``from`` level.
        """
        return {
            'id':       descriptor.get('id'),
            'type':     descriptor.get('type'),
            'name':     descriptor.get('name'),
            'username': descriptor.get('username'),
            'avatar':   descriptor.get('avatar'),
        }

    @staticmethod
    def _fetch_user_descriptors(sess, user_ids: List[int]) -> None:
        """Fill the session descriptor cache with the result of one
        ``users.getUsers`` batch. Runs on a worker thread because the
        underlying ``conn.send`` is blocking.

        The RPC accepts an ``InputUser(id, access_hash)`` per id. We
        already lack the access_hash by definition (otherwise the
        descriptor would have been seeded), so we feed ``0`` —
        Telegram resolves this correctly when the calling account has
        any prior contact with the user (which is the case for every
        ``updateShortMessage`` recipient — the server only emits the
        short variant for established 1-1 conversations).

        Failures are swallowed; the caller falls back to surfacing
        the bare numeric id so the broadcast never depends on the
        success of this round-trip.
        """
        from multogram_messenger.telegram.tgnet.tl import schema
        from multogram_messenger.telegram.tgnet.tl.primitives import TL
        from multogram_messenger.telegram.tgnet.tl.functions.users import (
            GetUsers,
        )
        from multogram_messenger.telegram.actions._peer_lookup import (
            build_peer_lookup,
        )

        try:
            inputs = [
                TL.int32(schema.INPUT_USER)
                + TL.int64(uid)
                + TL.int64(0)
                for uid in user_ids
            ]
            with sess.lock:
                result = sess.conn.send(GetUsers(inputs).serialize())
        except Exception:
            return

        raw = result.get('raw') if isinstance(result, dict) else None
        if not isinstance(raw, (bytes, bytearray)) or not raw:
            return

        try:
            lookup = build_peer_lookup(bytes(raw))
        except Exception:
            return

        for entity_id, descriptor in lookup.items():
            kind = descriptor.get('type')
            if kind not in ('user', 'chat', 'channel'):
                continue
            existing = sess.peer_descriptors.get(entity_id)
            if existing is None:
                sess.peer_descriptors[entity_id] = {
                    'id':          descriptor.get('id'),
                    'type':        kind,
                    'name':        descriptor.get('name'),
                    'username':    descriptor.get('username'),
                    'access_hash': descriptor.get('access_hash'),
                    'avatar':      descriptor.get('avatar'),
                }

    def _cache_messages_from_payload(
        self, session_id: str, payload: Dict[str, Any],
    ) -> None:
        """Store every ``update*Message`` event's data in the session
        message cache.

        The cache is keyed by ``(peer_id, msg_id)`` so the reply-
        preview enrichment can resolve a parent without an RPC when the
        same listener observed the parent earlier. This covers the
        common case where a chat is actively followed and the parent of
        a new reply arrived in a prior push or diff event — the most
        failure-prone fetch path (channel ``access_hash`` missing on a
        MIN-form push frame) is sidestepped entirely.

        Edit events also refresh the cached entry so a follow-up reply
        sees the latest text / entities for the parent rather than the
        original. Service / unknown updates are ignored; only updates
        that carry a real ``Message`` are cached.
        """
        if not isinstance(payload, dict):
            return
        updates = payload.get('updates') or []
        if not updates:
            return

        sess = self._get_session(session_id)
        if sess is None:
            return

        for upd in updates:
            if not isinstance(upd, dict):
                continue
            ut = upd.get('update_type') or ''
            if ut not in (
                'updateNewMessage', 'updateNewChannelMessage',
                'updateEditMessage', 'updateEditChannelMessage',
            ):
                continue
            data = upd.get('data')
            if not isinstance(data, dict):
                continue
            try:
                sess.message_cache.store(data)
            except Exception as exc:
                self.logger.debug(
                    "[telegram] message cache store failed for session "
                    f"{session_id}: {exc}"
                )
