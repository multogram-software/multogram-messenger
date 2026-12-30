"""
Live post counters — views, forwards and comments of channel posts.

Telegram does not push a channel post's counters as they change; the official
clients re-read them for the posts on screen with ``messages.getMessagesViews``
(``increment=false`` reads without counting a view). The same call backs the
comment button's count and unread mark here.

Usage::

    from actions.message_views import get_messages_views

    counters = get_messages_views(conn, "@channel", [40, 41, 42])
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetMessagesViews,
)
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_replies,
)

from multogram_messenger.telegram.actions._peer_lookup import (
    attach_replier_descriptors, build_peer_lookup,
)
from multogram_messenger.telegram.actions.action_errors import (
    build_action_error,
)
from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)

# Server cap on one getMessagesViews call.
MAX_VIEWS_BATCH = 100


def get_messages_views(conn: AuthConnection, target: str,
                       msg_ids: List[int],
                       resolver: Optional[PeerResolver] = None,
                       increment: bool = False) -> Dict[str, Any]:
    """Current counters of ``msg_ids`` in ``target``.

    Args:
        conn: Authenticated MTProto connection.
        target: The channel the posts live in.
        msg_ids: Post ids (at most :data:`MAX_VIEWS_BATCH`).
        resolver: Shared PeerResolver.
        increment: Count a view for each post, as opening them would.

    Returns:
        ``{"success": True, "target", "views": [{"id", "views"?,
        "forwards"?, "replies"?}, ...]}`` — one entry per requested id, in
        request order. ``replies`` has the shape of a message's ``replies``
        block, with ``recent_repliers`` carrying names when known.
    """
    ids = [int(mid) for mid in (msg_ids or []) if int(mid) > 0]
    if not ids:
        return build_action_error("MISSING_PARAMETER", target=target,
                                  missing=["msg_ids"])
    ids = ids[:MAX_VIEWS_BATCH]

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    req = GetMessagesViews(peer_bytes=peer.to_input_peer(), msg_ids=ids,
                           increment=increment)
    raw = check_rpc_result(conn.send(req.serialize()),
                           "messages.getMessagesViews")

    counters = _read_views(raw)
    if len(counters) != len(ids):
        log.warning("getMessagesViews answered %d entries for %d ids",
                    len(counters), len(ids))

    lookup = build_peer_lookup(raw)
    views: List[Dict[str, Any]] = []
    for mid, entry in zip(ids, counters):
        item: Dict[str, Any] = {"id": mid}
        item.update(entry)
        replies = item.get("replies")
        if replies:
            attach_replier_descriptors(replies, lookup)
        views.append(item)

    return {"success": True, "target": peer.to_dict(), "views": views}


def _read_views(raw: bytes) -> List[Dict[str, Any]]:
    """The entries of a ``messages.messageViews``, each with the counters it
    carries, in the order the posts were asked for."""
    answer = read_object(raw)
    entries = (answer.items("views", accept=lambda _entry: True)
               if answer is not None else [])
    out: List[Dict[str, Any]] = []
    for entry in entries:
        counters = {field: entry.get(field)
                    for field in ("views", "forwards") if field in entry}
        replies = describe_replies(entry.get("replies"))
        if replies:
            counters["replies"] = replies
        out.append(counters)
    return out
