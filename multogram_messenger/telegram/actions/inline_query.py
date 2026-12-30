"""
Inline bot helpers — query a bot via ``messages.getInlineBotResults``
and send back one of the returned results via
``messages.sendInlineBotResult``.

Used by ``send_message`` whenever the caller's text matches the
``@BotName <query>`` pattern (e.g. ``@PostBot a1b2c3d4``):
the bot username is resolved, an inline query is issued, and the
first result is forwarded to the original target.

The messenger's inline mode lists the results instead
(:func:`get_inline_bot_results`) and sends the one the user picks
(:func:`send_inline_result`).
"""

from __future__ import annotations

import logging
import re
import secrets
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetInlineBotResults, SendInlineBotResult,
)
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_document, describe_photo, sent_message,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import InputReplyToMessage

from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.action_errors import (
    TelegramActionError,
)
from multogram_messenger.telegram.actions.peer import (
    PeerResolver, ResolvedPeer,
)

log = logging.getLogger(__name__)

# Pattern for "@BotName <query>" — bot usernames are 5-32 chars but
# Telegram is permissive about display, so we match anything ≥ 3 chars
# and let the API decide whether the bot exists. The query may be empty
# (some bots support empty inline queries to return a default catalog).
_INLINE_QUERY_RE = re.compile(r"^@([A-Za-z][A-Za-z0-9_]{2,31})(?:\s+(.*))?$")


def parse_inline_query(text: str) -> Optional[Dict[str, str]]:
    """Detect a ``@BotName <query>`` prefix.

    Returns ``{"bot": "BotName", "query": "..."}`` or ``None`` if the
    text does not look like an inline query.
    """
    if not text:
        return None
    text = text.strip()
    if not text.startswith("@"):
        return None
    match = _INLINE_QUERY_RE.match(text)
    if not match:
        return None
    bot = match.group(1)
    query = (match.group(2) or "").strip()
    # Refuse to treat single-word "@username" as an inline query —
    # that's just a mention. Require at least one space + query token.
    if not query:
        return None
    return {"bot": bot, "query": query}


def send_inline_bot_result(
    conn: AuthConnection,
    target_peer: ResolvedPeer,
    bot_username: str,
    query: str,
    resolver: PeerResolver,
    result_index: int = 0,
    silent: bool = False,
    hide_via: bool = False,
    clear_draft: bool = False,
) -> Dict[str, Any]:
    """Run a full inline-query → send-result flow.

    Args:
        conn: Authenticated MTProto connection.
        target_peer: Resolved destination peer (where to deliver the result).
        bot_username: Bot username with or without ``@``.
        query: Inline query string (the part after the bot username).
        resolver: PeerResolver — used to look up the bot itself.
        result_index: 0-based index into the bot's reply (default 0,
                      i.e. the first / "click" result, like Telethon's
                      ``query[0].click(send_entity)``).
        silent / hide_via / clear_draft: Standard sendInlineBotResult flags.

    Returns ``{"success", "bot", "query", "query_id", "result_id",
    "results_count"}``.
    """
    bot_username = bot_username.lstrip("@")
    bot_peer = resolver.resolve(bot_username)
    if bot_peer.peer_type != "user":
        raise TelegramActionError("BOT_TARGET_MUST_BE_USER",
                                  peer_type=bot_peer.peer_type,
                                  bot=bot_username)

    # Build InputUser for the bot.
    bot_input_user = (TL.int32(schema.INPUT_USER)
                      + TL.int64(bot_peer.id)
                      + TL.int64(bot_peer.access_hash))
    target_input_peer = target_peer.to_input_peer()

    # Step 1: getInlineBotResults
    req = GetInlineBotResults(
        bot_bytes=bot_input_user,
        peer_bytes=target_input_peer,
        query=query,
        offset="",
    )
    raw = check_rpc_result(conn.send(req.serialize()),
                           "messages.getInlineBotResults")
    parsed = parse_bot_results(raw)
    if parsed is None:
        raise ActionError(0, "Could not parse inline bot results",
                          method="messages.getInlineBotResults")
    listed = parsed["results"]
    query_id = int(parsed["query_id"])

    if not listed:
        raise ValueError(
            f"@{bot_username} returned no inline results for query "
            f"{query!r}")

    if result_index < 0 or result_index >= len(listed):
        raise ValueError(
            f"result_index {result_index} out of range "
            f"(bot returned {len(listed)} result(s))")
    result_id = listed[result_index]["id"]

    # Step 2: sendInlineBotResult
    send_req = SendInlineBotResult(
        peer_bytes=target_input_peer,
        query_id=query_id,
        result_id=result_id,
        silent=silent, hide_via=hide_via, clear_draft=clear_draft,
        random_id=int.from_bytes(secrets.token_bytes(8), "little"),
    )
    send_raw = check_rpc_result(conn.send(send_req.serialize()),
                                "messages.sendInlineBotResult")

    msg_id, date = sent_message(send_raw)

    log.info(
        "Inline bot result sent: bot=@%s, query=%r, target=(%s,%d), "
        "result_index=%d, msg_id=%d",
        bot_username, query, target_peer.peer_type, target_peer.id,
        result_index, msg_id,
    )

    return {
        "success": True,
        "bot": bot_username,
        "query": query,
        "target": target_peer.to_dict(),
        "query_id": query_id,
        "result_id": result_id,
        "result_index": result_index,
        "results_count": len(listed),
        "msg_id": msg_id,
        "date": date,
        "via_inline_bot": True,
    }


