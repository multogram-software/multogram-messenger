"""
What a reply-keyboard request button sends.

A bot's reply keyboard can ask the user for something instead of sending
the button text:

* ``request_phone`` -- the account's own contact card
  (``inputMediaContact`` built from the account's profile);
* ``request_geo``   -- a location (``inputMediaGeoPoint``);
* ``request_peer``  -- chats or users picked by the user
  (``messages.sendBotRequestedPeer``).

In a group the answer replies to the message that carries the keyboard,
as the official applications do.

Usage::

    from actions.bot_requests import share_phone, send_location

    share_phone(conn, "@shop_bot")
    send_location(conn, "@taxi_bot", 48.85, 2.35, accuracy=25)
"""

from __future__ import annotations

import logging
import struct
from typing import Any, Dict, Iterable

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendBotRequestedPeer, SendMedia,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import sent_message
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import InputReplyToMessage

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def _reply_to(conn: AuthConnection, reply_to_msg_id: int):
    if not reply_to_msg_id:
        return None
    return InputReplyToMessage(int(reply_to_msg_id)).serialize(conn.layer)


def _send_media(conn: AuthConnection, peer, media_bytes: bytes,
                reply_to_msg_id: int) -> Dict[str, Any]:
    req = SendMedia(peer_bytes=peer.to_input_peer(), media_bytes=media_bytes,
                    reply_to_bytes=_reply_to(conn, reply_to_msg_id))
    raw = check_rpc_result(conn.send(req), "messages.sendMedia")
    msg_id, date = sent_message(raw)
    return {"ok": True, "msg_id": msg_id, "date": date,
            "target": peer.to_dict()}


def share_phone(conn: AuthConnection, target, reply_to_msg_id: int = 0,
                resolver: PeerResolver = None) -> Dict[str, Any]:
    """Send the account's own contact card to ``target`` (the answer to a
    ``request_phone`` button). The card is built from the account's profile
    as Telegram knows it, never from what a caller passes in."""
    from multogram_messenger.telegram.actions.user_info import get_self_info

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    me = (get_self_info(conn) or {}).get("user") or {}
    phone = str(me.get("phone") or "")
    if not phone:
        raise ValueError("The account's phone number is not known")
    # The phone goes out as the User object holds it (digits, no "+"), the
    # way the official applications copy it into the contact.
    media = (TL.int32(schema.INPUT_MEDIA_CONTACT)
             + TL.string(phone.lstrip("+"))
             + TL.string(me.get("first_name") or "")
             + TL.string(me.get("last_name") or "")
             + TL.string(""))
    log.info("Sharing the account's contact with %s %d",
             peer.peer_type, peer.id)
    return _send_media(conn, peer, media, reply_to_msg_id)


def send_location(conn: AuthConnection, target, latitude: float,
                  longitude: float, accuracy: int = 0,
                  reply_to_msg_id: int = 0,
                  resolver: PeerResolver = None) -> Dict[str, Any]:
    """Send a location to ``target`` (the answer to a ``request_geo``
    button). ``accuracy`` is the radius in metres, 0 when unknown."""
    lat, lon = float(latitude), float(longitude)
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        raise ValueError("latitude / longitude out of range")
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    accuracy = max(0, int(accuracy or 0))
    geo = (TL.int32(schema.INPUT_GEO_POINT)
           + TL.int32(1 if accuracy else 0)
           + struct.pack("<d", lat) + struct.pack("<d", lon))
    if accuracy:
        geo += TL.int32(accuracy)
    media = TL.int32(schema.INPUT_MEDIA_GEO_POINT) + geo
    log.info("Sending a location to %s %d", peer.peer_type, peer.id)
    return _send_media(conn, peer, media, reply_to_msg_id)


def send_requested_peers(conn: AuthConnection, target, msg_id: int,
                         button_id: int, peers: Iterable,
                         resolver: PeerResolver = None) -> Dict[str, Any]:
    """Hand the bot the chats / users picked for a ``request_peer`` button
    of message ``msg_id``."""
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    picked = [resolver.resolve(p) for p in peers]
    if not picked:
        raise ValueError("At least one peer must be picked")
    req = SendBotRequestedPeer(
        peer_bytes=peer.to_input_peer(), msg_id=int(msg_id),
        button_id=int(button_id),
        requested_peers=[p.to_input_peer() for p in picked])
    check_rpc_result(conn.send(req), "messages.sendBotRequestedPeer")
    return {"ok": True, "target": peer.to_dict(),
            "peers": [p.to_dict() for p in picked]}
