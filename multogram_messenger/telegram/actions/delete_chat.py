"""
Delete chat history with a peer.

Usage::

    from actions.delete_chat import delete_chat

    delete_chat(conn, "@username", revoke=True)
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def delete_chat(conn: AuthConnection, target: str,
                revoke: bool = False,
                resolver: PeerResolver = None) -> Dict[str, Any]:
    """Delete chat history with a peer.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier (@username, ID, link).
        revoke: If True, also delete for the other participant.
        resolver: Shared PeerResolver.

    Returns:
        ``{"success": True, "target": ..., "revoke": bool}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Deleting chat with %s (id=%d, revoke=%s)",
             peer.peer_type, peer.id, revoke)

    # messages.deleteHistory#b08f922a flags:#
    #   just_clear:flags.0?true revoke:flags.1?true
    #   peer:InputPeer max_id:int
    #   min_date:flags.2?int max_date:flags.3?int
    flags = 0
    if revoke:
        flags |= (1 << 1)  # revoke

    req = (TL.int32(schema.MESSAGES_DELETE_HISTORY)
           + TL.int32(flags)
           + peer.to_input_peer()
           + TL.int32(0))  # max_id=0 means all messages

    result = conn.send(req)
    check_rpc_result(result, "messages.deleteHistory")

    return {
        "success": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "revoke": revoke,
    }
