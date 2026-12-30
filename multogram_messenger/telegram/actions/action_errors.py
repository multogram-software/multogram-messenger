"""
Errors a request can explain.

This is the *semantic* error layer for the Telegram module. Where
``error_registry`` maps raw Telegram RPC error codes (``CHAT_WRITE_FORBIDDEN``,
``FLOOD_WAIT_X`` ...) to descriptions, this module defines the higher-level
error codes the messenger answers with when an action is *misused* or fails
for a reason the caller can act on — for example, calling
``send_message`` on a channel post (which posts a brand-new message
and cannot comment under it) when ``send_comment`` was intended.

Every code carries three things:

  * ``message``          — the exact, human-readable error text.
  * ``description``      — a longer explanation of the cause.
  * ``suggested_action`` — the action id the caller should use instead, or
                           ``None`` when there is nothing to switch to.

The two entry points used across the module are:

  * :func:`build_action_error` — build the structured failure envelope an
    action handler returns (``{success: False, error, error_code, ...}``).
  * :func:`guidance_for_rpc` — translate a raw RPC failure into a semantic
    guidance code, given the action and the peer it targeted.

Keeping the catalogue here (and mirrored in ``ERROR_CODES.md``) means the exact
code and text a caller sees is defined in exactly one place.
"""

from __future__ import annotations

from typing import Any, Dict, Optional


# ===================================================================
# Semantic action error catalogue
# ===================================================================
#
# code -> {message, description, suggested_action}
#
# ``suggested_action`` is the request the caller should make instead,
# or ``None`` when the error is not a "wrong action" situation.

