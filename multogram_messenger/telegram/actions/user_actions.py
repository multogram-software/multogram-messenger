"""
User interaction actions — view messages, join/leave, add contact,
block/unblock.

Usage::

    from actions.user_actions import (
        view_messages, join_target, leave_target,
        add_contact, block_user, unblock_user,
    )

    view_messages(conn, "@channel", limit=10)
    join_target(conn, "@channel")
    add_contact(conn, "@user", first_name="John")
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import (
    describe_channel,
)
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetHistory, GetMessagesViews, ImportChatInvite,
    ReadHistory as MsgReadHistory, SetTyping,
)
from multogram_messenger.telegram.tgnet.tl.parsers import join_result_updates
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    JoinChannel, LeaveChannel, ReadHistory as ChanReadHistory,
)
from multogram_messenger.telegram.tgnet.tl.functions.contacts import (
    AddContact, Block, Unblock,
)

from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.action_errors import (
    TelegramActionError,
)
from multogram_messenger.telegram.actions.peer import PeerResolver, read_peers

log = logging.getLogger(__name__)


def view_messages(conn: AuthConnection, target: str,
                  msg_ids: list = None, limit: int = 10,
                  resolver: PeerResolver = None) -> Dict[str, Any]:
    """View (read-acknowledge) messages in a target.

    If ``msg_ids`` is provided, increments view counters for those
    specific messages. Otherwise reads the latest ``limit`` messages
    and marks them as read.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier.
        msg_ids: Specific message IDs to view.
        limit: Number of recent messages to view (if msg_ids not given).
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ..., "viewed": int}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Viewing messages in %s (id=%d)", peer.peer_type, peer.id)

    if msg_ids:
        # Increment view counters for specific messages
        req = GetMessagesViews(
            peer_bytes=peer.to_input_peer(),
            msg_ids=msg_ids,
            increment=True,
        )
        result = conn.send(req.serialize())
        check_rpc_result(result, "messages.getMessagesViews")
        viewed = len(msg_ids)
    else:
        # Get recent messages then mark as read
        get_req = GetHistory(
            peer_bytes=peer.to_input_peer(),
            limit=limit,
        )
        result = conn.send(get_req.serialize())
        check_rpc_result(result, "messages.getHistory")

        # Mark as read
        if peer.peer_type == "channel":
            read_req = ChanReadHistory(
                channel_bytes=peer.to_input_channel(),
                max_id=0,
            )
        else:
            read_req = MsgReadHistory(
                peer_bytes=peer.to_input_peer(),
                max_id=0,
            )
        conn.send(read_req.serialize())
        viewed = limit

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
        "viewed": viewed,
    }


def join_target(conn: AuthConnection, target: str,
                resolver: PeerResolver = None) -> Dict[str, Any]:
    """Join a channel, supergroup, or accept an invite link.

    Supports:
      - Public channels/groups: @username, t.me/username
      - Invite links: t.me/+hash, t.me/joinchat/hash

    Args:
        conn: Authenticated MTProto connection.
        target: Channel/group identifier or invite link.
        resolver: Shared PeerResolver.

    Returns:
        ``{"success": True, "target": ...}``
    """
    from multogram_messenger.telegram.actions.peer import parse_target

    parsed = parse_target(target)

    # Invite link: use messages.importChatInvite
    if parsed["kind"] == "invite":
        invite_hash = parsed["value"]
        log.info("Joining via invite link (hash=%s...)", invite_hash[:8])

        from multogram_messenger.telegram.actions.errors import ActionError

        result = conn.send(ImportChatInvite(invite_hash))

        try:
            raw = check_rpc_result(result, "messages.importChatInvite")
        except ActionError as e:
            if "INVITE_REQUEST_SENT" in str(e):
                return {
                    "success": True,
                    "joined_via": "invite",
                    "invite_hash": invite_hash,
                    "pending_approval": True,
                }
            if "USER_ALREADY_PARTICIPANT" in str(e):
                return {
                    "success": True,
                    "joined_via": "invite",
                    "invite_hash": invite_hash,
                    "already_member": True,
                }
            raise

        joined = join_result_updates(raw)
        if "web_view" in joined:
            raise TelegramActionError("JOIN_REQUIRES_BOT_WEB_VIEW",
                                      bot_id=joined["web_view"]["bot_id"],
                                      invite_hash=invite_hash)

        # Cache the channel access_hash from the Updates response.
        # The response contains Channel objects with the full access_hash
        # that chatInviteAlready doesn't provide.
        channel_info = _extract_channel_from_updates(joined["updates"])
        join_result = {
            "success": True,
            "joined_via": "invite",
            "invite_hash": invite_hash,
        }
        if channel_info:
            join_result["channel_id"] = channel_info["id"]
            # Cache in resolver if provided
            if resolver:
                from multogram_messenger.telegram.actions.peer import (
                    ResolvedPeer,
                )
                peer = ResolvedPeer(
                    peer_type="channel",
                    id=channel_info["id"],
                    access_hash=channel_info["access_hash"])
                resolver.put(peer)
                resolver._cache[f"invite:{invite_hash}"] = peer

        return join_result

    # Public channel/group: use channels.joinChannel
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type != "channel":
        raise TelegramActionError("CANNOT_JOIN_TARGET", peer_type=peer.peer_type)

    log.info("Joining %s (id=%d)", target, peer.id)

    req = JoinChannel(channel_bytes=peer.to_input_channel())
    result = conn.send(req)
    raw = check_rpc_result(result, "channels.joinChannel")
    joined = join_result_updates(raw)
    if "web_view" in joined:
        raise TelegramActionError("JOIN_REQUIRES_BOT_WEB_VIEW",
                                  bot_id=joined["web_view"]["bot_id"])

    return {
        "success": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }


