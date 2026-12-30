"""
Send or clear an emoji reaction on a message.

Supports hybrid message lookup (msg_id, date, search_text, keywords).
Accepts emoji in any format: hex codepoints, unicode, shortcodes.
Passing an empty ``emoji`` together with ``custom_emoji_id=0`` clears
the calling account's reactions on the target message — mirrors what
the official Telegram client does when the user taps the currently
selected reaction to toggle it off.

Usage::

    from actions.send_reaction import send_reaction

    # By msg_id with hex emoji
    send_reaction(conn, "@channel", emoji="1f44d", msg_id=42)

    # By date with unicode emoji
    send_reaction(conn, "@channel", emoji="👍", date=1777838336)

    # Remove the account's reactions from msg_id=42
    send_reaction(conn, "@channel", emoji="", msg_id=42)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendReaction,
)
from multogram_messenger.telegram.tgnet.tl.types import (
    ReactionEmoji, ReactionCustomEmoji,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


def _normalize_emoji(value: str) -> str:
    """Convert emoji from any input format to unicode character(s).

    Supported input formats:
      - Hex codepoints: "1f44d", "1f468-200d-1f4bb" (with - separator)
      - Unicode character: "👍", "👨‍💻"
      - Mixed: already-unicode strings pass through unchanged

    Returns the unicode emoji string ready for Telegram API. Empty
    input is forwarded as-is — callers that want the "clear
    reactions" semantics filter it out before reaching this helper.
    """
    if not value:
        return ""

    value = value.strip()

    # If it already contains non-ASCII characters, it's already unicode
    if any(ord(c) > 127 for c in value):
        return value

    # Try parsing as hex codepoints (e.g. "1f44d" or "1f468-200d-1f4bb")
    parts = value.replace("_", "-").replace(" ", "-").split("-")
    try:
        chars = [chr(int(part, 16)) for part in parts if part]
        return "".join(chars)
    except (ValueError, OverflowError):
        pass

    # Try as a single hex value without separators (e.g. "1f44d")
    try:
        return chr(int(value, 16))
    except (ValueError, OverflowError):
        pass

    # Return as-is (might be a text emoji like ":thumbsup:" — let API decide)
    return value


def send_reaction(conn: AuthConnection, target: str,
                  emoji: str = "",
                  custom_emoji_id: int = 0,
                  msg_id: int = 0,
                  date: int = 0,
                  search_text: str = "",
                  keywords: List[str] = None,
                  big: bool = False,
                  resolver: PeerResolver = None,
                  ) -> Dict[str, Any]:
    """Send or clear the calling account's reaction on a message.

    Uses hybrid lookup to find the message to react to. Empty
    ``emoji`` together with ``custom_emoji_id == 0`` is treated as a
    clear-reactions request — the call goes through with an empty
    ``Vector<Reaction>``, which Telegram interprets as "remove every
    reaction this account set on the message". This matches the
    behaviour of the official client when the user taps a previously
    selected reaction to toggle it off.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier.
        emoji: Reaction emoji (hex codepoints like "1f44d" or unicode
            "👍"). Empty / whitespace-only string means "clear
            reactions" (combined with ``custom_emoji_id=0``).
        custom_emoji_id: Custom emoji document_id (premium reactions).
            ``0`` together with an empty ``emoji`` means "clear".
        msg_id: Message ID to react to.
        date: Server timestamp of the target message.
        search_text: Text content to match.
        keywords: Keywords that must all be present.
        big: Show big animation for the reaction. Ignored on clear.
        resolver: Shared PeerResolver.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    # Resolve message ID via hybrid lookup
    react_to = msg_id or peer.msg_id

    if not react_to and (date or search_text or keywords):
        react_to = _resolve_reply_msg_id(
            conn, peer, resolver, msg_id=0, date=date,
            search_text=search_text, keywords=keywords,
        )

    if not react_to:
        return {
            "success": False,
            "error": "Target message not found",
            "error_code": "MESSAGE_NOT_FOUND",
            "lookup": {
                "msg_id": msg_id, "date": date,
                "search_text": search_text, "keywords": keywords,
            },
        }

    # Distinguish a clear request from a real reaction. ``emoji`` is
    # whitespace-trimmed because the frontend often forwards the
    # payload verbatim and a stray space would otherwise round-trip
    # to ``ReactionEmoji(" ")`` and fail with ``REACTION_INVALID``.
    emoji_normalized = _normalize_emoji(emoji) if emoji else ""
    is_clear = not emoji_normalized and not custom_emoji_id

    if is_clear:
        reaction_bytes_list: list = []
        reaction_desc = ""
        log.info("Clearing reactions on %s (id=%d) msg=%d",
                 peer.peer_type, peer.id, react_to)
    elif custom_emoji_id:
        reaction_bytes_list = [
            ReactionCustomEmoji(custom_emoji_id).serialize()
        ]
        reaction_desc = f"custom:{custom_emoji_id}"
        log.info("Sending reaction %s to %s (id=%d) msg=%d",
                 repr(reaction_desc), peer.peer_type, peer.id, react_to)
    else:
        reaction_bytes_list = [ReactionEmoji(emoji_normalized).serialize()]
        reaction_desc = emoji_normalized
        log.info("Sending reaction %s to %s (id=%d) msg=%d",
                 repr(reaction_desc), peer.peer_type, peer.id, react_to)

    req = SendReaction(
        peer_bytes=peer.to_input_peer(),
        msg_id=react_to,
        reaction_bytes_list=reaction_bytes_list,
        # ``big`` only meaningful when actually setting a reaction —
        # the server ignores the flag on clear, but we suppress it on
        # this side too so the wire frame matches the official client.
        big=big and not is_clear,
    )
    result = conn.send(req.serialize())
    check_rpc_result(result, "messages.sendReaction")

    return {
        "success": True,
        "msg_id": react_to,
        "cleared": is_clear,
        "reaction": reaction_desc,
        "target": {"type": peer.peer_type, "id": peer.id},
    }