ACTION_ERROR_CODES: Dict[str, Dict[str, Optional[str]]] = {
    # --- Session / dispatch ---------------------------------------------
    "NO_SESSION": {
        "message": "This account is not open.",
        "description": "The action needs a bound MTProto session but the "
                       "session_id names none that is open.",
        "suggested_action": None,
    },
    "PROXY_ERROR": {
        "message": "The proxy could not connect to Telegram.",
        "description": "The session's proxy refused to open a connection to "
                       "the Telegram datacenter. 'transient: true' means the "
                       "refusal passes on its own (the proxy's exit failed, "
                       "the route was down) and the messenger already retried "
                       "it; try again shortly. 'transient: false' means it "
                       "repeats until the proxy settings change (credentials, "
                       "ruleset, proxy type).",
        "suggested_action": None,
    },
    "UNKNOWN_ACTION": {
        "message": "Unknown Telegram action.",
        "description": "The requested action id is not handled by the Telegram "
                       "module. Check the action id against the module API.",
        "suggested_action": None,
    },
    "ACTION_CANCELLED": {
        "message": "Action cancelled by client.",
        "description": "The frontend cancelled the request before it finished. "
                       "This is a normal, expected outcome — not a failure of "
                       "the action itself.",
        "suggested_action": None,
    },
    "TELEGRAM_ACTION_ERROR": {
        "message": "Telegram action failed.",
        "description": "The action failed for a reason that could not be mapped "
                       "to a more specific code. Inspect 'rpc_error' / 'error' "
                       "for the underlying cause.",
        "suggested_action": None,
    },

    # --- Parameter validation -------------------------------------------
    "TARGET_REQUIRED": {
        "message": "The 'target' parameter is required.",
        "description": "This action operates on a peer (user / chat / channel) "
                       "and needs a target such as @username, a t.me link, a "
                       "numeric id, or a phone number.",
        "suggested_action": None,
    },
    "MISSING_PARAMETER": {
        "message": "A required parameter is missing.",
        "description": "One or more mandatory parameters were not supplied. The "
                       "'missing' field lists them.",
        "suggested_action": None,
    },
    "INVALID_TARGET": {
        "message": "The 'target' could not be resolved to a Telegram peer.",
        "description": "The target is not a valid @username, t.me link, numeric "
                       "id, or phone number, or the peer is not accessible to "
                       "this account.",
        "suggested_action": None,
    },
    "EMPTY_MESSAGE": {
        "message": "Message text is empty and no media was provided.",
        "description": "A text message needs non-empty text; a media message "
                       "needs at least one media item in 'content'.",
        "suggested_action": None,
    },
    "MESSAGE_NOT_FOUND": {
        "message": "The target message could not be found.",
        "description": "None of the supplied selectors (msg_id / date / "
                       "search_text / keywords) matched a message in the peer's "
                       "recent history.",
        "suggested_action": None,
    },
    "LOOKUP_REQUIRED": {
        "message": "A message selector is required: msg_id, date, "
                   "search_text, or keywords.",
        "description": "This action targets a specific existing message, so it "
                       "needs at least one way to locate that message.",
        "suggested_action": None,
    },

    # --- Wrong-action guidance (the core semantic layer) ----------------
    "USE_SEND_COMMENT": {
        "message": "This target is a channel post. Use send_comment "
                   "to comment under it — send_message posts a new "
                   "message and cannot reply beneath a channel post.",
        "description": "Channel posts receive replies as comments in the "
                       "channel's linked discussion group, not as plain "
                       "messages sent to the channel.",
        "suggested_action": "send_comment",
    },
    "USE_REPLY_MESSAGE": {
        "message": "This target is a user or group message. Use "
                   "reply_message to reply to it — "
                   "send_message sends a standalone message and does "
                   "not attach a reply.",
        "description": "Replies inside a user chat, basic group, or supergroup "
                       "are made in the same chat via reply_to; there is no "
                       "discussion group involved.",
        "suggested_action": "reply_message",
    },
    "USE_SEND_MESSAGE": {
        "message": "This target does not accept comments or replies. Use "
                   "send_message to send a standalone message.",
        "description": "The peer has no post / message to attach to (for "
                       "example a 1-on-1 user chat with no referenced message), "
                       "so a standalone message is the correct action.",
        "suggested_action": "send_message",
    },
    "USE_FORWARD_MESSAGE": {
        "message": "To copy an existing message to another peer use "
                   "forward_message.",
        "description": "The requested operation moves an existing message "
                       "rather than composing a new one.",
        "suggested_action": "forward_message",
    },

    # --- Peer / entity type mismatch (wrong kind of target) -------------
    #
    # Raised before the RPC when the resolved peer is the wrong kind for the
    # action — e.g. trying to join a user, or add a channel as a contact. The
    # 'peer_type' detail carries the kind that was actually resolved.
    "CANNOT_JOIN_TARGET": {
        "message": "This target cannot be joined. Only channels, supergroups, "
                   "and invite links can be joined.",
        "description": "join_target uses channels.joinChannel / importChatInvite. "
                       "Users and basic groups are not joinable this way — for a "
                       "basic group use an invite link, and a user cannot be "
                       "joined at all.",
        "suggested_action": None,
    },
    "JOIN_REQUIRES_BOT_WEB_VIEW": {
        "message": "The chat admits new members through a bot: its web app "
                   "has to be opened before the join completes.",
        "description": "channels.joinChannel / messages.importChatInvite "
                       "answered messages.chatInviteJoinResultWebView: a bot "
                       "the chat named checks every joining member in its web "
                       "app. The account is not a member until that check is "
                       "passed in a Telegram client. 'bot_id' names the bot.",
        "suggested_action": None,
    },
    "CANNOT_LEAVE_TARGET": {
        "message": "This target cannot be left. Only channels, supergroups and "
                   "groups can be left with this action.",
        "description": "leave_target uses channels.leaveChannel for channels and "
                       "supergroups and messages.deleteChatUser for basic groups. "
                       "A user chat is not a membership you can leave; delete "
                       "the chat instead.",
        "suggested_action": None,
    },
    "TARGET_MUST_BE_USER": {
        "message": "This action requires a user target, but the target is not a "
                   "user.",
        "description": "The action only applies to individual users (for example "
                       "adding a contact or fetching a user profile). Supply a "
                       "@username, phone number, or user id.",
        "suggested_action": None,
    },
    "TARGET_MUST_BE_CHANNEL": {
        "message": "This action requires a channel or supergroup target.",
        "description": "The action is backed by a channels.* method and only "
                       "works on channels / supergroups — not on users or basic "
                       "groups.",
        "suggested_action": None,
    },
    "TARGET_MUST_BE_CHANNEL_OR_GROUP": {
        "message": "This action requires a channel or group target.",
        "description": "The action operates on a group-like peer (channel, "
                       "supergroup, or basic group) and cannot be used on a user.",
        "suggested_action": None,
    },
    "MEMBER_MUST_BE_USER": {
        "message": "The member to act on must be a user.",
        "description": "Admin promotion / demotion and single-member operations "
                       "target an individual user; the supplied member did not "
                       "resolve to a user.",
        "suggested_action": None,
    },
    "BOT_TARGET_MUST_BE_USER": {
        "message": "This action requires a bot (user) target.",
        "description": "Bot interactions (start_bot, click_button, inline "
                       "queries) address a bot account, which is a user. The "
                       "target resolved to a channel or group instead.",
        "suggested_action": None,
    },
    "PASSWORD_CHECK_FAILED": {
        "message": "The cloud password proof could not be computed.",
        "description": "The bot button asks for the account's cloud (2FA) "
                       "password, but the account has none set or Telegram "
                       "answered a password algorithm the client cannot "
                       "compute.",
        "suggested_action": None,
    },
    "WEB_VIEW_URL_MISSING": {
        "message": "Telegram opened no web app for this request.",
        "description": "The web-view request was answered without a "
                       "webViewResultUrl, so there is no page to open.",
        "suggested_action": None,
    },
    "BOT_APP_INACTIVE": {
        "message": "This mini app is not available.",
        "description": "messages.getBotApp reported the direct-link mini app "
                       "as inactive (deleted or disabled by its bot).",
        "suggested_action": None,
    },
    "INVALID_WEB_VIEW_SOURCE": {
        "message": "Unknown web app source.",
        "description": "request_web_view takes source 'inline_button', "
                       "'keyboard_button', 'menu', 'main' or 'app'.",
        "suggested_action": None,
    },
    "NO_RESOLVABLE_USERS": {
        "message": "None of the supplied users could be resolved.",
        "description": "Every user in the batch failed to resolve or was not a "
                       "user. See 'skipped' for the per-user reasons.",
        "suggested_action": None,
    },
    "NO_USERS_INVITED": {
        "message": "None of the users could be invited.",
        "description": "Every user of the invite was refused or left out by "
                       "Telegram, for different reasons. See 'skipped' for the "
                       "reason of each user.",
        "suggested_action": None,
    },

    # --- Permission / relationship derived from RPC failures ------------
    "WRITE_FORBIDDEN": {
        "message": "You do not have permission to write in this chat.",
        "description": "The account is restricted, banned, or lacks the rights "
                       "to post in this peer.",
        "suggested_action": None,
    },
    "COMMENTS_DISABLED": {
        "message": "This channel post has comments disabled.",
        "description": "The post has no linked discussion group or comments were "
                       "turned off, so no comment can be attached.",
        "suggested_action": None,
    },
    "JOIN_DISCUSSION_REQUIRED": {
        "message": "You must join the discussion group before commenting.",
        "description": "Commenting on this channel requires membership of its "
                       "linked discussion group. Join it with "
                       "join_target, then retry.",
        "suggested_action": "join_target",
    },
    "COMMENTS_RESTRICTED": {
        "message": "This account is restricted from commenting on this "
                   "channel.",
        "description": "The account is banned or muted in the channel's "
                       "discussion group. 'until_date' carries the end of a "
                       "temporary restriction; without it the restriction is "
                       "permanent until an admin lifts it.",
        "suggested_action": None,
    },
    "JOIN_TARGET_REQUIRED": {
        "message": "You must join this channel/group before performing this "
                   "action.",
        "description": "The account is not a member of the target and the peer "
                       "does not allow the action for non-members.",
        "suggested_action": "join_target",
    },
    "USER_BLOCKED_YOU": {
        "message": "The target user has blocked this account.",
        "description": "Messages, replies, and reactions cannot be delivered to "
                       "a user who has blocked the account.",
        "suggested_action": None,
    },
    "PREMIUM_REQUIRED": {
        "message": "This action requires a Telegram Premium subscription.",
        "description": "The target's privacy settings or the requested feature "
                       "are limited to Premium accounts.",
        "suggested_action": None,
    },
    "RATE_LIMITED": {
        "message": "Rate limited by Telegram. Retry after the cooldown.",
        "description": "Telegram returned FLOOD_WAIT — too many requests were "
                       "sent in a short window. Wait the requested number of "
                       "seconds before retrying (see 'rpc_error').",
        "suggested_action": None,
    },
    "SLOWMODE_ACTIVE": {
        "message": "Slow mode is active in this chat. Wait before sending "
                   "again.",
        "description": "The chat enforces a minimum delay between messages from "
                       "the same account.",
        "suggested_action": None,
    },
}


