"""
Entity search — substring search across users, groups, channels and
messages, mirroring the global search bar in the official Telegram
client.

Two TL calls are issued and merged:

  * ``contacts.search`` for users / chats / channels (plus the
    ``my_results`` set of entities the account already has a
    relationship with).
  * ``messages.searchGlobal`` for messages whose text matches the
    query, scoped to all dialogs the account can see. This is what
    populates the "Messages:" section in the official client and was
    missing from earlier versions of this action — without it, a
    query that matched only a private-chat message body would come
    back with empty arrays even though the official client found it.

Each matched message is enriched with the originating chat's name /
username and the sender's name (resolved from the chats / users
vectors of the same response, no extra round-trip needed).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.contacts import Search
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SearchGlobal,
)
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import describe_peer
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_messages_response,
)

from multogram_messenger.telegram.actions._peer_lookup import (
    build_avatar, build_peer_lookup,
)
from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver, read_peers

log = logging.getLogger(__name__)


def search_entities(
    conn: AuthConnection,
    query: str,
    limit: int = 20,
    resolver: Optional[PeerResolver] = None,
    include_messages: bool = True,
    messages_limit: Optional[int] = None,
) -> Dict[str, Any]:
    """Search globally for users, chats, channels and messages.

    Args:
        conn: Authenticated MTProto connection.
        query: Substring to search for (Telegram trims leading ``@``).
        limit: Maximum entities to return per category (server-side cap
            on contacts.search is ~50).
        resolver: Optional PeerResolver — successfully resolved entities
            are cached so future actions (send_message, join_target)
            on the same target avoid an extra ``resolveUsername``.
        include_messages: If True (default), also issue
            ``messages.searchGlobal`` and merge the matches into the
            ``messages`` field of the response. Set to False to keep
            the legacy entity-only behaviour.
        messages_limit: Override for the ``limit`` parameter of the
            global message search. Defaults to ``limit`` so the two
            calls return comparable result counts.

    Returns ``{"success", "query", "users", "chats", "channels",
    "messages", "my_results", "total_count"}``. Channels come in the order
    Telegram ranked them, each ``{"id", "type", "is_megagroup",
    "is_broadcast", "title", "username", "access_hash", "verified",
    "scam", "fake", "restricted", "join_request", "left",
    "is_my_result", "avatar"}`` plus, when the object carries them,
    ``participants_count`` (the audience), ``usernames`` (the active
    collectible usernames — ``username`` is the first of them for a
    channel that has no other), ``date`` and ``restriction_reason``.
    """
    query = (query or "").strip().lstrip("@")
    if not query:
        return {"success": False, "error": "query is required",
                "users": [], "chats": [], "channels": [], "messages": [],
                "my_results": [], "total_count": 0}

    limit = int(limit) if int(limit) > 0 else 20

    # --- Entities ----------------------------------------------------
    req = Search(query=query, limit=limit)
    result = conn.send(req)
    raw = check_rpc_result(result, "contacts.search")

    parsed = _parse_contacts_found(raw)
    users: List[Dict[str, Any]] = parsed["users"]
    chats: List[Dict[str, Any]] = parsed["chats"]
    channels: List[Dict[str, Any]] = parsed["channels"]
    my_ids: set = parsed["my_ids"]

    # Tag entries that the account already has a relationship with so
    # the frontend can render them like "in your chats" results.
    for u in users:
        u["is_my_result"] = u.get("id") in my_ids
        u["avatar"] = build_avatar("user", u.get("id"), u.get("access_hash"),
                                   u.get("profile_photo"))
    for c in chats:
        c["is_my_result"] = c.get("id") in my_ids
    for c in channels:
        c["is_my_result"] = c.get("id") in my_ids
        c["avatar"] = build_avatar("channel", c.get("id"), c.get("access_hash"),
                                   c.pop("photo", None))

    # Populate the resolver cache so a subsequent action that targets
    # one of the matched entities does not have to issue resolveUsername.
    if resolver is not None:
        _cache_peers(resolver, raw)

    # --- Global message search --------------------------------------
    messages: List[Dict[str, Any]] = []
    if include_messages:
        msgs_limit = (int(messages_limit)
                      if messages_limit is not None and int(messages_limit) > 0
                      else limit)
        try:
            messages = _global_message_search(
                conn, query=query, limit=msgs_limit, resolver=resolver,
            )
        except Exception as e:
            # Don't let a single failed call wipe out the whole response —
            # the entity arrays are still valuable even if global message
            # search times out or the schema drifted.
            log.warning("messages.searchGlobal failed for %r: %s", query, e)
            messages = []

    return {
        "success": True,
        "query": query,
        "users": users,
        "chats": chats,
        "channels": channels,
        "messages": messages,
        "my_results": sorted(my_ids),
        "total_count": (len(users) + len(chats) + len(channels)
                        + len(messages)),
    }


# ---------------------------------------------------------------------
# Global message search (messages.searchGlobal)
# ---------------------------------------------------------------------

def _global_message_search(
    conn: AuthConnection,
    query: str,
    limit: int,
    resolver: Optional[PeerResolver],
) -> List[Dict[str, Any]]:
    """Issue ``messages.searchGlobal`` and return enriched messages.

    Each message gets ``peer_name`` / ``peer_username`` resolved from
    the chats / users vectors of the same response, plus ``from_name``
    when the sender is a known user. The resolver cache is populated
    for every chat/channel/user we identify, so subsequent actions
    that target them avoid an extra resolveUsername round-trip.
    """
    req = SearchGlobal(query=query, limit=int(limit))
    result = conn.send(req)
    raw = check_rpc_result(result, "messages.searchGlobal")

    parsed = parse_messages_response(raw)
    raw_messages = parsed.get("messages", []) or []
    if not raw_messages:
        return []

    # Build {entity_id: descriptor} from the chats and users vectors
    # of the same response. Both vectors live at the tail of the
    # ``messages.Messages`` envelope.
    peer_lookup = build_peer_lookup(raw)

    # Cache resolved peers so e.g. clicking a search-message result and
    # immediately calling ``send_message`` on its peer doesn't have to
    # re-resolve the username.
    if resolver is not None:
        _cache_peers(resolver, raw)

    enriched: List[Dict[str, Any]] = []
    for msg in raw_messages:
        peer_descriptor = _resolve_peer_descriptor(
            msg.get("peer_id"), peer_lookup
        )
        from_descriptor = _resolve_peer_descriptor(
            msg.get("from_id"), peer_lookup
        )

        item = {
            "id": msg.get("id"),
            "date": msg.get("date"),
            "text": msg.get("text", ""),
            "peer_id": msg.get("peer_id"),
            "from_id": msg.get("from_id"),
            "out": msg.get("out", False),
            "mentioned": msg.get("mentioned", False),
        }
        if peer_descriptor:
            item["peer"] = {
                "id": peer_descriptor.get("id"),
                "type": peer_descriptor.get("type"),
                "name": peer_descriptor.get("name"),
                "username": peer_descriptor.get("username"),
            }
        if from_descriptor:
            item["from"] = {
                "id": from_descriptor.get("id"),
                "type": from_descriptor.get("type"),
                "name": from_descriptor.get("name"),
                "username": from_descriptor.get("username"),
            }
        if msg.get("media"):
            item["media"] = msg["media"]
        enriched.append(item)

    return enriched


def _resolve_peer_descriptor(
    peer_id: Any,
    peer_lookup: Dict[int, Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Look up a descriptor for ``peer_id`` (int) in ``peer_lookup``.

    The peer_id from messages is just an int64 — the type lives in the
    chats / users vectors. We disambiguate by trying the user lookup
    first (most common in private chat results) and falling back to
    the chat / channel lookup. ``None`` is returned for unknown ids.
    """
    if not isinstance(peer_id, int) or not peer_id:
        return None
    return peer_lookup.get(peer_id)


