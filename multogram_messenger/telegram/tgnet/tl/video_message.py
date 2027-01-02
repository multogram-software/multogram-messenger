"""
tgnet.tl.video_message
======================

How a video message is shown: ``videoMessageDisplayMetadata``, since layer
239 a part of ``documentAttributeVideo``.

The metadata is a list of events on the time of the video. An event names
what changes at its moment; what no event has named yet is a circle with the
centred square of the frame in it. As plain data an event is::

    {"pts": 0, "instant": True, "type": "shape", "shape": "heart"}

``pts`` counts in the time scale of the file's video track, ``instant`` is a
change without a transition. The rest depends on ``type``:

* ``shape`` -- ``shape`` is the outline of the picture: one of :data:`SHAPES`.
* ``track_map`` -- where the cameras are in the frame: ``primary`` and, with
  a second camera, ``secondary``, each ``{"x", "y", "w", "h"}`` in tenths of
  a pixel. A message of two cameras is one video with both pictures in it.
* ``layout`` -- ``pip``: the second picture is shown in a window;
  ``swapped``: the two have changed places.
* ``pip_corner`` -- the window is at the corner ``left`` / ``bottom`` say.
* ``pip_move`` -- the window's centre is at ``x`` / ``y``, tenths of a pixel
  of the picture that fills the message.

:func:`describe_display` reads the metadata into this form and
:func:`serialize_display` writes it, so what one message shows can be sent
with another.
"""

from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional, Sequence

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject
from multogram_messenger.telegram.tgnet.tl.primitives import TL

CIRCLE = "circle"

_SHAPE_IDS = {
    CIRCLE: schema.VIDEO_MESSAGE_SHAPE_CIRCLE,
    "heart": schema.VIDEO_MESSAGE_SHAPE_HEART,
    "hexagon": schema.VIDEO_MESSAGE_SHAPE_HEXAGON,
    "squircle": schema.VIDEO_MESSAGE_SHAPE_SQUIRCLE,
}

#: The shapes a video message can have.
SHAPES = tuple(_SHAPE_IDS)

_SHAPE_NAMES = {
    "videoMessageShapeCircle": CIRCLE,
    "videoMessageShapeHeart": "heart",
    "videoMessageShapeHexagon": "hexagon",
    "videoMessageShapeSquircle": "squircle",
}

#: More events than this Telegram does not take.
MAX_EVENTS = 1024


# ---------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------

def _describe_track(track: Optional[TLObject]) -> Optional[Dict[str, int]]:
    rect = track.get("rect") if track is not None else None
    if rect is None:
        return None
    return {field: rect.get(field) for field in ("x", "y", "w", "h")}


def _describe_change(data: Optional[TLObject]) -> Optional[Dict[str, Any]]:
    """What an event changes; ``None`` for a kind not known here."""
    name = data.name if data is not None else ""
    if name == "videoMessageTrackEventDataShape":
        shape = data.get("shape")
        known = _SHAPE_NAMES.get(shape.name) if shape is not None else None
        return {"type": "shape", "shape": known} if known else None
    if name == "videoMessageTrackEventDataTrackMap":
        primary = _describe_track(data.get("primary"))
        if primary is None:
            return None
        change: Dict[str, Any] = {"type": "track_map", "primary": primary}
        secondary = _describe_track(data.get("secondary"))
        if secondary is not None:
            change["secondary"] = secondary
        return change
    if name == "videoMessageTrackEventDataLayout":
        return {"type": "layout", "pip": data.flag("pip"),
                "swapped": data.flag("swapped")}
    if name == "videoMessageTrackEventDataPipCorner":
        return {"type": "pip_corner", "left": data.flag("left"),
                "bottom": data.flag("bottom")}
    if name == "videoMessageTrackEventDataPipMove":
        return {"type": "pip_move", "x": data.get("x"), "y": data.get("y")}
    return None


