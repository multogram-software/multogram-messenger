"""
Get available bot keyboard buttons from the most recent message.

Fetches recent messages from a bot and returns the reply_markup
(inline or keyboard buttons) from the latest message that has one.

Usage::

    from actions.get_bot_buttons import get_bot_buttons

    result = get_bot_buttons(conn, "@BotFather", limit=10)
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import GetHistory
from multogram_messenger.telegram.tgnet.tl.message_parser import read_messages

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def get_bot_buttons(conn: AuthConnection, target: str,
                    msg_id: int = 0, limit: int = 10,
                    resolver: PeerResolver = None) -> Dict[str, Any]:
    """Get available keyboard buttons from a bot.

    Scans the last ``limit`` messages for one with reply_markup
    and returns its buttons.

    Args:
        conn: Authenticated MTProto connection.
        target: Bot identifier (@username, ID, link).
        msg_id: Specific message ID to get buttons from (0 = scan recent).
        limit: How many recent messages to scan.
        resolver: Shared PeerResolver.

    Returns:
        ``{"success": True, "msg_id": ..., "reply_markup": {...}}``
        or ``{"success": True, "msg_id": 0, "reply_markup": null}`` if none found.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Getting bot buttons from %s (id=%d)", peer.peer_type, peer.id)

    offset_id = (msg_id + 1) if msg_id else 0
    fetch_limit = 1 if msg_id else limit

    req = GetHistory(
        peer_bytes=peer.to_input_peer(),
        limit=fetch_limit,
        offset_id=offset_id,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getHistory")

    # Collect both inline and keyboard markups from recent messages.
    # A bot can have an inline keyboard on one message and a reply
    # keyboard on another — both are "active" simultaneously.
    inline_result = None
    keyboard_result = None

    for message in read_messages(raw):
        markup = message.get("reply_markup")
        if not markup:
            continue
        mtype = markup.get("type")

        if mtype in ("hide", "force_reply"):
            # hide cancels any previous keyboard
            if not keyboard_result:
                keyboard_result = "hidden"
            continue

        found = {"msg_id": message["id"], "reply_markup": markup}
        if mtype == "inline" and not inline_result:
            inline_result = found
        elif mtype == "keyboard" and not keyboard_result:
            keyboard_result = found

        if inline_result and keyboard_result:
            break

    # Build response with all found markups
    result = {
        "success": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }

    if inline_result:
        result["inline"] = inline_result

    if keyboard_result and keyboard_result != "hidden":
        result["keyboard"] = keyboard_result

    return result
