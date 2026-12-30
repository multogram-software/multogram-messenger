"""
Pin or unpin a message in a chat / channel / group.

Reuses the same hybrid lookup as ``edit_message`` / ``reply_message``
(``msg_id`` / ``date`` / ``search_text`` / ``keywords``) so the caller
does not have to know the message ID up front.

For "unpin everything" use ``unpin_all=True`` with no lookup
parameters — the call is then routed through
``messages.unpinAllMessages``.

Usage::

    from actions.pin_message import pin_message, unpin_message

    pin_message(conn, "@chat", msg_id=42)
    pin_message(conn, "@chat", search_text="rules", silent=False)

    unpin_message(conn, "@chat", msg_id=42)
    unpin_message(conn, "@chat", unpin_all=True)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    UpdatePinnedMessage, UnpinAllMessages,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


def _toggle_pin(
    conn: AuthConnection,
    target: str,
    *,
    unpin: bool,
    resolver: Optional[PeerResolver],
    msg_id: int,
    date: int,
    search_text: str,
    keywords: Optional[List[str]],
    silent: bool,
    pm_oneside: bool,
    unpin_all: bool,
) -> Dict[str, Any]:
    """Shared implementation for pin / unpin.

    The two public entry points only differ in their default for the
    ``unpin`` flag (and that ``unpin_all`` is meaningful only when
    ``unpin=True``). Keeping the work here means both behaviours stay
    in lockstep — no chance of one of them drifting.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    # "Unpin everything" path — bypass per-message lookup.
    if unpin_all:
        if not unpin:
            raise ValueError(
                "unpin_all=True is only valid with the unpin operation")
        log.info("Unpinning all messages in %s (id=%d)",
                 peer.peer_type, peer.id)
        req = UnpinAllMessages(peer_bytes=peer.to_input_peer())
        result = conn.send(req.serialize())
        check_rpc_result(result, "messages.unpinAllMessages")
        return {
            "success": True,
            "unpinned_all": True,
            "target": {"type": peer.peer_type, "id": peer.id},
        }

    if not msg_id and not date and not search_text and not keywords:
        raise ValueError(
            "At least one lookup parameter is required: "
            "msg_id, date, search_text, or keywords (or unpin_all=True)")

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

    log.info("%s message %d in %s (id=%d)",
             "Unpinning" if unpin else "Pinning",
             resolved_msg_id, peer.peer_type, peer.id)

    req = UpdatePinnedMessage(
        peer_bytes=peer.to_input_peer(),
        msg_id=resolved_msg_id,
        unpin=unpin,
        silent=silent,
        pm_oneside=pm_oneside,
    )
    result = conn.send(req.serialize())
    check_rpc_result(result, "messages.updatePinnedMessage")

    return {
        "success": True,
        "msg_id": resolved_msg_id,
        "pinned": not unpin,
        "target": {"type": peer.peer_type, "id": peer.id},
    }


def pin_message(conn: AuthConnection, target: str,
                resolver: Optional[PeerResolver] = None,
                msg_id: int = 0,
                date: int = 0,
                search_text: str = "",
                keywords: Optional[List[str]] = None,
                silent: bool = True,
                pm_oneside: bool = False) -> Dict[str, Any]:
    """Pin a message identified by ``msg_id`` / ``date`` / ``search_text``
    / ``keywords``. ``silent=True`` (the default) prevents a "pinned"
    service notification in chats. ``pm_oneside=True`` pins the message
    only on the calling account's side in private chats.
    """
    return _toggle_pin(
        conn, target, unpin=False,
        resolver=resolver, msg_id=msg_id, date=date,
        search_text=search_text, keywords=keywords,
        silent=silent, pm_oneside=pm_oneside, unpin_all=False,
    )


def unpin_message(conn: AuthConnection, target: str,
                  resolver: Optional[PeerResolver] = None,
                  msg_id: int = 0,
                  date: int = 0,
                  search_text: str = "",
                  keywords: Optional[List[str]] = None,
                  silent: bool = True,
                  pm_oneside: bool = False,
                  unpin_all: bool = False) -> Dict[str, Any]:
    """Unpin a single message (when one of the lookup params is given)
    or every pinned message in the chat (when ``unpin_all=True``)."""
    return _toggle_pin(
        conn, target, unpin=True,
        resolver=resolver, msg_id=msg_id, date=date,
        search_text=search_text, keywords=keywords,
        silent=silent, pm_oneside=pm_oneside, unpin_all=unpin_all,
    )
