"""
Fetch the account's dialog filters (chat folders).

Equivalent to the "Folders" tabs the official Telegram client renders
above the dialog list — each filter is a saved query that includes /
excludes peers by category (contacts, bots, broadcasts, ...) plus
explicit pinned / include / exclude peer lists.

The wire request is ``messages.getDialogFilters#efd48c89``; the reply
is ``messages.dialogFilters#2AD93719`` wrapping a ``Vector<DialogFilter>``.
Each entry is one of three constructors:

* ``dialogFilter#AA472651`` — a regular folder.
* ``dialogFilterDefault#363293AE`` — the implicit "All chats" tab.
  Surfaced so the frontend knows where the default tab sits in the
  user's preferred order.
* ``dialogFilterChatlist#96537BD7`` — a shared chatlist (Telegram
  premium feature; resembles a regular folder but cannot be edited).

Usage::

    from actions.get_dialog_filters import get_dialog_filters

    result = get_dialog_filters(conn)
    for f in result["filters"]:
        print(f["id"], f["title"])
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetDialogFilters,
)
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_object
from multogram_messenger.telegram.tgnet.tl.message_entities import (
    describe_entities,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


def get_dialog_filters(conn: AuthConnection) -> Dict[str, Any]:
    """Return the account's dialog filters (chat folders).

    Args:
        conn: Authenticated MTProto connection.

    Returns:
        ``{"success": True, "filters": [...], "count": int,
           "tags_enabled": bool}``

        Each filter is a dict with these fields (presence varies by
        kind — ``dialogFilterDefault`` only carries ``id`` and ``kind``):

        * ``kind`` — ``"filter"`` / ``"default"`` / ``"chatlist"``.
        * ``id`` — int. ``0`` is reserved for ``dialogFilterDefault``.
        * ``title`` — plain string (extracted from ``TextWithEntities``).
        * ``title_entities`` — raw entity list when present.
        * ``emoticon`` — Unicode emoji used as the tab icon (optional).
        * ``color`` — int 0..7 colour index (optional, premium).
        * ``flags`` — categorical flags (``contacts``, ``non_contacts``,
          ``groups``, ``broadcasts``, ``bots``, ``exclude_muted``,
          ``exclude_read``, ``exclude_archived``,
          ``title_noanimate``, ``has_my_invites``).
        * ``pinned_peers`` / ``include_peers`` / ``exclude_peers`` —
          lists of ``{"peer_type", "peer_id", "access_hash"}`` dicts.
          Decimal **strings** for ``peer_id`` / ``access_hash`` to keep
          int64 precision through the JSON round-trip.
    """
    req = GetDialogFilters()
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getDialogFilters")
    return _parse_dialog_filters_response(raw)


# ----------------------------------------------------------------------
# Response parsing
# ----------------------------------------------------------------------

# What each constructor of a DialogFilter is in the answer.
_FILTER_KINDS = {
    "dialogFilter": "filter",
    "dialogFilterDefault": "default",
    "dialogFilterChatlist": "chatlist",
}

# The classes of dialogs a folder takes in or leaves out, and the marks of a
# shared one -- the flags the folder editor of the Android client shows.
_FILTER_FLAGS = (
    "contacts", "non_contacts", "groups", "broadcasts", "bots",
    "exclude_muted", "exclude_read", "exclude_archived", "has_my_invites",
    "title_noanimate",
)

# The InputPeer forms a folder lists, and where each keeps its id.
_LISTED_PEERS = {
    "inputPeerUser": ("user", "user_id"),
    "inputPeerChat": ("chat", "chat_id"),
    "inputPeerChannel": ("channel", "channel_id"),
}


def _parse_dialog_filters_response(raw: bytes) -> Dict[str, Any]:
    """Describe the folders of a ``messages.dialogFilters`` answer."""
    answer = read_object(raw)
    if answer is None or answer.name != "messages.dialogFilters":
        log.warning("messages.getDialogFilters: unexpected response "
                    "constructor 0x%s", raw[3::-1].hex())
        return {
            "success": True, "filters": [],
            "count": 0, "tags_enabled": False,
        }
    filters = [_describe_filter(item) for item in answer.items("filters")]
    return {
        "success": True,
        "filters": filters,
        "count": len(filters),
        "tags_enabled": answer.flag("tags_enabled"),
    }


def _describe_filter(item: TLObject) -> Dict[str, Any]:
    """One ``DialogFilter``. A shared folder (``chatlist``) has no list of
    excluded peers and no classes of dialogs; the default one is only a
    place in the order of the tabs."""
    kind = _FILTER_KINDS.get(item.name, item.name)
    if kind == "default":
        return {"kind": kind, "id": 0}
    title = item.get("title")
    text = title.get("text")
    entry: Dict[str, Any] = {
        "kind": kind,
        "flag_bits": item.get("flags"),
        "flags": {name: item.flag(name) for name in _FILTER_FLAGS},
        "id": item.get("id"),
        "title": text,
    }
    # A title may be decorated (bold, a custom emoji, ...) as a message is.
    entities = describe_entities(title.items("entities"), text)
    if entities:
        entry["title_entities"] = entities
    for field in ("emoticon", "color"):
        if field in item:
            entry[field] = item.get(field)
    for field in ("pinned_peers", "include_peers", "exclude_peers"):
        listed = map(_describe_input_peer, item.items(field))
        entry[field] = [peer for peer in listed if peer]
    return entry


def _describe_input_peer(peer: TLObject) -> Optional[Dict[str, Any]]:
    """An ``InputPeer`` as the dict ``download_media`` / ``parse_messages``
    take without resolving it again; ``None`` for one that names nobody."""
    if peer.name == "inputPeerSelf":
        return {"peer_type": "self"}
    if peer.name not in _LISTED_PEERS:
        return None
    kind, field = _LISTED_PEERS[peer.name]
    described = {"peer_type": kind, "peer_id": str(peer.get(field))}
    if "access_hash" in peer:
        described["access_hash"] = str(peer.get("access_hash"))
    return described
