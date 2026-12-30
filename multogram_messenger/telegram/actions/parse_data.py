"""
Message data retrieval and parsing.

Retrieves messages from a target and returns raw TL data that can
be further parsed as needed.

In addition to the basic history slice, this module enriches reply
metadata: when a fetched message references another via
``reply_to_msg_id``, the parent message is looked up in a single
batched call (``messages.getMessages`` for users / basic chats,
``channels.getMessages`` for channels) and embedded as a ``reply_to``
descriptor on the original message — mirroring the reply preview
that the official Telegram client renders above each reply.

Usage::

    from actions.parse_data import get_messages, get_message

    messages = get_messages(conn, "@channel", limit=10)
    message = get_message(conn, "@channel", msg_id=42)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetHistory, GetMessages, GetPeerDialogs,
)
from multogram_messenger.telegram.tgnet.tl.functions.channels import (
    GetMessages as ChannelGetMessages,
)
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_messages_response, parse_peer_dialogs,
)

from multogram_messenger.telegram.actions._peer_lookup import (
    attach_peer_descriptors, build_peer_lookup,
)
from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import (
    PeerResolver, ResolvedPeer,
)

log = logging.getLogger(__name__)


# Hard cap on how many parent resolutions we request in a single
# RPC. Each fetched batch is a single TL call regardless of size,
# but the response also pulls in chats/users vectors for every
# referenced peer — keeping the cap tight avoids large payloads on
# busy channels.
_REPLY_FETCH_CAP = 100


def get_messages(conn: AuthConnection, target: str,
                 limit: int = 10, offset_id: int = 0,
                 offset_date: int = 0,
                 add_offset: int = 0,
                 min_id: int = 0, max_id: int = 0,
                 resolver: Optional[PeerResolver] = None,
                 enrich_replies: bool = True,
                 include_read_marks: bool = True) -> Dict[str, Any]:
    """Get recent messages from a target.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier.
        limit: Maximum number of messages to retrieve (server cap ≈ 100).
        offset_id: Start before this message ID (``0`` = newest).
        offset_date: Start before this Unix timestamp (``0`` = unbounded).
        add_offset: Skip this many messages relative to ``offset_id``;
            negative values fetch *forward* (newer) instead of the
            default backward direction. Mirrors what Telegram clients
            do when scrolling around an anchor message.
        min_id: Lower bound on message ID (``0`` = unbounded).
        max_id: Upper bound on message ID (``0`` = unbounded).
        resolver: Shared PeerResolver.
        enrich_replies: When True (default) and at least one fetched
            message has ``reply_to_msg_id``, fetch the parent messages
            in one batched call and attach a ``reply_to`` preview
            (text, author name, peer info) to each replier — same
            shape Telegram clients render above the reply.
        include_read_marks: When True (default), additionally fetch
            the dialog state for the same peer (one extra RPC) and
            attach a per-message ``read`` boolean plus a top-level
            ``dialog`` block carrying ``read_inbox_max_id``,
            ``read_outbox_max_id`` and the unread counters. Set to
            False for latency-sensitive paths that don't care about
            read state.

    Returns:
        ``{"ok": True, "target": ..., "messages": [...],
            "limit": int, "dialog"?: {...}}``
    """
    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info(
        "Getting %d messages from %s (id=%d) "
        "[offset_id=%d offset_date=%d add_offset=%d min_id=%d max_id=%d]",
        limit, peer.peer_type, peer.id,
        offset_id, offset_date, add_offset, min_id, max_id,
    )

    req = GetHistory(
        peer_bytes=peer.to_input_peer(),
        limit=limit,
        offset_id=offset_id,
        offset_date=offset_date,
        add_offset=add_offset,
        min_id=min_id,
        max_id=max_id,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getHistory")

    parsed = parse_messages_response(raw)
    parsed["target"] = {"type": peer.peer_type, "id": peer.id}
    parsed["limit"] = limit

    # Enrich the main slice with peer/from descriptors and reply
    # previews. Both walks share the same peer-lookup table so we
    # don't pay for repeated scans.
    main_lookup = build_peer_lookup(raw)
    attach_peer_descriptors(parsed.get("messages", []), main_lookup)

    if enrich_replies:
        try:
            _attach_reply_previews(
                conn, peer, parsed.get("messages", []), main_lookup,
            )
        except Exception as e:
            # A failed reply lookup must not blow up the main parse.
            # We still owe the frontend the uniform contract — every
            # message with ``reply_to_msg_id`` carries a ``reply_to``
            # field — so attach the stub for anything the partial
            # enrichment never reached.
            log.warning(
                "Reply enrichment failed for %s id=%d: %s",
                peer.peer_type, peer.id, e
            )
        finally:
            _attach_reply_stubs(parsed.get("messages", []))

    if include_read_marks:
        try:
            dialog_marks = _fetch_dialog_marks(conn, peer)
        except Exception as e:
            log.warning(
                "getPeerDialogs failed for %s id=%d: %s",
                peer.peer_type, peer.id, e,
            )
            dialog_marks = None
        if dialog_marks is not None:
            parsed["dialog"] = dialog_marks
            _attach_read_flags(parsed.get("messages", []), dialog_marks)

    return parsed


def get_message(conn: AuthConnection, target: str, msg_id: int,
                resolver: Optional[PeerResolver] = None,
                enrich_replies: bool = True,
                include_read_marks: bool = True) -> Dict[str, Any]:
    """Get a single message by ID.

    Fetches the message at ``msg_id`` using ``getHistory`` with
    offset_id and limit=1.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier.
        msg_id: Message ID to retrieve.
        resolver: Shared PeerResolver.
        enrich_replies: When True, attach a ``reply_to`` preview if
            the message references a parent.
        include_read_marks: When True, attach a ``read`` flag to the
            message and a top-level ``dialog`` block.

    Returns:
        ``{"ok": True, "target": ..., "msg_id": ..., "messages": [...]}``
    """
    if not msg_id:
        raise ValueError("msg_id is required")

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    log.info("Getting message %d from %s (id=%d)",
             msg_id, peer.peer_type, peer.id)

    req = GetHistory(
        peer_bytes=peer.to_input_peer(),
        limit=1,
        offset_id=msg_id + 1,
    )
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getHistory")

    parsed = parse_messages_response(raw)
    parsed["target"] = {"type": peer.peer_type, "id": peer.id}
    parsed["msg_id"] = msg_id

    main_lookup = build_peer_lookup(raw)
    attach_peer_descriptors(parsed.get("messages", []), main_lookup)

    if enrich_replies:
        try:
            _attach_reply_previews(
                conn, peer, parsed.get("messages", []), main_lookup,
            )
        except Exception as e:
            log.warning(
                "Reply enrichment failed for %s id=%d: %s",
                peer.peer_type, peer.id, e
            )

    if include_read_marks:
        try:
            dialog_marks = _fetch_dialog_marks(conn, peer)
        except Exception as e:
            log.warning(
                "getPeerDialogs failed for %s id=%d: %s",
                peer.peer_type, peer.id, e,
            )
            dialog_marks = None
        if dialog_marks is not None:
            parsed["dialog"] = dialog_marks
            _attach_read_flags(parsed.get("messages", []), dialog_marks)

    return parsed


# ---------------------------------------------------------------------
# Peer / reply enrichment helpers
# ---------------------------------------------------------------------

def _attach_reply_previews(
    conn: AuthConnection,
    peer: ResolvedPeer,
    messages: List[Dict[str, Any]],
    main_lookup: Dict[int, Dict[str, Any]],
) -> None:
    """For every message with ``reply_to_msg_id``, attach a ``reply_to``
    block carrying the parent's id, text, author, peer and date.

    The fetch is the same canonical method the official Telegram
    client uses for reply previews:

    1. **Reply-link batch.** One ``channels.getMessages`` /
       ``messages.getMessages`` call wraps each child message id in
       ``inputMessageReplyTo``; the server walks the reply link and
       returns the parent. Bypasses the per-message access gate that
       can reject direct ``inputMessageID`` fetches with
       ``CHANNEL_INVALID`` (forum-topic posts, pre-join history,
       restricted threads).
    2. **Always emit ``reply_to``.** When the parent content is
       genuinely unavailable (parent deleted, child elided by the
       server) the field is still set to
       ``{"msg_id": <id>, "available": false}`` so the frontend can
       render a "[Original message unavailable]" placeholder
       deterministically — never a missing field.
    """
    if not messages:
        return

    # Collect (child_id, parent_id) pairs from every replier in the
    # slice. The fetch below uses the *child* ids in
    # ``inputMessageReplyTo`` mode — Telegram's server walks the
    # reply link and returns the parent for each child. This is the
    # path the official client uses; it succeeds even for parents
    # whose direct id would be rejected by the per-message access
    # gate (forum-topic posts, pre-join history, restricted threads).
    child_ids: List[int] = []
    seen_children: set = set()
    seen_parents: set = set()
    for msg in messages:
        rid = msg.get("reply_to_msg_id")
        cid = msg.get("id")
        if not isinstance(rid, int) or rid <= 0:
            continue
        if not isinstance(cid, int) or cid <= 0:
            continue
        # Distinct parents only; multiple children referencing the
        # same parent share one server-side resolution.
        if rid in seen_parents:
            continue
        seen_parents.add(rid)
        if cid in seen_children:
            continue
        seen_children.add(cid)
        child_ids.append(cid)
        if len(child_ids) >= _REPLY_FETCH_CAP:
            break

    if not child_ids:
        return

    parent_by_id, parent_lookup = _fetch_reply_parents_batched(
        conn, peer, child_ids,
        input_type=schema.INPUT_MESSAGE_REPLY_TO,
    )

    for msg in messages:
        rid = msg.get("reply_to_msg_id")
        if not isinstance(rid, int) or rid <= 0:
            continue
        parent = parent_by_id.get(rid)
        # Per-message try/except so a single malformed parent (e.g. a
        # peer descriptor that fails to render) cannot escape and
        # leave every other reply in the slice without a ``reply_to``
        # field. The fallback is the stub — the frontend then has the
        # uniform shape it relies on.
        if parent:
            try:
                msg["reply_to"] = _build_reply_preview(
                    parent, parent_lookup, fallback_lookup=main_lookup,
                )
            except Exception as e:
                log.debug(
                    "_build_reply_preview failed for parent id=%d: %s",
                    rid, e,
                )
                msg["reply_to"] = {"msg_id": rid, "available": False}
        else:
            msg["reply_to"] = {"msg_id": rid, "available": False}


def _attach_reply_stubs(messages: List[Dict[str, Any]]) -> None:
    """Catastrophic-failure fallback for the reply-enrichment path.

    When :func:`_attach_reply_previews` raises before completing — a
    case the outer ``get_messages`` exception handler used to swallow
    silently, leaving every reply in the slice without a ``reply_to``
    field — this helper walks the slice and attaches the
    ``{ msg_id, available: false }`` stub to anything that still
    needs one. Frontends always get the uniform contract.
    """
    if not messages:
        return
    for msg in messages:
        rid = msg.get("reply_to_msg_id")
        if not isinstance(rid, int) or rid <= 0:
            continue
        if "reply_to" in msg:
            continue
        msg["reply_to"] = {"msg_id": rid, "available": False}


def _fetch_reply_parents_batched(
    conn: AuthConnection,
    peer: ResolvedPeer,
    msg_ids: List[int],
    input_type: int = None,
) -> tuple:
    """Fetch reply parents through ``channels.getMessages`` /
    ``messages.getMessages``.

    ``input_type`` selects the ``InputMessage`` mode:

    * ``schema.INPUT_MESSAGE_ID`` — ``msg_ids`` are the *parent*
      ids; the server fetches each parent directly. Hits Telegram's
      per-message access gate and can fail with ``CHANNEL_INVALID``
      for forum-topic posts or pre-join history.

    * ``schema.INPUT_MESSAGE_REPLY_TO`` (recommended for live reply
      enrichment) — ``msg_ids`` are the *child* ids; the server
      walks each reply link and returns the parent. The official
      Telegram client uses this path because it succeeds even when
      direct fetch is rejected: the user proves access through the
      child message they already received.

    When omitted, ``input_type`` defaults to ``INPUT_MESSAGE_ID`` so
    existing call sites that pass parent ids keep working. Returns
    ``(parent_by_id, peer_lookup)`` keyed by the *parent's* own id
    in both modes — the response always contains parent messages.
    Both maps are empty when the fetch produced no usable parents
    (RPC error, empty response, parser drop); errors are surfaced at
    WARNING level so the failure mode is visible from the logs.
    """
    if not msg_ids:
        return {}, {}

    mode_label = (
        "replyLink" if input_type == schema.INPUT_MESSAGE_REPLY_TO
        else "direct"
    )

    if peer.peer_type == "channel":
        req = ChannelGetMessages(
            channel_bytes=peer.to_input_channel(),
            msg_ids=msg_ids,
            input_type=input_type,
        )
        method_name = f"channels.getMessages ({mode_label})"
    else:
        req = GetMessages(msg_ids=msg_ids, input_type=input_type)
        method_name = f"messages.getMessages ({mode_label})"

    request_bytes = conn.serialize(req)
    log.debug(
        "[parents-fetch] >> %s peer=(type=%s, id=%d, hash=%d) "
        "ids=%s wire=%s",
        method_name, peer.peer_type, peer.id,
        getattr(peer, 'access_hash', 0), msg_ids,
        request_bytes.hex(),
    )

    try:
        result = conn.send(request_bytes)
    except Exception as e:
        log.warning(
            "%s send failed for %d reply parent(s) (peer_type=%s, "
            "peer_id=%d, ids=%s): %s",
            method_name, len(msg_ids), peer.peer_type, peer.id,
            msg_ids[:5], e,
        )
        return {}, {}

    if "error_code" in result:
        log.warning(
            "%s returned %s for %d reply parent(s) "
            "(peer_type=%s, peer_id=%d, access_hash=%d, ids=%s)",
            method_name,
            result.get("error_message", result.get("error_code")),
            len(msg_ids), peer.peer_type, peer.id,
            getattr(peer, 'access_hash', 0), msg_ids[:5],
        )
        return {}, {}

    raw = result.get("raw", b"")
    if not raw:
        log.warning(
            "%s returned empty body for %d reply parent(s) "
            "(peer_type=%s, peer_id=%d)",
            method_name, len(msg_ids), peer.peer_type, peer.id,
        )
        return {}, {}

    log.debug(
        "[parents-fetch] << %s response %d bytes; first 4 = 0x%s "
        "(constructor)",
        method_name, len(raw), raw[:4].hex(),
    )

    try:
        parsed = parse_messages_response(raw)
        parents = parsed.get("messages", []) or []
    except Exception as e:
        log.warning(
            "%s parse failed (peer_id=%d, %d byte body): %s",
            method_name, peer.id, len(raw), e,
        )
        return {}, {}

    parent_lookup = build_peer_lookup(raw)
    parent_by_id: Dict[int, Dict[str, Any]] = {
        p["id"]: p for p in parents if isinstance(p.get("id"), int)
    }
    log.debug(
        "[parents-fetch] %s parsed: response_constructor=%s "
        "messages_count=%d usable_parents=%d "
        "lookup_peers=%d ids_returned=%s",
        method_name, parsed.get("constructor"),
        len(parents), len(parent_by_id), len(parent_lookup),
        list(parent_by_id.keys()),
    )
    if msg_ids and not parent_by_id:
        log.warning(
            "%s returned 0 usable parents from %d byte body "
            "(peer_type=%s, peer_id=%d, ids=%s, parents_raw_count=%d, "
            "raw_constructor=0x%s)",
            method_name, len(raw), peer.peer_type, peer.id,
            msg_ids[:5], len(parents), raw[:4].hex(),
        )
    return parent_by_id, parent_lookup


def _fetch_reply_parent_via_history(
    conn: AuthConnection,
    peer: ResolvedPeer,
    msg_id: int,
) -> tuple:
    """Fetch a single reply parent through ``messages.getHistory``.

    Used as a last-resort fallback after the targeted
    ``channels.getMessages`` paths (``inputMessageReplyTo`` and
    ``inputMessageID``) both fail. ``messages.getHistory`` exercises
    a different server-side gate — listing-style access rather than
    targeted-fetch — and routinely succeeds for megagroup messages
    that the targeted call rejects with ``CHANNEL_INVALID``.

    The fetch uses ``offset_id=msg_id + 1, limit=1`` so the slice is
    anchored exactly on the requested id. Returns
    ``(parent_dict, peer_lookup)`` on success and ``(None, {})``
    otherwise.
    """
    if not isinstance(msg_id, int) or msg_id <= 0:
        return None, {}

    req = GetHistory(
        peer_bytes=peer.to_input_peer(),
        limit=1,
        offset_id=msg_id + 1,
    )

    request_bytes = req.serialize()
    log.debug(
        "[parents-fetch] >> messages.getHistory peer=(type=%s, id=%d, "
        "hash=%d) offset_id=%d limit=1 wire=%s",
        peer.peer_type, peer.id, getattr(peer, 'access_hash', 0),
        msg_id + 1, request_bytes.hex(),
    )

    try:
        result = conn.send(request_bytes)
    except Exception as e:
        log.warning(
            "messages.getHistory send failed (peer_type=%s, peer_id=%d, "
            "msg_id=%d): %s",
            peer.peer_type, peer.id, msg_id, e,
        )
        return None, {}

    if "error_code" in result:
        log.warning(
            "messages.getHistory returned %s (peer_type=%s, peer_id=%d, "
            "msg_id=%d)",
            result.get("error_message", result.get("error_code")),
            peer.peer_type, peer.id, msg_id,
        )
        return None, {}

    raw = result.get("raw", b"")
    if not raw:
        return None, {}

    log.debug(
        "[parents-fetch] << messages.getHistory response %d bytes; "
        "first 4 = 0x%s",
        len(raw), raw[:4].hex(),
    )

    try:
        parsed = parse_messages_response(raw)
        messages = parsed.get("messages", []) or []
    except Exception as e:
        log.warning(
            "messages.getHistory parse failed (peer_id=%d, msg_id=%d, "
            "%d byte body): %s",
            peer.id, msg_id, len(raw), e,
        )
        return None, {}

    parent_lookup = build_peer_lookup(raw)

    # The slice may carry a sibling message when the requested id was
    # elided (deleted / inaccessible); only return a hit when the id
    # matches exactly.
    for msg in messages:
        if isinstance(msg.get("id"), int) and msg["id"] == msg_id:
            return msg, parent_lookup

    log.warning(
        "messages.getHistory did not yield msg_id=%d on peer_id=%d "
        "(returned %d sibling message(s))",
        msg_id, peer.id, len(messages),
    )
    return None, parent_lookup


def _build_reply_preview(
    parent: Dict[str, Any],
    parent_lookup: Dict[int, Dict[str, Any]],
    fallback_lookup: Dict[int, Dict[str, Any]],
) -> Dict[str, Any]:
    """Pack a parent message + its peer/author into a compact preview.

    The author is the sender (``from_id``) when present; for anonymous
    channel posts ``from_id`` is missing and the author falls back to
    the channel itself (``peer_id``) — exactly what the Telegram
    client shows above the reply.

    The same ``text`` / ``text_html`` / ``entities`` triple as on the
    main message is forwarded so the frontend can render the reply
    preview with full formatting (bold, italic, custom emoji, ...)
    instead of degrading to plain text.
    """
    parent_peer = _lookup_descriptor(
        parent.get("peer_id"), parent_lookup, fallback_lookup,
    )
    parent_from = _lookup_descriptor(
        parent.get("from_id"), parent_lookup, fallback_lookup,
    )

    # Author: sender wins; fall back to peer (channel posts don't
    # carry from_id and Telegram client just shows the channel name).
    author = parent_from or parent_peer
    author_name = author.get("name") if author else None
    author_username = author.get("username") if author else None

    # Insertion order matters — frontend renders fields in the order
    # they arrive on the wire, so we keep ``text`` immediately
    # followed by ``text_html`` to match the main message layout.
    preview: Dict[str, Any] = {
        "msg_id": parent.get("id"),
        "text": parent.get("text", ""),
        "text_html": parent.get("text_html", ""),
        "date": parent.get("date"),
        "from_id": parent.get("from_id"),
        "peer_id": parent.get("peer_id"),
        "author_name": author_name,
        "author_username": author_username,
    }
    if parent.get("entities"):
        preview["entities"] = parent["entities"]
    if parent_peer:
        preview["peer"] = {
            "id": parent_peer.get("id"),
            "type": parent_peer.get("type"),
            "name": parent_peer.get("name"),
            "username": parent_peer.get("username"),
        }
    if parent_from:
        preview["from"] = {
            "id": parent_from.get("id"),
            "type": parent_from.get("type"),
            "name": parent_from.get("name"),
            "username": parent_from.get("username"),
        }
    if parent.get("media"):
        preview["media"] = parent["media"]
    return preview


def _lookup_descriptor(
    entity_id: Any,
    primary: Dict[int, Dict[str, Any]],
    secondary: Dict[int, Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Look up an entity descriptor — primary lookup first, then the
    main response's lookup as a fallback. Useful when a reply parent
    references a peer (e.g. forwarded user) that lives only in the
    main getHistory response, not in the getMessages reply payload.
    """
    if not isinstance(entity_id, int) or not entity_id:
        return None
    return primary.get(entity_id) or secondary.get(entity_id)


