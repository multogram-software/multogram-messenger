"""
tgnet.tl.stories_parser
=======================

Stories, as the plain dicts the actions answer with.

Every object is walked by the published schema (:mod:`tgnet.tl.layouts`), so
the forms of every spoken layer are read alike. A story that carries an object
the schema does not have is described from what could be read of it and says
``complete: False``.

Public entry points:

  - :func:`describe_story`              -- one ``StoryItem``.
  - :func:`parse_all_stories_response`  -- ``stories.AllStories``.
  - :func:`parse_peer_stories_response` -- ``stories.peerStories``.
  - :func:`parse_stories_response`      -- ``stories.stories``.
  - :func:`find_story_updates`          -- the ``updateStory`` entries of an
    ``Updates`` payload.

Media are described by :mod:`tgnet.tl.message_parser`, so a story photo or
video has exactly the shape ``parse_messages`` gives message media, and
``download_media`` takes it as is.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.tl.layouts import TLObject
from multogram_messenger.telegram.tgnet.tl.message_entities import (
    describe_entities, render_html,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_document, describe_media, describe_peer,
)


# Story id / date sanity bounds -- bytes that merely spell a story show up as
# values outside them. 1577836800 = 2020-01-01, 2524608000 = 2050-01-01.
_STORY_ID_MAX = 1_000_000_000
_DATE_MIN = 1577836800
_DATE_MAX = 2524608000

# The audience a story was posted to, from its privacy rules. A story shown
# to "everyone except some" still counts as public.
_PRIVACY_AUDIENCE = {
    "privacyValueAllowAll": "everyone",
    "privacyValueAllowContacts": "contacts",
    "privacyValueAllowCloseFriends": "close_friends",
    "privacyValueAllowUsers": "selected",
    "privacyValueAllowChatParticipants": "selected",
    "privacyValueDisallowAll": "nobody",
}
# Most specific audience wins when several allow-rules are present.
_AUDIENCE_RANK = ("selected", "close_friends", "contacts", "everyone",
                  "nobody")


# ---------------------------------------------------------------------
# What a story carries
# ---------------------------------------------------------------------

def describe_story_reaction(reaction: Optional[TLObject]
                            ) -> Optional[Dict[str, Any]]:
    """``{"type": "emoji", "emoji"}``, ``{"type": "custom_emoji",
    "custom_emoji_id"}`` or ``{"type": "paid"}``; ``None`` for none."""
    name = reaction.name if reaction else ""
    if name == "reactionEmoji":
        return {"type": "emoji", "emoji": reaction.get("emoticon")}
    if name == "reactionCustomEmoji":
        return {"type": "custom_emoji",
                "custom_emoji_id": str(reaction.get("document_id"))}
    if name == "reactionPaid":
        return {"type": "paid"}
    return None


def describe_story_media(media: Optional[TLObject]
                         ) -> Optional[Dict[str, Any]]:
    """The ``MessageMedia`` of a story.

    A video story also lists the other encodings Telegram keeps of it
    (``alt_documents``) under ``alt_videos``, each a descriptor of its own,
    so a client can pick a lighter one. Media a client of this layer cannot
    show is ``{"type": "unsupported"}``.
    """
    if media is None:
        return None
    if media.name in ("messageMediaEmpty", "messageMediaUnsupported"):
        return {"type": "unsupported"}
    if media.name == "messageMediaVideoStream":
        return {"type": "video_stream",
                "rtmp_stream": media.flag("rtmp_stream")}
    described = describe_media(media)
    alternatives = [describe_document(document)
                    for document in media.items("alt_documents")]
    alternatives = [document for document in alternatives if document]
    if alternatives:
        described["alt_videos"] = alternatives
    return described


def _describe_coordinates(area: TLObject) -> Dict[str, float]:
    place = area.get("coordinates")
    return {field: place.get(field)
            for field in ("x", "y", "w", "h", "rotation", "radius")
            if field in place}


def _describe_geo(point: Optional[TLObject]) -> Optional[Dict[str, float]]:
    """A ``GeoPoint`` as ``{"lat", "long"}`` -- where a viewer's map opens --
    or ``None`` for ``geoPointEmpty``."""
    if point is None or point.name != "geoPoint":
        return None
    return {"lat": point.get("lat"), "long": point.get("long")}


def describe_media_area(area: TLObject) -> Dict[str, Any]:
    """A ``MediaArea`` -- a region of the story a viewer can act on. Only
    what a viewer needs is kept: the region and, for links, places, posts and
    reactions, their target; for weather what a client draws it with."""
    name, get = area.name, area.get
    coords = _describe_coordinates(area)
    if name == "mediaAreaUrl":
        return {"type": "url", "coordinates": coords, "url": get("url")}
    if name == "mediaAreaSuggestedReaction":
        return {"type": "reaction", "coordinates": coords,
                "reaction": describe_story_reaction(get("reaction")),
                "dark": area.flag("dark"), "flipped": area.flag("flipped")}
    if name == "mediaAreaChannelPost":
        return {"type": "channel_post", "coordinates": coords,
                "channel_id": get("channel_id"), "msg_id": get("msg_id")}
    if name == "inputMediaAreaChannelPost":
        return {"type": "channel_post", "coordinates": coords,
                "msg_id": get("msg_id")}
    if name == "mediaAreaVenue":
        return {"type": "venue", "coordinates": coords,
                "geo": _describe_geo(get("geo")),
                "title": get("title"), "address": get("address")}
    if name == "inputMediaAreaVenue":
        return {"type": "venue", "coordinates": coords}
    if name == "mediaAreaGeoPoint":
        described = {"type": "geo", "coordinates": coords,
                     "geo": _describe_geo(get("geo"))}
        address = get("address")
        if address is not None:
            described["address"] = {
                field: address.get(field)
                for field in ("country_iso2", "state", "city", "street")
                if field in address}
        return described
    if name == "mediaAreaWeather":
        # ARGB; a client draws the sticker in it, so it is kept as "#RRGGBB".
        return {"type": "weather", "coordinates": coords,
                "emoji": get("emoji"), "temperature_c": get("temperature_c"),
                "color": "#%06X" % (get("color") & 0xFFFFFF)}
    if name == "mediaAreaStarGift":
        return {"type": "star_gift", "coordinates": coords,
                "slug": get("slug")}
    return {"type": "unknown", "coordinates": coords}


def privacy_audience(rules: List[TLObject]) -> Optional[str]:
    """The audience privacy rules allow: ``everyone`` / ``contacts`` /
    ``close_friends`` / ``selected`` / ``nobody`` (``None`` when no
    allow-rule is present)."""
    found = {_PRIVACY_AUDIENCE.get(rule.name) for rule in rules}
    return next((audience for audience in _AUDIENCE_RANK
                 if audience in found), None)


def describe_story_views(views: TLObject) -> Dict[str, Any]:
    """``StoryViews`` -- shown to the author of a story."""
    described: Dict[str, Any] = {
        "views_count": views.get("views_count"),
        "has_viewers": views.flag("has_viewers"),
    }
    for field in ("forwards_count", "reactions_count", "recent_viewers"):
        if field in views:
            described[field] = views.get(field)
    if "reactions" in views:
        described["reactions"] = [{
            "reaction": describe_story_reaction(entry.get("reaction")),
            "count": entry.get("count"),
            "chosen": "chosen_order" in entry,
        } for entry in views.items("reactions")]
    return described


def _describe_forward(header: TLObject) -> Dict[str, Any]:
    """``StoryFwdHeader`` -- where a reposted story comes from."""
    described: Dict[str, Any] = {"modified": header.flag("modified")}
    if "from" in header:
        described["from"] = describe_peer(header.get("from"))
    for field in ("from_name", "story_id"):
        if field in header:
            described[field] = header.get(field)
    return described


# ---------------------------------------------------------------------
# StoryItem
# ---------------------------------------------------------------------

def _is_story(story: TLObject) -> bool:
    """Whether an object read at the constructor of a story is one: a search
    for the constructor also lands on bytes that merely spell it."""
    if story.type != "StoryItem" or "id" not in story:
        return False
    if not 0 < story.get("id") < _STORY_ID_MAX:
        return False
    return (story.name == "storyItemDeleted"
            or _DATE_MIN <= story.get("date", 0) <= _DATE_MAX)


def describe_story(story: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """A ``StoryItem``; ``None`` for an object that is not one. A deleted
    story keeps only its id, a skipped one its dates."""
    if story is None or not _is_story(story):
        return None
    get, flag = story.get, story.flag
    if story.name == "storyItemDeleted":
        return {"id": get("id"), "deleted": True}
    if story.name == "storyItemSkipped":
        return {
            "id": get("id"), "date": get("date"),
            "expire_date": get("expire_date"), "skipped": True,
            "close_friends": flag("close_friends"), "live": flag("live"),
        }

    described: Dict[str, Any] = {"id": get("id"), "date": get("date")}
    for field in ("pinned", "public", "close_friends", "min", "noforwards",
                  "edited", "contacts", "selected_contacts", "out"):
        described[field] = flag(field)
    if not story.complete:
        story.recover()
        described["complete"] = False
    if "from_id" in story:
        described["from"] = describe_peer(get("from_id"))
    if "fwd_from" in story:
        described["forwarded"] = _describe_forward(get("fwd_from"))
    if "expire_date" in story:
        described["expire_date"] = get("expire_date")
    if "caption" in story:
        caption = get("caption")
        described["caption"] = caption
        entities = describe_entities(story.items("entities"), caption)
        if entities:
            described["entities"] = entities
            described["caption_html"] = render_html(caption, entities)
    media = describe_story_media(get("media"))
    if media is not None:
        described["media"] = media
    if "media_areas" in story:
        described["media_areas"] = [describe_media_area(area)
                                    for area in story.items("media_areas")]
    audience = privacy_audience(story.items("privacy"))
    if audience:
        described["privacy"] = audience
    if "views" in story:
        described["views"] = describe_story_views(get("views"))
    if "sent_reaction" in story:
        described["sent_reaction"] = describe_story_reaction(
            get("sent_reaction"))
    if "albums" in story:
        described["albums"] = get("albums")
    if "music" in story:
        described["has_music"] = True
    return described


# ---------------------------------------------------------------------
# Responses
# ---------------------------------------------------------------------


__all__ = [
    'describe_media_area',
    'describe_story',
    'describe_story_media',
    'describe_story_reaction',
    'describe_story_views',
    'privacy_audience',
]
