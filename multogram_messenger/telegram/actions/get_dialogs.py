"""
Get dialog list (conversations/notifications) for a Telegram account.

Equivalent to the main chat list in the Telegram Android client.
Returns dialogs with peer info, unread counts, last message preview,
and resolved names.

Usage::

    from actions.get_dialogs import get_dialogs

    result = get_dialogs(conn, limit=30)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetDialogs, GetPinnedDialogs, GetPeerDialogs, GetMessages,
)
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    GetMessages as ChannelGetMessages,
)
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_peer, read_messages,
)

from multogram_messenger.telegram.actions._peer_lookup import build_avatar
from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.peer import (
    PeerResolver, ResolvedPeer,
)


def _build_offset_peer_bytes(offset_peer: Optional[Dict[str, Any]]
                             ) -> Optional[bytes]:
    """Translate a frontend ``offset_peer`` dict into ``InputPeer`` bytes.

    Accepts the same shape the dialogs response surfaces — namely
    ``{"peer_type": "user|chat|channel", "peer_id": int|str,
    "access_hash": int|str}`` — so the caller can feed the previous
    page's last dialog straight back without any reshaping. Missing
    or empty input returns ``None`` so :class:`GetDialogs` falls back
    to ``inputPeerEmpty`` (the Android client's first-page default).

    int64 values are coerced from strings too, mirroring the rest of
    the module — the JS frontend round-trips ids as decimal strings
    to dodge ``Number.MAX_SAFE_INTEGER`` precision loss.
    """
    if not offset_peer or not isinstance(offset_peer, dict):
        return None
    peer_type = str(offset_peer.get("peer_type") or "").lower()
    if peer_type in ("self", "me"):
        return TL.int32(schema.INPUT_PEER_SELF)
    raw_id = offset_peer.get("peer_id", offset_peer.get("id"))
    raw_hash = offset_peer.get("access_hash", 0)
    try:
        peer_id = int(raw_id) if raw_id not in (None, "") else 0
        access_hash = int(raw_hash) if raw_hash not in (None, "") else 0
    except (TypeError, ValueError):
        return None
    if not peer_id:
        return None
    if peer_type == "user":
        return (TL.int32(schema.INPUT_PEER_USER)
                + TL.int64(peer_id)
                + TL.int64(access_hash))
    if peer_type == "chat":
        return TL.int32(schema.INPUT_PEER_CHAT) + TL.int64(peer_id)
    if peer_type == "channel":
        return (TL.int32(schema.INPUT_PEER_CHANNEL)
                + TL.int64(peer_id)
                + TL.int64(access_hash))
    return None

log = logging.getLogger(__name__)


def _dialog_is_unread(entry: Dict[str, Any]) -> bool:
    """True when a dialog row has unread messages or a manual unread mark.

    Mirrors the official client's "unread" rule: a non-zero
    ``unread_count`` OR the manual ``unread_mark`` flag the user can
    toggle on an already-read chat.
    """
    return bool(entry.get("unread_count")) or bool(entry.get("unread_mark"))


def _dialog_is_owned(entry: Dict[str, Any]) -> bool:
    """True when the dialog's peer belongs to the account: a channel,
    supergroup or basic group it created (``creator``). A basic group that
    was upgraded to a supergroup (``deactivated``) lives on as that
    supergroup, and a channel the account can no longer read
    (``forbidden``) is not something it can use -- neither counts.
    """
    if entry.get("peer_type") not in ("channel", "chat"):
        return False
    if not entry.get("creator"):
        return False
    return not (entry.get("deactivated") or entry.get("forbidden"))


def get_dialogs(conn: AuthConnection,
                limit: int = 30,
                folder_id: int = 0,
                pinned_only: bool = False,
                offset_date: int = 0,
                offset_id: int = 0,
                offset_peer: Optional[Dict[str, Any]] = None,
                resolver: Optional[PeerResolver] = None,
                backfill_missing: bool = True,
                unread_only: bool = False,
                ) -> Dict[str, Any]:
    """Get the dialog list (conversation list) for the account.

    Pagination mirrors what the Android client does on a "load more"
    swipe: pass the previous page's ``next_offset_*`` triple back in
    on the next call. Omitting all three returns the head of the list,
    same as the very first request after sign-in.

    Args:
        conn: Authenticated MTProto connection.
        limit: Maximum number of dialogs to return.
        folder_id: Folder ID (0 = main, 1 = archive).
        pinned_only: If True, only return pinned dialogs (``messages.getPinnedDialogs``).
        offset_date: Unix timestamp of the last dialog from the previous page.
        offset_id: ``top_message_id`` of the last dialog from the previous page.
        offset_peer: Peer descriptor of the last dialog from the previous
                     page — ``{"peer_type": ..., "peer_id": ...,
                     "access_hash": ...}``. ``None`` defaults to
                     ``inputPeerEmpty``.
        resolver: Optional shared :class:`PeerResolver`. When provided,
                  every user/channel parsed out of the response is
                  added to the resolver's cache so subsequent actions
                  (``parse_messages``, ``send_message``, ...) can
                  resolve those peers by bare numeric id without
                  paying for another ``messages.getDialogs`` round-trip.
        backfill_missing: When True (default), top messages that the
                          server omitted from the response are fetched
                          via a single batched call per peer-type so
                          every dialog returns with a populated
                          ``date`` / ``last_message`` field. The extra
                          round-trips are bounded (≤ 1 per peer-type
                          per call) and skipped entirely when no top
                          messages are missing.

    Returns:
        ``{"success": True, "dialogs": [...], "count": int,
           "next_offset": {...}|None, "has_more": bool}``
    """
    dialog_filter = _dialog_is_unread if unread_only else None

    if pinned_only:
        req = GetPinnedDialogs(folder_id=folder_id)
        result = conn.send(req.serialize())
        raw = check_rpc_result(result, "messages.getPinnedDialogs")
        return _parse_dialogs_response(
            conn, raw, page_limit=None, resolver=resolver,
            backfill_missing=backfill_missing,
            dialog_filter=dialog_filter,
        )

    # ``folder_id=0`` is the default folder (main); pass it through
    # only when a non-default folder is requested so the server
    # doesn't see a redundant flag bit on standard calls — matches
    # the wire pattern the official Android client emits.
    req = GetDialogs(
        limit=limit,
        exclude_pinned=False,
        folder_id=folder_id if folder_id else None,
        offset_date=offset_date,
        offset_id=offset_id,
        offset_peer_bytes=_build_offset_peer_bytes(offset_peer),
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getDialogs")
    return _parse_dialogs_response(
        conn, raw, page_limit=limit, resolver=resolver,
        backfill_missing=backfill_missing,
        dialog_filter=dialog_filter,
    )


# How many dialog pages the aggregating collectors
# (``get_unread_dialogs`` / ``get_admin_dialogs``) are willing to walk
# before giving up. With the 100-dialog page size this reaches ~2000
# dialogs — comfortably covers the long tail while keeping the worst
# case bounded at 20 RPCs.
_COLLECT_MAX_PAGES = 20


def _collect_filtered_dialogs(conn: AuthConnection,
                              predicate,
                              limit: int,
                              folder_id: int = 0,
                              resolver: Optional[PeerResolver] = None,
                              backfill_missing: bool = True,
                              ) -> List[Dict[str, Any]]:
    """Walk the dialog list and collect rows matching ``predicate``.

    Pages through ``messages.getDialogs`` (reusing :func:`get_dialogs`
    pagination) until ``limit`` matches are gathered, the dialog list
    is exhausted, or :data:`_COLLECT_MAX_PAGES` is reached — whichever
    comes first. Returns the matched dialog entries in list order.
    """
    collected: List[Dict[str, Any]] = []
    offset_date = 0
    offset_id = 0
    offset_peer: Optional[Dict[str, Any]] = None

    for _ in range(_COLLECT_MAX_PAGES):
        page = get_dialogs(
            conn, limit=100, folder_id=folder_id,
            offset_date=offset_date, offset_id=offset_id,
            offset_peer=offset_peer, resolver=resolver,
            backfill_missing=backfill_missing,
        )
        for entry in page.get("dialogs", []):
            if predicate(entry):
                collected.append(entry)
                if len(collected) >= limit:
                    return collected
        if not page.get("has_more") or not page.get("next_offset"):
            break
        cursor = page["next_offset"]
        offset_date = int(cursor.get("offset_date", 0) or 0)
        offset_id = int(cursor.get("offset_id", 0) or 0)
        offset_peer = cursor.get("offset_peer")

    return collected


# The folders an account keeps its dialogs in: the main list and the archive.
_DIALOG_FOLDERS = (0, 1)


def get_owned_entities(conn: AuthConnection,
                       resolver: Optional[PeerResolver] = None,
                       backfill_missing: bool = True,
                       ) -> List[Dict[str, Any]]:
    """Every channel, supergroup and basic group the account created, each
    numbered by ``index``.

    The account's own entities (:func:`_dialog_is_owned`) from the main list
    and the archive alike, in the order they were created -- oldest first,
    by the date the account joined them, which for an entity it created is
    its creation date -- and numbered from 1 in that order. The number does
    not move as chats get new messages, so it names the same entity between
    one call and the next until the account creates or deletes one: it is
    what an action that takes "the account's entity N" resolves
    (:func:`entity_by_index`).

    Returns:
        The dialog rows (the same shape as :func:`get_dialogs`), each with
        ``index``.
    """
    seen = set()
    owned: List[Dict[str, Any]] = []
    for folder in _DIALOG_FOLDERS:
        rows = _collect_filtered_dialogs(
            conn, _dialog_is_owned,
            limit=_COLLECT_MAX_PAGES * 100, folder_id=folder,
            resolver=resolver, backfill_missing=backfill_missing,
        )
        for entry in rows:
            key = (entry.get("peer_type"), entry.get("peer_id"))
            if key in seen:
                continue
            seen.add(key)
            owned.append(entry)

    # An entity whose date is unknown goes last rather than first: the
    # numbering of the ones that have one must not move because of it.
    owned.sort(key=lambda e: (int(e.get("joined_date") or 0) or float("inf"),
                              int(e.get("peer_id") or 0)))
    for number, entry in enumerate(owned, start=1):
        entry["index"] = number
    return owned


def entity_by_index(entities: List[Dict[str, Any]],
                    index: int) -> Optional[Dict[str, Any]]:
    """The entity ``index`` names among :func:`get_owned_entities`: counted
    from 1 in creation order, or from the newest when negative (-1 is the
    entity created last). None when there is no such entity or for 0.
    """
    count = len(entities)
    if index > 0 and index <= count:
        return entities[index - 1]
    if index < 0 and -index <= count:
        return entities[count + index]
    return None


def _parse_dialogs_response(conn: Optional[AuthConnection],
                            raw: bytes,
                            page_limit: Optional[int] = None,
                            resolver: Optional[PeerResolver] = None,
                            backfill_missing: bool = True,
                            dialog_filter=None,
                            ) -> Dict[str, Any]:
    """Parse messages.Dialogs response into clean structured data.

    ``page_limit`` is the limit the caller asked for; combined with
    the response's outer constructor it lets us decide whether the
    server signalled "more rows available". ``messages.dialogsSlice``
    is the canonical "more available" marker; ``messages.dialogs``
    means the whole list fit in one page.

    When ``resolver`` is provided, every parsed user / channel is
    added to its cache so the next action call by bare numeric id
    resolves without re-fetching dialogs.

    When ``backfill_missing`` is true and ``conn`` is provided, the
    response is followed up with a single ``messages.getMessages``
    and/or ``channels.getMessages`` round-trip to fetch any top
    messages the server elided — that way every dialog ends up with
    a usable ``date`` / ``last_message`` even when the slice was
    incomplete.
    """
    answer = read_object(raw)
    is_slice = answer is not None and answer.name == "messages.dialogsSlice"
    total_count = answer.get("count", 0) if is_slice else 0
    dialogs_raw = read_dialogs(raw)
    messages_map = _index_messages(raw)
    users_map, channels_map, chats_map = read_entities(raw)

    # Best-effort backfill of top messages the server omitted. The
    # original Telegram client does the same — without it, dialogs
    # whose top message was elided show up with no date / preview.
    if backfill_missing and conn is not None:
        _backfill_missing_top_messages(
            conn, dialogs_raw, messages_map, channels_map,
        )

    # Build dialog list with cross-referenced data
    dialogs = []
    for d in dialogs_raw:
        peer_id = d["peer_id"]
        peer_type = d["peer_type"]

        entry = {
            "peer_type": peer_type,
            "peer_id": peer_id,
            "unread_count": d["unread_count"],
            "unread_mentions": d["unread_mentions"],
            "unread_reactions": d["unread_reactions"],
            # ``unread_mark`` is the manual "mark as unread" flag the
            # user can set on an already-read dialog (flags.3). Surfaced
            # so the unread filter treats a manually-flagged dialog as
            # unread even when ``unread_count == 0``.
            "unread_mark": d["unread_mark"],
            "read_inbox_max_id": d["read_inbox_max_id"],
            "read_outbox_max_id": d["read_outbox_max_id"],
            "top_message_id": d["top_message"],
            "pinned": d["pinned"],
        }

        # Resolve name + carry the entity flags the frontend needs
        # to render the row (deleted / scam / premium / restricted
        # for users; megagroup / broadcast / verified for channels).
        # Telegram's own client renders the "Deleted Account"
        # placeholder strictly off the user.deleted flag — without it
        # the frontend has no reliable way to detect the case.
        if peer_type == "user":
            user = users_map.get(peer_id)
            if user:
                parts = []
                if user.get("first_name"):
                    parts.append(user["first_name"])
                if user.get("last_name"):
                    parts.append(user["last_name"])
                entry["name"] = " ".join(parts) if parts else None
                if user.get("username"):
                    entry["username"] = user["username"]
                # Identity / relationship flags carried on every User
                # object — surfaced unconditionally so the frontend
                # gets a stable boolean per field and can render
                # badges (✓ verified, 🤖 bot, ⛔ scam, …) without
                # having to defensively check for key presence.
                entry["bot"] = user.get("bot", False)
                entry["verified"] = user.get("verified", False)
                entry["deleted"] = user.get("deleted", False)
                entry["scam"] = user.get("scam", False)
                entry["premium"] = user.get("premium", False)
                entry["restricted"] = user.get("restricted", False)
                entry["contact"] = user.get("contact", False)
                entry["mutual_contact"] = user.get("mutual_contact", False)
                entry["self"] = user.get("self", False)
                entry["avatar"] = build_avatar(
                    "user", peer_id, user.get("access_hash"),
                    user.get("profile_photo"))
        elif peer_type == "channel":
            chan = channels_map.get(peer_id)
            if chan:
                entry["name"] = chan.get("title")
                if chan.get("username"):
                    entry["username"] = chan["username"]
                # Carry the full channel flag set so the frontend can
                # render the dialog row exactly the way the official
                # client does — including the "forwarding disabled"
                # badge (``noforwards``), the request-needed marker
                # (``join_request``), the topic-forum indicator, the
                # slow-mode lock, and the verified / scam / fake
                # badges. Names match the keys
                # ``actions.entity_info`` emits on the channelFull
                # response so a frontend can use a single renderer
                # for both code paths.
                for flag in (
                    "creator", "left",
                    "broadcast", "megagroup", "verified", "restricted",
                    "signatures", "scam", "has_link", "has_geo",
                    "slowmode_enabled", "fake", "gigagroup",
                    "noforwards", "join_to_send", "join_request",
                    "forum",
                ):
                    entry[flag] = chan.get(flag, False)
                # Banned from it, or it went private: the dialog stays,
                # nothing in it can be read or sent.
                if chan.get("forbidden"):
                    entry["forbidden"] = True
                    if "until_date" in chan:
                        entry["until_date"] = chan["until_date"]
                # Permission structures Telegram ships on the Channel
                # object — same shape ``get_entity_info`` emits, so a
                # single frontend renderer handles both. Each key is
                # **always present**: the value is the rights dict
                # when the server emitted it, or ``None`` when it
                # didn't (typical for broadcast channels that don't
                # ship ``default_banned_rights``). Explicit nulls
                # let the frontend rely on the field always being
                # there instead of defensively checking key presence.
                for rights_key in (
                    "admin_rights", "banned_rights",
                    "default_banned_rights",
                ):
                    entry[rights_key] = chan.get(rights_key)
                # Optional server-emitted fields the sequential parser
                # recovers. ``participants_count`` is on the wire for
                # every channel with flag bit 17 set (almost all
                # broadcast channels and supergroups);
                # ``restriction_reason`` is only present when the
                # channel itself is restricted in at least one
                # client platform / region; ``stories_max_id`` is the
                # highest story id the channel has posted.
                for opt_key in ("participants_count",
                                "restriction_reason",
                                "stories_max_id"):
                    if opt_key in chan:
                        entry[opt_key] = chan[opt_key]
                # When the account joined it -- for a channel it created,
                # when it was created (the Channel object's ``date``).
                # The row's own ``date`` is its last message's.
                if chan.get("date"):
                    entry["joined_date"] = chan["date"]
                entry["avatar"] = build_avatar(
                    "channel", peer_id, chan.get("access_hash"),
                    chan.get("photo"))
        elif peer_type == "chat":
            chat = chats_map.get(peer_id)
            if chat:
                entry["name"] = chat.get("title")
                # Basic-chat flag set the official client surfaces on
                # the dialog row. Mirrors the channel layout where
                # possible (``creator`` / ``left`` / ``noforwards``)
                # so a single renderer handles both peer types.
                for flag in ("creator", "left", "deactivated",
                             "call_active", "call_not_empty",
                             "noforwards"):
                    entry[flag] = chat.get(flag, False)
                if "participants_count" in chat:
                    entry["participants_count"] = chat["participants_count"]
                if "migrated_to" in chat:
                    entry["migrated_to"] = chat["migrated_to"]
                # When the group was created (the Chat object's ``date``).
                if chat.get("date"):
                    entry["joined_date"] = chat["date"]
                # ``banned_rights`` doesn't exist on the basic Chat
                # constructor; only ``admin_rights`` and
                # ``default_banned_rights`` are emitted. Keep the
                # ``banned_rights`` key present-as-null for shape
                # parity with the channel branch.
                entry["admin_rights"] = chat.get("admin_rights")
                entry["banned_rights"] = None
                entry["default_banned_rights"] = chat.get(
                    "default_banned_rights"
                )
                entry["avatar"] = build_avatar(
                    "chat", peer_id, None, chat.get("photo"))

        # Last message preview + top-level ``date`` mirroring what
        # the Telegram client shows on the dialog row. The date is
        # the top message's timestamp when available; the field is
        # omitted (rather than zeroed) when the server elided the
        # message and the backfill couldn't recover it, so the
        # frontend can distinguish "no date" from "date 0" cleanly.
        msg = messages_map.get((peer_id, d["top_message"]))
        if msg:
            preview = {"id": msg["id"]}
            msg_date = msg.get("date")
            if msg_date:
                preview["date"] = msg_date
                entry["date"] = msg_date
            if "text" in msg:
                preview["text"] = msg["text"][:200] if msg["text"] else ""
            # A service event (channel created, user joined, message
            # pinned, ...) has no text of its own; the row names the event,
            # which the frontend words from ``action_type`` / ``action``.
            if msg.get("type") == "service":
                preview["type"] = "service"
                if msg.get("action_type"):
                    preview["action_type"] = msg["action_type"]
                if msg.get("action"):
                    preview["action"] = msg["action"]
            if msg.get("out"):
                preview["out"] = True
            if msg.get("from_id"):
                preview["from_id"] = msg["from_id"]
            if msg.get("media"):
                media = msg["media"]
                if isinstance(media, list) and media:
                    preview["media_type"] = media[0].get("type", "unknown")
                elif isinstance(media, dict):
                    preview["media_type"] = media.get("type", "unknown")
            entry["last_message"] = preview

        dialogs.append(entry)

    # Seed the shared resolver cache (if any) AFTER parsing so the
    # session-level cache is primed even when the caller does not
    # iterate the dialogs themselves. Cheap on a hot path because
    # the seed walks the same raw bytes once.
    if resolver is not None:
        try:
            resolver.remember(raw)
        except Exception as e:
            log.debug("Failed to seed resolver cache: %s", e)

    # Build the pagination cursor from the last dialog. The caller
    # plugs the triple straight back into ``get_dialogs`` to fetch
    # the next page; mirrors the Android client's "load more" path.
    next_offset = None
    if dialogs:
        last = dialogs[-1]
        last_msg = last.get("last_message") or {}
        cursor: Dict[str, Any] = {
            "offset_id": int(last.get("top_message_id") or 0),
            "offset_date": int(last_msg.get("date") or 0),
            "offset_peer": {
                "peer_type": last.get("peer_type"),
                # ids are emitted as decimal strings so the JS round-
                # trip survives ``Number.MAX_SAFE_INTEGER``.
                "peer_id": str(last.get("peer_id") or 0),
            },
        }
        # Re-attach access_hash from the resolved entity (users/channels
        # only — basic chats use only their ``peer_id`` in InputPeer).
        if last.get("peer_type") == "user":
            user = users_map.get(last.get("peer_id"))
            if user and user.get("access_hash"):
                cursor["offset_peer"]["access_hash"] = str(user["access_hash"])
        elif last.get("peer_type") == "channel":
            chan = channels_map.get(last.get("peer_id"))
            if chan and chan.get("access_hash"):
                cursor["offset_peer"]["access_hash"] = str(chan["access_hash"])
        next_offset = cursor

    # ``has_more`` is true when the server returned a slice **and**
    # we filled the page (a slice with fewer rows than requested
    # means we already hit the end). Pinned-only / non-slice
    # responses are inherently single-page. Computed from the full
    # (unfiltered) page so pagination keeps walking every dialog even
    # when a ``dialog_filter`` hides most rows from the output.
    has_more = bool(
        is_slice and dialogs
        and (page_limit is None or len(dialogs) >= int(page_limit))
    )

    # Optional client-side filter (e.g. unread-only / admin-only). The
    # cursor above is intentionally built from the unfiltered list so a
    # filtered page that yields zero rows still advances pagination.
    if dialog_filter is not None:
        dialogs = [d for d in dialogs if dialog_filter(d)]

    return {
        "success": True,
        "dialogs": dialogs,
        "count": total_count or len(dialogs),
        "has_more": has_more,
        "next_offset": next_offset if has_more else None,
    }


# How many missing-top-message ids we are willing to fetch in a
# single backfill call. The Telegram server caps any single
# ``messages.getMessages`` / ``channels.getMessages`` slice at 100
# entries; the same cap applies here to keep the response bounded.
_BACKFILL_BATCH_CAP = 100


def _backfill_missing_top_messages(
    conn: AuthConnection,
    dialogs_raw: List[Dict[str, Any]],
    messages_map: Dict[tuple, Dict[str, Any]],
    channels_map: Dict[int, Dict[str, Any]],
) -> None:
    """Fetch top messages the dialogs response did not include.

    The server occasionally elides a dialog's top message (typical
    cases: very old top message, channel post the account already
    fast-forwarded past, basic chat with a service message at the
    head). The original Telegram client recovers the date by
    re-fetching those messages with ``channels.getMessages`` /
    ``messages.getMessages`` — we do the same here so every dialog
    arrives at the frontend with a usable date.

    The fetched messages are merged into ``messages_map`` in-place
    so the outer build loop picks them up without any extra plumbing.
    Errors are swallowed — a missing date is preferable to failing
    the entire dialogs call when one auxiliary fetch hiccups.
    """
    # Group missing top_message ids by peer-type:
    # - Channel/megagroup → one channels.getMessages call per channel
    #   (the API takes a single InputChannel + a vector of msg ids).
    # - User / basic chat → one messages.getMessages call covers
    #   them all (no per-peer InputPeer required).
    missing_by_channel: Dict[int, List[int]] = {}
    missing_user_chat_ids: List[int] = []

    for d in dialogs_raw:
        top_id = d.get("top_message")
        if not top_id or (d["peer_id"], top_id) in messages_map:
            continue
        if d["peer_type"] == "channel":
            missing_by_channel.setdefault(d["peer_id"], []).append(top_id)
        else:
            # user or chat — batch with the rest
            missing_user_chat_ids.append(top_id)

    if not missing_by_channel and not missing_user_chat_ids:
        return

    # ---- channels: one call per channel ----
    for chan_id, msg_ids in missing_by_channel.items():
        chan = channels_map.get(chan_id)
        if not chan or not chan.get("access_hash"):
            # Without an access_hash we can't construct InputChannel;
            # skip silently rather than failing the whole call.
            continue
        try:
            channel_bytes = (
                TL.int32(schema.INPUT_CHANNEL)
                + TL.int64(chan_id)
                + TL.int64(chan["access_hash"])
            )
            req = ChannelGetMessages(
                channel_bytes=channel_bytes,
                msg_ids=msg_ids[:_BACKFILL_BATCH_CAP],
            )
            result = conn.send(req)
            if "error_code" in result:
                continue
            blob = result.get("raw", b"")
            if blob:
                _merge_messages(blob, messages_map)
        except Exception as e:
            log.debug(
                "channels.getMessages backfill failed for %s: %s",
                chan_id, e,
            )

    # ---- user / basic chat: one batch ----
    if missing_user_chat_ids:
        try:
            req = GetMessages(
                msg_ids=missing_user_chat_ids[:_BACKFILL_BATCH_CAP]
            )
            result = conn.send(req)
            if "error_code" not in result:
                blob = result.get("raw", b"")
                if blob:
                    _merge_messages(blob, messages_map)
        except Exception as e:
            log.debug("messages.getMessages backfill failed: %s", e)


def _merge_messages(raw: bytes,
                    messages_map: Dict[tuple, Dict[str, Any]]) -> None:
    """Merge messages parsed from a backfill response into the main map.

    Only fills in entries that are still missing; if the main response
    happened to include a messageEmpty entry we keep that to preserve any
    cross-referenced fields the outer parse populated.
    """
    for key, message in _index_messages(raw).items():
        messages_map.setdefault(key, message)


def read_dialogs(raw: bytes) -> List[Dict[str, Any]]:
    """The rows of a ``messages.Dialogs`` / ``messages.PeerDialogs`` answer,
    in Telegram's order, each as :func:`_describe_dialog` states it."""
    answer = read_object(raw)
    rows = answer.items("dialogs") if answer is not None else []
    return [row for row in map(_describe_dialog, rows) if row]


