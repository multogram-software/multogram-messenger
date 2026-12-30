"""
TL response parsers for common Telegram API responses.

Turns the raw bytes of an answer into plain dicts:

- users (users.getFullUser, users.getUsers, channels.getParticipants);
- messages (messages.getHistory and every other ``messages.Messages``), with
  the members of an album folded into one post;
- the read marks of a dialog (messages.getPeerDialogs).

A single message and what it carries is read by
:mod:`tgnet.tl.message_parser`, the users and chats an answer names by
:mod:`tgnet.tl.entity_parser`.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.tl import layouts
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    peer_id, read_messages,
)


def parse_users_full_response(raw: bytes) -> Dict[str, Any]:
    """The user a ``users.userFull`` is about, out of its ``users`` vector:
    ``{"ok": True, "user": {...}}``. Without ``user`` when the answer holds
    none; ``constructor`` then names what came instead."""
    answer = layouts.read_object(raw)
    users = read_entities(raw).users
    wanted = None
    if answer is not None and answer.name == "users.userFull":
        full_user = answer.get("full_user")
        wanted = full_user.get("id") if full_user is not None else None
    user = users.get(wanted) or next(iter(users.values()), None)
    if user is not None:
        return {"ok": True, "user": user}
    return {"ok": True, "constructor": f"0x{_constructor(raw):08X}"}


def _constructor(raw: bytes) -> int:
    return int.from_bytes(raw[:4], "little")


# The answers of the ``messages.Messages`` family: what each says beside its
# messages. ``count`` is the size of the whole list a slice is taken from.
_MESSAGES_FIELDS = ("count", "next_rate", "offset_id_offset", "pts")


def parse_peer_dialogs(raw: bytes,
                       target_id: Optional[int] = None
                       ) -> Optional[Dict[str, Any]]:
    """The read marks and unread counters of a dialog in a
    ``messages.peerDialogs`` answer (or in any other that lists dialogs)::

        {"peer_id", "top_message", "read_inbox_max_id", "read_outbox_max_id",
         "unread_count", "unread_mentions_count", "unread_reactions_count",
         "unread_mark", "pinned"}

    With ``target_id`` it is the dialog of that peer, without it the first
    one. ``None`` when there is none, so the caller can answer "no marks"
    without looking into the bytes.
    """
    answer = layouts.read_object(raw)
    dialogs = answer.items("dialogs") if answer is not None else []
    if not dialogs:
        found = layouts.find_object(raw, 0, "Dialog")
        dialogs = [found] if found is not None else []
    for dialog in dialogs:
        if dialog.name != "dialog":
            continue        # a folder or a community has no marks of its own
        owner = peer_id(dialog.get("peer"))
        if owner is None or target_id not in (None, owner):
            continue
        described: Dict[str, Any] = {"peer_id": owner}
        for field in ("top_message", "read_inbox_max_id",
                      "read_outbox_max_id", "unread_count",
                      "unread_mentions_count", "unread_reactions_count"):
            described[field] = dialog.get(field, 0)
        described["unread_mark"] = dialog.flag("unread_mark")
        described["pinned"] = dialog.flag("pinned")
        return described
    return None


def parse_messages_response(raw: bytes) -> Dict[str, Any]:
    """A ``messages.Messages`` answer: ``{"ok": True, "messages": [...]}``
    with what the answer says of the whole list -- ``count``, ``next_rate``,
    ``offset_id_offset``, ``pts`` -- where it does.

    An album is one entry (see :func:`_group_album_messages`). Another answer
    that carries messages is read as well; ``constructor`` then names it.
    """
    result: Dict[str, Any] = {"ok": True}
    answer = layouts.read_object(raw)
    if answer is not None and answer.type == "messages.Messages":
        for field in _MESSAGES_FIELDS:
            if field in answer:
                result[field] = answer.get(field)
    else:
        result["constructor"] = f"0x{_constructor(raw):08X}"
    result["messages"] = _group_album_messages(read_messages(raw))
    return result


def _group_album_messages(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Group messages that belong to the same album into one logical message.

    Album members share the same ``grouped_id`` (an int64 the server
    stamps onto every message of a media album). Grouping by that id
    is precise — two distinct albums posted in the same second would
    collide under a date-only heuristic but never under grouped_id.
    Fallback to ``date`` when grouped_id is missing, so an older
    schema or a partially-extracted message still folds correctly.

    The caption text lives on one of the members (usually the last
    one); we surface it on the merged entry along with its
    ``text_html`` / ``entities`` so the frontend can render the
    album with formatting intact.
    """
    if not messages:
        return messages

    result = []
    i = 0

    while i < len(messages):
        msg = messages[i]

        if not msg.get("grouped"):
            # Not part of an album — keep as-is
            # Wrap single media into a list for consistent format
            if "media" in msg:
                msg["media"] = [msg["media"]]
            result.append(msg)
            i += 1
            continue

        # Collect all consecutive grouped messages that belong to
        # the same album. Match on ``grouped_id`` when both messages
        # carry it (the precise case); fall back to ``date`` when
        # either side is missing the id, mirroring the previous
        # behaviour for partial parses.
        album_gid = msg.get("grouped_id")
        album_date = msg.get("date")
        album_msgs = [msg]
        j = i + 1
        while j < len(messages):
            next_msg = messages[j]
            if not next_msg.get("grouped"):
                break
            next_gid = next_msg.get("grouped_id")
            if album_gid and next_gid:
                if next_gid != album_gid:
                    break
            elif next_msg.get("date") != album_date:
                break
            album_msgs.append(next_msg)
            j += 1

        # Merge album into a single message
        # Find the message with caption text (non-empty text). The
        # caption-bearing item also owns the formatted variant and
        # the entity list, so we keep them aligned by picking all
        # three from the same source message.
        caption_msg = next(
            (m for m in album_msgs if m.get("text")),
            album_msgs[0],
        )
        caption = caption_msg.get("text", "")
        caption_html = caption_msg.get("text_html", "")
        caption_entities = caption_msg.get("entities")

        # Collect all media, tagging each entry with the per-message
        # edit / deletion metadata so the frontend can render the
        # right affordances on the specific item rather than the
        # album as a whole.
        #
        # Album member states we surface explicitly:
        #
        # * ``edited`` / ``edit_date`` / ``edit_hide`` — set when
        #   ``messages.editMessage`` updated this slot in place; the
        #   grouped_id stays unchanged so the item is still part of
        #   the album.
        # * ``deleted`` — set when the slot's media is
        #   ``messageMediaEmpty`` (the parser turns this into
        #   ``{type: "empty", deleted: true}``) or when the member
        #   came back as a ``messageEmpty`` constructor (hard delete).
        #
        # Every media entry always carries booleans for ``edited``,
        # ``edit_hide`` and ``deleted`` so the frontend can rely on a
        # stable schema (``mi.edited === false`` instead of
        # ``=== undefined``).
        media_list = []
        edited_any = False
        deleted_any = False
        for m in album_msgs:
            mm = m.get("media")
            if isinstance(mm, dict):
                media_entry = dict(mm)
            elif mm:
                media_entry = mm
            else:
                # The wire put this member in messageEmpty form OR
                # carried a message with no media flag at all. Either
                # way the frontend should know the slot exists but
                # has nothing to render — represent it as a deleted
                # placeholder so album indexing stays aligned with
                # ``album_msg_ids``.
                media_entry = {"type": "empty", "deleted": True}

            media_entry["msg_id"] = m.get("id")
            edit_date = m.get("edit_date")
            media_entry["edit_date"] = edit_date if edit_date else None
            media_entry["edit_hide"] = bool(m.get("edit_hide"))
            media_entry["edited"] = bool(
                edit_date and not m.get("edit_hide")
            )
            # ``deleted`` already lives on the dict for
            # messageMediaEmpty; normalise the type to bool for the
            # other cases.
            media_entry["deleted"] = bool(media_entry.get("deleted"))

            if media_entry["edited"]:
                edited_any = True
            if media_entry["deleted"]:
                deleted_any = True

            media_list.append(media_entry)

        # The merged entry's top-level ``edit_date`` reports the
        # most recent edit across every member; ``edited`` mirrors
        # the same "any member edited" badge logic official clients
        # use. ``deleted`` is true when at least one slot is empty
        # — the frontend can use it to decide whether to render the
        # album with a "1 of N hidden" caption.
        album_edit_date = max(
            (m.get("edit_date") or 0 for m in album_msgs), default=0,
        ) or None
        album_edit_hide = any(m.get("edit_hide") for m in album_msgs)

        # Use the first message's metadata as base
        merged = {
            "id": album_msgs[0]["id"],
            "out": album_msgs[0].get("out", False),
            "mentioned": album_msgs[0].get("mentioned", False),
            "media_unread": album_msgs[0].get("media_unread", False),
            "silent": album_msgs[0].get("silent", False),
            "pinned": album_msgs[0].get("pinned", False),
            "peer_id": album_msgs[0].get("peer_id"),
            "date": album_date,
            "text": caption,
            "text_html": caption_html,
            "media": media_list,
            "album": True,
            # Expose the album identifier on the merged entry too so
            # the frontend can correlate it with the per-message
            # ``grouped_id`` it sees on the live ``updateNewMessage``
            # push events. ``album_msg_ids`` lists every member id in
            # send order — useful for "open this album" deep-links
            # and for the message cache invalidation key.
            "grouped_id": album_gid,
            "album_msg_ids": [m["id"] for m in album_msgs],
            "edited": edited_any,
            "edit_date": album_edit_date,
            "edit_hide": album_edit_hide,
            "deleted": deleted_any,
        }

        if caption_entities:
            merged["entities"] = caption_entities

        if album_msgs[0].get("from_id"):
            merged["from_id"] = album_msgs[0]["from_id"]

        result.append(merged)
        i = j

    return result


def parse_participants_response(raw: bytes) -> Dict[str, Any]:
    """A ``channels.channelParticipants`` answer: ``count``, how many members
    the chat has, and ``users``, the page."""
    result: Dict[str, Any] = {"ok": True}
    answer = layouts.read_object(raw)
    if answer is not None and "count" in answer:
        result["count"] = answer.get("count")
    else:
        result["constructor"] = f"0x{_constructor(raw):08X}"
    result["users"] = list(read_entities(raw).users.values())
    return result
