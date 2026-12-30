"""Reply-preview enrichment for live updates.

Walks every dispatched ``update*Message`` payload, collects the entries
that carry a ``reply_to_msg_id`` but no ``reply_to``, and runs the same
batched fetch + per-id retry logic that ``parse_messages`` uses, off the
event loop on the dedicated media executor.

Tries every fetch path that could plausibly bypass per-message access
gates:

1. **``inputMessageReplyTo``** — the canonical reply-link path.
2. **``inputMessageID``** — direct fetch by parent id.
3. **``messages.getHistory``** — one-message slice anchored on each
   parent id.

Bounded by :attr:`UpdatesEnrichmentMixin._REPLY_ENRICH_TIMEOUT` so a
slow round-trip never blocks the broadcast queue.
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, List, Optional, Tuple

from multogram_messenger.telegram.session.model import TelegramSession


class UpdatesEnrichmentMixin:
    """Reply-preview enrichment + cache pump from request slices."""

    # Bounded wait so a slow enrichment never stalls the broadcast
    # queue. Sized for the steady-state — the resolver cache is
    # pre-seeded from ``messages.getDialogs`` on subscribe, so by the
    # time updates start arriving every active channel already has its
    # ``access_hash``. The reply-link RPC itself completes in well
    # under a second on a healthy link. A short ceiling keeps a slow /
    # contended ``sess.lock`` from queueing pushes behind a single
    # laggard fetch — when the timeout fires the affected entries
    # dispatch with the ``{ msg_id, available: false }`` stub and the
    # broadcast moves on, so the next message is not held up by the
    # previous one.
    _REPLY_ENRICH_TIMEOUT: float = 5.0

    async def _enrich_update_replies(
        self, session_id: str, payload: Dict[str, Any],
        raw: bytes = b'',
    ) -> None:
        """Best-effort reply-preview enrichment for live updates.

        Walks the dispatched payload, collects every ``update*Message``
        entry that carries a ``reply_to_msg_id`` but no ``reply_to``,
        and runs the same batched fetch + per-id retry logic that
        ``parse_messages`` uses, off the event loop on the dedicated
        media executor. Bounded by :attr:`_REPLY_ENRICH_TIMEOUT` so a
        slow round-trip never blocks the broadcast.

        ``raw`` is the source frame's bytes (the ``updates`` /
        ``updates.difference`` body). When supplied it is scanned for
        the wrapper's embedded chats/users vectors so the channel
        ``access_hash`` can be resolved without a separate
        ``channels.getChannels`` round-trip — typical case for cold
        listeners that haven't seen the peer through ``get_dialogs``.
        Any access_hash discovered this way is also seeded into the
        session resolver so subsequent enrichments hit the cache.
        """
        if not isinstance(payload, dict):
            return

        updates = payload.get('updates') or []
        if not updates:
            return

        # Pair each enrichable update with the data dict we mutate.
        targets: List[Tuple[str, Dict[str, Any]]] = []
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
            rid = data.get('reply_to_msg_id')
            if not isinstance(rid, int) or rid <= 0:
                continue
            if 'reply_to' in data:
                continue
            targets.append((ut, data))

        if not targets:
            return

        sess = self._get_session(session_id)
        if sess is None:
            # Session was destroyed between the listener's parse and
            # the broadcast. Surface stub markers so the contract
            # "every reply has a reply_to field" still holds.
            for _, data in targets:
                data['reply_to'] = self._make_stub_reply_to(
                    data, data['reply_to_msg_id'],
                )
            return

        loop = asyncio.get_running_loop()
        executor = self._media_executor
        try:
            await asyncio.wait_for(
                loop.run_in_executor(
                    executor, self._enrich_update_replies_sync,
                    sess, targets, raw,
                ),
                timeout=self._REPLY_ENRICH_TIMEOUT,
            )
        except asyncio.TimeoutError:
            self.logger.debug(
                "[telegram] reply enrichment timed out for session "
                f"{session_id} ({len(targets)} reply target(s))"
            )
            for _, data in targets:
                if 'reply_to' not in data:
                    data['reply_to'] = self._make_stub_reply_to(
                        data, data['reply_to_msg_id'],
                    )
        except Exception as exc:
            self.logger.debug(
                "[telegram] reply enrichment failed for session "
                f"{session_id}: {exc}"
            )
            for _, data in targets:
                if 'reply_to' not in data:
                    data['reply_to'] = self._make_stub_reply_to(
                        data, data['reply_to_msg_id'],
                    )

    def _enrich_update_replies_sync(
        self,
        sess: 'TelegramSession',
        targets: List[Tuple[str, Dict[str, Any]]],
        raw: bytes = b'',
    ) -> None:
        """Run on a worker thread — safe to acquire ``sess.lock``.

        Groups reply ids by peer (channel vs user/chat) so a single
        ``channels.getMessages`` covers every reply on the same
        channel, and a single ``messages.getMessages`` covers every
        reply across user / basic-chat peers in the slice.

        ``raw`` is the source frame's bytes; when supplied, the
        wrapper's embedded chats/users vectors are scanned for
        InputChannel-grade access_hashes so cold-cache lookups for the
        parent's channel still succeed (matches how the official
        Telegram client handles update bodies — every Update brings
        its peer info along with it).
        """
        from multogram_messenger.telegram.actions.parse_data import (
            _build_reply_preview,
        )
        from multogram_messenger.telegram.actions.peer import ResolvedPeer
        from multogram_messenger.telegram.actions._peer_lookup import (
            build_peer_lookup,
        )

        self.logger.debug(
            f"[telegram][enrich] session={sess.session_id[:8]} "
            f"targets={len(targets)} raw_len={len(raw)} "
            f"cache_size={len(sess.message_cache)}"
        )
        for idx, (ut, data) in enumerate(targets):
            self.logger.debug(
                f"[telegram][enrich]  target[{idx}]: update_type={ut} "
                f"msg_id={data.get('id')} "
                f"peer_id={data.get('peer_id')} "
                f"reply_to_msg_id={data.get('reply_to_msg_id')} "
                f"from_id={data.get('from_id')} "
                f"peer_type={(data.get('peer') or {}).get('type')}"
            )

        # First pass: serve every target whose parent is already in the
        # per-session message cache. The cache catches parents that
        # have passed through this listener as a prior push or diff
        # event, so the most failure-prone fetch path (channel
        # ``access_hash`` missing on a MIN-form push frame) is
        # sidestepped entirely. Targets that hit the cache are removed
        # from the RPC pool below.
        unresolved: List[Tuple[str, Dict[str, Any]]] = []
        for ut, data in targets:
            peer_id = data.get('peer_id')
            rid = data.get('reply_to_msg_id')
            cid = data.get('id')
            if not isinstance(peer_id, int) or not isinstance(rid, int):
                self.logger.debug(
                    f"[telegram][enrich] cache check skipped "
                    f"(missing peer_id/rid): peer_id={peer_id} rid={rid}"
                )
                unresolved.append((ut, data))
                continue
            parent = sess.message_cache.get(peer_id, rid)
            if parent is None:
                self.logger.debug(
                    f"[telegram][enrich] cache MISS for parent "
                    f"(peer_id={peer_id}, parent_id={rid}, "
                    f"child_id={cid}) — queuing for RPC"
                )
                unresolved.append((ut, data))
                continue
            self.logger.debug(
                f"[telegram][enrich] cache HIT for parent "
                f"(peer_id={peer_id}, parent_id={rid}, child_id={cid})"
            )
            try:
                data['reply_to'] = self._reply_preview_from_cached(parent)
            except Exception as exc:
                self.logger.warning(
                    f"[telegram][enrich] cached reply preview build "
                    f"failed for (peer_id={peer_id}, parent_id={rid}): "
                    f"{exc}"
                )
                unresolved.append((ut, data))

        if not unresolved:
            return

        # Build a peer-with-access-hash lookup from the wrapper's
        # embedded chats/users vectors (free — same bytes the listener
        # already received). The resolver cache has already been seeded
        # by ``_seed_resolver_from_frame`` upstream, so ``frame_lookup``
        # here is purely a fast path for the specific peer this
        # enrichment needs.
        frame_lookup: Dict[int, Dict[str, Any]] = {}
        if raw:
            try:
                frame_lookup = build_peer_lookup(raw)
            except Exception as exc:
                self.logger.debug(
                    f"[telegram] frame peer lookup failed: {exc}"
                )

        def _channel_input(chan_id: int) -> Optional['ResolvedPeer']:
            """Resolve a channel id to a ResolvedPeer with access_hash.

            Resolution order:

            1. **Resolver cache** — filled from every answer and update
               the session received, this frame included.
            2. **The frame's own chats** — a cold cache.
            3. **Active resolution** via the resolver's paginated
               dialog scan — last resort for genuinely unknown peers.
               Walks up to ``MAX_DIALOG_PAGES`` pages of
               ``messages.getDialogs``. Newly discovered access
               hashes are persisted back into the cache so future
               pushes skip this stage entirely.

            Returns ``None`` only when the peer is genuinely
            unreachable.
            """
            cached = sess.resolver._cache.get(f'id:{chan_id}')
            if (cached is not None and cached.peer_type == 'channel'
                    and cached.access_hash):
                self.logger.debug(
                    f"[telegram][enrich] _channel_input: "
                    f"{chan_id} resolved from resolver cache "
                    f"(access_hash={cached.access_hash})"
                )
                return cached

            descriptor = frame_lookup.get(chan_id)
            if (descriptor and descriptor.get('type') == 'channel'
                    and descriptor.get('access_hash')):
                self.logger.debug(
                    f"[telegram][enrich] _channel_input: {chan_id} "
                    f"resolved from frame_lookup (cache cold, "
                    f"access_hash={descriptor['access_hash']})"
                )
                return ResolvedPeer(
                    peer_type='channel',
                    id=chan_id,
                    access_hash=descriptor['access_hash'],
                )

            # Final fallback: trigger the resolver's paginated dialog
            # scan. Same code path the user's own ``parse_messages``
            # uses — proven to find peers anywhere in the user's dialog
            # list.
            self.logger.debug(
                f"[telegram][enrich] _channel_input: {chan_id} not in "
                f"frame or cache; running resolver.resolve() as fallback"
            )
            try:
                with sess.lock:
                    resolved = sess.resolver.resolve(chan_id)
            except Exception as exc:
                self.logger.warning(
                    f"[telegram] active resolve for channel {chan_id} "
                    f"failed: {exc}"
                )
                return None

            if (resolved is not None
                    and resolved.peer_type == 'channel'
                    and resolved.access_hash):
                self.logger.debug(
                    f"[telegram][enrich] _channel_input: {chan_id} "
                    f"resolved via dialog scan "
                    f"(access_hash={resolved.access_hash}) — caching"
                )
                # Persist the discovered access_hash so subsequent
                # pushes for the same channel skip the dialog scan.
                sess.resolver._cache[f'id:{chan_id}'] = resolved
                return resolved
            resolved_desc = (
                f"peer_type={resolved.peer_type}, "
                f"hash={resolved.access_hash}"
                if resolved else "None"
            )
            self.logger.warning(
                f"[telegram][enrich] _channel_input: {chan_id} "
                f"UNRESOLVABLE (resolver returned {resolved_desc})"
            )
            return None

        # Route by the **actual** peer type, not the update_type label.
        # The diff-poll path emits every new message as
        # ``updateNewMessage`` regardless of whether the peer is a
        # channel/megagroup or a user/basic chat — relying on the
        # label routes channel replies into ``messages.getMessages``,
        # which can't fetch channel posts and silently surfaces the
        # stub. Look up the peer's actual type from the frame's
        # embedded chats vector first, then the resolver cache.
        channel_groups: Dict[int, List[Dict[str, Any]]] = {}
        user_chat_targets: List[Dict[str, Any]] = []

        def _peer_is_channel(peer_id: int) -> bool:
            """Return True when ``peer_id`` resolves to a channel /
            megagroup. Checks the frame's embedded chats lookup first
            (always fresh) and falls back to the resolver cache."""
            descriptor = frame_lookup.get(peer_id)
            if descriptor and descriptor.get('type') == 'channel':
                return True
            cached = sess.resolver._cache.get(f'id:{peer_id}')
            if cached is not None and cached.peer_type == 'channel':
                return True
            return False

        for ut, data in unresolved:
            peer_id = data.get('peer_id')
            if not isinstance(peer_id, int) or peer_id == 0:
                continue
            # Trust the update_type label only as a hint; the actual
            # peer-type lookup wins so that diff-poll's
            # uniformly-labelled ``updateNewMessage`` events still
            # route channel replies through ``channels.getMessages``.
            if 'Channel' in ut or _peer_is_channel(peer_id):
                channel_groups.setdefault(peer_id, []).append(data)
            else:
                user_chat_targets.append(data)

        # ---- Channel replies ----
        # Fetch parents through ``inputMessageReplyTo`` — the canonical
        # path the official Telegram client uses. The server walks
        # each child's reply link and returns the parent, bypassing
        # the per-message access gate that rejects direct
        # ``inputMessageID`` fetches with ``CHANNEL_INVALID``
        # (forum-topic posts, pre-join history, restricted threads).
        self.logger.debug(
            f"[telegram][enrich] routed: "
            f"channel_groups={len(channel_groups)} "
            f"user_chat_targets={len(user_chat_targets)}"
        )
        for chan_id, items in channel_groups.items():
            cached = _channel_input(chan_id)
            if cached is None:
                # No access_hash anywhere — surface stubs and skip.
                self.logger.warning(
                    "[telegram] channel access_hash unavailable for "
                    f"reply enrichment (channel_id={chan_id}, "
                    f"replies={len(items)}); falling back to stub. "
                    "Run get_dialogs / parse_messages once for this "
                    "channel to seed the resolver cache."
                )
                for data in items:
                    data['reply_to'] = {
                        'msg_id': data['reply_to_msg_id'],
                        'available': False,
                    }
                continue

            # Collect distinct child ids; multiple replies can share
            # the same parent, so we deduplicate by parent id and send
            # one child id per parent.
            child_ids: List[int] = []
            seen_parents: set = set()
            seen_children: set = set()
            child_to_parent: Dict[int, int] = {}
            for data in items:
                cid = data.get('id')
                rid = data.get('reply_to_msg_id')
                if (not isinstance(cid, int) or cid <= 0
                        or not isinstance(rid, int) or rid <= 0):
                    continue
                if rid in seen_parents or cid in seen_children:
                    continue
                seen_parents.add(rid)
                seen_children.add(cid)
                child_ids.append(cid)
                child_to_parent[cid] = rid

            self.logger.debug(
                f"[telegram][enrich] channel {chan_id}: dispatching "
                f"reply-link RPC (access_hash={cached.access_hash}, "
                f"children={child_ids}, child→parent={child_to_parent})"
            )

            parent_by_id, parent_lookup = self._fetch_reply_parents_via_link(
                sess, cached, child_ids,
                child_to_parent=child_to_parent,
            )

            parent_summary = {
                pid: f"id={p.get('id')}, text_len={len(p.get('text', ''))}"
                for pid, p in parent_by_id.items()
            }
            self.logger.debug(
                f"[telegram][enrich] channel {chan_id}: RPC returned "
                f"{len(parent_by_id)} parent(s): {parent_summary}; "
                f"lookup peers={list(parent_lookup.keys())}"
            )

            for data in items:
                rid = data['reply_to_msg_id']
                parent = parent_by_id.get(rid)
                if parent:
                    try:
                        data['reply_to'] = _build_reply_preview(
                            parent, parent_lookup, fallback_lookup={},
                        )
                        self.logger.debug(
                            f"[telegram][enrich] channel {chan_id}: "
                            f"reply_to BUILT for parent_id={rid} "
                            f"(text_len="
                            f"{len(data['reply_to'].get('text', ''))})"
                        )
                    except Exception as exc:
                        self.logger.warning(
                            "[telegram] reply preview build failed "
                            f"(channel_id={chan_id}, parent_id={rid}): "
                            f"{exc}"
                        )
                        data['reply_to'] = {
                            'msg_id': rid, 'available': False,
                        }
                else:
                    # Look up this data's original update_type from the
                    # targets list for diagnostic context.
                    target_ut = next(
                        (ut for ut, td in targets if td is data),
                        '?',
                    )
                    self.logger.warning(
                        "[telegram] reply parent unfetchable via "
                        f"reply-link (channel_id={chan_id}, "
                        f"parent_id={rid}, child_id={data.get('id')}, "
                        f"update_type={target_ut}); "
                        f"server returned {len(parent_by_id)} parent(s) "
                        f"for {len(child_ids)} child(ren)"
                    )
                    data['reply_to'] = self._make_stub_reply_to(data, rid)

        # ---- User / basic-chat replies (one batch covers all) ----
        if user_chat_targets:
            # ``messages.getMessages`` doesn't need an InputChannel;
            # supply a ``user`` placeholder so the helper picks the
            # non-channel branch.
            placeholder = ResolvedPeer(peer_type='user', id=0, access_hash=0)
            child_ids = []
            seen_parents = set()
            seen_children = set()
            user_chat_child_to_parent: Dict[int, int] = {}
            for data in user_chat_targets:
                cid = data.get('id')
                rid = data.get('reply_to_msg_id')
                if (not isinstance(cid, int) or cid <= 0
                        or not isinstance(rid, int) or rid <= 0):
                    continue
                if rid in seen_parents or cid in seen_children:
                    continue
                seen_parents.add(rid)
                seen_children.add(cid)
                child_ids.append(cid)
                user_chat_child_to_parent[cid] = rid

            parent_by_id, parent_lookup = self._fetch_reply_parents_via_link(
                sess, placeholder, child_ids,
                child_to_parent=user_chat_child_to_parent,
            )
            for data in user_chat_targets:
                rid = data['reply_to_msg_id']
                parent = parent_by_id.get(rid)
                if parent:
                    try:
                        data['reply_to'] = _build_reply_preview(
                            parent, parent_lookup, fallback_lookup={},
                        )
                    except Exception:
                        data['reply_to'] = {
                            'msg_id': rid, 'available': False,
                        }
                else:
                    data['reply_to'] = self._make_stub_reply_to(data, rid)

    def _fetch_reply_parents_via_link(
        self,
        sess: 'TelegramSession',
        peer,
        child_msg_ids: List[int],
        child_to_parent: Optional[Dict[int, int]] = None,
    ) -> Tuple[Dict[int, Dict[str, Any]], Dict[int, Dict[str, Any]]]:
        """Resolve reply parents through Telegram, trying every fetch
        path that could plausibly bypass per-message access gates.

        Attempts in order, stopping on the first one that returns at
        least one usable parent:

        1. **``inputMessageReplyTo``** (children's ids, the canonical
           reply-link path). Proves access through the child message
           the caller already saw, so the server can serve parents
           that direct fetch would reject for forum-topic / pre-join
           reasons. Sometimes itself rejected with ``CHANNEL_INVALID``
           — Telegram's gate behaviour varies between megagroup
           configurations.

        2. **``inputMessageID``** (parent ids, direct fetch). Falls
           back here when the reply-link path failed wholesale.
           Useful for cases where the parent's *own* access gate
           accepts the request even though the reply chain does not.

        3. **``messages.getHistory``** (one-message slice anchored on
           the parent id). A different server-side code path that
           sometimes succeeds where the targeted ``channels.getMessages``
           variants fail — typically when the megagroup's listing
           gate is more permissive than its targeted-fetch gate.

        Each attempt logs its outcome at DEBUG / WARNING so the
        operator can see exactly which step recovered the parent.
        Returns ``(parent_by_id, parent_lookup)`` keyed by the
        parent's own id. Empty when every path failed; callers attach
        the ``{ msg_id, available: false }`` stub.

        ``child_to_parent`` is the optional mapping the caller built
        for diagnostics; when supplied the second / third attempts
        use it to derive the parent ids.
        """
        from multogram_messenger.telegram.actions.parse_data import (
            _fetch_reply_parents_batched, _fetch_reply_parent_via_history,
        )
        from multogram_messenger.telegram.tgnet.tl import schema as tl_schema

        if not child_msg_ids:
            return {}, {}

        # ---- Attempt 1: reply-link (canonical) ----
        try:
            with sess.lock:
                parents, lookup = _fetch_reply_parents_batched(
                    sess.conn, peer, child_msg_ids,
                    input_type=tl_schema.INPUT_MESSAGE_REPLY_TO,
                )
        except Exception as exc:
            self.logger.warning(
                "[telegram] reply-link fetch raised "
                f"(peer_type={peer.peer_type}, peer_id={peer.id}, "
                f"child_ids={child_msg_ids[:5]}): {exc}"
            )
            parents, lookup = {}, {}

        if parents:
            self.logger.debug(
                f"[telegram][enrich] attempt 1 (replyLink) succeeded "
                f"for peer_id={peer.id}: "
                f"{len(parents)} parent(s) recovered"
            )
            return parents, lookup

        # Without child_to_parent we cannot derive parent ids for the
        # fallback paths; surface what we have (empty).
        if not child_to_parent:
            return parents, lookup

        parent_ids = list({
            child_to_parent[c] for c in child_msg_ids
            if c in child_to_parent and child_to_parent[c] > 0
        })
        if not parent_ids:
            return parents, lookup

        # ---- Attempt 2: direct inputMessageID(parent) ----
        self.logger.info(
            f"[telegram][enrich] attempt 1 (replyLink) returned 0 "
            f"parents for peer_id={peer.id}; trying attempt 2 "
            f"(direct inputMessageID, parent_ids={parent_ids})"
        )
        try:
            with sess.lock:
                parents2, lookup2 = _fetch_reply_parents_batched(
                    sess.conn, peer, parent_ids,
                    input_type=tl_schema.INPUT_MESSAGE_ID,
                )
        except Exception as exc:
            self.logger.warning(
                "[telegram] direct fetch raised "
                f"(peer_id={peer.id}, parent_ids={parent_ids[:5]}): "
                f"{exc}"
            )
            parents2, lookup2 = {}, {}

        if parents2:
            self.logger.info(
                f"[telegram][enrich] attempt 2 (direct) succeeded for "
                f"peer_id={peer.id}: {len(parents2)} parent(s) recovered"
            )
            return parents2, lookup2

        # ---- Attempt 3: messages.getHistory anchored on each parent ----
        self.logger.info(
            f"[telegram][enrich] attempt 2 (direct) returned 0 "
            f"parents for peer_id={peer.id}; trying attempt 3 "
            f"(messages.getHistory per parent_id)"
        )
        recovered: Dict[int, Dict[str, Any]] = {}
        recovered_lookup: Dict[int, Dict[str, Any]] = {}
        for pid in parent_ids:
            try:
                with sess.lock:
                    parent, lookup3 = _fetch_reply_parent_via_history(
                        sess.conn, peer, pid,
                    )
            except Exception as exc:
                self.logger.warning(
                    "[telegram] history-slice fetch raised "
                    f"(peer_id={peer.id}, parent_id={pid}): {exc}"
                )
                continue
            if parent is not None:
                recovered[pid] = parent
                recovered_lookup.update(lookup3)
                self.logger.info(
                    f"[telegram][enrich] attempt 3 recovered "
                    f"parent_id={pid} via messages.getHistory"
                )

        return recovered, recovered_lookup

    @staticmethod
    def _make_stub_reply_to(
        data: Dict[str, Any], rid: int,
    ) -> Dict[str, Any]:
        """Build a ``reply_to`` stub for the cases where neither the
        cache nor the RPC could yield a parent.

        The stub always carries ``msg_id`` and ``available: false`` so
        the frontend can render a uniform "[Original message
        unavailable]" placeholder. When the wire reply header carried
        inline data — ``quote_text`` (the user's selected quote of the
        parent), ``reply_to_peer_id`` (the parent's actual peer when
        the reply targets a different chat), or ``reply_to_top_id``
        (the topic / thread root) — those fields are forwarded so the
        frontend can still surface meaningful context. The official
        Telegram client renders the same fields on its own
        unavailable-parent placeholder.
        """
        stub: Dict[str, Any] = {
            'msg_id': rid,
            'available': False,
        }
        if isinstance(data, dict):
            for k in ('quote_text', 'quote_offset',
                      'reply_to_peer_id', 'reply_to_peer_kind',
                      'reply_to_top_id'):
                if k in data:
                    stub[k] = data[k]
        return stub

    @staticmethod
    def _reply_preview_from_cached(
        parent: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Build a ``reply_to`` block from a cached parent message.

        Mirrors the shape returned by
        :func:`actions.parse_data._build_reply_preview`. Cached
        messages already carry ``peer`` and ``from`` descriptors
        attached at broadcast time, so the preview can be assembled
        without an extra peer-lookup walk over the original frame
        bytes.

        The author follows the same fallback rule the Telegram client
        uses — sender (``from``) wins; channel posts that arrive
        without ``from_id`` fall back to the channel itself
        (``peer``).
        """
        parent_peer = parent.get("peer")
        parent_from = parent.get("from")

        author = parent_from or parent_peer
        author_name = author.get("name") if author else None
        author_username = author.get("username") if author else None

        preview: Dict[str, Any] = {
            "msg_id": parent.get("id"),
            "text": parent.get("text", ""),
            "text_html": parent.get("text_html", ""),
            "date": parent.get("date"),
            "from_id": parent.get("from_id"),
            "peer_id": parent.get("peer_id"),
            "author_name": author_name,
            "author_username": author_username,
        }
        if parent.get("entities"):
            preview["entities"] = parent["entities"]
        if parent_peer:
            preview["peer"] = {
                "id":       parent_peer.get("id"),
                "type":     parent_peer.get("type"),
                "name":     parent_peer.get("name"),
                "username": parent_peer.get("username"),
            }
        if parent_from:
            preview["from"] = {
                "id":       parent_from.get("id"),
                "type":     parent_from.get("type"),
                "name":     parent_from.get("name"),
                "username": parent_from.get("username"),
            }
        if parent.get("media"):
            preview["media"] = parent["media"]
        return preview

    def _cache_messages_from_result(
        self, sess: 'TelegramSession', result: Any,
    ) -> None:
        """Capture every message + every embedded reply-parent from a
        request-driven slice into the per-session message cache.

        The listener-path enrichment consults this cache before paying
        for a ``channels.getMessages`` RPC, so anything the frontend
        has scrolled through becomes the warm fast-path for live
        replies that point into the same window. ``MessageCache``
        already validates required fields (peer_id / id) and silently
        drops malformed entries, so this helper can run unconditionally
        without per-call defensive checks.
        """
        if not isinstance(result, dict):
            return
        messages = result.get('messages') or []
        if not isinstance(messages, list):
            return
        for msg in messages:
            if not isinstance(msg, dict):
                continue
            try:
                sess.message_cache.store(msg)
            except Exception:
                pass
            # The inline ``reply_to`` block is shaped just like a
            # message dict (id ↔ msg_id, peer_id, from_id, text,
            # peer, from, ...). Cache it under the parent's own
            # (peer_id, msg_id) so a future reply that points at this
            # parent resolves locally.
            reply_to = msg.get('reply_to')
            if not isinstance(reply_to, dict) or reply_to.get('available') is False:
                continue
            parent_msg = self._reply_preview_to_message(reply_to)
            if parent_msg is not None:
                try:
                    sess.message_cache.store(parent_msg)
                except Exception:
                    pass

    @staticmethod
    def _reply_preview_to_message(
        preview: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """Convert a ``reply_to`` preview block back into a cacheable
        message dict.

        The preview keys ``msg_id`` / ``peer_id`` / ``from_id`` mirror
        a message's ``id`` / ``peer_id`` / ``from_id`` so the
        conversion is a small key rename. Returns ``None`` when the
        preview lacks the keys ``MessageCache`` requires for a valid
        cache entry.
        """
        msg_id = preview.get('msg_id')
        peer_id = preview.get('peer_id')
        if (not isinstance(msg_id, int) or msg_id <= 0
                or not isinstance(peer_id, int) or peer_id == 0):
            return None
        message: Dict[str, Any] = {
            'id': msg_id,
            'peer_id': peer_id,
            'from_id': preview.get('from_id'),
            'date': preview.get('date'),
            'text': preview.get('text', ''),
            'text_html': preview.get('text_html', ''),
        }
        if preview.get('entities'):
            message['entities'] = preview['entities']
        if preview.get('peer'):
            message['peer'] = preview['peer']
        if preview.get('from'):
            message['from'] = preview['from']
        if preview.get('media'):
            message['media'] = preview['media']
        return message
