"""
Send a comment (reply) to a channel post or message.

Supports hybrid post lookup: msg_id, date, search_text, keywords.

Usage::

    from actions.send_comment import send_comment

    # By msg_id
    send_comment(conn, "@channel", "Great post!", msg_id=42)

    # By date
    send_comment(conn, "@channel", "Nice!", date=1777824902)

    # By keywords
    send_comment(conn, "@channel", "Agreed!", keywords=["recipe"])

    # Answer another comment in the post's thread
    send_comment(conn, "@channel", "Exactly", msg_id=42, reply_to_msg_id=1051)
"""

from __future__ import annotations

import logging
import re
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendMessage,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import sent_message
from multogram_messenger.telegram.tgnet.tl.types import InputReplyToMessage

from multogram_messenger.telegram.actions.action_errors import (
    build_action_error,
)
from multogram_messenger.telegram.actions.discussion import (
    await_discussion, comment_access, resolve_discussion,
)
from multogram_messenger.telegram.actions.entity_info import (
    get_channel_full_info,
)
from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.html_parser import (
    contains_html, parse_html_to_entities,
)
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.actions.reply_message import (
    _resolve_reply_msg_id,
)

log = logging.getLogger(__name__)


# RPC refusals of a comment, mapped onto the semantic codes a caller can act
# on. They are answered as a structured failure rather than raised: a raised
# CHAT_WRITE_FORBIDDEN would make the dispatcher join the *channel* and retry,
# which never lifts a restriction that lives in the discussion group.
_REFUSALS = (
    ("CHAT_GUEST_SEND_FORBIDDEN", "JOIN_DISCUSSION_REQUIRED"),
    ("USER_BANNED_IN_CHANNEL", "COMMENTS_RESTRICTED"),
    ("CHAT_RESTRICTED", "COMMENTS_RESTRICTED"),
    ("CHAT_WRITE_FORBIDDEN", "WRITE_FORBIDDEN"),
    ("CHAT_SEND_PLAIN_FORBIDDEN", "WRITE_FORBIDDEN"),
    ("SLOWMODE_WAIT", "SLOWMODE_ACTIVE"),
)

_WAIT_SECONDS = re.compile(r"_(\d+)$")