def _extract_channel_from_updates(raw: bytes) -> dict:
    """The channel an answer names with an access hash, as
    ``{"id", "access_hash"}``; empty when there is none."""
    for peer in read_peers(raw):
        if peer.peer_type == "channel":
            return {"id": peer.id, "access_hash": peer.access_hash}
    return {}


def leave_target(conn: AuthConnection, target: str,
                 resolver: PeerResolver = None,
                 session_path: str = None) -> Dict[str, Any]:
    """Leave a channel, a supergroup or a basic group.

    Supports invite links: resolves the channel ID from checkChatInvite,
    then uses a secondary session connection to leave (workaround for
    channels without access_hash).

    Returns ``{"success": True, "target": {...}}``, with
    ``"already_left": True`` when the account was not a member any more.
    A user chat is no membership to leave: CANNOT_LEAVE_TARGET.

    Args:
        conn: Authenticated MTProto connection.
        target: Channel/group identifier or invite link.
        resolver: Shared PeerResolver.
        session_path: Session file path (for reconnect workaround).
    """
    from multogram_messenger.telegram.actions.peer import parse_target

    parsed = parse_target(target)

    # For invite links: get channel_id from checkChatInvite, then
    # try to resolve via resolver or use the channel_id directly
    if parsed["kind"] == "invite":
        from multogram_messenger.telegram.actions.peer import ResolvedPeer

        invite_hash = parsed["value"]
        invited = _get_channel_from_invite(conn, invite_hash)
        channel_id = invited["id"]
        if not channel_id:
            return {"success": False,
                    "error": "Could not resolve invite link",
                    "error_code": "INVITE_RESOLVE_FAILED"}

        # The invite response carries the access_hash itself, so the resolver
        # cache is only consulted when the server omitted it — a cold cache
        # is not a reason to fall back to a weaker call.
        access_hash = invited["access_hash"]
        if not access_hash:
            resolver = resolver or PeerResolver(conn)
            cached = resolver._cache.get(f"id:{channel_id}")
            if cached and cached.access_hash:
                access_hash = cached.access_hash

        log.info("Leaving channel %d (via invite link)", channel_id)

        # Without an access_hash the peer cannot be addressed as a channel,
        # and messages.deleteChatUser — the call for BASIC chats — is the
        # remaining path (it answers CHAT_ID_INVALID for a supergroup, so it
        # is no substitute for channels.leaveChannel otherwise).
        peer = (ResolvedPeer(peer_type="channel", id=channel_id,
                             access_hash=access_hash)
                if access_hash else
                ResolvedPeer(peer_type="chat", id=channel_id, access_hash=0))
        return _leave(conn, peer, reported_type="channel")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type not in ("channel", "chat"):
        raise TelegramActionError("CANNOT_LEAVE_TARGET", peer_type=peer.peer_type)

    log.info("Leaving %s (%s id=%d)", target, peer.peer_type, peer.id)
    return _leave(conn, peer)


# Answers meaning the account is already outside the peer: it left from
# another device, was removed, or lost access to a channel that went private.
_NOT_A_MEMBER_ERRORS = ("USER_NOT_PARTICIPANT", "CHANNEL_PRIVATE")


