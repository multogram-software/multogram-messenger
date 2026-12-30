"""
Channel/group CRUD — create, rename, delete entities.

Usage::

    from actions.entity_manager import (
        create_channel, create_group, rename_entity, delete_entity,
    )

    create_channel(conn, "My Channel", about="Description", username="mychan")
    create_group(conn, "My Group", about="Description")
    rename_entity(conn, "@my_channel", "New Title")
    rename_entity(conn, "-1001234567890", username="my_channel")
    delete_entity(conn, "@my_channel")
"""

from __future__ import annotations

import logging
import time
from typing import Any, Dict, List, Optional, Union

from multogram_messenger import paths
from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    CreateChannel, EditTitle, DeleteChannel,
)

from multogram_messenger.telegram.actions.errors import (
    check_rpc_result, ActionError,
)
from multogram_messenger.telegram.actions.action_errors import (
    TelegramActionError,
)
from multogram_messenger.telegram.actions.peer import (
    PeerResolver, ResolvedPeer,
)

log = logging.getLogger(__name__)


def _extract_created_channel(raw: bytes) -> Optional[Dict[str, Any]]:
    """The channel or supergroup a ``channels.createChannel`` answer names
    (see :func:`tgnet.tl.entity_parser.describe_channel`)."""
    return next(iter(read_entities(raw).channels.values()), None)


def _set_channel_username(conn: AuthConnection, channel_id: int,
                          access_hash: int, username: str):
    """Set username for a channel via channels.updateUsername."""
    input_channel = (TL.int32(schema.INPUT_CHANNEL)
                     + TL.int64(channel_id)
                     + TL.int64(access_hash))
    req = (TL.int32(schema.CHANNELS_UPDATE_USERNAME)
           + input_channel
           + TL.string(username))
    result = conn.send(req)
    check_rpc_result(result, "channels.updateUsername")


def _set_channel_photo(conn: AuthConnection, channel_id: int,
                       access_hash: int, photo_path: str,
                       session_path: str = None):
    """Upload and set channel photo via channels.editPhoto."""
    from multogram_messenger.telegram.actions.file_transfer import (
        upload_file as parallel_upload,
    )
    from multogram_messenger.telegram.actions.file_transfer import (
        upload_file_single,
    )
    from multogram_messenger.telegram.actions.media_cache import (
        get_media_cache,
    )
    from pathlib import Path

    path = paths.sendable(photo_path)
    if not path.exists():
        raise ValueError(f"Photo file not found: {photo_path}")

    cache = get_media_cache()
    cached_path, w, h = cache.get_photo(str(path))

    if session_path:
        file_bytes = parallel_upload(session_path, str(cached_path),
                                     file_name=path.stem + ".jpg",
                                     home_conn=conn)
    else:
        file_bytes = upload_file_single(conn, str(cached_path),
                                        file_name=path.stem + ".jpg")

    # inputChatUploadedPhoto#bdcdaec0 flags:# file:flags.0?InputFile ...
    INPUT_CHAT_UPLOADED_PHOTO = 0xBDCDAEC0
    photo_input = TL.int32(INPUT_CHAT_UPLOADED_PHOTO) + TL.int32(1) + file_bytes

    input_channel = (TL.int32(schema.INPUT_CHANNEL)
                     + TL.int64(channel_id)
                     + TL.int64(access_hash))
    req = (TL.int32(schema.CHANNELS_EDIT_PHOTO)
           + input_channel
           + photo_input)
    result = conn.send(req)
    check_rpc_result(result, "channels.editPhoto")


# A setting applied to a chat right after it is created -- its handle, its
# photo, its allowed reactions -- often meets a short flood limit when several
# chats are created in a row (channels.updateUsername answering FLOOD_WAIT_9).
# A limit this short is waited out once; a longer one is reported as the
# step's error, and the chat exists either way.
_SHORT_FLOOD_SEC = 30


def _with_short_flood_retry(step, *args):
    """Run ``step(*args)``; on a FLOOD_WAIT of at most _SHORT_FLOOD_SEC
    seconds wait it out and run it once more. Runs in the action's worker
    thread, so the wait holds this session's lock and nothing else."""
    try:
        return step(*args)
    except ActionError as e:
        wait = e.flood_wait
        if not wait or wait > _SHORT_FLOOD_SEC:
            raise
        log.info("%s: waiting out FLOOD_WAIT_%d before one more try",
                 getattr(step, "__name__", "step"), wait)
        time.sleep(wait + 1)
        return step(*args)


# A code point that belongs to the emoji before it: a variation selector, a
# skin-tone modifier, the keycap mark, a tag character of a subdivision flag.
# With the zero-width joiner (which also takes the code point after it) they
# make "❤️‍🔥" -- four code points -- ONE reaction.
_ZWJ = 0x200D
_SEPARATORS = ",;|"


def _attaches(cp: int) -> bool:
    return (cp in (0xFE0E, 0xFE0F, 0x20E3)
            or 0x1F3FB <= cp <= 0x1F3FF
            or 0xE0020 <= cp <= 0xE007F)


