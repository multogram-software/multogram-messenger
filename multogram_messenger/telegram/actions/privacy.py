"""
Privacy settings management.

Usage::

    from actions.privacy import set_privacy, get_privacy, get_all_privacy

    set_privacy(conn, "last_seen", "contacts")
    rules = get_privacy(conn, "last_seen")
    all_rules = get_all_privacy(conn)
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.account import (
    SetPrivacy, GetPrivacy,
)
from multogram_messenger.telegram.tgnet.tl.layouts import read_object

from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


# ===================================================================
# Privacy key mapping
# ===================================================================

PRIVACY_KEYS = {
    "last_seen":        schema.INPUT_PRIVACY_KEY_STATUS_TIMESTAMP,
    "phone_number":     schema.INPUT_PRIVACY_KEY_PHONE_NUMBER,
    "profile_photo":    schema.INPUT_PRIVACY_KEY_PROFILE_PHOTO,
    "about":            schema.INPUT_PRIVACY_KEY_ABOUT,
    "forwards":         schema.INPUT_PRIVACY_KEY_FORWARDS,
    "phone_call":       schema.INPUT_PRIVACY_KEY_PHONE_CALL,
    "chat_invite":      schema.INPUT_PRIVACY_KEY_CHAT_INVITE,
    "voice_messages":   schema.INPUT_PRIVACY_KEY_VOICE_MESSAGES,
    "birthday":         schema.INPUT_PRIVACY_KEY_BIRTHDAY,
    # Peer-to-peer connection during calls (Calls ▸ Peer-to-peer).
    "phone_p2p":        schema.INPUT_PRIVACY_KEY_PHONE_P2P,
    # Who can find the account by its number (Phone number ▸ Who can find me);
    # Telegram takes "everybody" or "contacts" here.
    "added_by_phone":   schema.INPUT_PRIVACY_KEY_ADDED_BY_PHONE,
    # Who sees received gifts displayed on the profile.
    "gifts":            schema.INPUT_PRIVACY_KEY_STAR_GIFTS_AUTO_SAVE,
    # Who sees the songs pinned to the profile.
    "saved_music":      schema.INPUT_PRIVACY_KEY_SAVED_MUSIC,
}

# Other names a key is known by: the web messenger and Telegram's apps call
# the account's bio "bio", the API "about".
KEY_ALIASES = {
    "bio": "about",
}

# ===================================================================
# Privacy value mapping (for setting)
# ===================================================================

PRIVACY_VALUES = {
    "everybody":  [schema.INPUT_PRIVACY_VALUE_ALLOW_ALL],
    "contacts":   [schema.INPUT_PRIVACY_VALUE_ALLOW_CONTACTS],
    "nobody":     [schema.INPUT_PRIVACY_VALUE_DISALLOW_ALL],
}

# ===================================================================
# Privacy rules, as an answer names them
# ===================================================================

_RULE_NAMES = {
    "privacyValueAllowAll": "everybody",
    "privacyValueAllowContacts": "contacts",
    "privacyValueDisallowAll": "nobody",
    "privacyValueAllowUsers": "allow_users",
    "privacyValueDisallowContacts": "disallow_contacts",
    "privacyValueDisallowUsers": "disallow_users",
    "privacyValueAllowChatParticipants": "allow_chat_participants",
    "privacyValueDisallowChatParticipants": "disallow_chat_participants",
    "privacyValueAllowCloseFriends": "close_friends",
    "privacyValueAllowPremium": "premium",
    "privacyValueAllowBots": "allow_bots",
    "privacyValueDisallowBots": "disallow_bots",
}


def _key_name(key: str) -> str:
    """A privacy key as PRIVACY_KEYS names it (``Bio`` → ``about``)."""
    name = str(key or "").strip().lower().replace(" ", "_")
    return KEY_ALIASES.get(name, name)


def set_privacy(conn: AuthConnection, key: str,
                value: str) -> Dict[str, Any]:
    """Set a privacy rule.

    Args:
        conn: Authenticated MTProto connection.
        key: One of: ``last_seen``, ``phone_number``, ``profile_photo``,
             ``about`` (``bio``), ``forwards``, ``phone_call``,
             ``phone_p2p``, ``chat_invite``, ``voice_messages``,
             ``birthday``, ``added_by_phone``, ``gifts``, ``saved_music``.
        value: One of: ``everybody``, ``contacts``, ``nobody``.
    """
    key_lower = _key_name(key)
    value_lower = value.lower().replace(" ", "_").replace("my_", "")

    key_cid = PRIVACY_KEYS.get(key_lower)
    if key_cid is None:
        raise ValueError(
            f"Unknown privacy key: {key!r}. "
            f"Valid keys: {', '.join(PRIVACY_KEYS)}"
        )

    rule_cids = PRIVACY_VALUES.get(value_lower)
    if rule_cids is None:
        raise ValueError(
            f"Unknown privacy value: {value!r}. "
            f"Valid values: {', '.join(PRIVACY_VALUES)}"
        )

    log.info("Setting privacy %s -> %s", key_lower, value_lower)

    req = SetPrivacy(key_constructor=key_cid, rule_constructors=rule_cids)
    result = conn.send(req.serialize())
    check_rpc_result(result, "account.setPrivacy")

    return {"ok": True, "key": key_lower, "value": value_lower}


def get_privacy(conn: AuthConnection,
                key: str) -> Dict[str, Any]:
    """Get the current privacy rule for a key.

    Args:
        conn: Authenticated MTProto connection.
        key: Privacy key name (see ``set_privacy``).

    Returns:
        ``{"success": True, "key": ..., "value": ..., "rules": [...]}``
    """
    key_lower = _key_name(key)
    key_cid = PRIVACY_KEYS.get(key_lower)
    if key_cid is None:
        raise ValueError(
            f"Unknown privacy key: {key!r}. "
            f"Valid keys: {', '.join(PRIVACY_KEYS)}"
        )

    req = GetPrivacy(key_constructor=key_cid)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "account.getPrivacy")

    rules = _parse_privacy_rules(raw)
    value = _rules_to_value(rules)

    # The success flag is what the dispatcher reads to tell a completed call
    # from a refused one; without it a perfectly good read is reported to the
    # caller as a failure, data and all. get_all_privacy already answers this
    # way, and both are the same kind of answer.
    return {"success": True, "key": key_lower, "value": value, "rules": rules}


def get_all_privacy(conn: AuthConnection) -> Dict[str, Any]:
    """Get all privacy settings for the account.

    Returns:
        ``{"success": True, "settings": {"last_seen": {...}, ...}}``
    """
    settings = {}

    for key_name, key_cid in PRIVACY_KEYS.items():
        try:
            req = GetPrivacy(key_constructor=key_cid)
            result = conn.send(req.serialize())
            raw = check_rpc_result(result, "account.getPrivacy")

            rules = _parse_privacy_rules(raw)
            value = _rules_to_value(rules)
            settings[key_name] = {"value": value, "rules": rules}
        except Exception as e:
            settings[key_name] = {"value": "unknown", "error": str(e)}

    return {"success": True, "settings": settings}


def _parse_privacy_rules(raw: bytes) -> List[Dict[str, Any]]:
    """The rules of an ``account.privacyRules`` answer. The ones made for
    certain users or chats list them in ``ids``."""
    answer = read_object(raw)
    rules = []
    for item in answer.items("rules") if answer is not None else []:
        rule: Dict[str, Any] = {"type": _RULE_NAMES.get(item.name, item.name)}
        ids = item.get("users") or item.get("chats")
        if ids:
            rule["ids"] = ids
        rules.append(rule)
    return rules


def _rules_to_value(rules: List[Dict[str, Any]]) -> str:
    """Determine the primary privacy value from parsed rules.

    The first rule in the list is the primary setting.
    Additional rules are exceptions (allow/disallow specific users/chats).
    """
    if not rules:
        return "unknown"

    return rules[0]["type"]
