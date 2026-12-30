"""
Reply to a message in a group or chat, with optional media.

Unlike send_comment (which targets channel post comments via
discussion groups), reply_message sends a direct reply within
the same chat/group where the message exists.

Supports hybrid message lookup: finds the target message by
msg_id, date, text match, or keywords — whichever is provided.
This handles the per-account msg_id difference in Telegram.

Usage::

    from actions.reply_message import reply_message

    # By msg_id (must be from current session's perspective)
    reply_message(conn, "@group", text="I agree!", msg_id=42)

    # By date (server timestamp, same across all accounts)
    reply_message(conn, "@group", text="I agree!", date=1777812572)

    # By day (a date field's value: the newest message of that day)
    reply_message(conn, "@group", text="I agree!", date="2026-10-06")

    # By keywords
    reply_message(conn, "@group", text="I agree!", keywords=["dinner", "tonight"])
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendMessage, GetHistory,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    message_objects, sent_message,
)
from multogram_messenger.telegram.tgnet.tl.types import InputReplyToMessage

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.html_parser import (
    contains_html, parse_html_to_entities,
)
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.parse_data import get_messages

log = logging.getLogger(__name__)


def reply_message(conn: AuthConnection, target: str, text: str = "",
                  resolver: PeerResolver = None,
                  msg_id: int = 0,
                  date: int = 0,
                  search_text: str = "",
                  keywords: List[str] = None,
                  content: Dict[str, Any] = None,
                  mode: str = "text",
                  html: bool = False,
                  session_path: str = None) -> Dict[str, Any]:
    """Reply to a specific message in a chat or group.

    Uses hybrid lookup to find the correct message to reply to:
      1. msg_id — direct ID (must be from current session's context)
      2. date — server timestamp (same across all accounts)
      3. search_text — exact or partial text match
      4. keywords — list of words that must all be present in the message

    If msg_id doesn't match any message in the chat, the other criteria
    are used to find the correct message. If nothing is found, returns
    an error instead of sending a plain (non-reply) message.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer where the message exists.
        text: Reply text or caption.
        resolver: Shared PeerResolver.
        msg_id: Message ID to reply to (session-specific).
        date: Server timestamp of the target message.
        search_text: Text content to match.
        keywords: List of keywords that must all appear in the message.
        content: Media content dict (for advanced mode).
        mode: "text" or "advanced".
        html: Whether text contains HTML formatting.
        session_path: Path to .session file for parallel upload.
    """
    from multogram_messenger.telegram.actions.media_upload import (
        has_media_content, build_media_from_content, send_media_message,
        send_multi_media_message, resolve_message_content,
    )

    if not msg_id and not date and not search_text and not keywords:
        raise ValueError(
            "At least one lookup parameter is required: "
            "msg_id, date, search_text, or keywords")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    peer_bytes = peer.to_input_peer()

    # Find the actual msg_id in current session's context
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

    log.info("Replying to msg %d in %s (id=%d)",
             resolved_msg_id, peer.peer_type, peer.id)

    # Parse content. Media auto-detection runs regardless of
    # ``mode`` so a frontend passing ``content: { photos: [...] }``
    # works even when ``mode`` is left at its default ``"text"``
    # value — same shape as :func:`send_message`.
    message_text, media_content = resolve_message_content(content, text)

    use_media = (media_content is not None and has_media_content(media_content))

    if use_media:
        from multogram_messenger.telegram.actions.send_message import (
            _collect_media_items,
        )

        # Parse HTML for caption
        entities_bytes = None
        if html and contains_html(message_text):
            message_text, entities_bytes = parse_html_to_entities(message_text)

        media_items = _collect_media_items(media_content)
        if len(media_items) > 1:
            # Several files answer as one album, like a plain send.
            result = send_multi_media_message(
                conn=conn,
                peer_bytes=peer_bytes,
                media_items=media_items,
                caption=message_text,
                entities_bytes=entities_bytes,
                session_path=session_path,
                reply_to_msg_id=resolved_msg_id,
            )
        else:
            media_bytes = build_media_from_content(conn, media_content, session_path)
            if media_bytes is None:
                raise ValueError("Failed to build media from content")
            result = send_media_message(
                conn=conn,
                peer_bytes=peer_bytes,
                text=message_text,
                media_bytes=media_bytes,
                reply_to_msg_id=resolved_msg_id,
                entities_bytes=entities_bytes,
            )

        raw = result.get("raw", b"") if isinstance(result, dict) else b""
        sent_msg_id, sent_date = sent_message(raw)

        return {
            "success": True,
            "msg_id": sent_msg_id,
            "date": sent_date,
            "reply_to": resolved_msg_id,
            "target": {"type": peer.peer_type, "id": peer.id},
        }
    else:
        if not message_text:
            raise ValueError("Reply text cannot be empty")

        # Parse HTML entities
        entities_bytes = None
        if html and contains_html(message_text):
            message_text, entities_bytes = parse_html_to_entities(message_text)

        reply_to = InputReplyToMessage(reply_to_msg_id=resolved_msg_id)

        req = SendMessage(
            message=message_text,
            peer_bytes=peer_bytes,
            reply_to_bytes=reply_to.serialize(conn.layer),
            entities_bytes=entities_bytes,
        )
        result = conn.send(req)
        raw = check_rpc_result(result, "messages.sendMessage")

        sent_msg_id, sent_date = sent_message(raw)

        return {
            "success": True,
            "msg_id": sent_msg_id,
            "date": sent_date,
            "reply_to": resolved_msg_id,
            "target": {"type": peer.peer_type, "id": peer.id},
        }


def _resolve_reply_msg_id(
    conn: AuthConnection,
    peer,
    resolver: PeerResolver,
    msg_id: int = 0,
    date: Any = 0,
    search_text: str = "",
    keywords: List[str] = None,
) -> int:
    """Find the correct msg_id for the reply in current session's context.

    Strategy:
      1. If only msg_id is given, verify it exists via getHistory with offset_id.
         If the message exists at that ID, use it directly.
      2. If date/text/keywords are given, scan recent history to find a match.
         ``date`` is a Unix timestamp or a calendar day, ``YYYY-MM-DD``
         (post_date_window).
      3. Use the best match based on all provided criteria.

    Returns the resolved msg_id, or 0 if not found.
    """
    window = post_date_window(date)

    # If we have date or search criteria, scan history to find the message
    if window or search_text or keywords:
        # Fetch enough messages to find the target (scan up to 50). A date
        # reads the history back from the end of the span it stands for, so a
        # day in the past is searched among its own messages rather than
        # among the newest fifty of the chat.
        offset_date = (window[1] + 1) if window else 0
        result = get_messages(conn, str(peer.id), limit=50,
                              offset_date=offset_date, resolver=resolver,
                              enrich_replies=False, include_read_marks=False)
        messages = result.get("messages", [])

        best_match = _find_message(messages, msg_id, window, search_text, keywords)
        if best_match:
            return best_match

    # If only msg_id provided (no other criteria), try to use it directly.
    # This works when the msg_id is already from the current session.
    if msg_id:
        # Verify message exists by fetching around that ID
        peer_bytes = peer.to_input_peer()
        req = GetHistory(
            peer_bytes=peer_bytes,
            limit=1,
            offset_id=msg_id + 1,
        )
        result = conn.send(req.serialize())
        if "error_code" not in result:
            found = message_objects(result.get("raw", b""))
            if any(message.get("id") == msg_id for message in found):
                return msg_id

    return 0


_DAY = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_DAY_TIME = re.compile(r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$")

# How far a message's own timestamp may sit from the one a lookup was given.
_TIMESTAMP_TOLERANCE = 2


def post_date_window(date: Any) -> Optional[Tuple[int, int]]:
    """The span of server time, inclusive, that a ``date`` criterion stands for.

    Two forms are accepted:

    * a Unix timestamp -- the moment a message was sent, as its own ``date``
      field gives it; it matches within ``_TIMESTAMP_TOLERANCE`` seconds;
    * a calendar day, ``YYYY-MM-DD`` -- what a date field of the interface
      holds -- meaning any message of that day in the local time of the
      machine the operator works on; ``YYYY-MM-DDTHH:MM`` is that minute.

    Only a timestamp used to be read: a picked day reached the handler as
    "2026-10-06", ``int()`` refused it, and every lookup "by date" -- the
    Comment Bot's "Post date" among them -- failed before reading a message.

    Returns None when no date was given; raises ValueError for any other text.
    """
    if date is None or date == "" or date == 0:
        return None
    if isinstance(date, bool):
        raise ValueError("date must be a Unix timestamp or a day as YYYY-MM-DD")
    if isinstance(date, (int, float)):
        moment = int(date)
        return moment - _TIMESTAMP_TOLERANCE, moment + _TIMESTAMP_TOLERANCE
    text = str(date).strip()
    if not text:
        return None
    if text.lstrip("-").isdigit():
        moment = int(text)
        return moment - _TIMESTAMP_TOLERANCE, moment + _TIMESTAMP_TOLERANCE
    day = _DAY.match(text)
    if day:
        start = datetime(int(day.group(1)), int(day.group(2)), int(day.group(3)))
        end = start + timedelta(days=1)
        return int(start.timestamp()), int(end.timestamp()) - 1
    moment = _DAY_TIME.match(text)
    if moment:
        parts = [int(p) for p in moment.groups()[:5]]
        start = datetime(*parts)
        if moment.group(6) is not None:
            exact = int(start.timestamp()) + int(moment.group(6))
            return exact - _TIMESTAMP_TOLERANCE, exact + _TIMESTAMP_TOLERANCE
        return int(start.timestamp()), int(start.timestamp()) + 59
    raise ValueError(f"date must be a Unix timestamp or a day as YYYY-MM-DD, got {text!r}")


def _find_message(
    messages: List[Dict[str, Any]],
    msg_id: int = 0,
    window: Optional[Tuple[int, int]] = None,
    search_text: str = "",
    keywords: List[str] = None,
) -> int:
    """Find a message in a list using hybrid criteria.

    Scoring: each matching criterion adds to the score. ``window`` is the
    span a date criterion stands for (post_date_window); the list comes
    newest first, so of several messages of one day the newest wins.
    Returns the msg_id of the best match, or 0 if no match found.
    """
    if not messages:
        return 0

    best_id = 0
    best_score = 0

    for msg in messages:
        score = 0
        m_id = msg.get("id", 0)
        m_date = int(msg.get("date", 0) or 0)
        m_text = msg.get("text", "")

        # msg_id match (exact)
        if msg_id and m_id == msg_id:
            score += 10

        # date match (inside the span the criterion stands for)
        if window and window[0] <= m_date <= window[1]:
            score += 5

        # text match (exact)
        if search_text and m_text == search_text:
            score += 8

        # text match (contains)
        if search_text and search_text in m_text:
            score += 4

        # keywords match (all must be present)
        if keywords:
            text_lower = m_text.lower()
            matched = sum(1 for kw in keywords if kw.lower() in text_lower)
            if matched == len(keywords):
                score += 6
            elif matched > 0:
                score += matched

        if score > best_score:
            best_score = score
            best_id = m_id

    # Require minimum score of 3 to avoid false matches
    return best_id if best_score >= 3 else 0