# NB: ``build_peer_lookup`` lives in ``actions/_peer_lookup.py`` so it
# can be reused by other actions (parse_data reply enrichment, etc.).


def _cache_peers(resolver: PeerResolver, raw: bytes) -> None:
    """Cache the peers of a search answer by id and by username."""
    for peer in read_peers(raw):
        resolver.put(peer)
        if peer.username:
            resolver._cache[f"username:{peer.username}"] = peer


# ---------------------------------------------------------------------
# Response parsing
# ---------------------------------------------------------------------

def _parse_contacts_found(raw: bytes) -> Dict[str, Any]:
    """The users and channels of a ``contacts.found`` answer, in the order
    Telegram ranked them. ``my_ids`` are the peers the account already has a
    relationship with. A channel the account can no longer see
    (channelForbidden) is no result.
    """
    found: Dict[str, Any] = {"users": [], "chats": [], "channels": [],
                             "my_ids": set()}
    answer = read_object(raw)
    if answer is None or answer.name != "contacts.found":
        log.warning("Unexpected contacts.search answer 0x%s",
                    raw[:4][::-1].hex())
        return found
    peers = map(describe_peer, answer.items("my_results"))
    found["my_ids"] = {peer["id"] for peer in peers if peer}
    entities = read_entities(raw)
    found["users"] = list(entities.users.values())
    found["channels"] = [_channel_entry(channel)
                         for channel in entities.channels.values()
                         if not channel.get("forbidden")]
    return found


def _channel_entry(parsed: Dict[str, Any]) -> Dict[str, Any]:
    """One channel of the search answer, from the parsed Channel object."""
    entry: Dict[str, Any] = {
        "id": parsed["id"],
        "type": "channel",
        "is_megagroup": bool(parsed.get("megagroup")),
        "is_broadcast": bool(parsed.get("broadcast")),
        "title": parsed.get("title") or "",
        "username": parsed.get("username"),
        "access_hash": parsed.get("access_hash", 0),
        "verified": bool(parsed.get("verified")),
        "scam": bool(parsed.get("scam")),
        "fake": bool(parsed.get("fake")),
        "restricted": bool(parsed.get("restricted")),
        "join_request": bool(parsed.get("join_request")),
        "left": bool(parsed.get("left")),
        "photo": parsed.get("photo"),
    }
    for key in ("participants_count", "usernames", "date",
                "restriction_reason"):
        if key in parsed:
            entry[key] = parsed[key]
    return entry
