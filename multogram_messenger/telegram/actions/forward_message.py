"""
Forward messages from one peer to another.

Supports hybrid message lookup: msg_id, date, search_text, keywords.

Usage::

    from actions.forward_message import forward_message

    # By msg_id
    forward_message(conn, source="@channel", dest="@group", msg_id=42)

    # By date
    forward_message(conn, source="+380...", dest="+128...", date=1777818849)

    # By keywords
    forward_message(conn, source="+380...", dest="+128...", keywords=["dinner"])

    # By message link (msg id parsed from the source link)
    forward_message(conn, source="https://t.me/channel/123", dest="@user")
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Tuple, Union

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    ForwardMessages,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


def forward_message(conn: AuthConnection, source: str, dest: str,
                    resolver: PeerResolver = None,
                    msg_id: int = 0,
                    msg_ids: Union[List[int], int] = None,
                    date: int = 0,
                    search_text: str = "",
                    keywords: List[str] = None,
                    silent: bool = False,
                    drop_author: bool = False) -> Dict[str, Any]:
    """Forward one or more messages from source to destination.

    Supports hybrid lookup to find the message(s) to forward.

    Args:
        conn: Authenticated MTProto connection.
        source: Source peer (where messages are).
        dest: Destination peer (where to forward).
        resolver: Shared PeerResolver.
        msg_id: Single message ID to forward.
        msg_ids: Multiple message IDs to forward (direct).
        date: Server timestamp to find message.
        search_text: Text content to match.
        keywords: Keywords that must all be present.
        silent: Send without notification.
        drop_author: Hide the original author.
    """
    resolver = resolver or PeerResolver(conn)
    source_peer = resolver.resolve(source)
    dest_peer = resolver.resolve(dest)

    # Resolve message IDs
    resolved_ids = []

    if msg_ids:
        # Direct msg_ids provided — use as-is
        if isinstance(msg_ids, int):
            resolved_ids = [msg_ids]
        else:
            resolved_ids = [i for i in msg_ids if i]
    elif msg_id or date or search_text or keywords:
        # Hybrid lookup for single message
        resolved = _resolve_reply_msg_id(
            conn, source_peer, resolver,
            msg_id=msg_id, date=date,
            search_text=search_text, keywords=keywords,
        )
        if resolved:
            resolved_ids = [resolved]
    elif source_peer.msg_id:
        # No explicit lookup parameter was given, but the source was
        # passed as a message link (e.g. "t.me/<channel>/123"). The
        # resolver already parsed the trailing message id into
        # ``source_peer.msg_id``; for channel/post links it is the
        # channel's absolute id (identical across accounts), so it can
        # be forwarded directly without scanning history.
        resolved_ids = [source_peer.msg_id]

    if not resolved_ids:
        return {
            "success": False,
            "error": "Message not found in chat history",
            "error_code": "MESSAGE_NOT_FOUND",
            "lookup": {
                "msg_id": msg_id,
                "msg_ids": msg_ids,
                "link_msg_id": source_peer.msg_id,
                "date": date,
                "search_text": search_text,
                "keywords": keywords,
            },
        }

    log.info("Forwarding %d message(s) from %s -> %s",
             len(resolved_ids), source_peer.peer_type, dest_peer.peer_type)

    req = ForwardMessages(
        from_peer_bytes=source_peer.to_input_peer(),
        to_peer_bytes=dest_peer.to_input_peer(),
        msg_ids=resolved_ids,
        silent=silent,
        drop_author=drop_author,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.forwardMessages")
    sent_ids, sent_date = _read_forwarded(raw)

    return {
        "success": True,
        "source": source_peer.to_dict(),
        "dest": dest_peer.to_dict(),
        "msg_ids": resolved_ids,
        "sent_ids": sent_ids,
        "date": sent_date,
    }


def _read_forwarded(raw: bytes) -> Tuple[List[int], int]:
    """Ids and date of the copies ``messages.forwardMessages`` created.

    The answer is an ``Updates`` vector: an ``updateMessageID`` per copy
    (its new id), then the copies as ``updateNewMessage`` /
    ``updateNewChannelMessage``, which carry the date. Returns the ids in
    ascending order and the date, or ``([], 0)`` for an answer that holds
    neither -- the forward itself succeeded either way.
    """
    from multogram_messenger.telegram.actions.updates_parser import parse_frame

    parsed = parse_frame(raw) if raw else None
    ids = set()
    date = 0
    for update in (parsed or {}).get("updates") or []:
        if not isinstance(update, dict):
            continue
        data = update.get("data") or {}
        kind = update.get("update_type")
        if kind == "updateMessageID":
            msg_id = data.get("message_id")
        elif kind in ("updateNewMessage", "updateNewChannelMessage"):
            msg_id = data.get("id")
            if not date and isinstance(data.get("date"), int):
                date = data["date"]
        else:
            continue
        if isinstance(msg_id, int) and msg_id > 0:
            ids.add(msg_id)
    return sorted(ids), date