def _leave(conn: AuthConnection, peer, reported_type: str = "") -> Dict[str, Any]:
    """Leave ``peer``: a channel or supergroup through channels.leaveChannel,
    a basic group through messages.deleteChatUser (the account itself).

    Leaving is idempotent: when Telegram answers that the account is not a
    member, the state the caller asked for is already the state, and the
    result says so with ``already_left`` instead of failing.
    """
    target = {"type": reported_type or peer.peer_type, "id": peer.id}
    try:
        if peer.peer_type == "channel":
            req = LeaveChannel(channel_bytes=peer.to_input_channel())
            result = conn.send(req.serialize())
            check_rpc_result(result, "channels.leaveChannel")
        else:
            _leave_basic_chat(conn, peer.id)
    except ActionError as exc:
        if not any(code in exc.message for code in _NOT_A_MEMBER_ERRORS):
            raise
        log.info("Not a member of %s %d already (%s)",
                 peer.peer_type, peer.id, exc.message)
        return {"success": True, "already_left": True, "target": target}
    return {"success": True, "target": target}


def _get_channel_from_invite(conn: AuthConnection,
                             invite_hash: str) -> Dict[str, Any]:
    """Read the channel behind an invite link without joining.

    ``messages.checkChatInvite`` answers with the chat itself when the
    account is already a member.

    Returns:
        ``{"id": int, "access_hash": int}``; ``id`` is 0 when the link
        could not be read or the account is not a member yet.
    """
    req = (TL.int32(schema.MESSAGES_CHECK_CHAT_INVITE)
           + TL.string(invite_hash))
    result = conn.send(req)
    invite = read_object(result.get("raw", b""))
    chat = invite.get("chat") if invite is not None else None
    channel = describe_channel(chat) or {"id": 0, "access_hash": 0}
    return {"id": channel["id"], "access_hash": channel["access_hash"]}


def _leave_basic_chat(conn: AuthConnection, chat_id: int):
    """Leave a basic group using messages.deleteChatUser.

    Works with just the chat_id (no access_hash needed).
    Uses inputUserSelf to remove the current account.
    """
    # messages.deleteChatUser#a2185cab flags:# chat_id:long user_id:InputUser
    DELETE_CHAT_USER = 0xA2185CAB
    INPUT_USER_SELF = 0xF7C1B13F

    req = (TL.int32(DELETE_CHAT_USER)
           + TL.int32(0)  # flags
           + TL.int64(chat_id)
           + TL.int32(INPUT_USER_SELF))
    result = conn.send(req)
    check_rpc_result(result, "messages.deleteChatUser")


def add_contact(conn: AuthConnection, target: str,
                first_name: str, last_name: str = "",
                phone: str = "",
                resolver: PeerResolver = None) -> Dict[str, Any]:
    """Add a user to contacts.

    Args:
        conn: Authenticated MTProto connection.
        target: User identifier (@username or ID).
        first_name: Contact first name.
        last_name: Contact last name.
        phone: Contact phone number (optional).
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ..., "name": ...}``
    """
    if not first_name:
        raise ValueError("first_name is required")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type != "user":
        raise TelegramActionError("TARGET_MUST_BE_USER", peer_type=peer.peer_type)

    input_user = (TL.int32(schema.INPUT_USER)
                  + TL.int64(peer.id)
                  + TL.int64(peer.access_hash))

    log.info("Adding contact %s (id=%d) as %s %s",
             target, peer.id, first_name, last_name)

    req = AddContact(
        input_user_bytes=input_user,
        first_name=first_name,
        last_name=last_name,
        phone=phone,
    )
    result = conn.send(req.serialize())
    check_rpc_result(result, "contacts.addContact")

    return {
        "ok": True,
        "target": {"type": "user", "id": peer.id},
        "name": f"{first_name} {last_name}".strip(),
    }


def block_user(conn: AuthConnection, target: str,
               resolver: PeerResolver = None) -> Dict[str, Any]:
    """Block a user.

    Args:
        conn: Authenticated MTProto connection.
        target: User identifier.
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ...}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Blocking %s (id=%d)", target, peer.id)

    req = Block(peer_bytes=peer.to_input_peer())
    result = conn.send(req)
    check_rpc_result(result, "contacts.block")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }


def unblock_user(conn: AuthConnection, target: str,
                 resolver: PeerResolver = None) -> Dict[str, Any]:
    """Unblock a user.

    Args:
        conn: Authenticated MTProto connection.
        target: User identifier.
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ...}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Unblocking %s (id=%d)", target, peer.id)

    req = Unblock(peer_bytes=peer.to_input_peer())
    result = conn.send(req.serialize())
    check_rpc_result(result, "contacts.unblock")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }


def set_typing(conn: AuthConnection, target: str,
               resolver: PeerResolver = None) -> Dict[str, Any]:
    """Send a "typing..." status indicator.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier.
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ...}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    req = SetTyping(peer_bytes=peer.to_input_peer())
    result = conn.send(req.serialize())
    check_rpc_result(result, "messages.setTyping")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }
