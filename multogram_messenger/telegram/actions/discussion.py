"""
Message discussions — the comment thread under a channel post.

A broadcast post with comments enabled is copied into the channel's linked
discussion group, and every comment is a reply to that copy (the thread
root). The thread is reached through the same calls the official clients
make:

  * ``messages.getDiscussionMessage`` — the thread root, the discussion group
    itself (with the account's rights in it) and the thread read marks;
  * ``messages.getReplies`` — one page of comments, addressed through the
    channel post, so an account that is not a member of the discussion group
    reads them without joining;
  * ``messages.readDiscussion`` — advances the thread read mark, which clears
    the unread-comments indicator on every device of the account.

The same calls work for a reply thread inside a supergroup: there the root is
the message itself and the "discussion group" is the supergroup.

Usage::

    from actions.discussion import get_discussion, get_replies

    thread = get_discussion(conn, "@channel", msg_id=42)
    page = get_replies(conn, "@channel", msg_id=42, limit=50)
"""

from __future__ import annotations

import logging
import time
from collections import Counter
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetDiscussionMessage, GetReplies,
)
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_messages_response,
)

from multogram_messenger.telegram.actions._peer_lookup import (
    attach_peer_descriptors, build_peer_lookup,
)
from multogram_messenger.telegram.actions.action_errors import (
    build_action_error,
)
from multogram_messenger.telegram.actions.entity_info import (
    _is_restriction_active,
)
from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.parse_data import (
    _attach_reply_previews, _attach_reply_stubs, get_messages,
)
from multogram_messenger.telegram.actions.peer import (
    PeerResolver, ResolvedPeer,
)

log = logging.getLogger(__name__)


# messages.readDiscussion#f731a9f4 peer:InputPeer msg_id:int read_max_id:int
#     = Bool
_MESSAGES_READ_DISCUSSION = 0xF731A9F4

# RPC answers meaning "this message has no thread", as opposed to a failure
# reaching it. Anything else propagates, so a flood wait or a private channel
# is reported as what it is rather than as "comments are off".
_NO_THREAD_ERRORS = ("MSG_ID_INVALID", "MESSAGE_ID_INVALID",
                     "TOPIC_ID_INVALID")

# How long a post counts as "published moments ago", and how long to wait for
# its copy in the discussion group. The copy normally appears within a few
# seconds (measured: absent at 2.3 s, present by 8 s), so the wait is bounded
# well below what a person would notice yet longer than that gap.
FRESH_POST_SECONDS = 120
DISCUSSION_WAIT_ATTEMPTS = 5
DISCUSSION_WAIT_PAUSE = 1.6

# Server cap on one getReplies page.
MAX_REPLIES_PAGE = 100

# How far the thread was read, as ``messages.discussionMessage`` states it.
_THREAD_MARKS = ("max_id", "read_inbox_max_id", "read_outbox_max_id",
                 "unread_count")


# ===================================================================
# Public actions
# ===================================================================

def get_discussion(conn: AuthConnection, target: str, msg_id: int,
                   resolver: Optional[PeerResolver] = None,
                   wait_fresh: bool = True) -> Dict[str, Any]:
    """Describe the comment thread of one message.

    Args:
        conn: Authenticated MTProto connection.
        target: The channel (or supergroup) the message lives in.
        msg_id: Id of the post in ``target``.
        resolver: Shared PeerResolver.
        wait_fresh: Wait briefly for the discussion copy of a post published
            moments ago (see :func:`await_discussion`).

    Returns:
        ``{"success": True, "target", "post_id", "root", "thread",
        "discussion", "access"}`` — ``root`` is the thread root message as
        it lives in the discussion group, ``thread`` its counters and read
        marks, ``discussion`` the group descriptor and ``access`` the verdict
        on whether this account can comment (see :func:`comment_access`).
        A message without a thread answers ``COMMENTS_DISABLED``.
    """
    if not msg_id:
        return build_action_error("LOOKUP_REQUIRED", target=target)

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    if peer.peer_type != "channel":
        return build_action_error("TARGET_MUST_BE_CHANNEL", target=target,
                                  peer_type=peer.peer_type)

    disc = resolve_discussion(conn, peer, msg_id, resolver=resolver)
    if disc is None and wait_fresh:
        disc = await_discussion(conn, peer, msg_id, resolver=resolver)
    if disc is None:
        return build_action_error("COMMENTS_DISABLED", target=target,
                                  comment_on=msg_id)

    group = disc["group"]
    return {
        "success": True,
        "target": peer.to_dict(),
        "post_id": msg_id,
        "root": disc["root"],
        "thread": disc["thread"],
        "discussion": _discussion_descriptor(group),
        "access": comment_access(group),
    }