def _describe_dialog(dialog: TLObject) -> Optional[Dict[str, Any]]:
    """The peer, the read marks and the counters of a ``dialog``; ``None``
    for a row that is not one (a folder, a community)."""
    peer = describe_peer(dialog.get("peer"))
    if dialog.name != "dialog" or peer is None:
        return None
    return {
        "peer_type": peer["type"],
        "peer_id": peer["id"],
        "top_message": dialog.get("top_message"),
        "read_inbox_max_id": dialog.get("read_inbox_max_id"),
        "read_outbox_max_id": dialog.get("read_outbox_max_id"),
        "unread_count": dialog.get("unread_count"),
        "unread_mentions": dialog.get("unread_mentions_count"),
        "unread_reactions": dialog.get("unread_reactions_count"),
        "pinned": dialog.flag("pinned"),
        "unread_mark": dialog.flag("unread_mark"),
    }


def _message_key(msg: Dict[str, Any]) -> tuple:
    """``(peer_id, id)`` -- what names a message in a dialog list. Each
    channel numbers its messages on its own, and private chats share one
    numbering, so an id alone collides across dialogs (a new account's
    first channel post and its first service message are both id 1)."""
    return (msg.get("peer_id"), msg["id"])


def _index_messages(raw: bytes) -> Dict[tuple, Dict[str, Any]]:
    """The messages of an answer: ``{(peer_id, msg_id): message}``."""
    return {_message_key(message): message
            for message in read_messages(raw)}


