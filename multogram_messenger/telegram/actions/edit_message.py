"""
Edit an existing message, with optional media replacement.

Supports hybrid message lookup (same as reply_message):
msg_id, date, search_text, keywords.

Usage::

    from actions.edit_message import edit_message

    # By msg_id (from current session)
    edit_message(conn, "@channel", text="Updated text", msg_id=42)

    # By date (universal across accounts)
    edit_message(conn, "@channel", text="Fixed typo", date=1777818849)

    # By keywords
    edit_message(conn, "@channel", text="New text", keywords=["old", "text"])
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    EditMessage,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.html_parser import (
    contains_html, parse_html_to_entities,
)
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


def edit_message(conn: AuthConnection, target: str, text: str = "",
                 resolver: PeerResolver = None,
                 msg_id: int = 0,
                 date: int = 0,
                 search_text: str = "",
                 keywords: List[str] = None,
                 no_webpage: bool = False,
                 html: bool = False,
                 content: Any = None) -> Dict[str, Any]:
    """Edit the text of an existing message.

    Uses hybrid lookup to find the message to edit:
      1. msg_id — direct ID (from current session)
      2. date — server timestamp
      3. search_text — text content match
      4. keywords — words that must all be present

    The new text may be supplied directly via ``text`` or, in line with
    ``send_message``'s ``advanced`` mode, wrapped inside a ``content``
    envelope (``{"message": {"text": ...}, "content": {...}}`` or a flat
    media dict). ``content`` is normalized through the same
    :func:`resolve_message_content` helper so both actions accept an
    identical payload shape. Only the text/caption can be edited —
    replacing the attached media is not supported by ``messages.editMessage``
    here — so a payload carrying real media files is rejected explicitly.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer where the message exists.
        text: New message text.
        resolver: Shared PeerResolver.
        msg_id: Message ID to edit.
        date: Server timestamp of the target message.
        search_text: Text content to match.
        keywords: List of keywords that must all appear.
        no_webpage: Disable link preview.
        html: Whether text contains HTML formatting.
        content: Optional message envelope carrying the new text (and,
            for parity with ``send_message``, a media block — which must
            be empty for an edit).
    """
    from multogram_messenger.telegram.actions.media_upload import (
        has_media_content, resolve_message_content,
    )

    # Pull the new text out of the ``content`` envelope when present,
    # falling back to the plain ``text`` argument. Mirrors the
    # ``send_message`` advanced-mode contract so the frontend can reuse
    # the same payload for both actions.
    message_text, media_content = resolve_message_content(content, text)

    if media_content is not None and has_media_content(media_content):
        raise ValueError(
            "Editing media is not supported; only text/caption can be edited")

    if not message_text:
        raise ValueError("Text cannot be empty")
    text = message_text

    if not msg_id and not date and not search_text and not keywords:
        raise ValueError(
            "At least one lookup parameter is required: "
            "msg_id, date, search_text, or keywords")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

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

    log.info("Editing message %d in %s (id=%d)",
             resolved_msg_id, peer.peer_type, peer.id)

    # Parse HTML entities
    message_text = text
    entities_bytes = None
    if html and contains_html(message_text):
        message_text, entities_bytes = parse_html_to_entities(message_text)

    req = EditMessage(
        peer_bytes=peer.to_input_peer(),
        msg_id=resolved_msg_id,
        message=message_text,
        no_webpage=no_webpage,
        entities_bytes=entities_bytes,
    )
    result = conn.send(req)
    check_rpc_result(result, "messages.editMessage")

    return {
        "success": True,
        "msg_id": resolved_msg_id,
        "target": {"type": peer.peer_type, "id": peer.id},
    }
