"""
Account and user info retrieval.

Usage::

    from actions.user_info import get_self_info, get_user_info

    info = get_self_info(conn)
    user = get_user_info(conn, "@username")
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.layouts import (
    TLObject, read_items, read_object,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.users import (
    GetFullUser, GetRequirementsToContact,
)
from multogram_messenger.telegram.tgnet.tl.response_parser import (
    parse_users_full_response,
)

from multogram_messenger.telegram.actions._peer_lookup import build_peer_lookup
from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


def get_self_info(conn: AuthConnection) -> Dict[str, Any]:
    """Get information about the current authenticated account.

    Sends ``users.getFullUser(inputUserSelf)`` and returns the parsed
    account: ``{"ok": True, "user": {...}, "full": {...}}`` — ``user`` is
    the account's User object, ``full`` what its UserFull adds (see
    :func:`user_full_details`).
    """
    log.info("Fetching self info")

    req = GetFullUser()  # defaults to inputUserSelf
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "users.getFullUser")

    parsed = parse_users_full_response(raw)
    parsed["full"] = user_full_details(raw)
    return parsed


def user_full_details(raw: bytes) -> Dict[str, Any]:
    """What a ``users.userFull`` adds to the User object.

    Returns ``{"about", "birthday", "personal_channel"}``:

    * ``about`` — the bio (``""`` when there is none, ``None`` when the
      answer could not be read);
    * ``birthday`` — ``{"day", "month", "year"}`` or ``None``;
    * ``personal_channel`` — the channel shown on the profile,
      ``{"id", "title", "username", "avatar", "message_id"}``, or ``None``.

    The channel itself rides in the response's chats vector.
    """
    full = _user_full(raw)
    if full is None:
        return {"about": None, "birthday": None, "personal_channel": None}
    birthday = full.get("birthday")
    return {
        "about": full.get("about", ""),
        "birthday": None if birthday is None else {
            field: birthday.get(field) for field in ("day", "month", "year")},
        "personal_channel": _personal_channel(raw, full),
    }


def _user_full(raw: bytes) -> Optional[TLObject]:
    """The ``userFull`` of a ``users.userFull`` answer."""
    answer = read_object(raw)
    full = answer.get("full_user") if answer is not None else None
    if full is None or full.name != "userFull":
        return None
    return full if full.complete else full.recover()


def _personal_channel(raw: bytes, full: TLObject) -> Optional[Dict[str, Any]]:
    channel = build_peer_lookup(raw).get(full.get("personal_channel_id"))
    if channel is None or channel["type"] != "channel":
        return None
    return {
        "id": channel["id"],
        "title": channel["name"],
        "username": channel["username"],
        "avatar": channel.get("avatar"),
        "message_id": full.get("personal_channel_message") or None,
    }


def _build_user_info_dict(conn: AuthConnection, peer) -> Dict[str, Any]:
    """Issue ``users.getFullUser`` and return a parsed dict.

    Shared between :func:`get_user_info` and the unified
    :func:`actions.entity_info.get_entity_info` entry point so the
    two surfaces stay in lock-step.
    """
    log.info("Fetching user info for id=%d", peer.id)

    if peer.id == 0 and peer.access_hash == 0:
        # ``inputUserSelf`` form — no id / access_hash needed.
        req = GetFullUser()
    else:
        input_user = (TL.int32(schema.INPUT_USER)
                      + TL.int64(peer.id)
                      + TL.int64(peer.access_hash))
        req = GetFullUser(input_user_bytes=input_user)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "users.getFullUser")

    parsed = parse_users_full_response(raw)
    user = parsed.get("user") or {}

    # Promote the embedded user fields up to the top level so the
    # response shape mirrors get_channel_info — every consumer can
    # then read ``info["username"]`` / ``info["phone"]`` directly
    # regardless of peer type.
    info: Dict[str, Any] = {"type": "user"}
    if user:
        info.update(user)
    info["id"] = user.get("id") or peer.id
    info["target"] = {"type": "user", "id": info["id"]}

    full = _user_full(raw)
    if full is not None:
        # Reported even when empty, so a caller can tell "no bio" from "not
        # read".
        info["about"] = full.get("about", "")
        # The account blocked this user (a bot chat then offers RESTART
        # instead of the composer).
        info["blocked"] = full.flag("blocked")
        info["permissions"] = user_permissions(
            conn, info, full.flag("contact_require_premium"),
            "send_paid_messages_stars" in full,
            None if info.get("self") or peer.id == 0 else input_user)
    # A bot's profile: description, commands, menu button (see bot_info).
    if info.get("bot"):
        from multogram_messenger.telegram.actions.bot_info import read_bot_info
        bot_info = read_bot_info(raw, int(info["id"]))
        if bot_info is not None:
            info["bot_info"] = bot_info
    return info


def user_permissions(conn: AuthConnection, info: Dict[str, Any],
                     premium_required: bool, messages_paid: bool,
                     input_user: Optional[bytes]) -> Dict[str, Any]:
    """Whether the account may write to this user, and what stands in the way.

    ``{can_send_messages, requirement, stars}`` — ``requirement`` is
    ``none``, ``premium`` (the user takes messages from strangers only when
    they have Telegram Premium) or ``paid`` (``stars`` per message). The
    userFull says whether there is one -- ``contact_require_premium`` and
    ``send_paid_messages_stars``, both from the account's side;
    ``users.getRequirementsToContact`` — asked only then, as the official
    clients do — gives the exact answer and the price. ``can_send_messages`` is False for any requirement (the
    messenger does not pay Stars), a deleted account and a user the account
    blocked. ``input_user`` is None for the account itself.
    """
    requirement, stars = "none", 0
    if input_user is not None:
        if premium_required or messages_paid:
            try:
                requirement, stars = contact_requirements(conn, [input_user])[0]
            except Exception as exc:
                log.debug("users.getRequirementsToContact failed: %s", exc)
                requirement = "paid" if messages_paid else "premium"
                stars = None
    return {
        "can_send_messages": (requirement == "none"
                              and not info.get("deleted")
                              and not info.get("blocked")),
        "requirement": requirement,
        "stars": stars,
    }


_REQUIREMENTS = {"requirementToContactEmpty": "none",
                 "requirementToContactPremium": "premium",
                 "requirementToContactPaidMessages": "paid"}


def contact_requirements(conn: AuthConnection, input_users: list) -> list:
    """``users.getRequirementsToContact`` as ``[(requirement, stars), ...]``,
    in the order of ``input_users``: ``("none", 0)``, ``("premium", 0)`` or
    ``("paid", <Stars per message>)``."""
    raw = check_rpc_result(
        conn.send(GetRequirementsToContact(input_users).serialize()),
        "users.getRequirementsToContact")
    out = [(_REQUIREMENTS[item.name], item.get("stars_amount", 0))
           for item in read_items(raw, 0, "RequirementToContact")]
    if len(out) != len(input_users):
        raise ValueError("requirements do not match the users asked")
    return out
