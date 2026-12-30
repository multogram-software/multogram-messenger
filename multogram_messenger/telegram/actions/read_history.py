"""
Mark messages as read (view) in a chat or channel.

Usage::

    from tgnet.auth import AuthConnection
    from actions.read_history import read_history

    conn = AuthConnection.from_session("account.session")
    result = read_history(conn, "@channel", max_id=0)  # read all
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    ReadHistory as MsgReadHistory,
)
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    ReadHistory as ChanReadHistory,
)

from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def read_history(conn: AuthConnection, target: str,
                 max_id: int = 0,
                 resolver: PeerResolver = None) -> Dict[str, Any]:
    """Mark messages as read in a chat or channel.

    For channels, uses ``channels.readHistory``.
    For users and basic chats, uses ``messages.readHistory``.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier — ``@username``, link, or ID.
        max_id: Mark messages up to this ID as read.
                ``0`` means all messages.
        resolver: Shared ``PeerResolver``.

    Returns:
        ``{"ok": True, "target": ..., "max_id": ...}``

    Raises:
        ValueError: Target cannot be resolved.
        RuntimeError: RPC error from Telegram.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Reading history for %s (id=%d) max_id=%d",
             peer.peer_type, peer.id, max_id)

    if peer.peer_type == "channel":
        req = ChanReadHistory(
            channel_bytes=peer.to_input_channel(),
            max_id=max_id,
        )
    else:
        req = MsgReadHistory(
            peer_bytes=peer.to_input_peer(),
            max_id=max_id,
        )

    result = conn.send(req.serialize())

    if "error_code" in result:
        code = result["error_code"]
        msg = result["error_message"]
        raise RuntimeError(f"readHistory failed: {code} {msg}")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "max_id": max_id,
    }