def get_replies(conn: AuthConnection, target: str, msg_id: int,
                limit: int = 50, offset_id: int = 0, offset_date: int = 0,
                add_offset: int = 0, min_id: int = 0, max_id: int = 0,
                resolver: Optional[PeerResolver] = None,
                enrich_replies: bool = True) -> Dict[str, Any]:
    """One page of the comment thread under ``msg_id``.

    The anchors follow ``messages.getHistory``: the page ends just before
    ``offset_id`` (``0`` = newest), a negative ``add_offset`` reads forward,
    ``min_id`` / ``max_id`` clamp the range.

    Every comment carries the usual message fields plus ``peer`` / ``from``
    descriptors. A comment answering another comment carries the ``reply_to``
    preview of that comment; one answering the post itself carries
    ``reply_to_msg_id == root_id`` and no preview — the post already heads
    the thread.

    Returns:
        ``{"success": True, "target", "post_id", "root_id", "discussion",
        "messages": [...], "count", "limit"}``. ``count`` is the total number
        of comments in the thread.
    """
    if not msg_id:
        return build_action_error("LOOKUP_REQUIRED", target=target)

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    if peer.peer_type != "channel":
        return build_action_error("TARGET_MUST_BE_CHANNEL", target=target,
                                  peer_type=peer.peer_type)

    limit = max(1, min(MAX_REPLIES_PAGE, int(limit or 50)))
    req = GetReplies(peer_bytes=peer.to_input_peer(), msg_id=msg_id,
                     limit=limit, offset_id=offset_id,
                     offset_date=offset_date, add_offset=add_offset,
                     max_id=max_id, min_id=min_id)
    try:
        raw = check_rpc_result(conn.send(req.serialize()),
                               "messages.getReplies")
    except ActionError as e:
        if any(code in e.message for code in _NO_THREAD_ERRORS):
            return build_action_error("COMMENTS_DISABLED", target=target,
                                      comment_on=msg_id)
        raise

    parsed = parse_messages_response(raw)
    messages: List[Dict[str, Any]] = parsed.get("messages", [])
    lookup = build_peer_lookup(raw)
    attach_peer_descriptors(messages, lookup)

    root_id = _thread_root_id(messages)
    group_peer = _group_peer_from_messages(messages, lookup)
    if group_peer is not None:
        resolver.put(group_peer)

    if enrich_replies and group_peer is not None:
        # Comments answering the post itself point at the root, which heads
        # the thread already — only comments answering other comments need a
        # preview, so the root is left out of the batch fetch and the stubs.
        nested = [m for m in messages
                  if m.get("reply_to_msg_id")
                  and m.get("reply_to_msg_id") != root_id]
        try:
            _attach_reply_previews(conn, group_peer, nested, lookup)
        except Exception as e:                         # noqa: BLE001
            log.warning("Comment reply enrichment failed for %s/%s: %s",
                        peer.id, msg_id, e)
        finally:
            _attach_reply_stubs(nested)

    result: Dict[str, Any] = {
        "success": True,
        "target": peer.to_dict(),
        "post_id": msg_id,
        "messages": messages,
        "count": parsed.get("count", len(messages)),
        "limit": limit,
    }
    if root_id:
        result["root_id"] = root_id
    if group_peer is not None:
        result["discussion"] = {"type": "channel", "id": group_peer.id}
    return result


def read_discussion(conn: AuthConnection, target: str, msg_id: int,
                    read_max_id: int,
                    resolver: Optional[PeerResolver] = None) -> Dict[str, Any]:
    """Mark the comments under ``msg_id`` read up to ``read_max_id``.

    ``read_max_id`` is a comment id in the discussion group. Advancing it is
    what clears the unread mark on the post's comment button — on this
    client and on every other device of the account.
    """
    if not msg_id or not read_max_id:
        return build_action_error("MISSING_PARAMETER", target=target,
                                  missing=[name for name, value in (
                                      ("msg_id", msg_id),
                                      ("read_max_id", read_max_id),
                                  ) if not value])

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    req = (TL.int32(_MESSAGES_READ_DISCUSSION)
           + peer.to_input_peer()
           + TL.int32(int(msg_id))
           + TL.int32(int(read_max_id)))
    check_rpc_result(conn.send(req), "messages.readDiscussion")
    return {
        "success": True,
        "target": peer.to_dict(),
        "post_id": int(msg_id),
        "read_max_id": int(read_max_id),
    }


# ===================================================================
# Shared resolution (used by ``send_comment`` too)
# ===================================================================