def send_comment(conn: AuthConnection, target: str, text: str = "",
                 resolver: PeerResolver = None,
                 msg_id: int = 0,
                 date: int = 0,
                 search_text: str = "",
                 keywords: List[str] = None,
                 content: Dict[str, Any] = None,
                 mode: str = "text",
                 html: bool = False,
                 session_path: str = None,
                 reply_to_msg_id: int = 0) -> Dict[str, Any]:
    """Send a comment (reply) to a message in a chat or channel.

    Uses hybrid lookup to find the post/message to comment on.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier (channel/group/user).
        text: Comment text or caption.
        resolver: Shared PeerResolver.
        msg_id: Message ID to comment on.
        date: Server timestamp of the target message.
        search_text: Text content to match.
        keywords: Keywords that must all be present.
        content: Media content dict (for advanced mode).
        mode: "text" or "advanced".
        html: Whether text contains HTML formatting.
        session_path: Session file path for parallel upload.
        reply_to_msg_id: Id of a comment in the post's thread to answer,
            instead of answering the post itself. Ids are those of the
            discussion group, as ``get_replies`` reports them.
    """
    from multogram_messenger.telegram.actions.media_upload import (
        has_media_content, build_media_from_content, send_media_message,
        resolve_message_content,
    )

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)

    # Resolve the post/message to comment on
    post_msg_id = msg_id or peer.msg_id

    if not post_msg_id and (date or search_text or keywords):
        post_msg_id = _resolve_reply_msg_id(
            conn, peer, resolver, msg_id=0, date=date,
            search_text=search_text, keywords=keywords,
        )

    if not post_msg_id:
        return {
            "success": False,
            "error": "Target message not found",
            "error_code": "MESSAGE_NOT_FOUND",
            "lookup": {
                "msg_id": msg_id,
                "date": date,
                "search_text": search_text,
                "keywords": keywords,
            },
        }

    # For channels: resolve the discussion group where comments go.
    # Channel posts have comments in a linked discussion group, not in
    # the channel itself; the thread root is the post's copy there.
    comment_peer_bytes = peer.to_input_peer()
    root_id = post_msg_id
    discussion = None

    if peer.peer_type == "channel":
        disc = resolve_discussion(conn, peer, post_msg_id, resolver=resolver)
        if not disc and _is_broadcast(conn, peer):
            # A broadcast post with no linked discussion group has nowhere
            # for a comment to go. Falling through would send the comment
            # INTO the channel itself: on a channel the account cannot write
            # to the server refuses with an error that names nothing about
            # comments, and on one it administers the comment is PUBLISHED
            # to the channel's audience as an ordinary post. Refusing by name
            # is the only outcome that is correct in both cases.
            #
            # ``peer_type`` does not distinguish broadcasts from supergroups,
            # so the check is explicit: in a supergroup there is no discussion
            # group by design and replying in place is the right behaviour,
            # which is why the fall-through is kept for everything that is not
            # positively a broadcast.
            #
            # A post published moments ago is the one case where "nothing
            # there" is not yet the answer: Telegram creates its copy in the
            # discussion group a beat after the post itself.
            disc = await_discussion(conn, peer, post_msg_id, resolver=resolver)
            if not disc:
                return build_action_error(
                    "COMMENTS_DISABLED",
                    target=target,
                    comment_on=post_msg_id,
                )
        if disc:
            # Refuse up front what the server would refuse anyway — the
            # verdict names the reason (join first, banned, read-only
            # group) instead of a bare RPC code after a wasted round-trip.
            access = comment_access(disc["group"])
            if not access["can_comment"]:
                details = {k: access[k] for k in ("until_date", "join_request")
                           if k in access}
                return build_action_error(
                    access["reason"], target=target, comment_on=post_msg_id,
                    discussion=_discussion_ref(disc), **details,
                )
            comment_peer_bytes = disc["peer"].to_input_peer()
            root_id = disc["root_id"]
            discussion = disc
            log.info("Resolved discussion group: id=%d, root=%d",
                     disc["peer"].id, root_id)

    reply_to_id = int(reply_to_msg_id or 0) or root_id
    log.info("Sending comment to reply_to=%d (root=%d)", reply_to_id, root_id)

    # Parse content. Media auto-detection runs regardless of
    # ``mode`` so a frontend passing ``content: { photos: [...] }``
    # works even when ``mode`` is left at its default ``"text"``
    # value — same shape as :func:`send_message`.
    message_text, media_content = resolve_message_content(content, text)

    use_media = (media_content is not None and has_media_content(media_content))

    # Parse HTML entities
    entities_bytes = None
    if html and contains_html(message_text):
        message_text, entities_bytes = parse_html_to_entities(message_text)

    try:
        if use_media:
            media_bytes = build_media_from_content(conn, media_content,
                                                   session_path)
            if media_bytes is None:
                raise ValueError("Failed to build media from content")

            result = send_media_message(
                conn=conn,
                peer_bytes=comment_peer_bytes,
                text=message_text,
                media_bytes=media_bytes,
                reply_to_msg_id=reply_to_id,
                entities_bytes=entities_bytes,
            )
            raw = result.get("raw", b"") if isinstance(result, dict) else b""
        else:
            if not message_text:
                raise ValueError("Comment text cannot be empty")

            # The thread root rides along whenever the comment answers
            # another comment, so the server files it under the post even
            # if that comment is later deleted.
            reply_to_obj = InputReplyToMessage(
                reply_to_msg_id=reply_to_id,
                top_msg_id=root_id if reply_to_id != root_id else None,
            )
            req = SendMessage(
                message=message_text,
                peer_bytes=comment_peer_bytes,
                reply_to_bytes=reply_to_obj.serialize(conn.layer),
                entities_bytes=entities_bytes,
            )
            raw = check_rpc_result(conn.send(req),
                                   "messages.sendMessage")
    except ActionError as e:
        refusal = _refusal_for(e)
        if refusal is None:
            raise
        code, details = refusal
        return build_action_error(code, target=target,
                                  comment_on=post_msg_id,
                                  rpc_error=e.message,
                                  discussion=_discussion_ref(discussion),
                                  **details)

    sent_msg_id, sent_date = sent_message(raw)

    response: Dict[str, Any] = {
        "success": True,
        "msg_id": sent_msg_id,
        "date": sent_date,
        "comment_on": post_msg_id,
        "target": peer.to_dict(),
    }
    if discussion is not None:
        response["discussion"] = _discussion_ref(discussion)
        response["root_id"] = root_id
        response["reply_to_msg_id"] = reply_to_id
    return response


def _discussion_ref(disc: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The discussion group as the caller sees it: enough to match the
    comment's live updates and to join the group, no access hash."""
    if not disc:
        return None
    return {"type": "channel", "id": disc["peer"].id,
            "name": disc["peer"].name or None}


def _refusal_for(error: ActionError) -> Optional[tuple]:
    """Map a refused comment onto ``(semantic_code, details)``, or ``None``
    when the RPC failure is not a refusal a caller can act on."""
    for rpc_code, code in _REFUSALS:
        if rpc_code in error.message:
            details: Dict[str, Any] = {}
            wait = _WAIT_SECONDS.search(error.message)
            if code == "SLOWMODE_ACTIVE" and wait:
                details["retry_after"] = int(wait.group(1))
            return code, details
    return None


def _is_broadcast(conn: AuthConnection, peer) -> bool:
    """Whether ``peer`` is a broadcast channel rather than a supergroup.

    ``ResolvedPeer.peer_type`` reports ``"channel"`` for both, so the
    distinction has to be fetched. It only matters on the path where the
    discussion lookup came back empty, so the extra round-trip is paid
    exactly once per comment that is about to be refused, never on the
    normal path. An indeterminate answer reads as "not a broadcast" and
    leaves the existing behaviour alone.
    """
    try:
        info = get_channel_full_info(conn, peer=peer, channel_id=peer.id)
    except Exception as e:                       # pragma: no cover - defensive
        log.debug("channel type lookup failed for %d: %s", peer.id, e)
        return False
    if not info:
        log.warning("Could not determine whether %d is a broadcast; "
                    "commenting proceeds as before", peer.id)
        return False
    return bool(info.get("broadcast")) and not bool(info.get("megagroup"))
