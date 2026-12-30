"""
tgnet.tl.entity_parser
======================

The users, groups and channels an answer names, as the plain dicts the
actions answer with.

Telegram states a user or a chat once in an answer, in its ``users`` and
``chats`` vectors; everything else in it refers to them by id.
:func:`read_entities` collects them from any answer::

    entities = read_entities(raw)
    entities.users[777000]["first_name"]
    entities.channels[1777000111]["access_hash"]

Like :mod:`tgnet.tl.message_parser` it reads objects by the published schema
(:mod:`tgnet.tl.layouts`) and asks for fields by name, so one description
serves every spoken layer, and a flag is the one the schema gives that name.

* ``describe_*`` turn an object that was already read into a dict;
* ``read_*`` take the bytes of an answer.

An entity of a layer newer than the schema may end in an object the schema
does not have. The fields before it -- the id, the access hash, the names --
are described all the same.
"""

from __future__ import annotations

from typing import Any, Dict, Iterator, List, NamedTuple, Optional

from multogram_messenger.telegram.tgnet.tl import layouts
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    MAX_PEER_ID, describe_reaction,
)


# ---------------------------------------------------------------------
# What users and chats carry
# ---------------------------------------------------------------------

def describe_profile_photo(photo: Optional[TLObject]
                           ) -> Optional[Dict[str, Any]]:
    """A ``UserProfilePhoto`` / ``ChatPhoto``; ``None`` for an empty one::

        {"photo_id": "<int64>", "dc_id": int, "stripped_thumb": "<hex>" |
         None, "has_video": bool, "personal": bool}

    ``photo_id`` says which picture it is, so a new avatar can be told from
    the old one. ``stripped_thumb`` is the tiny preview Telegram ships with
    the peer: a placeholder that needs no download.
    """
    if photo is None or "photo_id" not in photo:
        return None
    stripped = photo.get("stripped_thumb")
    return {
        "photo_id": str(photo.get("photo_id")),
        "dc_id": photo.get("dc_id", 0),
        "stripped_thumb": stripped.hex() if stripped else None,
        "has_video": photo.flag("has_video"),
        "personal": photo.flag("personal"),
    }


# How a UserStatus reads as a last-seen mark.
_STATUS_MARKS = {
    "userStatusEmpty": "long_ago",
    "userStatusOnline": "online",
    "userStatusOffline": "offline",
    "userStatusRecently": "recently",
    "userStatusLastWeek": "last_week",
    "userStatusLastMonth": "last_month",
}


def describe_user_status(status: Optional[TLObject]) -> Dict[str, Any]:
    """When a user was last seen: ``{"status": mark}``.

    ``mark`` is ``online``, ``offline``, ``recently``, ``last_week``,
    ``last_month`` or ``long_ago`` (not seen for a long time, or hidden from
    everyone). ``offline`` adds ``was_online`` (unix time), ``online`` its
    ``expires``. Empty when the user carries no status, or an unknown one.
    """
    mark = _STATUS_MARKS.get(status.name) if status is not None else None
    if mark is None:
        return {}
    described: Dict[str, Any] = {"status": mark}
    for field in ("expires", "was_online"):
        if field in status:
            described[field] = status.get(field)
    return described


# The rights of ``chatAdminRights`` and ``chatBannedRights`` are named as the
# schema names them. These other names are the ones the actions have always
# used -- the Bot API's, mostly -- and stay understood and answered.
ADMIN_RIGHT_ALIASES = {
    "promote_members": "add_admins",
    "restrict_members": "ban_users",
    "manage_video_chats": "manage_call",
}
BANNED_RIGHT_ALIASES = {"send_documents": "send_docs"}


def describe_admin_rights(rights: Optional[TLObject]
                          ) -> Optional[Dict[str, bool]]:
    """``chatAdminRights`` as ``{right: held}``."""
    if rights is None:
        return None
    held = rights.flags()
    return {**held, **{alias: held.get(name, False)
                       for alias, name in ADMIN_RIGHT_ALIASES.items()}}


def describe_banned_rights(rights: Optional[TLObject]
                           ) -> Optional[Dict[str, Any]]:
    """``chatBannedRights`` as ``{"restricted", "allowed", "until_date"}``.

    ``restricted[x]`` is the bit as Telegram states it, ``allowed[x]`` its
    opposite, the way a client shows permissions. ``until_date`` 0 -- and
    ``0x7FFFFFFF``, which the default of a chat carries -- is forever.
    """
    if rights is None:
        return None
    restricted = rights.flags()
    for alias, name in BANNED_RIGHT_ALIASES.items():
        restricted[alias] = restricted.get(name, False)
    return {
        "restricted": restricted,
        "allowed": {name: not held for name, held in restricted.items()},
        "until_date": rights.get("until_date", 0),
    }


