"""
tgnet.tl.message_parser
=======================

Messages, and what they carry, as the plain dicts the actions answer with.

Every object is walked by the published schema (:mod:`tgnet.tl.layouts`) and
its fields are asked for by name, so one parser reads the forms of every
spoken layer: a field a layer added is found where that layer put it, and one
a form does not have is simply absent.

The functions come in two kinds:

* ``describe_*`` turn an object that was already read into a dict;
* ``parse_*`` / ``read_messages`` take the bytes of an answer.

A message of a layer newer than the schema may carry an object the schema does
not have. It is described from the fields before that object and from those
found behind it (:meth:`tgnet.tl.layouts.TLObject.recover`).

``int64`` ids that go to a client are decimal strings: they do not fit a
JavaScript number. Ids of peers do, and stay ints.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

from multogram_messenger.telegram.tgnet.tl import layouts
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject
from multogram_messenger.telegram.tgnet.tl.message_entities import (
    describe_entities, render_html,
)
from multogram_messenger.telegram.tgnet.tl.video_message import (
    describe_display,
)

# Unix time of a plausible message: 2010-01-01 .. 2040-01-01.
_DATE_MIN = 1_262_304_000
_DATE_MAX = 2_208_988_800

# Telegram keeps the ids of peers inside the safe integers of JavaScript.
MAX_PEER_ID = 1 << 52

_PEER_KINDS = {"peerUser": "user", "peerChat": "chat",
               "peerChannel": "channel"}
_PEER_FIELDS = {"peerUser": "user_id", "peerChat": "chat_id",
                "peerChannel": "channel_id"}


# ---------------------------------------------------------------------
# Peers, texts, reactions
# ---------------------------------------------------------------------

def _any(_item: TLObject) -> bool:
    """For a vector whose items keep their places, an unreadable one too."""
    return True


def peer_kind(peer: Optional[TLObject]) -> str:
    """``"user"`` / ``"chat"`` / ``"channel"`` of a ``Peer``."""
    return _PEER_KINDS.get(peer.name if peer else "", "unknown")


def peer_id(peer: Optional[TLObject]) -> Optional[int]:
    """The id a ``Peer`` names; ``None`` when there is no peer or its id is
    not one Telegram gives out."""
    if peer is None or peer.name not in _PEER_FIELDS:
        return None
    value = peer.get(_PEER_FIELDS[peer.name])
    return value if value and 0 < value < MAX_PEER_ID else None


def describe_peer(peer: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """``{"type": "user" | "chat" | "channel", "id": int}``."""
    found = peer_id(peer)
    return None if found is None else {"type": peer_kind(peer), "id": found}


def describe_reaction(reaction: Optional[TLObject]) -> Dict[str, Any]:
    """A ``Reaction``: ``type`` is ``emoji``, ``custom_emoji`` (with its
    ``document_id``), ``paid`` or ``empty``; ``reaction`` is the emoji, or a
    word that stands for the rest."""
    name = reaction.name if reaction else ""
    if name == "reactionEmoji":
        return {"type": "emoji", "reaction": reaction.get("emoticon", "")}
    if name == "reactionCustomEmoji":
        document_id = reaction.get("document_id", 0)
        return {"type": "custom_emoji", "reaction": f"custom:{document_id}",
                "document_id": document_id}
    if name == "reactionPaid":
        return {"type": "paid", "reaction": "paid"}
    return {"type": "empty", "reaction": ""}


def describe_reactions(reactions: Optional[TLObject]
                       ) -> Optional[Dict[str, Any]]:
    """The reaction counts of ``messageReactions``::

        {
            "min": bool, "can_see_list": bool, "reactions_as_tags": bool,
            "total_count": int,
            "results": [{"reaction", "type", "count", "chosen",
                         "chosen_order", "document_id"?}],
        }
    """
    if reactions is None or reactions.name != "messageReactions":
        return None
    results: List[Dict[str, Any]] = []
    for entry in reactions.items("results"):
        described = describe_reaction(entry.get("reaction"))
        order = entry.get("chosen_order")
        result = {
            "reaction": described["reaction"],
            "type": described["type"],
            "count": entry.get("count", 0),
            "chosen": order is not None,
            "chosen_order": order,
        }
        if "document_id" in described:
            result["document_id"] = described["document_id"]
        results.append(result)
    return {
        "min": reactions.flag("min"),
        "can_see_list": reactions.flag("can_see_list"),
        "reactions_as_tags": reactions.flag("reactions_as_tags"),
        "total_count": sum(result["count"] for result in results),
        "results": results,
    }


def describe_replies(replies: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """The comment / thread counters of ``messageReplies``::

        {
            "comments":        bool,   # broadcast post with a discussion group
            "count":           int,    # number of replies / comments
            "replies_pts":     int,
            "recent_repliers": [{"type": "user"|"chat"|"channel", "id": int}],
            "channel_id":      int,    # discussion group (comments only)
            "max_id":          int,    # newest reply id, when known
            "read_max_id":     int,    # newest reply the account has read
        }

    A key whose field the block does not carry is left out.
    """
    if replies is None or replies.name != "messageReplies":
        return None
    described: Dict[str, Any] = {
        "comments": replies.flag("comments"),
        "count": replies.get("replies", 0),
        "replies_pts": replies.get("replies_pts", 0),
    }
    if "recent_repliers" in replies:
        repliers = map(describe_peer, replies.items("recent_repliers"))
        described["recent_repliers"] = [peer for peer in repliers if peer]
    for field in ("channel_id", "max_id", "read_max_id"):
        if field in replies:
            described[field] = replies.get(field)
    return described


def plain_text(text: Optional[TLObject]) -> str:
    """The text of a ``textWithEntities``, without its formatting."""
    return text.get("text", "") if text is not None else ""


# ---------------------------------------------------------------------
# Photos and documents
# ---------------------------------------------------------------------

_SIZE_KINDS = {
    "photoSizeEmpty": "empty",
    "photoSize": "photo",
    "photoCachedSize": "cached",
    "photoStrippedSize": "stripped",
    "photoSizeProgressive": "progressive",
    "photoPathSize": "path",
    "videoSize": "video",
    "videoSizeEmojiMarkup": "video_emoji_markup",
    "videoSizeStickerMarkup": "video_sticker_markup",
}


def describe_size(size: TLObject) -> Dict[str, Any]:
    """A ``PhotoSize`` / ``VideoSize``: its ``kind``, Telegram's one-letter
    ``type``, the pixel and byte sizes when known, and the inline bytes of the
    kinds that carry the picture itself, for a placeholder before any
    download. The markup kinds are drawn by the client and have no file."""
    described: Dict[str, Any] = {
        "kind": _SIZE_KINDS.get(size.name, "unknown")}
    for field in ("type", "w", "h", "size"):
        if field in size:
            described[field] = size.get(field)
    if "bytes" in size:
        data = size.get("bytes")
        described["size"] = len(data)
        described["bytes_hex"] = data.hex()
    if size.name == "photoSizeProgressive":
        described["sizes"] = size.get("sizes")
        described["size"] = max(described["sizes"], default=0)
    if size.name == "videoSize":
        described["video_start_ts"] = size.get("video_start_ts")
    return described


def describe_attribute(attribute: TLObject) -> Dict[str, Any]:
    """A ``DocumentAttribute`` as ``{"type": <name>, ...}``, its fields under
    their TL names (``round_message``, ``w`` / ``h``, ...)."""
    name = attribute.name
    get = attribute.get
    if name == "documentAttributeImageSize":
        return {"type": "image_size", "w": get("w"), "h": get("h")}
    if name == "documentAttributeAnimated":
        return {"type": "animated"}
    if name == "documentAttributeVideo":
        return {
            "type": "video",
            "duration": get("duration"),
            "w": get("w"),
            "h": get("h"),
            "round_message": attribute.flag("round_message"),
            "supports_streaming": attribute.flag("supports_streaming"),
            "nosound": attribute.flag("nosound"),
            "preload_prefix_size": get("preload_prefix_size"),
            "video_start_ts": get("video_start_ts"),
            "video_codec": get("video_codec") or None,
            "display_events": describe_display(get("display_metadata")),
        }
    if name == "documentAttributeAudio":
        return {
            "type": "audio",
            "duration": get("duration"),
            "voice": attribute.flag("voice"),
            "title": get("title") or None,
            "performer": get("performer") or None,
            "waveform_hex": get("waveform", b"").hex() or None,
        }
    if name == "documentAttributeFilename":
        return {"type": "filename", "file_name": get("file_name")}
    if name == "documentAttributeSticker":
        coords = get("mask_coords")
        return {
            "type": "sticker",
            "alt": get("alt"),
            "mask": attribute.flag("mask"),
            "mask_coords": None if coords is None else {
                field: coords.get(field) for field in ("n", "x", "y", "zoom")
            },
        }
    if name == "documentAttributeHasStickers":
        return {"type": "has_stickers"}
    if name == "documentAttributeCustomEmoji":
        return {
            "type": "custom_emoji",
            "alt": get("alt"),
            "free": attribute.flag("free"),
            "text_color": attribute.flag("text_color"),
        }
    return {"type": snake_case(name.replace("documentAttribute", "", 1))}


def _inline_preview(sizes: List[Dict[str, Any]]) -> Optional[str]:
    """The picture Telegram ships inside the sizes themselves, as hex: a
    client paints it before anything is downloaded."""
    for size in sizes:
        if size["kind"] in ("stripped", "path", "cached") \
                and size.get("bytes_hex"):
            return size["bytes_hex"]
    return None


def describe_photo(photo: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """What it takes to show and download a ``Photo``; ``None`` for
    ``photoEmpty``.

    ``id`` / ``access_hash`` / ``file_reference`` are the key of
    ``upload.getFile``, ``dc_id`` the datacenter the file lies on, and
    ``sizes`` its variants (see :func:`describe_size`).
    """
    if photo is None or photo.name != "photo":
        return None
    sizes = [describe_size(size) for size in photo.items("sizes")]
    video_sizes = [describe_size(size) for size in photo.items("video_sizes")]
    return {
        "type": "photo",
        "id": str(photo.get("id", 0)),
        "access_hash": str(photo.get("access_hash", 0)),
        "file_reference": photo.get("file_reference", b"").hex(),
        "dc_id": photo.get("dc_id", 0),
        "sizes": sizes,
        "video_sizes": video_sizes or None,
        "inline_thumb_hex": _inline_preview(sizes),
    }


def describe_document(document: Optional[TLObject]
                      ) -> Optional[Dict[str, Any]]:
    """What it takes to show and download a ``Document``; ``None`` for
    ``documentEmpty``.

    ``type`` says what the file is by its attributes and mime type: ``voice``,
    ``video_note``, ``video``, ``audio``, ``gif`` or ``document``. The fields
    a preview needs (``duration``, ``width``, ``height``, ``voice``,
    ``round``, ``display_events``, ``supports_streaming``) are lifted out of
    ``attributes``, which holds every attribute whole.
    """
    if document is None or document.name != "document":
        return None
    attributes = [describe_attribute(attribute)
                  for attribute in document.items("attributes")]
    thumbs = [describe_size(size) for size in document.items("thumbs")]
    video_thumbs = [describe_size(size)
                    for size in document.items("video_thumbs")]
    mime = document.get("mime_type", "")
    described: Dict[str, Any] = {
        "type": "document",
        "id": str(document.get("id", 0)),
        "access_hash": str(document.get("access_hash", 0)),
        "file_reference": document.get("file_reference", b"").hex(),
        "dc_id": document.get("dc_id", 0),
        "mime_type": mime,
        "size": document.get("size", 0),
        "file_name": None,
        "thumbs": thumbs or None,
        "video_thumbs": video_thumbs or None,
        "inline_thumb_hex": _inline_preview(thumbs),
        "attributes": attributes,
    }
    for attribute in attributes:
        kind = attribute["type"]
        if kind == "filename":
            described["file_name"] = attribute["file_name"]
        if kind in ("image_size", "video"):
            described["width"] = attribute["w"]
            described["height"] = attribute["h"]
        if kind in ("video", "audio"):
            described["duration"] = attribute["duration"]
        if attribute.get("voice"):
            described["voice"] = True
        if attribute.get("round_message"):
            described["round"] = True
        if attribute.get("display_events"):
            described["display_events"] = attribute["display_events"]
        if attribute.get("supports_streaming"):
            described["supports_streaming"] = True
    if described.get("voice"):
        described["type"] = "voice"
    elif described.get("round"):
        described["type"] = "video_note"
    elif mime.startswith("video/"):
        described["type"] = "video"
    elif mime.startswith("audio/"):
        described["type"] = "audio"
    elif mime == "image/gif":
        described["type"] = "gif"
    return described


# ---------------------------------------------------------------------
# Media
# ---------------------------------------------------------------------

# The media that is not a file of its own: what a message shows it as.
_MEDIA_TYPES = {
    "messageMediaWebPage": "webpage",
    "messageMediaGeo": "geo",
    "messageMediaGeoLive": "geo_live",
    "messageMediaVenue": "venue",
    "messageMediaContact": "contact",
    "messageMediaDice": "dice",
    "messageMediaGame": "game",
    "messageMediaInvoice": "invoice",
    "messageMediaPaidMedia": "paid_media",
    "messageMediaGiveaway": "giveaway",
    "messageMediaGiveawayResults": "giveaway_results",
    "messageMediaStory": "story",
    "messageMediaToDo": "todo",
    "messageMediaVideoStream": "video_stream",
    "messageMediaUnsupported": "unsupported",
}

# Every ``type`` of a media there is no file of to download.
FILELESS_MEDIA = frozenset(_MEDIA_TYPES.values()) | {
    "poll", "widget", "empty", "unknown"}


def describe_media(media: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``MessageMedia``.

    A photo or document carries what its preview and download need (see
    :func:`describe_photo`, :func:`describe_document`) and whether it is under
    a ``spoiler``; a poll its question and answers; a widget its frame. The
    rest say what they are. ``{"type": "empty", "deleted": True}`` is a slot
    whose media is gone: an edit took it out, or its timer ran out.
    """
    if media is None:
        return None
    name = media.name
    if name in ("messageMediaPhoto", "messageMediaDocument"):
        if name == "messageMediaPhoto":
            described = describe_photo(media.get("photo"))
        else:
            described = describe_document(media.get("document"))
        if described is None:
            return {"type": ("photo" if name == "messageMediaPhoto"
                             else "document")}
        described["spoiler"] = media.flag("spoiler")
        return described
    if name == "messageMediaPoll":
        poll = describe_poll(media.get("poll"))
        return {"type": "poll", "poll": poll} if poll else {"type": "poll"}
    if name == "messageMediaWidget":
        widget: Dict[str, Any] = {
            "type": "widget",
            "width": media.get("width", 0),
            "height": media.get("height", 0),
            "is_copy": media.flag("is_copy"),
            "can_query": media.flag("can_query"),
        }
        if "widget_id" in media:
            widget["widget_id"] = str(media.get("widget_id"))
        return widget
    if name == "messageMediaEmpty":
        return {"type": "empty", "deleted": True}
    if name in _MEDIA_TYPES:
        return {"type": _MEDIA_TYPES[name]}
    return _unknown_media(media.id)