def describe_display(metadata: Optional[TLObject]
                     ) -> Optional[List[Dict[str, Any]]]:
    """The events of a ``videoMessageDisplayMetadata``; ``None`` when the
    video has none."""
    if metadata is None:
        return None
    events = []
    for event in metadata.items("events"):
        change = _describe_change(event.get("data"))
        if change is not None:
            events.append({"pts": event.get("pts", 0),
                           "instant": event.flag("instant"), **change})
    return events or None


# ---------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------

def shape_events(shape: Any) -> List[Dict[str, Any]]:
    """The events that give a whole message one ``shape``. A circle, or no
    shape at all, needs none: it is what every client shows by itself."""
    name = str(shape or CIRCLE).strip().lower()
    if name not in _SHAPE_IDS:
        raise ValueError(f"Unknown shape of a video message: {shape!r} "
                         f"(expected one of: {', '.join(SHAPES)})")
    if name == CIRCLE:
        return []
    return [{"pts": 0, "instant": True, "type": "shape", "shape": name}]


def _flags(*flags: Any) -> bytes:
    return TL.int32(sum(1 << bit for bit, on in enumerate(flags) if on))


def _serialize_track(track: Mapping[str, Any]) -> bytes:
    return (TL.int32(schema.VIDEO_MESSAGE_MAPPED_TRACK)
            + TL.int32(schema.RECT)
            + b"".join(TL.int32(int(track[field]))
                       for field in ("x", "y", "w", "h")))


def _serialize_change(event: Mapping[str, Any]) -> bytes:
    kind = event.get("type")
    if kind == "shape":
        return (TL.int32(schema.VIDEO_MESSAGE_EVENT_SHAPE)
                + TL.int32(_SHAPE_IDS[event["shape"]]))
    if kind == "track_map":
        secondary = event.get("secondary")
        return (TL.int32(schema.VIDEO_MESSAGE_EVENT_TRACK_MAP)
                + _flags(secondary)
                + _serialize_track(event["primary"])
                + (_serialize_track(secondary) if secondary else b""))
    if kind == "layout":
        return (TL.int32(schema.VIDEO_MESSAGE_EVENT_LAYOUT)
                + _flags(event.get("swapped"), event.get("pip")))
    if kind == "pip_corner":
        return (TL.int32(schema.VIDEO_MESSAGE_EVENT_PIP_CORNER)
                + _flags(event.get("left"), event.get("bottom")))
    if kind == "pip_move":
        return (TL.int32(schema.VIDEO_MESSAGE_EVENT_PIP_MOVE)
                + TL.int32(int(event["x"])) + TL.int32(int(event["y"])))
    raise KeyError(kind)


def serialize_display(events: Optional[Sequence[Mapping[str, Any]]]
                      ) -> Optional[bytes]:
    """``videoMessageDisplayMetadata`` of ``events``; ``None`` for none.

    Raises:
        ValueError: There are more events than Telegram takes, or one of
            them is not of the form this module describes.
    """
    if not events:
        return None
    if len(events) > MAX_EVENTS:
        raise ValueError(f"A video message takes {MAX_EVENTS} display events "
                         f"at most, not {len(events)}")
    written = []
    for event in events:
        try:
            written.append(TL.int32(schema.VIDEO_MESSAGE_TRACK_EVENT)
                           + _flags(event.get("instant"))
                           + TL.int64(int(event.get("pts") or 0))
                           + _serialize_change(event))
        except (AttributeError, KeyError, TypeError, ValueError) as exc:
            raise ValueError("Not an event of a video message: "
                             f"{event!r}") from exc
    return (TL.int32(schema.VIDEO_MESSAGE_DISPLAY_METADATA)
            + TL.vector(written))


def shows_two_cameras(events: Optional[Sequence[Mapping[str, Any]]]) -> bool:
    """Whether the frame holds the pictures of two cameras: shown without
    its events, such a video is not what was recorded."""
    return any(event.get("type") == "track_map" and event.get("secondary")
               for event in events or ())
