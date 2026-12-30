"""
Bot interaction actions — start, send message, click buttons.

Usage::

    from actions.bot_actions import start_bot, send_to_bot, click_button

    start_bot(conn, "@BotFather")
    send_to_bot(conn, "@BotFather", "/help")
    click_button(conn, "@BotFather", button_text="Keyboards")
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL, TLReader
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendMessage, StartBot, GetBotCallbackAnswer,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.action_errors import (
    TelegramActionError,
)
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def _input_user_from_peer(peer) -> bytes:
    """Build InputUser bytes from a ResolvedPeer."""
    if peer.peer_type != "user":
        raise TelegramActionError("BOT_TARGET_MUST_BE_USER",
                                  peer_type=peer.peer_type)
    return (TL.int32(schema.INPUT_USER)
            + TL.int64(peer.id)
            + TL.int64(peer.access_hash))


def start_bot(conn: AuthConnection, target: str,
              start_param: str = "",
              resolver: PeerResolver = None) -> Dict[str, Any]:
    """Send /start to a bot.

    Args:
        conn: Authenticated MTProto connection.
        target: Bot identifier (@username or link).
        start_param: Deep-link start parameter (optional).
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ..., "start_param": ...}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Starting bot %s (id=%d) param=%s",
             target, peer.id, start_param or "(none)")

    if start_param:
        # Deep-link start: messages.startBot with param
        bot_input = _input_user_from_peer(peer)
        req = StartBot(
            bot_bytes=bot_input,
            peer_bytes=peer.to_input_peer(),
            start_param=start_param,
        )
        result = conn.send(req.serialize())
        check_rpc_result(result, "messages.startBot")
    else:
        # Regular start: send /start as a normal message
        req = SendMessage(
            message="/start",
            peer_bytes=peer.to_input_peer(),
        )
        result = conn.send(req)
        check_rpc_result(result, "messages.sendMessage")

    return {
        "ok": True,
        "target": {"type": "user", "id": peer.id},
        "start_param": start_param,
    }


def click_button(conn: AuthConnection, target: str,
                 msg_id: int = 0, button_data: bytes = b"",
                 button_text: str = "", button_index: int = -1,
                 limit: int = 10, game: bool = False,
                 password: str = "",
                 resolver: PeerResolver = None) -> Dict[str, Any]:
    """Click a bot button — inline callback or keyboard reply.

    Button can be identified by:
      - ``msg_id`` + ``button_data``: direct click (inline callback)
      - ``msg_id`` + ``game``: direct click of a game button
      - ``button_text``: search recent messages for a button with this label
      - ``button_index``: click button by position (0-based, row-major order)

    For inline callback buttons: sends ``getBotCallbackAnswer`` and returns
    the bot's answer (``answer``: the toast / alert text, the URL to open).
    For keyboard reply buttons: sends the button text as a message.

    Args:
        conn: Authenticated MTProto connection.
        target: Bot/chat identifier.
        msg_id: Message ID containing the button (0 = auto-search).
        button_data: Callback data for inline button (hex string or bytes).
        button_text: Button label text to search for.
        button_index: Button position (0-based, row-major).
        limit: How many messages to scan when searching.
        game: Press the game button of ``msg_id``.
        password: The account's cloud password, for a callback button that
                  asks for it (``requires_password``).
        resolver: Shared PeerResolver.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    # Direct click with known msg_id + data (or of a game button)
    if msg_id and (button_data or game):
        return _click_inline(conn, peer, msg_id, button_data,
                             game=game, password=password)

    # Search for button by text or index
    if not button_text and button_index < 0:
        raise ValueError(
            "Provide msg_id+button_data, button_text, or button_index")

    from multogram_messenger.telegram.actions.get_bot_buttons import (
        get_bot_buttons,
    )
    buttons_result = get_bot_buttons(
        conn, target, msg_id=msg_id, limit=limit, resolver=resolver)

    # Search in both inline and keyboard
    for markup_key in ("inline", "keyboard"):
        markup_block = buttons_result.get(markup_key)
        if not markup_block:
            continue

        found_msg_id = markup_block["msg_id"]
        markup = markup_block["reply_markup"]
        rows = markup.get("rows", [])
        markup_type = markup.get("type")

        # Flatten buttons with their row-major index
        flat_buttons = []
        for row in rows:
            for btn in row:
                flat_buttons.append(btn)

        # Find matching button
        match = None
        if button_text:
            for btn in flat_buttons:
                if btn.get("text", "").strip() == button_text.strip():
                    match = btn
                    break
            # Partial match fallback
            if not match:
                text_lower = button_text.strip().lower()
                for btn in flat_buttons:
                    if text_lower in btn.get("text", "").lower():
                        match = btn
                        break
        elif button_index >= 0 and button_index < len(flat_buttons):
            match = flat_buttons[button_index]

        if not match:
            continue

        # Execute the click based on button type
        btn_type = match.get("type", "")

        if btn_type == "callback" and markup_type == "inline":
            # Inline callback: use getBotCallbackAnswer
            data = bytes.fromhex(match["data"]) if match.get("data") else b""
            return _click_inline(conn, peer, found_msg_id, data,
                                 password=password)

        if btn_type == "game" and markup_type == "inline":
            return _click_inline(conn, peer, found_msg_id, b"", game=True)

        if btn_type in ("button", "request_phone", "request_geo"):
            # Keyboard reply: send button text as message
            return _click_keyboard(conn, peer, match["text"])

        if btn_type == "url":
            # URL buttons can't be "clicked" server-side
            return {
                "ok": True,
                "target": {"type": peer.peer_type, "id": peer.id},
                "action": "url",
                "url": match.get("url", ""),
                "text": match.get("text", ""),
            }

        # Fallback: try sending text
        if match.get("text"):
            return _click_keyboard(conn, peer, match["text"])

    raise ValueError(
        f"Button not found: text={button_text!r} index={button_index}")


def _click_inline(conn: AuthConnection, peer, msg_id: int,
                  data: bytes, game: bool = False,
                  password: str = "") -> Dict[str, Any]:
    """Click an inline callback (or game) button and read the bot's answer."""
    log.info("Clicking inline button in msg %d (data=%d bytes, game=%s)",
             msg_id, len(data), game)

    req = GetBotCallbackAnswer(
        peer_bytes=peer.to_input_peer(),
        msg_id=msg_id,
        data=None if game else data,
        game=game,
        password_bytes=_password_check(conn, password) if password else None,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getBotCallbackAnswer")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "msg_id": msg_id,
        "action": "game" if game else "callback",
        "answer": parse_callback_answer(raw),
    }


