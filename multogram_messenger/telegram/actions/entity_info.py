"""
Entity-info enrichment for ``channels.getFullChannel`` /
``messages.getFullChat`` / ``messages.checkChatInvite`` responses.

Two complementary surfaces:

* :func:`get_channel_full_info` — a rich descriptor of a channel, a
  supergroup or a basic group (about, counts, slowmode, ttl, stickerset,
  available reactions, admin/banned rights, ...). Falls back to
  ``getFullChat`` when there is no ``access_hash``.

* :func:`get_invite_info` — peek at an invite link without joining,
  using ``messages.checkChatInvite``.

The answers are read by the published schema (:mod:`tgnet.tl.layouts`), each
field by its name; the chats in them are described by
:mod:`tgnet.tl.entity_parser`.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import (
    describe_available_reactions, describe_basic_chat, describe_channel,
    read_entities,
)
from multogram_messenger.telegram.tgnet.tl.layouts import (
    TLObject, name_of, read_object,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL

log = logging.getLogger(__name__)


# ===================================================================
# What the account may do in a chat
# ===================================================================

def _is_restriction_active(rights: Optional[Dict[str, Any]],
                           now_unix: Optional[int] = None) -> bool:
    """Decide whether a parsed ChatBannedRights block is still in
    force right now.

    Telegram convention:

    * ``until_date == 0`` — permanent, always active.
    * ``until_date == 0x7FFFFFFF`` — also effectively "forever"
      (the server uses INT32_MAX for the chat-wide default).
    * any other positive ``until_date`` — active until that wall-
      clock unix timestamp. Server-side rows are NOT purged the
      instant they lapse, so we have to filter on our side or the
      effective-permissions calc keeps reporting expired mutes.
    """
    import time as _time
    if not rights:
        return False
    ud = rights.get("until_date") or 0
    if ud <= 0:
        return True
    if ud >= 0x7FFFFFFF:
        return True
    if now_unix is None:
        now_unix = int(_time.time())
    return now_unix < ud


def _compute_effective_permissions(
    banned_rights: Optional[Dict[str, Any]],
    default_banned_rights: Optional[Dict[str, Any]],
    admin_rights: Optional[Dict[str, bool]],
    creator: bool = False,
    broadcast: bool = False,
    available_reactions: Optional[Dict[str, Any]] = None,
) -> Dict[str, bool]:
    """Derive the *actual* per-action capability the current account
    has in this chat, combining personal + chat-wide restrictions
    with admin / creator bypass.

    Why this is needed: Telegram's modern schema splits the legacy
    ``send_messages`` right into a fine-grained set —
    ``send_messages`` still means "blanket ban on every kind of
    message" but the *individual* "I can't post a plain text
    message" toggle now lives on ``send_plain``. When an
    admin restricts only ``send_plain`` (the common UI choice in
    modern Telegram clients), the raw ``allowed.send_messages``
    boolean stays ``true`` even though the user can't type a
    text-only message — the very mismatch the user reported.

    The output is a flat dict of ``can_<action>: bool`` keys, which
    matches how the official clients gate their input bar / picker
    chips. Anything not in the dict defaults to ``true`` per
    Telegram's permissive-by-default model.

    Admin / creator semantics: a chat creator bypasses every
    banned-right; an account with *any* admin rights also bypasses
    them (Telegram's server enforces banned_rights only on regular
    members). Fine-grained admin-rights gating (e.g. an admin
    without ``post_messages`` in a broadcast channel) is intentionally
    out of scope here — the UI can derive that from ``admin_rights``
    directly.

    **Broadcast channels (``broadcast=True``)** have a hard rule
    that ``ChatBannedRights`` does NOT encode: only admins / the
    creator can post anything at all. The server simply rejects
    ``sendMessage`` from a regular member, no matter how permissive
    the banned_rights look. The previous implementation only
    consulted the bit flags and reported ``can_send_messages=true``
    for every broadcast subscriber, which led to the field-report
    bug where the input bar was offered in the UI for a read-only
    channel. We now force every send-* action to ``False`` when
    the caller is a non-admin in a broadcast — only reactions stay
    governed by the bits (broadcast channels do let regular
    subscribers react, unless that's explicitly restricted).
    """
    # A reaction passes two gates: ``available_reactions`` says which ones
    # the chat allows at all, ``send_reactions`` of either rights block
    # whether a member may leave one.
    reactions_chat_enabled = (
        not isinstance(available_reactions, dict)
        or available_reactions.get("type") != "none"
    )

    if creator or admin_rights:
        return {
            "can_send_messages":    True,
            "can_send_media":       True,
            "can_send_photos":      True,
            "can_send_videos":      True,
            "can_send_audios":      True,
            "can_send_voices":      True,
            "can_send_roundvideos": True,
            "can_send_documents":   True,
            "can_send_stickers":    True,
            "can_send_gifs":        True,
            "can_send_games":       True,
            "can_send_inline":      True,
            "can_send_polls":       True,
            "can_send_reactions":   True,
            "can_embed_links":      True,
            "can_change_info":      True,
            "can_invite_users":     True,
            "can_pin_messages":     True,
            "can_manage_topics":    True,
        }

    personal_active = _is_restriction_active(banned_rights)
    default_active  = _is_restriction_active(default_banned_rights)

    def _r(field: str) -> bool:
        """``True`` when ``field`` is currently restricted by EITHER
        the personal or the chat-wide rights block."""
        if (personal_active and banned_rights
                and (banned_rights.get("restricted") or {}).get(field)):
            return True
        if (default_active and default_banned_rights
                and (default_banned_rights.get("restricted")
                     or {}).get(field)):
            return True
        return False

    can_react = reactions_chat_enabled and not _r("send_reactions")

    # Broadcast channels (non-megagroup): only admins post. Force
    # every send-* / admin-only action to False, but keep reactions
    # so a subscriber who can still tap an emoji sees
    # ``can_send_reactions=true``.
    if broadcast:
        return {
            "can_send_messages":    False,
            "can_send_media":       False,
            "can_send_photos":      False,
            "can_send_videos":      False,
            "can_send_audios":      False,
            "can_send_voices":      False,
            "can_send_roundvideos": False,
            "can_send_documents":   False,
            "can_send_stickers":    False,
            "can_send_gifs":        False,
            "can_send_games":       False,
            "can_send_inline":      False,
            "can_send_polls":       False,
            "can_embed_links":      False,
            "can_change_info":      False,
            "can_invite_users":     False,
            "can_pin_messages":     False,
            "can_manage_topics":    False,
            "can_send_reactions":   can_react,
        }

    # ``send_messages`` (legacy) and ``send_plain`` (newer) both
    # restrict text-only messages in modern Telegram.
    # An admin who only sets ``send_plain`` still wants the input
    # bar disabled — fold them into one effective boolean.
    text_blocked = _r("send_messages") or _r("send_plain")
    # ``send_media`` is the blanket "no media at all" toggle.
    # If it's set, every per-kind media bit is implicitly forced
    # restricted regardless of the per-kind bit.
    media_all_blocked = _r("send_messages") or _r("send_media")

    def _media(per_kind_field: str) -> bool:
        return media_all_blocked or _r(per_kind_field)

    return {
        "can_send_messages":    not text_blocked,
        "can_send_media":       not media_all_blocked,
        "can_send_photos":      not _media("send_photos"),
        "can_send_videos":      not _media("send_videos"),
        "can_send_audios":      not _media("send_audios"),
        "can_send_voices":      not _media("send_voices"),
        "can_send_roundvideos": not _media("send_roundvideos"),
        "can_send_documents":   not _media("send_documents"),
        "can_send_stickers":    not _media("send_stickers"),
        "can_send_gifs":        not _media("send_gifs"),
        "can_send_games":       not _r("send_games"),
        "can_send_inline":      not _r("send_inline"),
        "can_send_polls":       not _r("send_polls"),
        "can_send_reactions":   can_react,
        "can_embed_links":      not _r("embed_links"),
        "can_change_info":      not _r("change_info"),
        "can_invite_users":     not _r("invite_users"),
        "can_pin_messages":     not _r("pin_messages"),
        "can_manage_topics":    not _r("manage_topics"),
    }


# ===================================================================
# Public entry points
# ===================================================================

def get_channel_full_info(conn: AuthConnection, peer=None,
                          channel_id: int = 0) -> Dict[str, Any]:
    """Fetch a rich descriptor for a channel or supergroup.

    Args:
        conn: Authenticated MTProto connection.
        peer: Resolved peer with ``access_hash`` (preferred path).
        channel_id: Channel/group id used for the ``getFullChat`` fallback
                    when ``access_hash`` is unavailable.

    Returns a dict with whatever could be parsed from the response.
    Empty dict on failure — callers should treat absent keys as
    "not exposed by Telegram for this entity".
    """
    cid = channel_id or (peer.id if peer else 0)
    has_access_hash = peer is not None and peer.access_hash

    if has_access_hash:
        info = _get_full_channel(conn, peer)
        if info:
            return info
        log.debug("getFullChannel failed for %d, trying getFullChat", cid)

    if cid:
        return _get_full_chat(conn, cid)

    return {}


def get_entity_info(conn: AuthConnection, peer) -> Dict[str, Any]:
    """Return a unified info dict for any resolved peer.

    Dispatches based on ``peer.peer_type``:

      * ``user``    → ``users.getFullUser`` + parsed User fields.
      * ``channel`` → ``channels.getFullChannel`` enriched with rights /
        reactions / slowmode / ttl / stickerset / notify settings.
      * ``chat``    → ``messages.getFullChat`` (basic group fallback).

    Always returns a dict with at least ``{"success": bool, "type": ...,
    "id": ...}``. Missing keys mean Telegram did not expose them for
    this entity rather than that the call failed.
    """
    from multogram_messenger.telegram.actions.user_info import (
        _build_user_info_dict,
    )

    if peer is None:
        return {"success": False, "error": "Unresolved peer"}

    if peer.peer_type == "user":
        info = _build_user_info_dict(conn, peer)
        info.setdefault("success", True)
        info.setdefault("type", "user")
        info.setdefault("id", peer.id)
        return info

    if peer.peer_type in ("channel", "chat"):
        full = get_channel_full_info(conn, peer=peer, channel_id=peer.id)
        info: Dict[str, Any] = {"success": True, "type": peer.peer_type,
                                "id": peer.id}
        info.update(full)
        # Enrich every ``custom_emoji`` entry in ``available_reactions``
        # with the full ``Document`` descriptor (mime / thumbs /
        # video_thumbs / attributes / alt-glyph / free / text_color
        # flags) so the frontend can render the emoji immediately
        # without a separate ``messages.getCustomEmojiDocuments``
        # round-trip per emoji. One batched call covers the whole
        # ChatReactions ``some`` list.
        _enrich_custom_emoji_reactions(conn, info)
        # Per-action permissions. Combines personal + chat-wide
        # ChatBannedRights with admin / creator bypass and folds
        # the legacy ``send_messages`` bit into the modern
        # ``send_plain`` so the frontend's input-bar gate has a
        # single truthy boolean to consult (the user-reported bug
        # was ``allowed.send_messages == true`` while ``send_plain``
        # was actually restricted personally — both gate "type a
        # text message", clients must AND them).
        info["permissions"] = _compute_effective_permissions(
            banned_rights=info.get("banned_rights"),
            default_banned_rights=info.get("default_banned_rights"),
            admin_rights=info.get("admin_rights"),
            creator=bool(info.get("creator")),
            # Broadcast channels have a server-enforced rule that
            # only admins can post — not encoded in ChatBannedRights.
            # ``megagroup`` peers fall through to the regular path
            # since they DO allow members to chat by default.
            broadcast=bool(info.get("broadcast")
                           and not info.get("megagroup")),
            available_reactions=info.get("available_reactions"),
        )
        return info

    return {"success": False, "error": f"Unknown peer type: {peer.peer_type}"}


def _enrich_custom_emoji_reactions(conn: AuthConnection,
                                   info: Dict[str, Any]) -> None:
    """Resolve every ``custom_emoji`` document id in
    ``info.available_reactions`` to its full ``Document`` descriptor.

    The wire format only ships the int64 ``document_id`` on the
    reaction entry, which is enough to call ``upload.getFile`` but
    forces the frontend to maintain a per-emoji metadata cache to
    pick the right renderer (TGS / WebM / WebP) and stash the
    alt-glyph fallback. We batch every id into one
    ``messages.getCustomEmojiDocuments`` call here and merge the
    descriptor onto each reaction entry — same shape
    a message's document has, plus the
    ``alt`` / ``free`` / ``text_color`` fields lifted from the
    ``documentAttributeCustomEmoji`` attribute.

    Modifies ``info`` in place. Silent no-op when there are no
    custom emoji entries; degrades to leaving the bare
    ``document_id`` field when the RPC fails.
    """
    available = info.get("available_reactions")
    if not isinstance(available, dict):
        return
    if available.get("type") != "some":
        return
    reactions = available.get("reactions")
    if not isinstance(reactions, list) or not reactions:
        return

    doc_ids: List[int] = []
    for entry in reactions:
        if not isinstance(entry, dict): continue
        if entry.get("type") != "custom_emoji": continue
        did = entry.get("document_id")
        if did is None: continue
        try:
            did_int = int(did)
        except (TypeError, ValueError):
            continue
        if did_int:
            doc_ids.append(did_int)
    if not doc_ids:
        return

    try:
        from multogram_messenger.telegram.actions.custom_emoji import (
            fetch_custom_emoji_documents,
        )
        docs = fetch_custom_emoji_documents(conn, doc_ids)
    except Exception as exc:
        log.debug("custom_emoji enrichment failed: %s", exc)
        return
    if not docs:
        return

    for entry in reactions:
        if not isinstance(entry, dict): continue
        if entry.get("type") != "custom_emoji": continue
        did = entry.get("document_id")
        try:
            did_int = int(did) if did is not None else 0
        except (TypeError, ValueError):
            continue
        if did_int and did_int in docs:
            # Emit ``document_id`` as a STRING to preserve int64
            # precision through the JS round-trip (the original
            # field-report showed ``5300000000000000000`` —
            # rounded by JS Number) and attach the full
            # descriptor under ``document``.
            entry["document_id"] = str(did_int)
            entry["document"] = docs[did_int]


def get_invite_info(conn: AuthConnection, invite_hash: str) -> Dict[str, Any]:
    """Inspect an invite link without joining via ``messages.checkChatInvite``."""
    req = (TL.int32(schema.MESSAGES_CHECK_CHAT_INVITE)
           + TL.string(invite_hash))
    result = conn.send(req)

    if "error_code" in result:
        msg = result.get("error_message", "")
        if "INVITE_HASH_EXPIRED" in msg:
            return {"success": False, "error": "Invite link has expired",
                    "error_code": "INVITE_HASH_EXPIRED"}
        if "INVITE_HASH_INVALID" in msg:
            return {"success": False, "error": "Invalid invite link",
                    "error_code": "INVITE_HASH_INVALID"}
        return {"success": False, "error": msg,
                "error_code": str(result.get("error_code"))}

    raw = result.get("raw", b"")
    if not raw or len(raw) < 8:
        return {"success": False, "error": "Empty response"}

    invite = read_object(raw)
    if invite is not None and invite.name == "chatInvite":
        return _describe_invite(invite)
    # chatInviteAlready, chatInvitePeek: the chat itself.
    chat = invite.get("chat") if invite is not None else None
    channel, group = describe_channel(chat), describe_basic_chat(chat)
    if channel is None and group is None:
        cid = int.from_bytes(raw[:4], "little")
        return {"success": True, "type": "unknown",
                "constructor": name_of(cid) or f"0x{cid:08X}"}
    return _describe_joined(conn, "channel" if channel else "chat",
                            channel or group,
                            member=invite.name == "chatInviteAlready")


# ===================================================================
# channels.getFullChannel, messages.getFullChat
# ===================================================================

def _get_full_channel(conn: AuthConnection, peer) -> Dict[str, Any]:
    """Ask ``channels.getFullChannel``; empty when it cannot be had."""
    return _ask_full_chat(
        conn, TL.int32(schema.CHANNELS_GET_FULL_CHANNEL)
        + peer.to_input_channel(), peer.id)


def _get_full_chat(conn: AuthConnection, chat_id: int) -> Dict[str, Any]:
    """Ask ``messages.getFullChat``: a basic group needs no access hash."""
    return _ask_full_chat(
        conn, TL.int32(schema.MESSAGES_GET_FULL_CHAT) + TL.int64(chat_id),
        chat_id)


def _ask_full_chat(conn: AuthConnection, request: bytes,
                   chat_id: int) -> Dict[str, Any]:
    try:
        result = conn.send(request)
        if "error_code" in result:
            return {}
        return _describe_full_chat(result.get("raw", b""), chat_id)
    except Exception as e:
        log.debug("full info of chat %d failed: %s", chat_id, e)
        return {}


# What the full info adds to the chat itself: its numbers, given when
# Telegram states them, ...
_FULL_NUMBERS = (
    "participants_count", "admins_count", "kicked_count", "banned_count",
    "online_count", "read_inbox_max_id", "read_outbox_max_id",
    "unread_count", "slowmode_seconds", "slowmode_next_send_date",
    "ttl_period",
)
# ... and what a channel's says the account may do and see there.
_FULL_CHANNEL_FLAGS = (
    "can_view_participants", "can_set_username", "can_set_stickers",
    "hidden_prehistory", "can_set_location", "can_view_stats", "blocked",
    "antispam", "participants_hidden", "translations_disabled",
    "stories_pinned_available", "view_forum_as_messages",
    "restricted_sponsored", "can_view_revenue", "paid_media_allowed",
    "can_view_stars_revenue", "paid_reactions_available",
)
# What the chat itself says. Membership travels with the rest: without it a
# client cannot tell "everyone can post here" from "the account left".
_CHANNEL_FIELDS = (
    "admin_rights", "banned_rights", "default_banned_rights",
    "restriction_reason", "title", "username", "usernames", "megagroup",
    "broadcast", "verified", "scam", "fake", "gigagroup", "forum",
    "noforwards", "join_to_send", "join_request", "creator", "left",
    "kicked", "restricted", "slowmode_enabled", "signatures",
    "participants_count", "has_photo",
)
_CHAT_FIELDS = (
    "admin_rights", "default_banned_rights", "title", "creator", "left",
    "deactivated", "noforwards", "migrated_to", "participants_count",
    "has_photo",
)


def _describe_full_chat(raw: bytes, chat_id: int) -> Dict[str, Any]:
    """A ``messages.chatFull`` answer: the full info of the chat
    ``chat_id``, and what the chat itself carries."""
    answer = read_object(raw)
    full = answer.get("full_chat") if answer is not None else None
    if full is None:
        return {}
    if not full.complete:
        full.recover()
    entities = read_entities(raw)
    channel = entities.channels.get(chat_id)
    chat = channel or entities.chats.get(chat_id) or {}

    info: Dict[str, Any] = {"about": full.get("about", "")}
    info.update((field, full.get(field)) for field in _FULL_NUMBERS
                if field in full)
    if full.name == "channelFull":
        info.update((flag, full.flag(flag)) for flag in _FULL_CHANNEL_FLAGS)
    participants = full.get("participants")
    if participants is not None and "participants" in participants:
        info["participants_count"] = len(participants.get("participants"))
    for field in _CHANNEL_FIELDS if channel else _CHAT_FIELDS:
        if field in chat:
            info.setdefault(field, chat[field])
    if "participants_count" in info:
        info["members_count"] = info["participants_count"]
    if "admin_rights" in info:
        info["my_admin_rights"] = info["admin_rights"]

    reactions = describe_available_reactions(full.get("available_reactions"))
    if reactions is not None:
        info["available_reactions"] = reactions
    # The number of different reactions a message may collect, when the
    # chat sets its own; ``None`` -- Telegram's default applies.
    info["reactions_limit"] = full.get("reactions_limit")
    for field, describe in (("stickerset", _describe_sticker_set),
                            ("notify_settings", _describe_notify_settings)):
        described = describe(full.get(field))
        if described is not None:
            info[field] = described
    return info


def _describe_sticker_set(stickers: Optional[TLObject]
                          ) -> Optional[Dict[str, Any]]:
    """The sticker set of a group."""
    if stickers is None:
        return None
    return {
        **{field: stickers.get(field)
           for field in ("id", "access_hash", "title", "short_name",
                         "count")},
        **{flag: stickers.flag(flag)
           for flag in ("official", "masks", "emojis", "archived")},
        "installed": "installed_date" in stickers,
    }


def _describe_notify_settings(settings: Optional[TLObject]
                              ) -> Optional[Dict[str, Any]]:
    """How the account is notified of a chat. ``has_*`` say which of its
    settings differ from the account's own for chats of this kind;
    ``mute_until`` (unix time) is there when that one does."""
    if settings is None:
        return None
    described = {
        "silent": settings.get("silent", False),
        "stories_muted": settings.get("stories_muted", False),
        "has_mute_until": "mute_until" in settings,
        "has_sound": any(field in settings for field in
                         ("ios_sound", "android_sound", "other_sound")),
        "has_show_previews": "show_previews" in settings,
    }
    if described["has_mute_until"]:
        described["mute_until"] = settings.get("mute_until")
    return described


# ===================================================================
# messages.checkChatInvite
# ===================================================================

def _describe_joined(conn: AuthConnection, peer_type: str,
                     chat: Dict[str, Any], member: bool) -> Dict[str, Any]:
    """The chat behind an invite link: one the account is in, or -- with
    ``member`` ``False`` -- one it may look at for a while."""
    from multogram_messenger.telegram.actions.peer import ResolvedPeer

    result: Dict[str, Any] = {
        "success": True,
        "type": peer_type,
        "id": chat["id"],
        "member": member,
    }
    fields = _CHANNEL_FIELDS if peer_type == "channel" else _CHAT_FIELDS
    result.update((field, chat[field]) for field in fields if field in chat)
    access_hash = chat.get("access_hash")
    peer = ResolvedPeer(peer_type=peer_type, id=chat["id"],
                        access_hash=access_hash) if access_hash else None
    result.update(get_channel_full_info(conn, peer=peer,
                                        channel_id=chat["id"]))
    return result


_INVITE_FLAGS = ("channel", "broadcast", "public", "megagroup",
                 "request_needed", "verified", "scam", "fake")


def _describe_invite(invite: TLObject) -> Dict[str, Any]:
    """A ``chatInvite``: what is shown of a chat before joining it."""
    result: Dict[str, Any] = {"success": True, "type": "chat",
                              "member": False}
    result.update((flag, invite.flag(flag)) for flag in _INVITE_FLAGS)
    result.update((field, invite.get(field))
                  for field in ("title", "about", "participants_count")
                  if field in invite)
    if "participants_count" in result:
        result["members_count"] = result["participants_count"]
    return result