# ===================================================================
# Exception type
# ===================================================================

class TelegramActionError(Exception):
    """Raised by an action when it fails with a known semantic code.

    Carries the semantic ``code`` plus optional ``details`` so the dispatcher
    can turn it into the structured failure envelope without losing context.
    ``message`` defaults to the catalogue text for ``code`` when not given.
    """

    def __init__(self, code: str, message: str = "", **details: Any):
        self.code = code
        meta = ACTION_ERROR_CODES.get(code, {})
        self.message = message or meta.get("message") or code
        self.description = meta.get("description")
        self.suggested_action = meta.get("suggested_action")
        self.details = details
        super().__init__(self.message)

    def to_dict(self) -> Dict[str, Any]:
        return build_action_error(self.code, self.message, **self.details)


# ===================================================================
# Helpers
# ===================================================================

def describe_action_error(code: str) -> Dict[str, Optional[str]]:
    """Return the ``{message, description, suggested_action}`` catalogue entry
    for ``code``. Falls back to a minimal record for unknown codes so callers
    always get a usable shape."""
    meta = ACTION_ERROR_CODES.get(code)
    if meta:
        return dict(meta)
    return {"message": code, "description": None, "suggested_action": None}


def build_action_error(code: str, message: str = "",
                       **details: Any) -> Dict[str, Any]:
    """Build the structured failure envelope an action handler returns.

    The shape is the one the dispatcher already understands
    (``success: False`` + ``error`` + ``error_code``) enriched with the
    semantic ``description`` and ``suggested_action`` so the frontend can show
    the caller exactly what went wrong and which action to use instead.
    ``details`` are merged verbatim (e.g. ``target=..., missing=[...]``).
    """
    meta = describe_action_error(code)
    envelope: Dict[str, Any] = {
        "success": False,
        "error": message or meta["message"],
        "error_code": code,
    }
    if meta.get("description"):
        envelope["description"] = meta["description"]
    if meta.get("suggested_action"):
        envelope["suggested_action"] = meta["suggested_action"]
    for key, value in details.items():
        if value is not None:
            envelope[key] = value
    return envelope


# ===================================================================
# RPC failure -> semantic guidance
# ===================================================================
#
# When an action fails with a raw Telegram RPC error, this table decides
# whether the failure carries actionable guidance (a "use X instead" code).
# The mapping depends on BOTH the RPC code AND the action + peer it targeted,
# because the same RPC code means different things for different actions —
# e.g. CHAT_WRITE_FORBIDDEN on a broadcast channel means "comment instead",
# but on a restricted group it just means "you can't write here".