def resolve_discussion(conn: AuthConnection, peer: ResolvedPeer, msg_id: int,
                       resolver: Optional[PeerResolver] = None
                       ) -> Optional[Dict[str, Any]]:
    """The discussion thread of one message, or ``None`` when it has none.

    Returns::

        {
            "peer":   ResolvedPeer,   # the discussion group, with access_hash
            "group":  {...},          # its Channel object, rights included
            "root":   {...},          # the thread root message
            "root_id": int,
            "thread": {"root_id", "max_id"?, "read_inbox_max_id"?,
                       "read_outbox_max_id"?, "unread_count"?},
        }

    The discussion group is cached in ``resolver`` so a follow-up action on
    it by id (join, send) needs no lookup of its own.
    """
    req = GetDiscussionMessage(peer_bytes=peer.to_input_peer(), msg_id=msg_id)
    try:
        raw = check_rpc_result(conn.send(req.serialize()),
                               "messages.getDiscussionMessage")
    except ActionError as e:
        if any(code in e.message for code in _NO_THREAD_ERRORS):
            log.debug("No discussion for %s/%s: %s", peer.id, msg_id, e)
            return None
        raise

    answer = read_object(raw)
    if answer is None or answer.name != "messages.discussionMessage":
        log.debug("Unexpected getDiscussionMessage answer for %s/%s",
                  peer.id, msg_id)
        return None

    parsed = parse_messages_response(raw)
    messages = parsed.get("messages", [])
    if not messages:
        return None

    lookup = build_peer_lookup(raw)
    attach_peer_descriptors(messages, lookup)
    root = _pick_thread_root(messages, peer, msg_id)
    group_id = root.get("peer_id")
    group = read_entities(raw).channels.get(group_id)
    if not group or not group.get("access_hash"):
        log.warning("Discussion group %s missing from the answer for %s/%s",
                    group_id, peer.id, msg_id)
        return None

    group_peer = ResolvedPeer(peer_type="channel", id=group_id,
                              access_hash=group["access_hash"],
                              name=group.get("title") or "",
                              username=group.get("username") or "")
    if resolver is not None:
        resolver.put(group_peer)

    root_id = _root_message_id(root)
    if not answer.complete:
        answer.recover()
    thread: Dict[str, Any] = {"root_id": root_id}
    thread.update((mark, answer.get(mark)) for mark in _THREAD_MARKS
                  if mark in answer)
    return {
        "peer": group_peer,
        "group": group,
        "root": root,
        "root_id": root_id,
        "thread": thread,
    }


def await_discussion(conn: AuthConnection, peer: ResolvedPeer, msg_id: int,
                     resolver: Optional[PeerResolver] = None
                     ) -> Optional[Dict[str, Any]]:
    """Wait briefly for the discussion copy of a post published moments ago.

    Reached only after the copy was not found. For a recent post that absence
    is usually timing, not a setting — Telegram creates the copy a beat after
    the post — so the lookup is repeated a few times. For an old post, or one
    whose age cannot be read, the answer stands and nothing is waited for: a
    channel with comments really off must not make every attempt slower.
    """
    posted_at = _post_date(conn, peer, resolver, msg_id)
    if not posted_at or time.time() - posted_at > FRESH_POST_SECONDS:
        return None
    for _ in range(DISCUSSION_WAIT_ATTEMPTS):
        time.sleep(DISCUSSION_WAIT_PAUSE)
        disc = resolve_discussion(conn, peer, msg_id, resolver=resolver)
        if disc:
            return disc
    return None


