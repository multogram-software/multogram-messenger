"""
User extraction from channels, groups, and chats.

Usage::

    from actions.parse_users import get_participants

    result = get_participants(conn, "@group", limit=100)
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    GetParticipants,
)
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_participants_response,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.action_errors import (
    TelegramActionError,
)
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def get_participants(conn: AuthConnection, target: str,
                     limit: int = 200, offset: int = 0,
                     resolver: PeerResolver = None) -> Dict[str, Any]:
    """Get participants of a channel or supergroup.

    Args:
        conn: Authenticated MTProto connection.
        target: Channel/group identifier.
        limit: Maximum number of participants.
        offset: Pagination offset.
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "count": int, "users": [...], "target": ...,
        "limit": int, "offset": int}`` -- ``count`` is how many members
        the chat has, ``users`` the page, each with its last-seen
        ``status`` when Telegram shows it.

    Every member of the page with a usable ``access_hash`` is seeded into
    the resolver's cache, the way the official client keeps the users of a
    member list it has scrolled: the account can then open the profile of,
    add or invite a member by bare id without another lookup. The hash
    belongs to this account, so only this account's session learns it.
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type != "channel":
        raise TelegramActionError(
            "TARGET_MUST_BE_CHANNEL", peer_type=peer.peer_type)

    log.info("Getting participants from %s (id=%d) limit=%d offset=%d",
             target, peer.id, limit, offset)

    req = GetParticipants(
        channel_bytes=peer.to_input_channel(),
        limit=limit,
        offset=offset,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "channels.getParticipants")

    parsed = parse_participants_response(raw)
    resolver.remember(raw)
    parsed["target"] = {"type": "channel", "id": peer.id}
    parsed["limit"] = limit
    parsed["offset"] = offset
    return parsed