# ===================================================================
# messages.getPeerDialogs — fetch dialog state for a known peer set
# ===================================================================
#
# Soft cap on the batch size. The Telegram server accepts arbitrary
# vector lengths but charges a FLOOD_WAIT_X for abuse; the original
# Telegram clients refresh per-screen subsets rather than the whole
# dialog list in a single peerDialogs call. 100 keeps us well below
# the rate-limit threshold while still matching the largest batch the
# Android client emits in practice (typically ~20–50 peers).
_PEER_DIALOGS_BATCH_CAP = 100


def get_peer_dialogs(conn: AuthConnection,
                     targets: List[Any],
                     resolver: Optional[PeerResolver] = None,
                     backfill_missing: bool = True,
                     ) -> Dict[str, Any]:
    """Fetch dialog state for a specific set of peers.

    Wraps ``messages.getPeerDialogs#e470bcfd
    peers:Vector<InputDialogPeer> = messages.PeerDialogs``.
    Returns the same per-dialog state ``messages.getDialogs`` does
    (top message id, read marks, unread counters, pinned flag, last
    message preview) but for an explicit peer set rather than a
    paginated walk.

    Mirrors how the original Telegram client uses this method —
    refreshing the read marks of an open chat, priming a notification
    bubble, or checking whether a known peer has new messages without
    paying for a full dialog scan.

    Args:
        conn: Authenticated MTProto connection.
        targets: List of peer identifiers. Each entry may be:

            * a target string accepted by :class:`PeerResolver`
              (``"@username"``, ``"12345"``, ``"account"``,
              ``"https://t.me/username"``, ``"me"``);
            * a :class:`ResolvedPeer` instance (used as-is);
            * a peer descriptor dict matching the ``offset_peer``
              shape ``{"peer_type": "user|chat|channel|self",
              "peer_id": int|str, "access_hash": int|str}``.

            Targets that fail to resolve are reported in the
            response's ``skipped`` list rather than aborting the call,
            so a single invalid id does not poison a batch.
        resolver: Optional shared :class:`PeerResolver`. When provided,
                  every user/channel parsed out of the response is
                  added to the resolver's cache so subsequent actions
                  resolve those peers without paying for another
                  ``messages.getDialogs`` round-trip.
        backfill_missing: When True (default), top messages the server
                          elided are fetched via batched follow-up
                          calls so every dialog returns with a
                          populated ``date`` / ``last_message`` field.

    Returns:
        ``{"success": True, "dialogs": [...], "count": int,
           "skipped": [...]?}``

        ``skipped`` is omitted when every target resolved cleanly.
        The shape mirrors :func:`get_dialogs` minus the pagination
        fields (``has_more`` / ``next_offset``) — the call is not
        paginated.

    Raises:
        ValueError: when ``targets`` is empty or non-iterable.
    """
    if targets is None:
        raise ValueError("targets list is required")
    if not isinstance(targets, list):
        targets = [targets]
    if not targets:
        raise ValueError("targets list is required")

    # Cap the batch so a frontend that accidentally feeds the whole
    # dialog list does not earn a FLOOD_WAIT_X for the rest of the
    # session. Truncating preserves the contract — the response still
    # comes back with the first N peers' state — while keeping us in
    # line with how the Android / desktop clients call the method.
    if len(targets) > _PEER_DIALOGS_BATCH_CAP:
        log.warning(
            "get_peer_dialogs: %d targets exceeds cap %d, truncating",
            len(targets), _PEER_DIALOGS_BATCH_CAP,
        )
        targets = targets[:_PEER_DIALOGS_BATCH_CAP]

    peer_bytes_list: List[bytes] = []
    skipped: List[Dict[str, Any]] = []

    for target in targets:
        try:
            peer_bytes = _coerce_to_input_peer_bytes(
                target, resolver=resolver, conn=conn,
            )
        except Exception as exc:
            skipped.append({
                "target": _safe_target_repr(target),
                "error": str(exc),
            })
            continue
        if peer_bytes:
            peer_bytes_list.append(peer_bytes)
        else:
            skipped.append({
                "target": _safe_target_repr(target),
                "error": "could not resolve to InputPeer",
            })

    if not peer_bytes_list:
        return {
            "success": False,
            "error": "no resolvable targets",
            "error_code": "NO_RESOLVABLE_TARGETS",
            "skipped": skipped,
            "dialogs": [],
            "count": 0,
        }

    req = GetPeerDialogs(peer_bytes_list=peer_bytes_list)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getPeerDialogs")

    parsed = _parse_dialogs_response(
        conn, raw, page_limit=None, resolver=resolver,
        backfill_missing=backfill_missing,
    )

    # peerDialogs is not paginated — drop the cursor fields the parser
    # pre-builds for the dialogs path so the response shape is
    # unambiguous to the frontend.
    parsed.pop("has_more", None)
    parsed.pop("next_offset", None)
    if skipped:
        parsed["skipped"] = skipped
    return parsed