def parse_callback_answer(raw: bytes) -> Dict[str, Any]:
    """Read ``messages.botCallbackAnswer``::

        flags:# alert:flags.1?true has_url:flags.3?true native_ui:flags.4?true
        message:flags.0?string url:flags.2?string cache_time:int

    ``message`` is shown as a toast, or as a modal alert when ``alert`` is
    set; ``url`` is opened (a game, or a ``t.me`` link the bot sends the
    user to). An answer that cannot be read is reported as empty -- the
    press itself went through.
    """
    answer: Dict[str, Any] = {"message": "", "alert": False, "url": None,
                              "cache_time": 0}
    try:
        r = TLReader(raw)
        if r.uint32() != schema.MESSAGES_BOT_CALLBACK_ANSWER:
            return answer
        flags = r.uint32()
        answer["alert"] = bool(flags & (1 << 1))
        answer["native_ui"] = bool(flags & (1 << 4))
        if flags & 1:
            answer["message"] = r.string().decode("utf-8", "replace")
        if flags & (1 << 2):
            answer["url"] = r.string().decode("utf-8", "replace")
        answer["cache_time"] = r.int32()
    except Exception as e:
        log.debug("botCallbackAnswer not readable: %s", e)
    return answer


def _password_check(conn: AuthConnection, password: str) -> bytes:
    """``InputCheckPasswordSRP`` proving the account's cloud password."""
    from multogram_messenger.telegram.tgnet.srp import compute_srp_check
    from multogram_messenger.telegram.tgnet.tl.functions.account import (
        GetPassword,
    )

    pwd = conn.send(GetPassword().serialize())
    raw = check_rpc_result(pwd, "account.getPassword")
    proof = compute_srp_check(raw, password)
    if proof is None:
        raise TelegramActionError("PASSWORD_CHECK_FAILED")
    return proof


def _click_keyboard(conn: AuthConnection, peer,
                    text: str) -> Dict[str, Any]:
    """Click a keyboard reply button by sending its text."""
    log.info("Clicking keyboard button: %s", text[:50])

    req = SendMessage(
        message=text,
        peer_bytes=peer.to_input_peer(),
    )
    result = conn.send(req)
    check_rpc_result(result, "messages.sendMessage")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "action": "keyboard",
        "text": text,
    }