def reaction_list(value: Any) -> List[str]:
    """The emoji ``value`` names, one entry per reaction, in order, each once.

    ``value`` is a list of emoji, or a text that runs them together the way an
    emoji picker stores them ("👍❤️🔥"), with or without separators
    ("👍, ❤️ 🔥"). Plain ASCII words are not reactions and are dropped.
    """
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        found: List[str] = []
        for entry in value:
            for emoji in reaction_list(entry):
                if emoji not in found:
                    found.append(emoji)
        return found
    clusters: List[str] = []
    current, join_next = "", False
    for ch in str(value):
        cp = ord(ch)
        if current and (join_next or cp == _ZWJ or _attaches(cp)):
            current += ch
            join_next = cp == _ZWJ
            continue
        if current:
            clusters.append(current)
        current, join_next = "", False
        if ch.isspace() or ch in _SEPARATORS:
            continue
        current = ch
    if current:
        clusters.append(current)
    found = []
    for emoji in clusters:
        if any(ord(c) > 0x7F for c in emoji) and emoji not in found:
            found.append(emoji)
    return found


def reaction_choice(value: Any) -> Union[str, List[str], None]:
    """What a ``reactions`` parameter asks for: "all", "none", a list of
    emoji, or None when it names nothing (the chat keeps Telegram's default)."""
    if isinstance(value, str) and value.strip().lower() in ("all", "none"):
        return value.strip().lower()
    return reaction_list(value) or None


def _set_channel_reactions(conn: AuthConnection, channel_id: int,
                           access_hash: int,
                           reactions: Union[str, List[str]]):
    """Choose the reactions a channel or supergroup allows, via
    messages.setChatAvailableReactions: a list of emoji, "all" or "none"."""
    peer = (TL.int32(schema.INPUT_PEER_CHANNEL)
            + TL.int64(channel_id)
            + TL.int64(access_hash))
    if reactions == "all":
        chat_reactions = TL.int32(schema.CHAT_REACTIONS_ALL) + TL.int32(0)
    elif reactions == "none":
        chat_reactions = TL.int32(schema.CHAT_REACTIONS_NONE)
    else:
        chat_reactions = (TL.int32(schema.CHAT_REACTIONS_SOME)
                          + TL.vector([TL.int32(schema.REACTION_EMOJI)
                                       + TL.string(emoji)
                                       for emoji in reactions]))
    req = (TL.int32(schema.MESSAGES_SET_CHAT_AVAILABLE_REACTIONS)
           + TL.int32(0)  # flags: no reactions_limit, no paid_enabled
           + peer
           + chat_reactions)
    result = conn.send(req)
    check_rpc_result(result, "messages.setChatAvailableReactions")


def _apply_reactions(conn: AuthConnection, channel_id: int, access_hash: int,
                     reactions: Any, response: Dict[str, Any]) -> None:
    """Set the allowed reactions of a chat just created; a refusal (an emoji
    Telegram does not offer as a reaction, say) is reported, not raised --
    the chat exists either way."""
    choice = reaction_choice(reactions)
    if not choice or not channel_id:
        return
    try:
        _with_short_flood_retry(_set_channel_reactions, conn, channel_id,
                                access_hash, choice)
        response["reactions"] = choice
    except (ActionError, RuntimeError) as e:
        response["reactions_error"] = str(e)


def create_channel(conn: AuthConnection, title: str,
                   about: str = "", username: str = "",
                   photo: str = "",
                   session_path: str = None,
                   resolver: PeerResolver = None,
                   reactions: Any = None) -> Dict[str, Any]:
    """Create a new broadcast channel.

    Args:
        conn: Authenticated MTProto connection.
        title: Channel title.
        about: Channel description.
        username: Public username (optional, without @).
        photo: Path to avatar image (optional).
        session_path: Session path for photo upload.
        reactions: Allowed reactions (optional): emoji as a list or a text
            ("👍❤️🔥"), "all" or "none".

    Returns:
        Channel info with id, title, type, etc.
    """
    if not title:
        raise ValueError("Channel title cannot be empty")

    log.info("Creating channel: %s", title)

    req = CreateChannel(title=title, about=about,
                        broadcast=True, megagroup=False)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "channels.createChannel")

    channel = _extract_created_channel(raw) or {}
    channel_id = channel.get("id", 0)
    access_hash = channel.get("access_hash", 0)

    # Cache the new channel in resolver for subsequent operations
    if channel_id and resolver:
        peer = ResolvedPeer(peer_type="channel", id=channel_id,
                            access_hash=access_hash)
        resolver.put(peer)

    response = {
        "success": True,
        "type": "channel",
        "id": channel_id,
        "title": title,
        "about": about,
    }

    # Set username
    if username and channel_id:
        try:
            _with_short_flood_retry(_set_channel_username, conn, channel_id,
                                    access_hash, username.lstrip("@"))
            response["username"] = username.lstrip("@")
        except (ActionError, RuntimeError) as e:
            response["username_error"] = str(e)

    # Set photo
    if photo and channel_id:
        try:
            _with_short_flood_retry(_set_channel_photo, conn, channel_id,
                                    access_hash, photo, session_path)
            response["photo"] = photo
        except (ActionError, RuntimeError, ValueError) as e:
            response["photo_error"] = str(e)

    _apply_reactions(conn, channel_id, access_hash, reactions, response)

    return response


