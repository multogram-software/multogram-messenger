"""
actions.updates_parser
======================

Live updates as the plain dicts the listener broadcasts.

The server pushes an ``Updates`` container -- one event or several, with the
users and chats they mention -- and keeps what a client missed for
``updates.getDifference``. :func:`parse_frame` reads the one,
:func:`parse_difference` the other, and both give the same records::

    {"update_type": "updateReadHistoryInbox", "data": {...}}

``update_type`` is the TL name. ``data`` is the update's own fields under
their TL names, with a few rules that hold for every update:

* a peer is two keys, ``<field>_id`` and ``<field>_kind`` (``peer_id`` and
  ``peer_kind``: ``user`` / ``chat`` / ``channel``);
* ``msg_id`` is ``message_id``, and a list of message ids ``message_ids``;
* an ``int64`` that is no peer id is a decimal string: it does not fit a
  JavaScript number;
* a message, a photo, reactions, ... have the shape the other actions give
  them, and any other object is a dict with its TL name as ``constructor``.

The events a client draws from most -- messages, last-seen marks, typing,
stories, bots -- have a description of their own (``_DESCRIBED``).

Objects are walked by the published schema, so an update of any spoken layer
is read whole and the next one is found right after it. An update the schema
does not have (a layer newer than the client) is left out, the ones behind
it are found by their constructors, and the frame is marked ``incomplete``.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Dict, Iterable, List, Optional

from multogram_messenger.telegram.tgnet.tl import layouts
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_document, describe_media, describe_message, describe_peer,
    describe_photo, describe_poll, describe_reaction, describe_reactions,
    describe_short_message, peer_id, peer_kind, plain_text, snake_case,
)
from multogram_messenger.telegram.tgnet.tl.stories_parser import (
    describe_story, describe_story_reaction,
)

from multogram_messenger.telegram.actions._peer_lookup import (
    attach_peer_descriptors, build_peer_lookup,
)
from multogram_messenger.telegram.actions.bot_info import (
    describe_bot_commands, describe_bot_menu_button,
)

log = logging.getLogger(__name__)

# The constructors of ``Updates``, what a push frame is made of.
_CONTAINERS = frozenset({
    "updates", "updatesCombined", "updateShort", "updateShortMessage",
    "updateShortChatMessage", "updateShortSentMessage", "updatesTooLong",
})

# The updates that bring a message; their ``data`` is the message itself.
MESSAGE_UPDATES = frozenset({
    "updateNewMessage", "updateNewChannelMessage",
    "updateEditMessage", "updateEditChannelMessage",
    "updateNewScheduledMessage",
})


# ----------------------------------------------------------------------
# Public entry points
# ----------------------------------------------------------------------

def is_updates_frame(body: bytes) -> bool:
    """Whether a decrypted frame is an ``Updates`` container."""
    return get_update_name(_constructor(body)) in _CONTAINERS


def get_update_name(constructor_id: int) -> str:
    """The TL name of an update's or a container's constructor, or its hex
    code when the published schema has none."""
    return layouts.name_of(constructor_id) or f"0x{constructor_id:08X}"


def parse_frame(body: bytes) -> Optional[Dict[str, Any]]:
    """Describe a decrypted frame that is an ``Updates`` container; ``None``
    for any other::

        {
            "container":  "updates" | "updateShort" | ...,
            "date":       <int, unix time; 0 when the container has none>,
            "updates":    [{"update_type", "data"}, ...],
            "incomplete": <bool: an update could not be read>,
            "raw_remaining_hex": "<the bytes from that update on>",
        }

    ``raw_remaining_hex`` is there only when ``incomplete``.
    """
    container = layouts.read_object(body) if body else None
    if container is None or container.name not in _CONTAINERS:
        return None
    if not container.complete:
        container.recover()
    remaining = b""
    if container.name in ("updates", "updatesCombined"):
        updates = describe_updates(container.items("updates", _is_readable),
                                   body)
        if "updates" not in container:
            remaining = _unread_from(container, "updates", body)
    elif container.name == "updateShort":
        update = container.get("update")
        readable = update is not None and _is_readable(update)
        updates = describe_updates([update] if readable else [], body)
        if "update" not in container:
            remaining = body[container.start + 4:]
    else:
        updates = [_describe_short(container)]
    date = container.get("date", 0)
    if container.name == "updateShort" and "date" not in container:
        date = int.from_bytes(body[-4:], "little")      # its last field
    parsed: Dict[str, Any] = {
        "container": container.name,
        "date": date,
        "updates": updates,
        "incomplete": bool(remaining),
    }
    if remaining:
        parsed["raw_remaining_hex"] = remaining.hex()
    return parsed


def parse_difference(raw: bytes) -> Optional[Dict[str, Any]]:
    """Describe an ``updates.getDifference`` answer; ``None`` when it is not
    one::

        {"updates": [...], "incomplete": bool,
         "state": {"pts"?, "qts"?, "date"?}}

    The missed messages come first, as ``updateNewMessage`` in the order of
    their ids -- a reply after what it answers -- and the other updates as
    the server listed them. ``state`` is where the next request goes on from,
    with the fields the answer sets.
    """
    answer = layouts.read_object(raw)
    if answer is None or answer.type != "updates.Difference":
        return None
    if not answer.complete:
        answer.recover()
    if answer.name in ("updates.differenceEmpty",
                       "updates.differenceTooLong"):
        fields = ("date", "pts")
        return {"updates": [], "incomplete": False,
                "state": {field: answer.get(field) for field in fields
                          if field in answer}}
    lookup = build_peer_lookup(raw)
    messages = [_message_data(message, lookup)
                for message in answer.items("new_messages", _is_message)]
    messages = sorted((message for message in messages if message),
                      key=lambda message: message["id"])
    updates = [{"update_type": "updateNewMessage", "data": message}
               for message in messages]
    updates += describe_updates(
        answer.items("other_updates", _is_readable), raw)
    state = answer.get("state") or answer.get("intermediate_state")
    return {
        "updates": updates,
        "incomplete": not ("new_messages" in answer
                           and "other_updates" in answer),
        "state": {} if state is None else {
            field: state.get(field) for field in ("pts", "qts", "date")},
    }


def describe_updates(updates: Iterable[TLObject],
                     frame: bytes) -> List[Dict[str, Any]]:
    """Each ``Update`` as ``{"update_type", "data"}``. ``frame`` is the
    answer they came in: it names the peers of the messages among them."""
    lookup: Optional[Dict[int, Dict[str, Any]]] = None
    described = []
    for update in updates:
        try:
            if update.name in MESSAGE_UPDATES:
                if lookup is None:
                    lookup = build_peer_lookup(frame)
                data = _describe_message_update(update, lookup)
            else:
                data = _DESCRIBED.get(update.name, _describe_fields)(update)
        except Exception as exc:
            log.warning("%s could not be described: %s", update.name, exc)
            continue
        described.append({"update_type": update.name, "data": data})
    return described


# ----------------------------------------------------------------------
# What can be read
# ----------------------------------------------------------------------

def _constructor(body: bytes) -> int:
    return int.from_bytes((body or b"")[:4], "little")


def _is_message(message: Optional[TLObject]) -> bool:
    return describe_message(message) is not None


def _is_readable(update: TLObject) -> bool:
    """An update that was read whole, or whose message can be described from
    what of it was read."""
    return update.complete or (update.name in MESSAGE_UPDATES
                               and _is_message(update.get("message")))


def _unread_from(container: TLObject, field: str, body: bytes) -> bytes:
    """The bytes from the first object of the vector ``field`` that could
    not be read whole."""
    start = container.unread_at(field)
    if start is None:
        return b""
    position = start + 8        # the vector's constructor and its length
    for item in container.items(field):
        if item.start != position:
            break
        position = item.end
    return body[position:]


# ----------------------------------------------------------------------
# Any update
# ----------------------------------------------------------------------

# The ``long`` fields that hold the id of a peer. Those stay numbers.
_PEER_ID_FIELDS = frozenset({
    "user_id", "chat_id", "channel_id", "bot_id", "actor_id", "inviter_id",
    "admin_id", "broadcast_id", "linked_chat_id", "monoforum_id",
    "recent_requesters",
})

# The updates whose ``id`` is the id of a message.
_ID_IS_MESSAGE = frozenset({
    "updateMessageID", "updateChannelMessageViews",
    "updateChannelMessageForwards",
})

# Optional numbers a client reads without asking whether they are there.
_ZERO_WHEN_ABSENT = {
    "updateReadHistoryInbox": ("folder_id",),
    "updateReadChannelInbox": ("folder_id",),
    "updateChannelUserTyping": ("top_msg_id",),
    "updateMessageReactions": ("top_msg_id",),
    "updateChannelTooLong": ("pts",),
}

# Bytes up to this length are an id or a payload a client may need; longer
# ones are keys and pictures.
_SHORT_BYTES = 64

# The objects other actions already have a shape for, by TL type.
_SHAPES: Dict[str, Callable[[TLObject], Any]] = {
    "Document": describe_document,
    "Message": describe_message,
    "MessageMedia": describe_media,
    "MessageReactions": describe_reactions,
    "Peer": describe_peer,
    "Photo": describe_photo,
    "Poll": describe_poll,
    "Reaction": describe_reaction,
    "StoryItem": describe_story,
    "TextWithEntities": plain_text,
}


def _describe_fields(item: TLObject) -> Dict[str, Any]:
    """The fields of an object by the rules of this module."""
    data: Dict[str, Any] = dict(item.flags())
    for name in _ZERO_WHEN_ABSENT.get(item.name, ()):
        data[name] = 0
    for field in item.fields():
        declared = item.declared(field)
        if declared in ("#", "true"):
            continue
        value = item.get(field)
        if declared == "Peer":
            _set_peer(data, field, value)
        elif declared == "DialogPeer":
            if value.name == "dialogPeer":
                _set_peer(data, field, value.get("peer"))
            else:
                data["folder_id"] = value.get("folder_id")
        elif declared == "bytes":
            if len(value) <= _SHORT_BYTES:
                data[f"{field}_hex"] = value.hex()
        elif field == "msg_id" and declared == "int":
            data["message_id"] = value
        elif field == "id" and item.name in _ID_IS_MESSAGE:
            data["message_id"] = value
        elif field == "messages" and declared == "Vector<int>":
            data["message_ids"] = value
        else:
            data[field] = _describe_value(field, declared, value)
    return data


def _set_peer(data: Dict[str, Any], field: str, peer: TLObject) -> None:
    name = field[:-3] if field.endswith("_id") else field
    data[f"{name}_id"] = peer_id(peer)
    data[f"{name}_kind"] = peer_kind(peer)


def _describe_value(field: str, declared: str, value: Any) -> Any:
    if isinstance(value, list):
        item_type = declared[declared.index("<") + 1:-1]
        return [_describe_value(field, item_type, item) for item in value]
    if isinstance(value, TLObject):
        shape = _SHAPES.get(value.type)
        if shape is not None:
            return shape(value)
        return {"constructor": value.name, **_describe_fields(value)}
    if isinstance(value, bytes):
        return value.hex()
    if declared == "long" and field not in _PEER_ID_FIELDS:
        return str(value)
    return value


# ----------------------------------------------------------------------
# Updates with a description of their own
# ----------------------------------------------------------------------

def _message_data(message: Optional[TLObject],
                  lookup: Dict[int, Dict[str, Any]]
                  ) -> Optional[Dict[str, Any]]:
    """A message as ``parse_messages`` gives it, its chat and sender named,
    with the constructor it came in for diagnostics."""
    data = describe_message(message)
    if data is None:
        return None
    data["peer_kind"] = peer_kind(message.get("peer_id"))
    data["message_constructor"] = f"0x{message.id:08X}"
    attach_peer_descriptors([data], lookup)
    return data


def _describe_message_update(update: TLObject,
                             lookup: Dict[int, Dict[str, Any]]
                             ) -> Dict[str, Any]:
    message = update.get("message")
    data = _message_data(message, lookup)
    if data is None:
        data = {"id": None}
    for field in ("pts", "pts_count"):
        if field in update:
            data[field] = update.get(field)
    return data


def _describe_status(update: TLObject) -> Dict[str, Any]:
    """When a user was last seen: ``status`` is the TL name of it, and a user
    who is online or went offline has the time -- ``expires``,
    ``was_online``."""
    status = update.get("status")
    data = {
        "user_id": update.get("user_id"),
        "status": status.name,
        "status_constructor": f"0x{status.id:08X}",
    }
    for field in ("expires", "was_online"):
        if field in status:
            data[field] = status.get(field)
    return data


def _describe_typing(update: TLObject) -> Dict[str, Any]:
    """What somebody is doing in a chat: ``action`` in words (``typing``,
    ``record_audio``, ``upload_photo``, ...; ``cancel`` when they stopped),
    with the ``progress`` of an upload in percent."""
    data = _describe_fields(update)
    action = update.get("action")
    name = action.name.replace("sendMessage", "", 1)
    data["action"] = snake_case(
        name[:-len("Action")] if name.endswith("Action") else name)
    data["action_constructor"] = f"0x{action.id:08X}"
    if "progress" in action:
        data["progress"] = action.get("progress")
    return data


def _describe_message_id(update: TLObject) -> Dict[str, Any]:
    """Which id the server gave the message a client sent as ``random_id``
    -- a number, as the client chose it."""
    return {"message_id": update.get("id"),
            "random_id": update.get("random_id")}


def _describe_story_update(update: TLObject) -> Dict[str, Any]:
    """The stories actions name a peer ``peer_type`` and ``peer_id``."""
    data = _describe_fields(update)
    data["peer_type"] = data.pop("peer_kind")
    if "reaction" in update:
        data["reaction"] = describe_story_reaction(update.get("reaction"))
    return data


def _describe_menu_button(update: TLObject) -> Dict[str, Any]:
    return {"bot_id": update.get("bot_id"),
            "menu_button": describe_bot_menu_button(update.get("button"))}


def _describe_commands(update: TLObject) -> Dict[str, Any]:
    """The commands a bot offers in a chat."""
    peer = update.get("peer")
    return {"peer_type": peer_kind(peer), "peer_id": peer_id(peer),
            "bot_id": update.get("bot_id"),
            "commands": describe_bot_commands(update.items("commands"))}


_DESCRIBED: Dict[str, Callable[[TLObject], Dict[str, Any]]] = {
    "updateMessageID": _describe_message_id,
    "updateUserStatus": _describe_status,
    "updateUserTyping": _describe_typing,
    "updateChatUserTyping": _describe_typing,
    "updateChannelUserTyping": _describe_typing,
    "updateStory": _describe_story_update,
    "updateReadStories": _describe_story_update,
    "updateSentStoryReaction": _describe_story_update,
    "updateNewStoryReaction": _describe_story_update,
    "updateBotMenuButton": _describe_menu_button,
    "updateBotCommands": _describe_commands,
}


# ----------------------------------------------------------------------
# Containers that are an update themselves
# ----------------------------------------------------------------------

def _describe_short(container: TLObject) -> Dict[str, Any]:
    """The one record of a container without a list of updates."""
    if container.name == "updatesTooLong":
        # Too much was missed: the listener fetches the difference.
        return {"update_type": container.name, "data": {}}
    counters = {field: container.get(field, 0)
                for field in ("pts", "pts_count")}
    if container.name == "updateShortSentMessage":
        # What the server answers to a message this account sent.
        return {"update_type": container.name, "data": {
            "message_id": container.get("id"), **counters,
            "out": container.flag("out")}}
    # A plain text comes without the users it mentions: the broadcaster
    # names the chat and the sender. The bare ids are repeated under the
    # names the container has them, for clients that read those.
    data = describe_short_message(container)
    data.update(counters)
    data["message_id"] = data["id"]
    if container.name == "updateShortMessage":
        data["peer_kind"] = "user"
        data["user_id"] = data["peer_id"]
    else:
        data["peer_kind"] = "chat"
        data["chat_id"] = data["peer_id"]
    return {"update_type": "updateNewMessage", "data": data}


__all__ = [
    'MESSAGE_UPDATES',
    'describe_updates',
    'get_update_name',
    'is_updates_frame',
    'parse_difference',
    'parse_frame',
]