def describe_available_reactions(reactions: Optional[TLObject]
                                 ) -> Optional[Dict[str, Any]]:
    """Which reactions a chat allows::

        {"type": "none"}
        {"type": "all", "allow_user_reactions": bool}
        {"type": "some", "reactions": [
            {"type": "emoji", "emoji"}, {"type": "custom_emoji",
             "document_id"}, {"type": "paid"}]}
    """
    if reactions is None:
        return None
    if reactions.name == "chatReactionsNone":
        return {"type": "none"}
    if reactions.name == "chatReactionsAll":
        return {"type": "all",
                "allow_user_reactions": reactions.flag("allow_custom")}
    return {"type": "some",
            "reactions": [_describe_allowed_reaction(reaction)
                          for reaction in reactions.items("reactions")]}


def _describe_allowed_reaction(reaction: TLObject) -> Dict[str, Any]:
    described = describe_reaction(reaction)
    word = described.pop("reaction")
    if described["type"] == "emoji":
        described["emoji"] = word
    return described


def _active_usernames(entity: TLObject) -> List[str]:
    """The names an entity can be found by, collectible ones included. One
    its owner switched off no longer leads to it and is left out."""
    return [username.get("username")
            for username in entity.items("usernames")
            if username.flag("active") and username.get("username")]


def _describe_names(entity: TLObject, described: Dict[str, Any]) -> None:
    """``username`` and ``usernames``. An entity known only by collectible
    names has no username of its own: its first active one names it."""
    active = _active_usernames(entity)
    username = entity.get("username") or (active[0] if active else None)
    if username:
        described["username"] = username
    if active:
        described["usernames"] = active


# ---------------------------------------------------------------------
# Users
# ---------------------------------------------------------------------

_USER_FLAGS = ("self", "contact", "mutual_contact", "deleted", "bot",
               "verified", "restricted", "min", "scam", "fake", "premium",
               "stories_unavailable")


