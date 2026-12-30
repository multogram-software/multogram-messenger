"""
Peer lookup table extracted from a ``messages.Messages`` response.

Telegram returns chat / channel / user details only once per
response — in the trailing ``chats`` and ``users`` vectors. Every
message inside the response references its peer by bare id, so
rendering a result list (sender name, channel title, reply-preview
author, etc.) means cross-referencing the message id against those
trailing vectors.

This module centralises that cross-reference. The entities are read by
:mod:`tgnet.tl.entity_parser`.

Public entry points:

  - :func:`build_peer_lookup` — returns ``{entity_id: descriptor}``.
  - :func:`format_user_name`  — Telegram-style display name from a
    parsed User dict (``first last`` → ``first`` → ``last`` →
    ``@username`` → numeric id).
  - :func:`attach_peer_descriptors` — names the chat and the sender of
    parsed messages.
  - :func:`attach_replier_descriptors` — names the recent commenters of a
    message ``replies`` block.
  - :func:`build_avatar` — the ``avatar`` descriptor of a peer's current
    profile photo, the shape ``download_media`` accepts.

They are tolerant of partial / unrecognised data and never raise.
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, Optional

from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities

# What a descriptor says of a user or a channel beside who it is: what
# badges, placeholders ("deleted account") and the input bar are drawn from.
_USER_FLAGS = ("bot", "verified", "scam", "premium", "restricted", "deleted",
               "contact", "mutual_contact", "self")
_CHANNEL_FLAGS = ("broadcast", "megagroup", "verified", "restricted",
                  "signatures", "scam", "has_link", "has_geo",
                  "slowmode_enabled", "fake", "gigagroup", "noforwards",
                  "join_to_send", "join_request", "forum")


def build_peer_lookup(raw: bytes) -> Dict[int, Dict[str, Any]]:
    """Return ``{entity_id: descriptor}`` of the users and chats an answer
    names.

    Each descriptor has at minimum:

      - ``id``        — int64 entity id
      - ``type``      — ``"user"`` | ``"chat"`` | ``"channel"``
      - ``name``      — display name (title for chats/channels)
      - ``username``  — when present (else ``None``)
      - ``access_hash`` — ``None`` when the answer gives none a request can
        be addressed with: a ``min`` entity's opens its picture only

    and an ``avatar`` (:func:`build_avatar`) when the entity has a picture.
    """
    lookup: Dict[int, Dict[str, Any]] = {}
    entities = read_entities(raw)

    for user in entities.users.values():
        descriptor = _descriptor("user", user, format_user_name(user),
                                 user.get("profile_photo"))
        for flag in _USER_FLAGS:
            descriptor[flag] = user[flag]
        for field in ("first_name", "last_name", "phone"):
            if user.get(field) is not None:
                descriptor[field] = user[field]
        lookup[user["id"]] = descriptor

    for channel in entities.channels.values():
        descriptor = _descriptor("channel", channel, channel["title"],
                                 channel["photo"])
        for flag in _CHANNEL_FLAGS:
            descriptor[flag] = channel[flag]
        # The two names replies and live updates have always used.
        descriptor["is_megagroup"] = channel["megagroup"]
        descriptor["is_broadcast"] = channel["broadcast"]
        if channel.get("forbidden"):
            descriptor["forbidden"] = True
        lookup.setdefault(channel["id"], descriptor)

    for chat in entities.chats.values():
        if chat["title"] is not None:
            lookup.setdefault(chat["id"], _descriptor(
                "chat", chat, chat["title"], chat["photo"]))
    return lookup


def _descriptor(peer_type: str, entity: Dict[str, Any], name: Optional[str],
                photo: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    descriptor = {
        "id": entity["id"],
        "type": peer_type,
        "name": name,
        "username": entity.get("username"),
        "access_hash": (None if entity.get("min")
                        else entity.get("access_hash")),
    }
    avatar = build_avatar(peer_type, entity["id"], entity.get("access_hash"),
                          photo)
    if avatar:
        descriptor["avatar"] = avatar
    return descriptor


def build_avatar(peer_type: str, peer_id: Any, access_hash: Any,
                 photo: Optional[Dict[str, Any]]
                 ) -> Optional[Dict[str, Any]]:
    """Describe a peer's current profile photo for ``download_media``.

    ``photo`` is what
    :func:`tgnet.tl.entity_parser.describe_profile_photo` makes of the photo
    of a User / Chat / Channel object. The descriptor carries the
    peer as well, because the photo is downloaded through
    ``inputPeerPhotoFileLocation`` (peer + photo id, no file reference)::

        {"type": "peer_photo", "id": "<photo_id>", "dc_id": 2,
         "peer_type": "user", "peer_id": "<id>", "access_hash": "<hash>",
         "stripped_thumb": "<hex>" | None, "has_video": False}

    int64 values travel as decimal strings so a JavaScript client keeps
    them exact. A ``min`` user or channel may carry a restricted access
    hash; it is passed on as is, and a download it does not cover fails
    like any other. Returns ``None`` when the peer has no photo, or no
    access hash at all (users and channels need one; basic chats are
    addressed by id alone).
    """
    if not photo or not photo.get("photo_id") or not peer_id:
        return None
    if peer_type in ("user", "channel") and not access_hash:
        return None
    avatar: Dict[str, Any] = {
        "type": "peer_photo",
        "id": str(photo["photo_id"]),
        "dc_id": int(photo.get("dc_id") or 0),
        "peer_type": peer_type,
        "peer_id": str(peer_id),
        "stripped_thumb": photo.get("stripped_thumb"),
        "has_video": bool(photo.get("has_video")),
    }
    if access_hash:
        avatar["access_hash"] = str(access_hash)
    return avatar


def attach_peer_descriptors(messages: Iterable[Dict[str, Any]],
                            lookup: Dict[int, Dict[str, Any]]) -> None:
    """Name the peers of parsed messages in place: ``peer`` (the chat),
    ``from`` (the sender), ``via_bot``, and the recent commenters of a post
    (``replies.recent_repliers``). ``lookup`` is :func:`build_peer_lookup` of
    the answer the messages came in; a peer it does not have stays a bare id.
    """
    if not lookup:
        return
    for message in messages:
        for slot, field in (("peer", "peer_id"), ("from", "from_id")):
            descriptor = lookup.get(message.get(field))
            if descriptor:
                message[slot] = {
                    key: descriptor.get(key)
                    for key in ("id", "type", "name", "username", "avatar")}
        bot = lookup.get(message.get("via_bot_id"))
        if bot:
            message["via_bot"] = {key: bot.get(key)
                                  for key in ("id", "name", "username")}
        attach_replier_descriptors(message.get("replies") or {}, lookup)


def attach_replier_descriptors(replies: Dict[str, Any],
                               lookup: Dict[int, Dict[str, Any]]) -> None:
    """Name the ``recent_repliers`` of one message ``replies`` block in place.

    The block carries bare peer ids; the users / chats behind them ride in
    the same response, so ``lookup`` (from :func:`build_peer_lookup`) turns
    each into ``{type, id, name, username?}`` for the avatar row under a
    post.
    """
    for replier in replies.get("recent_repliers") or []:
        descriptor = lookup.get(replier.get("id"))
        if not descriptor:
            continue
        replier["name"] = descriptor.get("name")
        if descriptor.get("username"):
            replier["username"] = descriptor["username"]


def format_user_name(user: Dict[str, Any]) -> str:
    """Build a human-readable display name from a parsed User dict."""
    first = (user.get("first_name") or "").strip()
    last = (user.get("last_name") or "").strip()
    if first and last:
        return f"{first} {last}"
    if first:
        return first
    if last:
        return last
    username = user.get("username")
    if username:
        return f"@{username}"
    uid = user.get("id")
    return str(uid) if uid else ""