def _unknown_media(constructor: int) -> Dict[str, Any]:
    return {"type": "unknown", "constructor": f"0x{constructor:08X}"}


def describe_poll(poll: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``Poll``: the question, the answers -- each with its ``index``,
    ``text`` and the ``option_hex`` a vote sends -- and what a vote must
    respect."""
    if poll is None or poll.name != "poll":
        return None
    answers = poll.items("answers", accept=_any)
    return {
        "id": str(poll.get("id", 0)),
        "closed": poll.flag("closed"),
        "public_voters": poll.flag("public_voters"),
        "multiple_choice": poll.flag("multiple_choice"),
        "quiz": poll.flag("quiz"),
        "question": plain_text(poll.get("question")),
        "answers": [{
            "index": index,
            "text": plain_text(answer.get("text")),
            "option_hex": answer.get("option", b"").hex(),
        } for index, answer in enumerate(answers)
            if answer.name == "pollAnswer"],
    }


# ---------------------------------------------------------------------
# Keyboards
# ---------------------------------------------------------------------

# What a button does, under the names of every layer's forms: a constructor
# per behaviour up to layer 228, from 229 on one button with a typed ``type``.
_BUTTON_TYPES = {
    "keyboardButton": "button",
    "buttonTypeDefault": "button",
    "keyboardButtonUrl": "url",
    "inlineButtonTypeUrl": "url",
    "keyboardButtonCallback": "callback",
    "inlineButtonTypeCallback": "callback",
    "keyboardButtonRequestPhone": "request_phone",
    "buttonTypeRequestPhone": "request_phone",
    "keyboardButtonRequestGeoLocation": "request_geo",
    "buttonTypeRequestGeoLocation": "request_geo",
    "keyboardButtonSwitchInline": "switch_inline",
    "inlineButtonTypeSwitchInline": "switch_inline",
    "keyboardButtonGame": "game",
    "inlineButtonTypeGame": "game",
    "keyboardButtonBuy": "buy",
    "inlineButtonTypeBuy": "buy",
    "keyboardButtonUrlAuth": "url_auth",
    "inlineButtonTypeUrlAuth": "url_auth",
    "keyboardButtonRequestPoll": "request_poll",
    "buttonTypeRequestPoll": "request_poll",
    "keyboardButtonUserProfile": "user_profile",
    "inlineButtonTypeUserProfile": "user_profile",
    "keyboardButtonWebView": "web_view",
    "inlineButtonTypeWebView": "web_view",
    "keyboardButtonSimpleWebView": "simple_web_view",
    "buttonTypeSimpleWebView": "simple_web_view",
    "keyboardButtonRequestPeer": "request_peer",
    "buttonTypeRequestPeer": "request_peer",
    "keyboardButtonCopy": "copy_text",
    "inlineButtonTypeCopy": "copy_text",
    "inlineButtonTypeDisabled": "disabled",
}

# What a button carries for its behaviour, under the TL names.
_BUTTON_FIELDS = ("url", "query", "copy_text", "fwd_text", "button_id",
                  "max_quantity", "user_id", "quiz")

_PEER_REQUESTS = {
    "requestPeerTypeUser": "user",
    "requestPeerTypeChat": "group",
    "requestPeerTypeBroadcast": "channel",
    "requestPeerTypeCreateBot": "create_bot",
}


def describe_button(button: TLObject) -> Optional[Dict[str, Any]]:
    """A keyboard button of any layer: ``{"type", "text", ...}`` with what
    the behaviour needs (``url``, ``data`` as hex, ``query``, ``user_id``,
    ...). ``None`` for a behaviour this module does not know."""
    behaviour = button
    if button.name in ("keyboardButton", "keyboardInlineButton"):
        # The typed form says what it does in ``type``; the earlier
        # keyboardButton has none and is a plain button.
        behaviour = button.get("type")
        if behaviour is None:
            if button.unread("type") is not None:
                return None
            behaviour = button
    kind = _BUTTON_TYPES.get(behaviour.name)
    if kind is None:
        return None
    described: Dict[str, Any] = {"type": kind, "text": button.get("text", "")}
    for field in _BUTTON_FIELDS:
        if field in behaviour:
            described[field] = behaviour.get(field)
    if kind == "callback":
        described["data"] = behaviour.get("data", b"").hex()
        described["requires_password"] = behaviour.flag("requires_password")
    if kind == "switch_inline":
        described["same_peer"] = behaviour.flag("same_peer")
    if kind == "request_peer":
        described["peer_type"] = _describe_peer_request(
            behaviour.get("peer_type"))
    style = _describe_style(button.get("style"))
    if style:
        described["style"] = style
    return described


def _describe_style(style: Optional[TLObject]) -> Dict[str, Any]:
    """What a ``keyboardButtonStyle`` sets: ``color`` (``primary`` /
    ``danger`` / ``success``) and ``icon`` (a custom emoji id)."""
    described: Dict[str, Any] = {}
    if style is None:
        return described
    for color in ("primary", "danger", "success"):
        if style.flag(f"bg_{color}"):
            described["color"] = color
            break
    if "icon" in style:
        described["icon"] = str(style.get("icon"))
    return described


def _describe_peer_request(request: Optional[TLObject]) -> Dict[str, Any]:
    """Which peers a request-peer button asks for: ``kind`` (``user``,
    ``group``, ``channel``, ``create_bot``) and the conditions the bot set --
    ``bot`` / ``premium`` (users), ``creator``, ``has_username``, ``forum``,
    ``admin`` (the account must be an admin there)."""
    kind = _PEER_REQUESTS.get(request.name if request else "", "unknown")
    described: Dict[str, Any] = {"kind": kind}
    if request is None or kind == "create_bot":
        return described
    if kind in ("group", "channel"):
        described["creator"] = request.flag("creator")
    for field in ("bot", "premium", "has_username", "forum"):
        if field in request:
            described[field] = request.get(field)
    if "user_admin_rights" in request:
        described["admin"] = True
    return described


def describe_markup(markup: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``ReplyMarkup``: ``type`` is ``inline``, ``keyboard`` (both with
    their ``rows`` of buttons), ``hide`` or ``force_reply``."""
    if markup is None:
        return None
    if markup.name == "replyKeyboardHide":
        return {"type": "hide"}
    if markup.name == "replyKeyboardForceReply":
        described: Dict[str, Any] = {"type": "force_reply"}
    elif markup.name == "replyKeyboardMarkup":
        described = {
            "type": "keyboard",
            "resize": markup.flag("resize"),
            "single_use": markup.flag("single_use"),
            "selective": markup.flag("selective"),
            "persistent": markup.flag("persistent"),
            "rows": _describe_rows(markup),
        }
    elif markup.name == "replyInlineMarkup":
        described = {"type": "inline", "rows": _describe_rows(markup)}
    else:
        return None
    if "placeholder" in markup:
        described["placeholder"] = markup.get("placeholder")
    return described


def _describe_rows(markup: TLObject) -> List[List[Dict[str, Any]]]:
    rows = []
    for row in markup.items("rows", accept=_any):
        buttons = (describe_button(button) for button in row.items("buttons"))
        rows.append([button for button in buttons if button])
    return rows


# ---------------------------------------------------------------------
# Service messages
# ---------------------------------------------------------------------

_WORD_START = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")

# Names that do not follow from the TL ones.
_ACTION_NAMES = {"messageActionSetChatWallPaper": "set_chat_wallpaper"}


def snake_case(name: str) -> str:
    """A TL name in words: ``ChatAddUser`` -> ``chat_add_user``."""
    return _WORD_START.sub("_", name).lower()


def describe_action(action: TLObject) -> Dict[str, Any]:
    """What a service message tells: ``action_type``, the TL name in words
    (``messageActionChatAddUser`` -> ``chat_add_user``), and ``action``, the
    fields of it that are plain values, peers or texts, under their TL names;
    left out when there are none."""
    name = action.name
    described: Dict[str, Any] = {
        "action_type": _ACTION_NAMES.get(name) or snake_case(
            name.replace("messageAction", "", 1))}
    fields: Dict[str, Any] = dict(action.flags())
    for field in action.fields():
        value = action.get(field)
        if field == "flags" or isinstance(value, (bytes, bytearray)):
            continue
        if name == "messageActionPhoneCall" and field == "reason":
            value = snake_case(
                value.name.replace("phoneCallDiscardReason", "", 1))
        elif name == "messageActionSetChatTheme" and field == "theme":
            field, value = "emoticon", value.get("emoticon")
        value = _plain_value(value)
        if value is not None:
            fields[field] = value
    if fields:
        described["action"] = fields
    return described


def _plain_value(value: Any) -> Any:
    """``value`` when it can go into an answer as it is, a peer or a text
    object described; ``None`` for any other object."""
    if isinstance(value, TLObject):
        if value.type == "Peer":
            return describe_peer(value)
        return (plain_text(value) if value.name == "textWithEntities"
                else None)
    if isinstance(value, list):
        values = [_plain_value(item) for item in value]
        return None if None in values else values
    return value


# ---------------------------------------------------------------------
# Messages
# ---------------------------------------------------------------------

def _is_message(message: TLObject) -> bool:
    """Whether an object read at the constructor of a message is one.

    A search for a constructor also lands on bytes that merely spell it. Such
    a place does not go on as a message does: the peers are not peers, or the
    ids and the date are not ones Telegram gives out.
    """
    if message.type != "Message" or message.get("id", 0) <= 0:
        return False
    if message.name == "messageEmpty":
        return message.complete and message.get("flags", 0) <= 1
    if peer_id(message.get("peer_id")) is None or "date" not in message:
        return False
    if "from_id" in message and peer_id(message.get("from_id")) is None:
        return False
    if message.name == "messageService":
        return True
    return ("message" in message
            and (message.complete
                 or _DATE_MIN <= message.get("date") <= _DATE_MAX))


def describe_message(message: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``Message`` as the actions answer with it; ``None`` for an object
    that is not one.

    A regular message carries its ``text``, the same with formatting as
    ``text_html``, and the parts it has: ``entities``, ``media``,
    ``reply_markup``, ``reactions``, ``replies``, ``views``, ... A service
    message has ``type`` ``"service"`` and what it tells
    (:func:`describe_action`), a deleted one ``type`` ``"empty"``.
    """
    if message is None or not _is_message(message):
        return None
    if message.name == "messageEmpty":
        return {"id": message.get("id"), "type": "empty"}
    if not message.complete:
        message.recover()
    if message.name == "messageService":
        return _describe_service(message)

    get, flag = message.get, message.flag
    described: Dict[str, Any] = {
        "id": get("id"),
        "out": flag("out"),
        "mentioned": flag("mentioned"),
        "media_unread": flag("media_unread"),
        "silent": flag("silent"),
        "pinned": flag("pinned"),
        "post": flag("post"),
        "noforwards": flag("noforwards"),
        "invert_media": flag("invert_media"),
        # An edit the author asked not to show: ``edited`` stays false.
        "edit_hide": flag("edit_hide"),
        "edit_date": get("edit_date"),
        "edited": bool(get("edit_date")) and not flag("edit_hide"),
    }
    _describe_origin(message, described)
    if "from_boosts_applied" in message:
        described["boosts_applied"] = get("from_boosts_applied")
    if "from_rank" in message:
        # The sender's title in the chat, under the name consumers read.
        described["alt_sender_name"] = get("from_rank")
    forwarded = get("fwd_from")
    if forwarded is not None:
        described["forwarded"] = _describe_forward(forwarded)
    if "via_bot_id" in message:
        described["via_bot_id"] = get("via_bot_id")
    _describe_text(message, described)
    media = describe_media(get("media"))
    if media is None and message.unread("media") is not None:
        media = _unknown_media(message.unread("media"))
    if media:
        described["media"] = media
    for field in ("views", "forwards", "post_author"):
        if field in message:
            described[field] = get(field)
    replies = describe_replies(get("replies"))
    if replies:
        described["replies"] = replies
    if "grouped_id" in message:
        described["grouped"] = True
        described["grouped_id"] = str(get("grouped_id"))
    markup = describe_markup(get("reply_markup"))
    if markup:
        described["reply_markup"] = markup
    reactions = describe_reactions(get("reactions"))
    if reactions:
        described["reactions"] = reactions
    return described


def _describe_service(message: TLObject) -> Dict[str, Any]:
    described: Dict[str, Any] = {
        "id": message.get("id"),
        "type": "service",
        "out": message.flag("out"),
        "silent": message.flag("silent"),
        "post": message.flag("post"),
    }
    _describe_origin(message, described)
    described["date"] = message.get("date")
    action = message.get("action")
    if action is None:
        described["action_type"] = "unknown"
    else:
        described.update(describe_action(action))
    reactions = describe_reactions(message.get("reactions"))
    if reactions:
        described["reactions"] = reactions
    return described


def describe_short_message(message: TLObject) -> Optional[Dict[str, Any]]:
    """The text message an ``updateShortMessage`` / ``updateShortChatMessage``
    stands for, in the shape of :func:`describe_message`; ``None`` for
    another object. Telegram sends a plain text in this form, the chat and
    the sender named by bare ids."""
    get, flag = message.get, message.flag
    if message.name == "updateShortMessage":
        # The other side of the chat, whoever wrote.
        peer, sender = get("user_id"), None if flag("out") else get("user_id")
    elif message.name == "updateShortChatMessage":
        peer, sender = get("chat_id"), get("from_id")
    else:
        return None
    described: Dict[str, Any] = {
        "id": get("id"),
        "out": flag("out"),
        "mentioned": flag("mentioned"),
        "media_unread": flag("media_unread"),
        "silent": flag("silent"),
        # A message of this form is none of these.
        "pinned": False, "post": False, "noforwards": False,
        "invert_media": False, "edit_hide": False, "edit_date": None,
        "edited": False,
    }
    if sender is not None:
        described["from_id"] = sender
    described["peer_id"] = peer
    _describe_reply(get("reply_to"), described)
    if "fwd_from" in message:
        described["forwarded"] = _describe_forward(get("fwd_from"))
    if "via_bot_id" in message:
        described["via_bot_id"] = get("via_bot_id")
    _describe_text(message, described)
    return described


def _describe_text(message: TLObject, described: Dict[str, Any]) -> None:
    """When a message was written, its text and the text's formatting."""
    text = message.get("message", "")
    entities = describe_entities(message.items("entities"), text)
    described["date"] = message.get("date", 0)
    described["text"] = text
    described["text_html"] = render_html(text, entities)
    if entities:
        described["entities"] = entities


def _describe_origin(message: TLObject, described: Dict[str, Any]) -> None:
    """The peers of a message and what it answers."""
    if "from_id" in message:
        described["from_id"] = peer_id(message.get("from_id"))
    described["peer_id"] = peer_id(message.get("peer_id"))
    _describe_reply(message.get("reply_to"), described)


def _describe_reply(reply: Optional[TLObject],
                    described: Dict[str, Any]) -> None:
    """What a message answers: a ``messageReplyHeader``."""
    if reply is None or reply.name != "messageReplyHeader":
        return
    if reply.get("reply_to_msg_id"):
        described["reply_to_msg_id"] = reply.get("reply_to_msg_id")
    if "reply_to_peer_id" in reply:
        # The answered message is in another chat.
        parent = reply.get("reply_to_peer_id")
        described["reply_to_peer_id"] = peer_id(parent)
        described["reply_to_peer_kind"] = peer_kind(parent)
    # The quoted piece and the thread's root, so that a reply can be shown
    # without its parent.
    for field in ("quote_text", "quote_offset", "reply_to_top_id"):
        if field in reply:
            described[field] = reply.get(field)


def _describe_forward(header: TLObject) -> Dict[str, Any]:
    """Where a forwarded message comes from. ``saved_from_*`` is the origin
    of an automatic forward: the channel post a discussion copy was made of."""
    described: Dict[str, Any] = {}
    if "from_id" in header:
        described["from_id"] = peer_id(header.get("from_id"))
    for field in ("from_name", "date", "channel_post", "post_author"):
        if field in header:
            described[field] = header.get(field)
    if "saved_from_peer" in header:
        described["saved_from_peer_id"] = peer_id(header.get("saved_from_peer"))
        described["saved_from_msg_id"] = header.get("saved_from_msg_id")
    return described


# ---------------------------------------------------------------------
# From the bytes of an answer
# ---------------------------------------------------------------------


def message_objects(raw: bytes, offset: int = 0) -> List[TLObject]:
    """Every message of an answer, in wire order.

    The answer is read as the object it is, and its messages are those of its
    ``messages`` field. One that is no object of the schema -- a cut piece of
    an answer, a wrapper of a newer layer -- is searched for messages.
    """
    answer = layouts.read_object(raw, offset)
    if answer is not None:
        if answer.type == "Message":
            return [answer] if _is_message(answer) else []
        if not answer.complete:
            answer.recover()
        for field in ("messages", "new_messages"):
            if field in answer or answer.unread(field) is not None:
                return [item for item in answer.items(field, _is_message)
                        if isinstance(item, TLObject) and _is_message(item)]
    found: List[TLObject] = []
    message = layouts.find_object(raw, offset, "Message", _is_message)
    while message is not None:
        found.append(message)
        message = layouts.find_object(raw, message.end, "Message", _is_message)
    return found


def read_messages(raw: bytes) -> List[Dict[str, Any]]:
    """Every message of an answer, one entry per message as the wire carries
    it: the members of an album stay separate, each with its own ``media``
    dict (:func:`tgnet.tl.response_parser.parse_messages_response` folds them
    into one post)."""
    described = (describe_message(message)
                 for message in message_objects(raw))
    return [message for message in described if message is not None]


# The updates that carry a message the account sent.
_NEW_MESSAGE_UPDATES = ("updateNewMessage", "updateNewChannelMessage")


def _carries_sent(update: TLObject) -> bool:
    return (update.name in _NEW_MESSAGE_UPDATES
            and update.get("message") is not None)


def sent_messages(raw: bytes) -> List[Dict[str, int]]:
    """The messages a send created, out of the ``Updates`` it is answered
    with: ``{"id", "date"}`` of each, in wire order (``date`` 0 when the
    answer does not say)."""
    answer = layouts.read_object(raw)
    if answer is None or answer.type != "Updates":
        return []
    if answer.name == "updateShortSentMessage":
        return [{"id": answer.get("id"), "date": answer.get("date")}]
    updates = answer.items("updates", _carries_sent)
    if answer.name == "updateShort" and answer.get("update") is not None:
        updates = [answer.get("update")]
    messages = [update.get("message") for update in updates
                if _carries_sent(update)]
    sent = [{"id": message.get("id"), "date": message.get("date", 0)}
            for message in messages if _is_message(message)]
    if sent:
        return sent
    # A message that cannot be read is still named by the update that ties
    # its id to the one the send chose.
    return [{"id": update.get("id"), "date": answer.get("date", 0)}
            for update in updates if update.name == "updateMessageID"]


def sent_message(raw: bytes) -> Tuple[int, int]:
    """``(msg_id, date)`` of the message a send created -- the first of an
    album -- or zeros when its answer names none."""
    sent = sent_messages(raw)
    return (sent[0]["id"], sent[0]["date"]) if sent else (0, 0)


__all__ = [
    'FILELESS_MEDIA',
    'MAX_PEER_ID',
    'describe_action',
    'describe_attribute',
    'describe_button',
    'describe_document',
    'describe_markup',
    'describe_media',
    'describe_message',
    'describe_peer',
    'describe_photo',
    'describe_poll',
    'describe_reaction',
    'describe_reactions',
    'describe_replies',
    'describe_short_message',
    'describe_size',
    'message_objects',
    'peer_id',
    'peer_kind',
    'plain_text',
    'read_messages',
    'sent_message',
    'sent_messages',
    'snake_case',
]
