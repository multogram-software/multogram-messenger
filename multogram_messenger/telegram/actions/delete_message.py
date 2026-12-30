"""
Delete a message (or several) using the same hybrid lookup as
``edit_message`` / ``reply_message``.

Lookup priority (any subset can be supplied — they are combined as
search criteria, not a strict OR):
  1. ``msg_ids`` — explicit list of IDs (current session)
  2. ``msg_id`` — single ID (current session)
  3. ``date`` — server timestamp
  4. ``search_text`` — text content match
  5. ``keywords`` — list of keywords that must all be present

For channels/supergroups the call is dispatched through
``channels.deleteMessages`` because the plain ``messages.deleteMessages``
rejects channel ids with ``MESSAGE_ID_INVALID``.

Usage::

    from actions.delete_message import delete_message

    delete_message(conn, "@chat", msg_id=42)
    delete_message(conn, "@chat", msg_ids=[42, 43, 44])
    delete_message(conn, "@chat", search_text="oops", revoke=True)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    DeleteMessages, GetHistory,
)
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    DeleteMessages as ChannelDeleteMessages,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import read_messages

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


# How many messages to fetch around a delete target when expanding
# album membership. Telegram caps an album at 10 items in the official
# clients, so a 32-message window comfortably covers any album that
# touches the requested IDs even when several distinct albums share
# the same neighbourhood.
_ALBUM_EXPAND_WINDOW = 32


def _expand_album_msg_ids(conn: AuthConnection, peer,
                          msg_ids: List[int]) -> List[int]:
    """Expand a delete-target list so every album that any input id
    belongs to is deleted in full.

    Telegram albums are N messages with the same ``grouped_id`` and
    consecutive ``msg_id`` values. Deleting only some of them leaves
    an orphaned album behind — the surviving members still render
    with the original layout slots but missing the deleted photos,
    which is what the user is reporting. The fix is to look each
    target up in history, read its ``grouped_id``, and pull in every
    sibling that shares the same id before issuing
    ``messages.deleteMessages``.

    Single (non-album) messages pass through unchanged, so the cost
    of the lookup is bounded by one ``messages.getHistory`` call per
    delete request, regardless of how many ids are listed.
    """
    if not msg_ids:
        return msg_ids

    requested = set(msg_ids)
    highest = max(requested)

    # ``offset_id`` is exclusive — getHistory returns ids strictly
    # less than it, ordered newest first. Bumping by half the window
    # centres the slice on the requested ids so the album members
    # straddling the highest id (typically a 2–10 message run sent
    # in one upload burst) are captured.
    half_window = _ALBUM_EXPAND_WINDOW // 2
    offset_id = highest + half_window

    try:
        req = GetHistory(
            peer_bytes=peer.to_input_peer(),
            offset_id=offset_id,
            offset_date=0, add_offset=0,
            limit=_ALBUM_EXPAND_WINDOW,
            max_id=0, min_id=0,
        )
        result = conn.send(req.serialize())
        raw = result.get("raw", b"") if isinstance(result, dict) else b""
        if not raw:
            return list(requested)
    except Exception as exc:
        # Lookup failures must not block the delete itself — fall back
        # to the literal id list the caller gave us.
        log.warning("Album expand lookup failed: %s", exc)
        return list(requested)

    # Index every message in the window by grouped_id so we can
    # discover all siblings of a requested member in one pass.
    members_by_gid: Dict[str, set] = {}
    gid_by_msg: Dict[int, str] = {}
    for message in read_messages(raw):
        gid = message.get("grouped_id")
        if gid is None:
            continue
        gid_by_msg[message["id"]] = gid
        members_by_gid.setdefault(gid, set()).add(message["id"])

    expanded = set(requested)
    for mid in requested:
        gid = gid_by_msg.get(mid)
        if gid:
            siblings = members_by_gid.get(gid)
            if siblings:
                expanded.update(siblings)

    added = expanded - requested
    if added:
        log.info(
            "delete_message: expanded album members %s → +%s "
            "(grouped_ids: %s)",
            sorted(requested), sorted(added),
            sorted({gid_by_msg[m] for m in requested
                    if m in gid_by_msg}),
        )

    return sorted(expanded, reverse=True)


def delete_message(conn: AuthConnection, target: str,
                   resolver: PeerResolver = None,
                   msg_id: int = 0,
                   msg_ids: Optional[List[int]] = None,
                   date: int = 0,
                   search_text: str = "",
                   keywords: Optional[List[str]] = None,
                   revoke: bool = True) -> Dict[str, Any]:
    """Delete one or several messages from a chat.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer where the message exists.
        resolver: Shared PeerResolver.
        msg_id: Single message ID to delete (current session).
        msg_ids: Explicit list of IDs to delete in one call.
        date: Server timestamp (used to find the message via lookup).
        search_text: Text content to match.
        keywords: List of keywords that must all appear.
        revoke: For private chats, also delete on the recipient side.
                Ignored for channels/supergroups (always revoked).
    """
    if (not msg_id and not msg_ids and not date
            and not search_text and not keywords):
        raise ValueError(
            "At least one lookup parameter is required: "
            "msg_id, msg_ids, date, search_text, or keywords")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    # Normalize the targeting: an explicit ``msg_ids`` list wins over
    # everything else; otherwise we fall back to the same hybrid
    # resolver used by edit_message / reply_message and end up with
    # a single id.
    resolved_ids: List[int] = []
    if msg_ids:
        resolved_ids = [int(m) for m in msg_ids if int(m) > 0]
        if not resolved_ids:
            raise ValueError("msg_ids must contain at least one positive ID")
    else:
        resolved_msg_id = _resolve_reply_msg_id(
            conn, peer, resolver, msg_id=msg_id, date=date,
            search_text=search_text, keywords=keywords,
        )
        if not resolved_msg_id:
            return {
                "success": False,
                "error": "Message not found in chat history",
                "error_code": "MESSAGE_NOT_FOUND",
                "lookup": {
                    "msg_id": msg_id,
                    "date": date,
                    "search_text": search_text,
                    "keywords": keywords,
                },
            }
        resolved_ids = [resolved_msg_id]

    # Album expansion: a single message in a Telegram album is part
    # of a logical post — deleting only some members leaves an
    # orphaned album rendered with empty slots on the recipient
    # side. We look every requested id up in history, pull in any
    # siblings sharing its ``grouped_id``, and delete the whole
    # group in one ``messages.deleteMessages`` round-trip.
    requested_ids = list(resolved_ids)
    resolved_ids = _expand_album_msg_ids(conn, peer, resolved_ids)
    expanded_ids = sorted(set(resolved_ids) - set(requested_ids))

    log.info("Deleting %d message(s) from %s (id=%d): %s",
             len(resolved_ids), peer.peer_type, peer.id, resolved_ids)

    # Channels/supergroups need the channels.deleteMessages variant.
    if peer.peer_type == "channel":
        req = ChannelDeleteMessages(
            channel_bytes=peer.to_input_channel(),
            msg_ids=resolved_ids,
        )
        result = conn.send(req.serialize())
        check_rpc_result(result, "channels.deleteMessages")
    else:
        req = DeleteMessages(msg_ids=resolved_ids, revoke=revoke)
        result = conn.send(req.serialize())
        check_rpc_result(result, "messages.deleteMessages")

    return {
        "success": True,
        "deleted_count": len(resolved_ids),
        "msg_ids": resolved_ids,
        # ``requested_msg_ids`` surfaces the original input list so the
        # frontend can confirm what it asked for vs. what actually
        # went; ``album_expansion`` reports any sibling ids the album
        # rule pulled in, which is information the frontend may want
        # to use to remove additional rows from its local state.
        "requested_msg_ids": sorted(set(requested_ids), reverse=True),
        "album_expansion": expanded_ids,
        "target": {"type": peer.peer_type, "id": peer.id},
        "revoke": revoke if peer.peer_type != "channel" else True,
    }