def comment_access(group: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Decide whether the account can post a comment in ``group``.

    ``group`` is the discussion group's parsed Channel object (rights
    included). The verdict::

        {
            "can_comment": bool,
            "reason":      None | "COMMENTS_DISABLED" | "COMMENTS_RESTRICTED"
                           | "WRITE_FORBIDDEN" | "JOIN_DISCUSSION_REQUIRED",
            "is_member":   bool,
            "until_date":  int,    # COMMENTS_RESTRICTED with an end date
            "join_request": bool,  # JOIN_DISCUSSION_REQUIRED needing approval
            "slowmode":    bool,   # slow mode applies to this account
        }

    Order mirrors the server's own checks: admins are exempt from every
    restriction, a personal ban outranks the group-wide defaults, and the
    membership requirement applies only once posting is otherwise allowed.
    """
    if not group:
        return {"can_comment": False, "reason": "COMMENTS_DISABLED",
                "is_member": False}

    is_member = not group.get("left", False)
    access: Dict[str, Any] = {"can_comment": True, "reason": None,
                              "is_member": is_member}
    if group.get("creator") or group.get("admin_rights"):
        return access

    own = group.get("banned_rights")
    if _forbids_sending(own):
        access.update(can_comment=False, reason="COMMENTS_RESTRICTED")
        until = int((own or {}).get("until_date") or 0)
        if 0 < until < 0x7FFFFFFF:
            access["until_date"] = until
        return access

    if _forbids_sending(group.get("default_banned_rights")):
        access.update(can_comment=False, reason="WRITE_FORBIDDEN")
        return access

    if not is_member and group.get("join_to_send"):
        access.update(can_comment=False, reason="JOIN_DISCUSSION_REQUIRED",
                      join_request=bool(group.get("join_request")))
        return access

    if group.get("slowmode_enabled"):
        access["slowmode"] = True
    return access


# ===================================================================
# Internals
# ===================================================================

def _forbids_sending(rights: Optional[Dict[str, Any]]) -> bool:
    """Whether a ChatBannedRights block, while in force, stops a text post."""
    if not rights or not _is_restriction_active(rights):
        return False
    restricted = rights.get("restricted") or {}
    return bool(restricted.get("view_messages")
                or restricted.get("send_messages")
                or restricted.get("send_plain"))


def _discussion_descriptor(group: Dict[str, Any]) -> Dict[str, Any]:
    """The discussion group as the client sees it — no access hash."""
    descriptor: Dict[str, Any] = {
        "type": "channel",
        "id": group.get("id"),
        "name": group.get("title") or "",
        "username": group.get("username"),
        "megagroup": bool(group.get("megagroup")),
        "is_member": not group.get("left", False),
        "join_to_send": bool(group.get("join_to_send")),
        "join_request": bool(group.get("join_request")),
        "slowmode_enabled": bool(group.get("slowmode_enabled")),
    }
    if group.get("participants_count") is not None:
        descriptor["participants_count"] = group["participants_count"]
    return descriptor


def _pick_thread_root(messages: List[Dict[str, Any]], peer: ResolvedPeer,
                      msg_id: int) -> Dict[str, Any]:
    """The thread root among the messages getDiscussionMessage returned.

    A single post yields one message. An album yields one merged entry, but
    when the server splits it the copy that names the post as its origin
    (``fwd_from.saved_from_*``) is the root; failing that, the oldest copy —
    the thread starts where the album starts.
    """
    if len(messages) == 1:
        return messages[0]
    for message in messages:
        forwarded = message.get("forwarded") or {}
        if (forwarded.get("saved_from_msg_id") == msg_id
                and forwarded.get("saved_from_peer_id") in (None, peer.id)):
            return message
    return min(messages, key=lambda m: m.get("id") or 0)


def _root_message_id(root: Dict[str, Any]) -> int:
    """Id comments reply to. An album merged into one entry keeps every
    member in ``album_msg_ids``; the thread hangs off the first of them."""
    members = [mid for mid in (root.get("album_msg_ids") or []) if mid]
    if members:
        return min(members)
    return int(root.get("id") or 0)


def _thread_root_id(messages: List[Dict[str, Any]]) -> int:
    """The thread root a page of comments hangs off.

    A comment answering the post points at the root directly
    (``reply_to_msg_id``); one answering another comment names the root as
    ``reply_to_top_id``. The most common answer across the page wins, so a
    single odd entry cannot skew it.
    """
    votes: Counter = Counter()
    for message in messages:
        root = message.get("reply_to_top_id") or message.get("reply_to_msg_id")
        if root:
            votes[root] += 1
    return votes.most_common(1)[0][0] if votes else 0


def _group_peer_from_messages(messages: List[Dict[str, Any]],
                              lookup: Dict[int, Dict[str, Any]]
                              ) -> Optional[ResolvedPeer]:
    """The discussion group as a resolvable peer, read off a page of
    comments and the chats vector that came with it."""
    for message in messages:
        descriptor = lookup.get(message.get("peer_id"))
        if descriptor and descriptor.get("type") == "channel" \
                and descriptor.get("access_hash"):
            return ResolvedPeer(peer_type="channel", id=descriptor["id"],
                                access_hash=descriptor["access_hash"],
                                name=descriptor.get("name") or "",
                                username=descriptor.get("username") or "")
    return None


def _post_date(conn: AuthConnection, peer: ResolvedPeer,
               resolver: Optional[PeerResolver], msg_id: int) -> int:
    """Server timestamp of one channel post, or 0 when it cannot be read."""
    try:
        # The message just below ``msg_id + 1``, i.e. ``msg_id`` itself: the
        # same form the post resolver uses. min_id/max_id with limit=1 was
        # measured to return nothing for an existing post.
        result = get_messages(conn, str(peer.id), limit=1,
                              offset_id=msg_id + 1, resolver=resolver,
                              enrich_replies=False, include_read_marks=False)
    except Exception as e:                             # noqa: BLE001
        log.debug("post date lookup failed for %s/%s: %s", peer.id, msg_id, e)
        return 0
    for message in result.get("messages", []):
        if message.get("id") == msg_id:
            return int(message.get("date") or 0)
    return 0