# ---------------------------------------------------------------------
# Read marks (dialog state)
# ---------------------------------------------------------------------

def _fetch_dialog_marks(conn: AuthConnection,
                        peer: ResolvedPeer) -> Optional[Dict[str, Any]]:
    """Call ``messages.getPeerDialogs`` for a single peer and return a
    JSON-safe summary of the dialog's read marks and unread counters.

    Returns ``None`` when the response carries no Dialog object (the
    "Saved Messages" pseudo-peer for example, or any peer the account
    has no dialog state for). The caller should treat that as "no read
    marks available" rather than as an error.
    """
    req = GetPeerDialogs(peer_bytes_list=[peer.to_input_peer()])
    result = conn.send(req.serialize())

    # Tolerate RPC errors here — the main parse already succeeded, and
    # missing read marks should not surface as a hard failure.
    if "error_code" in result:
        log.debug(
            "messages.getPeerDialogs returned error %s for %s id=%d",
            result.get("error_message", result.get("error_code")),
            peer.peer_type, peer.id,
        )
        return None

    raw = result.get("raw", b"")
    if not raw:
        return None

    dialog = parse_peer_dialogs(raw, target_id=peer.id)
    if dialog is None:
        # Some accounts return the dialog without a peer_id match
        # (e.g. legacy chats) — fall back to the first dialog.
        dialog = parse_peer_dialogs(raw)
    if dialog is None:
        return None

    # The internal field ``peer_id`` is redundant in the public output
    # because the caller knows which peer they asked for; drop it for
    # cleanliness.
    dialog.pop("peer_id", None)
    return dialog


def _attach_read_flags(messages: List[Dict[str, Any]],
                       dialog: Dict[str, Any]) -> None:
    """Add ``read: bool`` to every message based on the dialog marks.

    Telegram tracks read state at dialog level, not per message:

      - inbound (``out=False``): marked read by *us* when
        ``message.id <= dialog.read_inbox_max_id``;
      - outbound (``out=True``): marked read by *the recipient* when
        ``message.id <= dialog.read_outbox_max_id``.

    A message that is genuinely unread by both ends naturally produces
    ``read=False`` under the same rule.
    """
    if not messages or not dialog:
        return
    inbox_max = int(dialog.get("read_inbox_max_id", 0) or 0)
    outbox_max = int(dialog.get("read_outbox_max_id", 0) or 0)
    for msg in messages:
        msg_id = msg.get("id")
        if not isinstance(msg_id, int):
            continue
        if msg.get("out"):
            msg["read"] = msg_id <= outbox_max
        else:
            msg["read"] = msg_id <= inbox_max
