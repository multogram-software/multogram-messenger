"""
Search messages **inside one chat / group / channel**.

Mirrors what the Telegram client does when the user opens a chat and
types in the search field — the request goes to ``messages.search``
with the chat as the peer and the query as ``q``. Compared to
``parse_messages`` (which just dumps the most recent N messages) this
action lets the server do the heavy lifting of substring matching,
date filtering, and media-type filtering.

Two layers of filtering are supported:

  1. Server-side substring match via ``query`` (``q`` field of
     ``messages.search``). Telegram tokenises this server-side, so
     short substrings work across every language Telegram supports.
  2. Optional client-side post-filter via ``keywords`` — every
     keyword must appear in the message text (case-insensitive).
     Useful for narrowing down the server result set.

A media filter (``filter``) selects "only photos", "only documents",
"only pinned messages" etc.; default is "everything".

Usage::

    from actions.search_messages import search_messages

    # Plain text search
    search_messages(conn, "@chat", query="meeting")

    # Combined: server-level "meet" + client-level all-keywords match
    search_messages(conn, "@chat", query="meet",
                    keywords=["meeting", "tomorrow"])

    # Pinned messages only
    search_messages(conn, "@chat", filter="pinned")

    # Photos posted in March 2025
    search_messages(conn, "@chat", filter="photo",
                    min_date=1740787200, max_date=1743465600)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import Search
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_messages_response,
)
from multogram_messenger.telegram.tgnet.tl import schema

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


# Public-facing filter names → InputMessagesFilter constructor IDs.
# The empty filter is the default (matches every message kind).
FILTER_MAP: Dict[str, int] = {
    "":                schema.INPUT_MESSAGES_FILTER_EMPTY,
    "all":             schema.INPUT_MESSAGES_FILTER_EMPTY,
    "empty":           schema.INPUT_MESSAGES_FILTER_EMPTY,
    "photo":           schema.INPUT_MESSAGES_FILTER_PHOTOS,
    "photos":          schema.INPUT_MESSAGES_FILTER_PHOTOS,
    "video":           schema.INPUT_MESSAGES_FILTER_VIDEO,
    "videos":          schema.INPUT_MESSAGES_FILTER_VIDEO,
    "photo_video":     schema.INPUT_MESSAGES_FILTER_PHOTO_VIDEO,
    "media":           schema.INPUT_MESSAGES_FILTER_PHOTO_VIDEO,
    "document":        schema.INPUT_MESSAGES_FILTER_DOCUMENT,
    "documents":       schema.INPUT_MESSAGES_FILTER_DOCUMENT,
    "file":            schema.INPUT_MESSAGES_FILTER_DOCUMENT,
    "files":           schema.INPUT_MESSAGES_FILTER_DOCUMENT,
    "url":             schema.INPUT_MESSAGES_FILTER_URL,
    "urls":            schema.INPUT_MESSAGES_FILTER_URL,
    "link":            schema.INPUT_MESSAGES_FILTER_URL,
    "links":           schema.INPUT_MESSAGES_FILTER_URL,
    "gif":             schema.INPUT_MESSAGES_FILTER_GIF,
    "gifs":            schema.INPUT_MESSAGES_FILTER_GIF,
    "voice":           schema.INPUT_MESSAGES_FILTER_VOICE,
    "music":           schema.INPUT_MESSAGES_FILTER_MUSIC,
    "audio":           schema.INPUT_MESSAGES_FILTER_MUSIC,
    "chat_photo":      schema.INPUT_MESSAGES_FILTER_CHAT_PHOTOS,
    "chat_photos":     schema.INPUT_MESSAGES_FILTER_CHAT_PHOTOS,
    "phone_call":      schema.INPUT_MESSAGES_FILTER_PHONE_CALLS,
    "phone_calls":     schema.INPUT_MESSAGES_FILTER_PHONE_CALLS,
    "round_voice":     schema.INPUT_MESSAGES_FILTER_ROUND_VOICE,
    "round_video":     schema.INPUT_MESSAGES_FILTER_ROUND_VIDEO,
    "video_message":   schema.INPUT_MESSAGES_FILTER_ROUND_VIDEO,
    "mention":         schema.INPUT_MESSAGES_FILTER_MY_MENTIONS,
    "mentions":        schema.INPUT_MESSAGES_FILTER_MY_MENTIONS,
    "geo":             schema.INPUT_MESSAGES_FILTER_GEO,
    "location":        schema.INPUT_MESSAGES_FILTER_GEO,
    "contact":         schema.INPUT_MESSAGES_FILTER_CONTACTS,
    "contacts":        schema.INPUT_MESSAGES_FILTER_CONTACTS,
    "pinned":          schema.INPUT_MESSAGES_FILTER_PINNED,
}


# Hard cap for ``limit`` — Telegram returns at most 100 messages per
# call; values above that are silently truncated by the server, but
# clamping locally gives the caller a deterministic count.
_MAX_LIMIT = 100


def _resolve_filter(value: Any) -> int:
    """Map a public filter name (or raw constructor ID) to its TL id.

    Accepts the friendly names from :data:`FILTER_MAP`, the empty
    string / ``None`` (= no filter), or a raw integer constructor id
    for callers that already speak TL.
    """
    if value is None or value == "":
        return schema.INPUT_MESSAGES_FILTER_EMPTY
    if isinstance(value, int):
        return value
    key = str(value).strip().lower()
    if key in FILTER_MAP:
        return FILTER_MAP[key]
    raise ValueError(
        f"Unknown filter: {value!r}. Expected one of: "
        f"{sorted(FILTER_MAP.keys())} or a raw constructor id"
    )


def _matches_keywords(message_text: str, keywords: List[str]) -> bool:
    """All keywords must appear in the message (case-insensitive)."""
    if not keywords:
        return True
    if not message_text:
        return False
    text_lower = message_text.lower()
    return all(kw.lower() in text_lower for kw in keywords if kw)


def search_messages(conn: AuthConnection, target: str,
                    query: str = "",
                    resolver: Optional[PeerResolver] = None,
                    limit: int = 20,
                    offset_id: int = 0,
                    add_offset: int = 0,
                    min_date: int = 0,
                    max_date: int = 0,
                    min_id: int = 0,
                    max_id: int = 0,
                    filter: Any = "",
                    keywords: Optional[List[str]] = None) -> Dict[str, Any]:
    """Search messages inside ``target`` matching ``query`` and/or
    ``filter`` and/or ``keywords``.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier (username, ID, link, ...).
        query: Substring to match server-side. Empty string + a
            ``filter`` is the typical "list every photo" use case.
        resolver: Shared PeerResolver.
        limit: Max messages to return (1-100).
        offset_id: Start before this message ID (0 = newest).
        add_offset: Skip this many extra results — useful for paging
            past a known prefix when ``offset_id`` cannot grow further.
        min_date / max_date: Server timestamp range (0 = unbounded).
        min_id / max_id: Message ID range (0 = unbounded).
        filter: Media filter — see :data:`FILTER_MAP` for accepted
            keywords. ``""`` / ``"all"`` = match every kind.
        keywords: Optional list of keywords; every one of them must
            appear in the message text (case-insensitive). Applied
            client-side after the server response, so it can narrow
            down a fuzzy ``query`` without an extra server round-trip.

    Returns:
        ``{"success": True, "target": {...}, "query": ..., "filter": ...,
           "limit": int, "count": int, "messages": [...]}``
        ``count`` is the server-reported total when available; for
        plain ``messages.messages`` (small chats) it falls back to the
        length of the returned slice.
    """
    if limit <= 0:
        raise ValueError("limit must be > 0")
    if limit > _MAX_LIMIT:
        log.debug("search_messages: limit %d clamped to %d",
                  limit, _MAX_LIMIT)
        limit = _MAX_LIMIT

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    filter_cid = _resolve_filter(filter)
    filter_label = filter if isinstance(filter, str) else f"0x{filter_cid:08X}"

    log.info(
        "Searching in %s (id=%d): query=%r filter=%s limit=%d",
        peer.peer_type, peer.id, query, filter_label, limit
    )

    req = Search(
        peer_bytes=peer.to_input_peer(),
        query=str(query or ""),
        filter_constructor=filter_cid,
        limit=limit,
        offset_id=offset_id,
        add_offset=add_offset,
        min_date=min_date,
        max_date=max_date,
        max_id=max_id,
        min_id=min_id,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.search")

    parsed = parse_messages_response(raw)
    messages = parsed.get("messages", []) or []

    # Optional client-side keyword AND-filter. We do this here rather
    # than asking the server because Telegram's ``q`` is a single
    # tokenised match, not an AND of independent keywords.
    if keywords:
        normalized = [kw for kw in keywords if isinstance(kw, str) and kw]
        if normalized:
            messages = [
                m for m in messages
                if _matches_keywords(m.get("text", ""), normalized)
            ]

    server_count = parsed.get("count")
    return {
        "success": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "query": str(query or ""),
        "filter": filter_label,
        "limit": limit,
        "count": (server_count if isinstance(server_count, int)
                  else len(messages)),
        "returned": len(messages),
        "messages": messages,
    }