def _coerce_to_input_peer_bytes(target: Any,
                                resolver: Optional[PeerResolver] = None,
                                conn: Optional[AuthConnection] = None,
                                ) -> Optional[bytes]:
    """Translate any of the accepted target shapes into ``InputPeer`` bytes.

    Accepted shapes:

    * :class:`ResolvedPeer` — call ``to_input_peer`` directly.
    * ``dict`` with ``peer_type`` / ``peer_id`` / ``access_hash`` —
      same shape as the ``offset_peer`` cursor used by
      :func:`get_dialogs`. Falls back to extracting an identifier
      string from ``target``/``username``/``phone``/``id``/``url``/``name``
      keys when the descriptor itself is incomplete, so a frontend can
      pass a single dict per peer in either form.
    * any other value (string, int, ...) — passed to
      ``resolver.resolve(target)``. A resolver instance is built on
      the fly from ``conn`` when none is supplied.

    Returns ``None`` when the target cannot be coerced (so the caller
    can record it in the skipped list) and never raises.
    """
    if isinstance(target, ResolvedPeer):
        return target.to_input_peer()

    if isinstance(target, dict):
        # Try the direct InputPeer descriptor first.
        peer_bytes = _build_offset_peer_bytes(target)
        if peer_bytes is not None:
            return peer_bytes
        # Otherwise pull a string identifier out of the dict so the
        # resolver can do its thing.
        for key in ("target", "username", "phone", "id", "url", "name"):
            value = target.get(key)
            if value:
                target = value
                break
        else:
            return None

    # At this point target is a primitive (str / int).
    if resolver is None:
        if conn is None:
            return None
        resolver = PeerResolver(conn)
    try:
        peer = resolver.resolve(target)
    except (ValueError, ActionError):
        return None
    except Exception as exc:
        # Anything else is unexpected — log and skip rather than
        # poisoning the whole batch. The skip is already recorded by
        # the caller via the surrounding try/except.
        log.debug("peer resolution for %r failed: %s", target, exc)
        return None
    return peer.to_input_peer() if peer is not None else None


def _safe_target_repr(value: Any) -> Any:
    """Shorten ``value`` for inclusion in the ``skipped`` list.

    Primitives (and the recognised dict / ``ResolvedPeer`` shapes)
    pass through unchanged; everything else is stringified so the
    response stays JSON-serialisable.
    """
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, ResolvedPeer):
        return {
            "peer_type": value.peer_type,
            "peer_id": value.id,
            "access_hash": value.access_hash,
        }
    if isinstance(value, dict):
        return value
    return repr(value)