def describe_user(user: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``user``; ``None`` for anything else.

    A ``min`` user is a partial one: its ``access_hash`` counts only together
    with the message it came in. ``has_photo`` says whether there is a
    picture, ``profile_photo`` how to show it. A bot adds what it offers
    beside its chat: ``bot_inline``, ``bot_has_main_app``,
    ``bot_attach_menu``, ``bot_nochats``.
    """
    if user is None or user.name != "user" or not _is_entity(user):
        return None
    described: Dict[str, Any] = {"id": user.get("id")}
    for flag in _USER_FLAGS:
        described[flag] = user.flag(flag)
    if described["bot"]:
        described["bot_inline"] = "bot_inline_placeholder" in user
        for flag in ("bot_has_main_app", "bot_attach_menu", "bot_nochats"):
            described[flag] = user.flag(flag)
    for field in ("access_hash", "first_name", "last_name"):
        if field in user:
            described[field] = user.get(field)
    _describe_names(user, described)
    if "phone" in user:
        described["phone"] = user.get("phone")
    photo = describe_profile_photo(user.get("photo"))
    if photo:
        described["photo_id"] = photo["photo_id"]
        described["profile_photo"] = photo
    described["has_photo"] = photo is not None
    described.update(describe_user_status(user.get("status")))
    return described


# ---------------------------------------------------------------------
# Chats
# ---------------------------------------------------------------------

_CHANNEL_FLAGS = ("creator", "left", "broadcast", "verified", "megagroup",
                  "restricted", "signatures", "min", "scam", "has_link",
                  "has_geo", "slowmode_enabled", "call_active",
                  "call_not_empty", "fake", "gigagroup", "noforwards",
                  "join_to_send", "join_request", "forum")
_CHAT_FLAGS = ("creator", "left", "deactivated", "call_active",
               "call_not_empty", "noforwards")
_CHANNEL_NAMES = ("channel", "channelForbidden")
_CHAT_NAMES = ("chat", "chatForbidden", "chatEmpty")


def describe_channel(chat: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``channel`` -- a channel or a supergroup -- or ``None``.

    Always there: ``id``, ``access_hash`` (0 when the account was given
    none), ``title``, ``photo`` (see :func:`describe_profile_photo`),
    ``has_photo``, ``kicked`` and every flag of the channel. The rest is
    there when Telegram states it: ``username``, ``usernames``, ``date``,
    ``participants_count``, ``restriction_reason``, ``admin_rights``,
    ``banned_rights``, ``default_banned_rights``, ``stories_max_id``.

    One the account was banned from, or that went private, keeps what
    identifies it and is marked ``forbidden``. Its access hash still makes a
    request about it fail with what is really wrong (``CHANNEL_PRIVATE``).
    """
    if chat is None or chat.name not in _CHANNEL_NAMES or not _is_entity(chat):
        return None
    described: Dict[str, Any] = {
        "id": chat.get("id"),
        "access_hash": chat.get("access_hash", 0),
        "title": chat.get("title"),
    }
    for flag in _CHANNEL_FLAGS:
        described[flag] = chat.flag(flag)
    photo = describe_profile_photo(chat.get("photo"))
    described["photo"] = photo
    described["has_photo"] = photo is not None
    if chat.name == "channelForbidden":
        described.update(forbidden=True, left=True, kicked=True)
        if "until_date" in chat:
            described["until_date"] = chat.get("until_date")
        return described
    _describe_names(chat, described)
    for field in ("date", "participants_count"):
        if field in chat:
            described[field] = chat.get(field)
    if "restriction_reason" in chat:
        described["restriction_reason"] = [
            {field: reason.get(field)
             for field in ("platform", "reason", "text")}
            for reason in chat.items("restriction_reason")]
    _describe_rights(chat, described)
    banned = described.get("banned_rights")
    described["kicked"] = bool(banned
                               and banned["restricted"]["view_messages"])
    story = chat.get("stories_max_id")
    if story is not None and "max_id" in story:
        described["stories_max_id"] = story.get("max_id")
    return described


def describe_basic_chat(chat: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``chat`` -- a basic group -- or ``None``.

    ``migrated_to`` names the supergroup the group became. Of a group the
    account was removed from only ``id`` and ``title`` are left, marked
    ``forbidden``.
    """
    if chat is None or chat.name not in _CHAT_NAMES or not _is_entity(chat):
        return None
    described: Dict[str, Any] = {"id": chat.get("id"),
                                 "title": chat.get("title")}
    for flag in _CHAT_FLAGS:
        described[flag] = chat.flag(flag)
    if chat.name == "chatForbidden":
        described.update(forbidden=True, left=True)
    photo = describe_profile_photo(chat.get("photo"))
    described["photo"] = photo
    described["has_photo"] = photo is not None
    for field in ("participants_count", "date", "version"):
        if field in chat:
            described[field] = chat.get(field)
    target = chat.get("migrated_to")
    if target is not None and "channel_id" in target:
        described["migrated_to"] = {
            "constructor": f"0x{target.id:08X}",
            "channel_id": target.get("channel_id"),
            "access_hash": target.get("access_hash"),
        }
    _describe_rights(chat, described)
    return described


def _describe_rights(chat: TLObject, described: Dict[str, Any]) -> None:
    for field, describe in (("admin_rights", describe_admin_rights),
                            ("banned_rights", describe_banned_rights),
                            ("default_banned_rights",
                             describe_banned_rights)):
        rights = describe(chat.get(field))
        if rights is not None:
            described[field] = rights


# ---------------------------------------------------------------------
# The entities of an answer
# ---------------------------------------------------------------------

class Entities(NamedTuple):
    """The users and chats of an answer, each by id, in wire order."""

    users: Dict[int, Dict[str, Any]]
    channels: Dict[int, Dict[str, Any]]
    chats: Dict[int, Dict[str, Any]]


def _is_entity(entity: TLObject) -> bool:
    """Whether an object read as a user or a chat is one that has an id."""
    return 0 < entity.get("id", 0) < MAX_PEER_ID


def _carried(answer: TLObject, type_name: str) -> Iterator[TLObject]:
    """The objects of ``type_name`` an answer carries itself, or in the
    ``Updates`` it wraps."""
    if answer.type == type_name:
        yield answer
        return
    for field in answer.holding(type_name):
        if answer.declared(field).startswith("Vector"):
            yield from answer.items(field, _is_entity)
        else:
            yield answer.get(field)
    for field in answer.holding("Updates"):
        yield from _carried(answer.get(field), type_name)


def _searched(raw: bytes, type_name: str) -> Iterator[TLObject]:
    """The objects of ``type_name`` found in bytes that are no object of the
    schema: a bare vector, a piece of an answer, a newer wrapper."""
    entity = layouts.find_object(raw, 0, type_name, _is_entity)
    while entity is not None:
        yield entity
        entity = layouts.find_object(raw, entity.end, type_name, _is_entity)


def read_entities(raw: bytes) -> Entities:
    """Every user, channel and basic group an answer names.

    The first statement of an entity counts: a later one may be ``min``.
    """
    found = Entities({}, {}, {})
    answer = layouts.read_object(raw)
    if answer is not None and not answer.complete:
        answer.recover()
    describers = {"User": ((describe_user, found.users),),
                  "Chat": ((describe_channel, found.channels),
                           (describe_basic_chat, found.chats))}
    for type_name, kinds in describers.items():
        entities = (_searched(raw, type_name) if answer is None
                    else _carried(answer, type_name))
        for entity in entities:
            for describe, listed in kinds:
                described = describe(entity)
                if described is not None:
                    listed.setdefault(described["id"], described)
    return found


__all__ = [
    'ADMIN_RIGHT_ALIASES',
    'BANNED_RIGHT_ALIASES',
    'Entities',
    'describe_admin_rights',
    'describe_available_reactions',
    'describe_banned_rights',
    'describe_basic_chat',
    'describe_channel',
    'describe_profile_photo',
    'describe_user',
    'describe_user_status',
    'read_entities',
]