def create_group(conn: AuthConnection, title: str,
                 about: str = "", username: str = "",
                 photo: str = "",
                 session_path: str = None,
                 resolver: PeerResolver = None,
                 reactions: Any = None) -> Dict[str, Any]:
    """Create a new supergroup (megagroup).

    Args:
        conn: Authenticated MTProto connection.
        title: Group title.
        about: Group description.
        username: Public username (optional).
        photo: Path to avatar image (optional).
        session_path: Session path for photo upload.
        reactions: Allowed reactions (optional): emoji as a list or a text
            ("👍❤️🔥"), "all" or "none".
    """
    if not title:
        raise ValueError("Group title cannot be empty")

    log.info("Creating group: %s", title)

    req = CreateChannel(title=title, about=about,
                        broadcast=False, megagroup=True)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "channels.createChannel")

    channel = _extract_created_channel(raw) or {}
    channel_id = channel.get("id", 0)
    access_hash = channel.get("access_hash", 0)

    # Cache the new group in resolver
    if channel_id and resolver:
        peer = ResolvedPeer(peer_type="channel", id=channel_id,
                            access_hash=access_hash)
        resolver.put(peer)

    response = {
        "success": True,
        "type": "group",
        "id": channel_id,
        "title": title,
        "about": about,
    }

    if username and channel_id:
        try:
            _with_short_flood_retry(_set_channel_username, conn, channel_id,
                                    access_hash, username.lstrip("@"))
            response["username"] = username.lstrip("@")
        except (ActionError, RuntimeError) as e:
            response["username_error"] = str(e)

    if photo and channel_id:
        try:
            _with_short_flood_retry(_set_channel_photo, conn, channel_id,
                                    access_hash, photo, session_path)
            response["photo"] = photo
        except (ActionError, RuntimeError, ValueError) as e:
            response["photo_error"] = str(e)

    _apply_reactions(conn, channel_id, access_hash, reactions, response)

    return response


def rename_entity(conn: AuthConnection, target: str, title: str = "",
                  resolver: PeerResolver = None,
                  username: str = "") -> Dict[str, Any]:
    """Rename a channel or group: its title, its public @username, or both.

    The @username is how a handle that could not be set when the chat was
    created gets set afterwards: channels.updateUsername often answers a chat
    created a moment ago with a FLOOD_WAIT longer than the short one waited
    out here, and the handle is set again once that wait is over.

    Args:
        conn: Authenticated MTProto connection.
        target: Channel/group identifier.
        title: New title ('' keeps the current one).
        resolver: Shared PeerResolver.
        username: New public username, with or without @ ('' keeps the
            current one).

    Returns:
        ``{"ok": True, "target": ..., "title": ..., "username": ...}`` --
        ``title`` / ``username`` only for what was changed.
    """
    username = (username or "").strip().lstrip("@")
    if not title and not username:
        raise ValueError("A new title or a new username is required")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type != "channel":
        raise TelegramActionError("TARGET_MUST_BE_CHANNEL",
                                  peer_type=peer.peer_type)

    response: Dict[str, Any] = {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }

    if title:
        log.info("Renaming %s (id=%d) -> %s", target, peer.id, title)
        req = EditTitle(channel_bytes=peer.to_input_channel(), title=title)
        result = conn.send(req.serialize())
        check_rpc_result(result, "channels.editTitle")
        response["title"] = title

    if username:
        log.info("Setting @%s on %s (id=%d)", username, target, peer.id)
        _with_short_flood_retry(_set_channel_username, conn, peer.id,
                                peer.access_hash, username)
        response["username"] = username

    return response


def delete_entity(conn: AuthConnection, target: str,
                  resolver: PeerResolver = None) -> Dict[str, Any]:
    """Delete a channel or group. Irreversible.

    Args:
        conn: Authenticated MTProto connection.
        target: Channel/group identifier.
        resolver: Shared PeerResolver.

    Returns:
        ``{"ok": True, "target": ...}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    if peer.peer_type != "channel":
        raise TelegramActionError("TARGET_MUST_BE_CHANNEL",
                                  peer_type=peer.peer_type)

    log.info("Deleting %s (id=%d)", target, peer.id)

    req = DeleteChannel(channel_bytes=peer.to_input_channel())
    result = conn.send(req.serialize())
    check_rpc_result(result, "channels.deleteChannel")

    return {
        "ok": True,
        "target": {"type": peer.peer_type, "id": peer.id},
    }