# ---------------------------------------------------------------------
# Inline mode of the messenger: list the results, send the picked one
# ---------------------------------------------------------------------

def get_inline_bot_results(conn: AuthConnection, bot, target, query: str = "",
                           offset: str = "",
                           resolver: PeerResolver = None) -> Dict[str, Any]:
    """Ask ``bot`` for its inline results for ``query`` in chat ``target``.

    Returns::

        {"ok", "bot", "query", "query_id" (decimal string), "gallery",
         "next_offset", "switch_pm": {"text", "start_param"} | None,
         "switch_webview": {"text", "url"} | None,
         "results": [{"id", "type", "title", "description", "url",
                      "thumb": web document | None,
                      "content": web document | None,
                      "photo": media | None, "document": media | None}]}

    ``photo`` / ``document`` have the shape of message media (downloaded
    with ``download_media``); a web document is ``{"url", "mime_type",
    "size", "w", "h", "proxied"}`` -- a file the bot hosts, which the
    client does not fetch.
    """
    resolver = resolver or PeerResolver(conn)
    bot_peer = resolver.resolve(bot)
    if bot_peer.peer_type != "user":
        raise TelegramActionError("BOT_TARGET_MUST_BE_USER",
                                  peer_type=bot_peer.peer_type)
    peer = resolver.resolve(target) if target not in (None, "") else bot_peer
    req = GetInlineBotResults(bot_bytes=bot_peer.to_input_user(),
                              peer_bytes=peer.to_input_peer(),
                              query=query or "", offset=offset or "")
    raw = check_rpc_result(conn.send(req.serialize()),
                           "messages.getInlineBotResults")
    parsed = parse_bot_results(raw)
    if parsed is None:
        raise ActionError(0, "Could not read the inline bot results",
                          method="messages.getInlineBotResults")
    parsed.update({"ok": True, "bot": bot_peer.to_dict(), "query": query or ""})
    return parsed


def send_inline_result(conn: AuthConnection, target, query_id, result_id: str,
                       reply_to_msg_id: int = 0, hide_via: bool = False,
                       resolver: PeerResolver = None) -> Dict[str, Any]:
    """Send result ``result_id`` of inline query ``query_id`` to ``target``
    (optionally as a reply), as picking it in the official applications does."""
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    reply_to = (InputReplyToMessage(int(reply_to_msg_id)).serialize(conn.layer)
                if reply_to_msg_id else None)
    req = SendInlineBotResult(peer_bytes=peer.to_input_peer(),
                              query_id=int(query_id), result_id=str(result_id),
                              reply_to_bytes=reply_to, hide_via=hide_via,
                              clear_draft=True)
    raw = check_rpc_result(conn.send(req.serialize()),
                           "messages.sendInlineBotResult")
    msg_id, date = sent_message(raw)
    return {"ok": True, "target": peer.to_dict(), "msg_id": msg_id,
            "date": date, "result_id": str(result_id)}


def parse_bot_results(raw: bytes) -> Optional[Dict[str, Any]]:
    """Read ``messages.botResults`` whole; ``None`` when it is not one."""
    answer = read_object(raw)
    if answer is None or answer.name != "messages.botResults":
        return None
    switch_pm = answer.get("switch_pm")
    switch_webview = answer.get("switch_webview")
    return {
        "query_id": str(answer.get("query_id")),
        "gallery": answer.flag("gallery"),
        "next_offset": answer.get("next_offset", ""),
        "switch_pm": switch_pm and {
            "text": switch_pm.get("text"),
            "start_param": switch_pm.get("start_param")},
        "switch_webview": switch_webview and {
            "text": switch_webview.get("text"),
            "url": switch_webview.get("url")},
        "results": [_describe_result(result) for result in
                    answer.items("results", accept=_is_result)],
    }


def _is_result(result: TLObject) -> bool:
    """Whether a result can be shown and sent: what the bot would send with
    it is of no concern here, so a part unread there does not matter."""
    return bool(result.get("id")) and "type" in result


def _describe_result(result: TLObject) -> Dict[str, Any]:
    """A ``BotInlineResult`` of either kind: one the bot hosts the files of
    (``thumb`` / ``content``) or one of files Telegram has (``photo`` /
    ``document``)."""
    return {
        "id": result.get("id"),
        "type": result.get("type"),
        "title": result.get("title", ""),
        "description": result.get("description", ""),
        "url": result.get("url"),
        "thumb": _describe_web_document(result.get("thumb")),
        "content": _describe_web_document(result.get("content")),
        "photo": describe_photo(result.get("photo")),
        "document": describe_document(result.get("document")),
    }


def _describe_web_document(document: Optional[TLObject]
                           ) -> Optional[Dict[str, Any]]:
    """A ``WebDocument``: ``{"url", "mime_type", "size", "w", "h",
    "proxied"}`` (``proxied``: Telegram serves it -- ``webDocument``)."""
    if document is None:
        return None
    sizes = [(attribute.get("w"), attribute.get("h"))
             for attribute in document.items("attributes")
             if attribute.get("w") and attribute.get("h")]
    width, height = sizes[-1] if sizes else (None, None)
    return {"url": document.get("url"), "mime_type": document.get("mime_type"),
            "size": document.get("size"), "w": width, "h": height,
            "proxied": document.name == "webDocument"}
