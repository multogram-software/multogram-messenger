"""
Fetch the account's frequently-contacted peers via
``contacts.getTopPeers``.

Telegram keeps a server-side ranking of peers the account has
interacted with most actively (recent / frequent messages, opened
chats, replies, ...). The same data drives the row of suggested
contacts the official client shows above the search bar. This
action hands the ranking to the frontend so it can
render the same row, prime per-user previews, or feed analytics.

Usage::

    from actions.get_top_peers import get_top_peers

    # Default: 'correspondents' category (peers the account
    # actively chats with).
    result = get_top_peers(conn)

    # Multiple categories at once.
    result = get_top_peers(conn,
                           categories=['correspondents',
                                       'groups', 'channels'],
                           limit=20)

The returned dict mirrors the response constructor verbatim — a
``contacts.topPeersDisabled`` reply (the user disabled the feature
in privacy settings) and a ``contacts.topPeersNotModified`` reply
(client-supplied hash still valid) are both surfaced as-is rather
than collapsed into an error, so callers can distinguish the three
states.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Iterable, Optional, Union

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.contacts import (
    GetTopPeers,
)
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import describe_peer

from multogram_messenger.telegram.actions._peer_lookup import build_peer_lookup
from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


# Category constructor → public name.
_CATEGORY_NAMES: Dict[str, str] = {
    'topPeerCategoryCorrespondents': 'correspondents',
    'topPeerCategoryBotsPM':         'bots_pm',
    'topPeerCategoryBotsInline':     'bots_inline',
    'topPeerCategoryPhoneCalls':     'phone_calls',
    'topPeerCategoryForwardUsers':   'forward_users',
    'topPeerCategoryForwardChats':   'forward_chats',
    'topPeerCategoryGroups':         'groups',
    'topPeerCategoryChannels':       'channels',
    'topPeerCategoryBotsApp':        'bots_app',
}


def get_top_peers(conn: AuthConnection,
                  categories: Union[Iterable[str], int, None] = None,
                  offset: int = 0,
                  limit: int = 100,
                  hash_val: int = 0,
                  resolver: Optional[PeerResolver] = None,
                  ) -> Dict[str, Any]:
    """Fetch the top-peers ranking for the calling account.

    Args:
        conn: Authenticated MTProto connection.
        categories: Iterable of category names — any of
            ``correspondents``, ``bots_pm``, ``bots_inline``,
            ``phone_calls``, ``forward_users``, ``forward_chats``,
            ``groups``, ``channels``, ``bots_app``. ``None`` (default)
            requests only ``correspondents``, matching what the
            official client asks for on first open. Pass an ``int``
            to forward a pre-computed flags bitmap.
        offset: Skip this many entries within each category (server
            pagination).
        limit: Maximum entries per category (server cap ≈ 100).
        hash_val: Cache validation hash. Pass ``0`` to always fetch a
            fresh list; pass the hash the client computed from its
            cached copy to let the server respond with
            ``contacts.topPeersNotModified``.
        resolver: Shared :class:`PeerResolver`. When supplied, every
            peer parsed out of the response is seeded into the
            resolver's cache so subsequent actions (``parse_messages``,
            ``send_message``, ...) can resolve them by id without
            paying for ``messages.getDialogs``.

    Returns:
        On a fresh response::

            {
                "success":     True,
                "constructor": "contacts.topPeers",
                "categories": [
                    {
                        "category": "correspondents",
                        "count":    50,
                        "peers": [
                            {
                                "rating": 24.5,
                                "peer": {
                                    "id":       12345,
                                    "type":     "user",
                                    "name":     "Alice",
                                    "username": "alice"
                                }
                            },
                            ...
                        ]
                    },
                    ...
                ]
            }

        On ``contacts.topPeersNotModified``::

            { "success": True, "constructor": "contacts.topPeersNotModified",
              "categories": [], "not_modified": True }

        On ``contacts.topPeersDisabled``::

            { "success": True, "constructor": "contacts.topPeersDisabled",
              "categories": [], "disabled": True }
    """
    log.info(
        "Fetching top peers (categories=%s offset=%d limit=%d hash=%d)",
        categories, offset, limit, hash_val,
    )

    req = GetTopPeers(
        categories=categories,
        offset=offset,
        limit=limit,
        hash_val=hash_val,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "contacts.getTopPeers")

    if not raw or len(raw) < 4:
        return {
            "success": True,
            "constructor": "empty",
            "categories": [],
        }

    answer = read_object(raw)
    name = answer.name if answer is not None else ""

    if name == "contacts.topPeersNotModified":
        return {
            "success":      True,
            "constructor":  name,
            "categories":   [],
            "not_modified": True,
        }

    if name == "contacts.topPeersDisabled":
        return {
            "success":     True,
            "constructor": name,
            "categories":  [],
            "disabled":    True,
        }

    if name != "contacts.topPeers":
        cid = int.from_bytes(raw[:4], "little", signed=False)
        return {
            "success":     False,
            "constructor": f"0x{cid:08X}",
            "error":       f"Unexpected response constructor 0x{cid:08X}",
            "error_code":  "UNEXPECTED_CONSTRUCTOR",
        }

    # Same lookup the message-parsing path uses — keeps ``peer`` blocks
    # identical to what ``parse_messages`` / ``get_dialogs`` emit so a
    # frontend can render either response with one renderer.
    peer_lookup = build_peer_lookup(raw)
    categories_out = [
        _describe_category(category, peer_lookup)
        for category in answer.items("categories")
        if category.get("category").name in _CATEGORY_NAMES]

    # Seed the resolver cache so callers can ``send_message`` to a
    # top peer by bare id without another round-trip.
    if resolver is not None:
        resolver.remember(raw)

    return {
        "success":     True,
        "constructor": "contacts.topPeers",
        "categories":  categories_out,
    }


def _describe_category(category: TLObject,
                       peer_lookup: Dict[int, Dict[str, Any]],
                       ) -> Dict[str, Any]:
    """One category of the ranking: its name, how many peers it has in all,
    and the listed ones."""
    return {
        "category": _CATEGORY_NAMES[category.get("category").name],
        "count":    category.get("count"),
        "peers":    [_describe_top_peer(entry, peer_lookup)
                     for entry in category.items("peers")],
    }


# Flag keys forwarded onto the response when the trailing
# users / chats vector carries them. Names match the canonical
# entity descriptions so a frontend that
# already renders dialog rows can reuse the same logic.
_USER_FLAG_FIELDS = (
    "bot", "verified", "scam", "premium", "restricted", "deleted",
    "contact", "mutual_contact", "self",
)
_USER_STRING_FIELDS = ("first_name", "last_name", "phone")
_CHANNEL_FLAG_FIELDS = (
    "broadcast", "megagroup", "verified", "restricted", "signatures",
    "scam", "has_link", "has_geo", "slowmode_enabled", "fake",
    "gigagroup", "noforwards", "join_to_send", "join_request", "forum",
)


def _describe_top_peer(entry: TLObject,
                       peer_lookup: Dict[int, Dict[str, Any]],
                       ) -> Dict[str, Any]:
    """One entry of a category: the peer and its rating.

    The ``peer`` block emitted in the result mirrors what
    ``get_entity_info`` / ``get_dialogs`` produce for the same peer:
    base identity fields (``id``, ``type``, ``name``, ``username``)
    plus the full flag set Telegram carries on the User / Channel
    object (``verified``, ``scam``, ``premium``, ``noforwards``,
    ``join_request``, ...). Flags only surface when the trailing
    ``users`` / ``chats`` vector of the response actually carried
    them — a min-form peer that arrives without those vectors falls
    back to the ``{ id, type, name: null, username: null }`` stub.
    """
    peer = describe_peer(entry.get("peer"))
    peer_kind, peer_id = peer["type"], peer["id"]

    # Attach the resolved descriptor when the trailing chats/users
    # vector carries one. Falls back to a numeric stub otherwise so
    # the frontend always sees ``{ id, type }`` at minimum.
    descriptor = peer_lookup.get(peer_id)
    if descriptor and descriptor.get('type') == peer_kind:
        peer_block: Dict[str, Any] = {
            "id":       descriptor.get('id'),
            "type":     descriptor.get('type'),
            "name":     descriptor.get('name'),
            "username": descriptor.get('username'),
        }
        if peer_kind == "user":
            for f in _USER_STRING_FIELDS:
                if descriptor.get(f) is not None:
                    peer_block[f] = descriptor[f]
            for f in _USER_FLAG_FIELDS:
                if f in descriptor:
                    peer_block[f] = bool(descriptor[f])
        elif peer_kind == "channel":
            for f in _CHANNEL_FLAG_FIELDS:
                if f in descriptor:
                    peer_block[f] = bool(descriptor[f])
    else:
        peer_block = {
            "id":       peer_id,
            "type":     peer_kind,
            "name":     None,
            "username": None,
        }

    return {
        "rating": entry.get("rating"),
        "peer":   peer_block,
    }
