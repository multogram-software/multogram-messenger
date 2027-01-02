"""
Telegram RPC error registry.

Comprehensive mapping of Telegram API error codes to human-readable descriptions,
sourced from the official Telegram API documentation (https://core.telegram.org/method/).

Covers all methods used by the telegram module actions.

Usage::

    from actions.error_registry import get_error_description, parse_error_code

    code = parse_error_code("PRIVACY_PREMIUM_REQUIRED")
    desc = get_error_description("PRIVACY_PREMIUM_REQUIRED")
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Optional


# ===================================================================
# Error code -> description mapping
# Sourced from https://core.telegram.org/method/<method_name>
# ===================================================================

ERROR_DESCRIPTIONS = {
    # --- General / common errors ---
    "PEER_ID_INVALID": "The provided peer id is invalid.",
    "CHANNEL_INVALID": "The provided channel is invalid.",
    "CHANNEL_PRIVATE": "You haven't joined this channel/supergroup.",
    "CHAT_ID_INVALID": "The provided chat id is invalid.",
    "CHAT_ADMIN_REQUIRED": "You must be an admin in this chat to do this.",
    "CHAT_WRITE_FORBIDDEN": "You can't write in this chat.",
    "CHAT_RESTRICTED": "You can't send messages in this chat, you were restricted.",
    "INPUT_USER_DEACTIVATED": "The specified user was deleted.",
    "MSG_ID_INVALID": "Invalid message ID provided.",
    "MESSAGE_ID_INVALID": "The provided message id is invalid.",
    "USER_BANNED_IN_CHANNEL": "You're banned from sending messages in supergroups/channels.",
    "USER_IS_BLOCKED": "You were blocked by this user.",
    "USER_IS_BOT": "Bots can't send messages to other bots.",
    "YOU_BLOCKED_USER": "You blocked this user.",
    "BUSINESS_CONNECTION_INVALID": "The connection_id passed to the wrapping invokeWithBusinessConnection call is invalid.",
    "BUSINESS_PEER_INVALID": "Messages can't be sent to the specified peer through the current business connection.",

    # --- messages.sendMessage ---
    "ADMIN_RIGHTS_EMPTY": "The chatAdminRights constructor has no rights set.",
    "ALLOW_PAYMENT_REQUIRED": "This peer only accepts paid messages.",
    "BALANCE_TOO_LOW": "The transaction cannot be completed because the current Telegram Stars balance is too low.",
    "BOT_DOMAIN_INVALID": "Bot domain invalid.",
    "BOT_INVALID": "This is not a valid bot.",
    "BUTTON_DATA_INVALID": "The data of one or more of the buttons you provided is invalid.",
    "BUTTON_TYPE_INVALID": "The type of one or more of the buttons you provided is invalid.",
    "BUTTON_URL_INVALID": "Button URL invalid.",
    "BUTTON_USER_INVALID": "The user_id passed to inputKeyboardButtonUserProfile is invalid.",
    "BUTTON_USER_PRIVACY_RESTRICTED": "The privacy setting of the user specified in button do not allow creation.",
    "CHAT_FORWARDS_RESTRICTED": "You can't forward messages from a protected chat.",
    "CHAT_GUEST_SEND_FORBIDDEN": "You must join the discussion group before commenting.",
    "CHAT_SEND_PLAIN_FORBIDDEN": "You can't send non-media (text) messages in this chat.",
    "DOCUMENT_INVALID": "The specified document is invalid.",
    "ENCRYPTION_DECLINED": "The secret chat was declined.",
    "ENTITIES_TOO_LONG": "You provided too many styled message entities.",
    "ENTITY_BOUNDS_INVALID": "A specified entity offset or length is invalid.",
    "ENTITY_MENTION_USER_INVALID": "You mentioned an invalid user.",
    "MESSAGE_EMPTY": "The provided message is empty.",
    "MESSAGE_TOO_LONG": "The provided message is too long.",
    "MSG_WAIT_FAILED": "A waiting call returned an error.",
    "PINNED_DIALOGS_TOO_MUCH": "Too many pinned dialogs.",
    "POLL_OPTION_INVALID": "Invalid poll option provided.",
    "PREMIUM_ACCOUNT_REQUIRED": "A premium account is required to execute this action.",
    "PRIVACY_PREMIUM_REQUIRED": "You need a Telegram Premium subscription to send a message to this user.",
    "QUOTE_TEXT_INVALID": "The specified reply_to.quote_text field is invalid.",
    "RANDOM_ID_DUPLICATE": "You provided a random ID that was already used.",
    "REPLY_MARKUP_INVALID": "The provided reply markup is invalid.",
    "REPLY_MARKUP_TOO_LONG": "The specified reply_markup is too long.",
    "REPLY_MESSAGE_ID_INVALID": "The specified reply-to message ID is invalid.",
    "REPLY_TO_INVALID": "The specified reply_to field is invalid.",
    "REPLY_TO_USER_INVALID": "The replied-to user is invalid.",
    "SCHEDULE_BOT_NOT_ALLOWED": "Bots cannot schedule messages.",
    "SCHEDULE_DATE_TOO_LATE": "You can't schedule a message this far in the future.",
    "SCHEDULE_STATUS_PRIVATE": "Can't schedule until user is online, if their last seen is hidden.",
    "SCHEDULE_TOO_MUCH": "There are too many scheduled messages.",
    "SEND_AS_PEER_INVALID": "You can't send messages as the specified peer.",
    "TOPIC_CLOSED": "This topic was closed, you can't send messages to it anymore.",
    "TOPIC_DELETED": "The specified topic was deleted.",
    "STORIES_NEVER_CREATED": "This peer hasn't ever posted any stories.",
    "STORIES_TOO_MUCH": "The account already has as many active stories as it may: one has to expire or be deleted first (Telegram Premium raises the limit).",
    "BOOSTS_REQUIRED": "The channel needs more boosts before it can post stories.",
    "STORY_ID_INVALID": "The specified story ID is invalid.",
    "STORY_PERIOD_INVALID": "The story period is not allowed: 6, 12, 24 or 48 hours with Telegram Premium, 24 hours without it.",
    "WC_CONVERT_URL_INVALID": "WC convert URL invalid.",
    "BUTTON_ID_INVALID": "The specified button ID is invalid.",
    "BUSINESS_PEER_USAGE_MISSING": "Cannot send a message to a user through a business connection if not recently contacted.",
    "PAYMENT_UNSUPPORTED": "A detailed description of the error will be received separately.",
    "SUGGESTED_POST_AMOUNT_INVALID": "The specified price for the suggested post is invalid.",
    "SUGGESTED_POST_PEER_INVALID": "You cannot send suggested posts to non-monoforum peers.",
    "REPLY_TO_MONOFORUM_PEER_INVALID": "The specified inputReplyToMonoForum.monoforum_peer_id is invalid.",
    "QUICK_REPLIES_BOT_NOT_ALLOWED": "Quick replies cannot be used by bots.",
    "QUICK_REPLIES_TOO_MUCH": "Maximum number of quick reply shortcuts reached.",
    "REPLY_MESSAGES_TOO_MUCH": "Maximum messages per shortcut limit exceeded.",
    "TODO_ITEMS_EMPTY": "A checklist was specified, but no checklist items were passed.",
    "TODO_ITEM_DUPLICATE": "Duplicate checklist items detected.",
    "TOPIC_ID_INVALID": "The specified topic ID is invalid.",
    "FROZEN_PARTICIPANT_MISSING": "The current account is frozen and cannot access the specified peer.",

    # --- messages.editMessage ---
    "BUTTON_COPY_TEXT_INVALID": "The specified keyboardButtonCopy.copy_text is invalid.",
    "CHAT_SEND_GIFS_FORBIDDEN": "You can't send gifs in this chat.",
    "FILE_PARTS_INVALID": "The number of file parts is invalid.",
    "IMAGE_PROCESS_FAILED": "Failure while processing image.",
    "INLINE_BOT_REQUIRED": "Only the inline bot can edit message.",
    "MEDIA_CAPTION_TOO_LONG": "The caption is too long.",
    "MEDIA_EMPTY": "The provided media object is invalid.",
    "MEDIA_GROUPED_INVALID": "You tried to send media of different types in an album.",
    "MEDIA_INVALID": "Media invalid.",
    "MEDIA_NEW_INVALID": "The new media is invalid.",
    "MEDIA_PREV_INVALID": "Previous media invalid.",
    "MEDIA_TTL_INVALID": "The specified media TTL is invalid.",
    "MESSAGE_AUTHOR_REQUIRED": "Message author required.",
    "MESSAGE_EDIT_TIME_EXPIRED": "You can't edit this message anymore, too much time has passed.",
    "MESSAGE_NOT_MODIFIED": "The provided message data is identical to the previous message data, the message wasn't modified.",
    "PEER_TYPES_INVALID": "The passed keyboardButtonSwitchInline.peer_types field is invalid.",
    "PHOTO_INVALID_DIMENSIONS": "The photo dimensions are invalid.",
    "PHOTO_SAVE_FILE_INVALID": "Internal issues, try again later.",
    "SCHEDULE_DATE_INVALID": "Invalid schedule date provided.",
    "WEBPAGE_NOT_FOUND": "A preview for the specified webpage url could not be generated.",

    # --- messages.forwardMessages ---
    "BROADCAST_PUBLIC_VOTERS_FORBIDDEN": "Cannot forward polls showing voter identities.",
    "CHAT_SEND_AUDIOS_FORBIDDEN": "Audio messages are prohibited in this chat.",
    "CHAT_SEND_DOCS_FORBIDDEN": "Documents are prohibited in this chat.",
    "CHAT_SEND_GAME_FORBIDDEN": "Games are prohibited in this chat.",
    "CHAT_SEND_INLINE_FORBIDDEN": "Inline messages are prohibited in this group.",
    "CHAT_SEND_MEDIA_FORBIDDEN": "Media is prohibited in this chat.",
    "CHAT_SEND_PHOTOS_FORBIDDEN": "Photos are prohibited in this chat.",
    "CHAT_SEND_POLL_FORBIDDEN": "Polls are prohibited in this chat.",
    "CHAT_SEND_STICKERS_FORBIDDEN": "Stickers are prohibited in this chat.",
    "CHAT_SEND_VIDEOS_FORBIDDEN": "Videos are prohibited in this chat.",
    "CHAT_SEND_VOICES_FORBIDDEN": "Voice recordings are prohibited in this chat.",
    "CHAT_SEND_WEBPAGE_FORBIDDEN": "Webpage previews are prohibited in this chat.",
    "GROUPED_MEDIA_INVALID": "Invalid grouped media.",
    "MESSAGE_IDS_EMPTY": "No message ids were provided.",
    "RANDOM_ID_INVALID": "A provided random ID is invalid.",
    "SLOWMODE_MULTI_MSGS_DISABLED": "Cannot forward multiple messages when slowmode is active.",
    "VOICE_MESSAGES_FORBIDDEN": "Privacy settings prevent voice message delivery.",
    "QUIZ_ANSWER_MISSING": "Must answer quiz before forwarding without author attribution.",

    # --- messages.deleteMessages ---
    "BOT_ACCESS_FORBIDDEN": "The specified method cannot be used over a business connection for this operation.",
    "MESSAGE_DELETE_FORBIDDEN": "You can't delete one of the messages you tried to delete, most likely because it is a service message.",
    "SELF_DELETE_RESTRICTED": "Business bots can't delete messages just for the user, revoke must be set.",

    # --- messages.readHistory ---
    # (all errors already covered in common section)

    # --- messages.sendReaction ---
    "ANONYMOUS_REACTIONS_DISABLED": "Anonymous administrators cannot leave reactions or participate in polls.",
    "CUSTOM_REACTIONS_TOO_MANY": "Too many custom reactions were specified.",
    "REACTIONS_TOO_MANY": "The message already has the maximum number of reaction emojis.",
    "REACTION_EMPTY": "Empty reaction provided.",
    "REACTION_INVALID": "The specified reaction is invalid.",

    # --- messages.setTyping ---
    "GROUPCALL_FORBIDDEN": "The group call has already ended.",

    # --- messages.startBot ---
    "START_PARAM_EMPTY": "The start parameter is empty.",
    "START_PARAM_INVALID": "Start parameter invalid.",
    "START_PARAM_TOO_LONG": "Start parameter is too long.",

    # --- messages.getBotCallbackAnswer ---
    "BOT_RESPONSE_TIMEOUT": "A timeout occurred while fetching data from the bot.",
    "DATA_INVALID": "Encrypted data invalid.",
    "PASSWORD_MISSING": "You must enable 2FA before executing this operation.",

    # --- messages.getHistory ---
    "CHAT_NOT_MODIFIED": "No changes were made to chat information because the new information is identical.",
    "TAKEOUT_INVALID": "The specified takeout ID is invalid.",

    # --- messages.getDiscussionMessage ---
    # (all errors already covered above)

    # --- channels.joinChannel ---
    "CHANNELS_TOO_MUCH": "You have joined too many channels/supergroups.",
    "CHANNEL_PUBLIC_GROUP_NA": "Channel/supergroup not available.",
    "INVITE_HASH_EMPTY": "The invite hash is empty.",
    "INVITE_HASH_EXPIRED": "The invite link has expired.",
    "INVITE_HASH_INVALID": "The invite hash is invalid.",
    "INVITE_REQUEST_SENT": "You have successfully requested to join this chat or channel.",
    "USERS_TOO_MUCH": "The maximum number of users has been exceeded.",
    "USER_ALREADY_PARTICIPANT": "The user is already in the group.",
    "USER_CHANNELS_TOO_MUCH": "One of the users you tried to add is already in too many channels/supergroups.",

    # --- channels.leaveChannel ---
    "CHANNEL_PUBLIC_GROUP_NA": "Channel/supergroup not available.",
    "USER_NOT_PARTICIPANT": "You're not a member of this supergroup/channel.",

    # --- channels.createChannel ---
    "CHAT_ABOUT_TOO_LONG": "Chat about too long.",
    "CHAT_TITLE_EMPTY": "No chat title provided.",

    # --- channels.editTitle ---
    "CHAT_NOT_MODIFIED": "The provided title is identical to the current title.",
    "CHAT_TITLE_EMPTY": "No chat title provided.",

    # --- channels.editAbout ---
    "CHAT_ABOUT_NOT_MODIFIED": "About text has not changed.",
    "CHAT_ABOUT_TOO_LONG": "Chat about too long.",

    # --- channels misc ---
    "CHAT_INVALID": "Invalid chat.",
    "CHANNEL_MONOFORUM_UNSUPPORTED": "Monoforums do not support this feature.",
    "USER_CREATOR": "You can't leave this channel, because you're its creator.",
    "USER_RESTRICTED": "You're spamreported, you can't create channels or chats.",
    "PEER_FLOOD": "Telegram's anti-spam has limited the account: it can't write to people who don't have it in their contacts (@SpamBot tells for how long).",
    "ADDRESS_INVALID": "The specified geopoint address is invalid.",
    "CHANNELS_ADMIN_PUBLIC_TOO_MUCH": "The account already owns as many public channels and groups as it may: make one private or delete it first.",
    "CHANNELS_ADMIN_LOCATED_TOO_MUCH": "The user has reached the limit of public geogroups.",
    "TTL_PERIOD_INVALID": "The specified TTL period is invalid.",
    "FROZEN_METHOD_INVALID": "The current account is frozen and cannot execute the specified action.",
    "CONNECTION_LAYER_INVALID": "Layer invalid.",
    "STARREF_EXPIRED": "The specified referral link is invalid.",

    # --- channels.deleteChannel ---
    "CHANNEL_TOO_LARGE": "Channel is too large to be deleted.",

    # --- channels.getParticipants ---
    "CHANNEL_INVALID": "The provided channel is invalid.",
    "CHAT_ADMIN_REQUIRED": "You must be an admin in this chat to do this.",

    # --- channels.getFullChannel ---
    "CHANNEL_INVALID": "The provided channel is invalid.",
    "CHANNEL_PRIVATE": "You haven't joined this channel/supergroup.",

    # --- contacts.resolveUsername ---
    "USERNAME_INVALID": "The provided username is not valid.",
    "USERNAME_NOT_OCCUPIED": "The provided username is not occupied.",

    # --- contacts.addContact ---
    "CONTACT_ID_INVALID": "The provided contact ID is invalid.",
    "CONTACT_NAME_EMPTY": "Contact name empty.",
    "FIRSTNAME_INVALID": "The first name is invalid.",

    # --- contacts.block / contacts.unblock ---
    # (all errors covered in common section)

    # --- users.getFullUser ---
    "USER_ID_INVALID": "The provided user ID is invalid.",

    # --- account.updateProfile ---
    "ABOUT_TOO_LONG": "Bio/about text is too long.",
    "FIRSTNAME_INVALID": "The first name is invalid.",

    # --- account.updateUsername ---
    "USERNAME_INVALID": "The provided username is not valid.",
    "USERNAME_NOT_MODIFIED": "The username was not modified.",
    "USERNAME_OCCUPIED": "The provided username is already occupied.",
    "USERNAME_PURCHASE_AVAILABLE": "The specified username can only be purchased via Fragment.",

    # --- account.setPrivacy ---
    "PRIVACY_KEY_INVALID": "The privacy key is invalid.",
    "PRIVACY_TOO_LONG": "Too many privacy rules specified.",
    "PRIVACY_VALUE_INVALID": "The specified privacy rule combination is invalid.",

    # --- account.getPrivacy ---
    "PRIVACY_KEY_INVALID": "The privacy key is invalid.",

    # --- Account security: sessions, websites, password reset, passkeys ---
    "FRESH_RESET_AUTHORISATION_FORBIDDEN": "The current session is younger than 24 hours, so it cannot end other sessions yet.",
    "HASH_INVALID": "No session or website with this hash: it has ended already or never existed.",
    "TTL_DAYS_INVALID": "Telegram does not accept this period.",
    "RESET_REQUEST_MISSING": "No reset of the cloud password is pending.",

    # --- General auth/account errors ---
    "AUTH_KEY_UNREGISTERED": "The key is not registered in the system.",
    "AUTH_KEY_INVALID": "The auth key is invalid.",
    "AUTH_KEY_PERM_EMPTY": "The method is unavailable for non-authorized users.",
    "AUTH_KEY_DUPLICATED": "An auth key with the same ID was already generated.",
    "API_ID_INVALID": "The api_id/api_hash combination is invalid.",
    "FROM_MESSAGE_BOT_DISABLED": "Bots can't use fromMessage min constructors.",
    "LASTNAME_INVALID": "The last name is invalid.",
    "PHONE_NUMBER_INVALID": "The phone number is not valid.",
    "PHONE_NUMBER_OCCUPIED": "The phone number is already in use.",
    "PHONE_NUMBER_UNOCCUPIED": "The phone number is not yet being used.",
    "SIM_STATUS_REQUIRED": "Telegram asks the phone to confirm that the SIM card of this number is inserted; "
                           "such a number can only be registered from the phone that holds it.",
    "PHONE_CODE_EMPTY": "phone_code is missing.",
    "PHONE_CODE_HASH_EMPTY": "phone_code_hash is missing.",
    "PHONE_CODE_EXPIRED": "The confirmation code has expired.",
    "SESSION_EXPIRED": "The authorization has expired.",
    "SESSION_REVOKED": "The authorization has been invalidated.",
    "SESSION_PASSWORD_NEEDED": "Two-step verification is enabled and a password is required.",
    "USER_DEACTIVATED": "The user has been deleted/deactivated.",
    "USER_DEACTIVATED_BAN": "The user has been deleted/banned.",
    "FILE_REFERENCE_EXPIRED": "The file reference has expired.",
    "TIMEOUT": "Timeout while fetching data.",
    "RPC_CALL_FAIL": "RPC call failed.",
    "RPC_MCGET_FAIL": "RPC call failed (MC GET).",
    "INTERDC_CALL_ERROR": "An error occurred while communicating with DC.",
    "INTERDC_CALL_RICH_ERROR": "An error occurred while communicating with DC.",
}


# ===================================================================
# Errors that mean the session itself is not signed in
# ===================================================================

# Telegram answers these when the authorization behind a session is gone —
# terminated, expired, deleted with the account — or was never completed.
# No retry and no other request on the same session can succeed, so a session
# start that meets one is a failed sign-in, not a working session.
AUTHORIZATION_ERRORS = frozenset({
    "AUTH_KEY_UNREGISTERED",
    "AUTH_KEY_INVALID",
    "AUTH_KEY_PERM_EMPTY",
    "AUTH_KEY_DUPLICATED",
    "SESSION_EXPIRED",
    "SESSION_REVOKED",
    "SESSION_PASSWORD_NEEDED",
    "USER_DEACTIVATED",
    "USER_DEACTIVATED_BAN",
})


def is_authorization_error(error_code: str) -> bool:
    """Whether an RPC error code means the session is not signed in."""
    return error_code in AUTHORIZATION_ERRORS


# ===================================================================
# Dynamic pattern matching for parameterized errors
# ===================================================================

_DYNAMIC_PATTERNS = [
    (re.compile(r"^FLOOD_WAIT_(\d+)$"),
     lambda m: f"Rate limited. Please wait {m.group(1)} seconds before retrying."),
    (re.compile(r"^SLOWMODE_WAIT_(\d+)$"),
     lambda m: f"Slowmode is enabled in this chat: wait {m.group(1)} seconds before sending."),
    (re.compile(r"^FILE_MIGRATE_(\d+)$"),
     lambda m: f"The file to be accessed is currently stored in DC {m.group(1)}."),
    (re.compile(r"^PHONE_MIGRATE_(\d+)$"),
     lambda m: f"The phone number is registered in DC {m.group(1)}."),
    (re.compile(r"^NETWORK_MIGRATE_(\d+)$"),
     lambda m: f"The source IP address is associated with DC {m.group(1)}."),
    (re.compile(r"^USER_MIGRATE_(\d+)$"),
     lambda m: f"The user whose identity is being used is associated with DC {m.group(1)}."),
    (re.compile(r"^STATS_MIGRATE_(\d+)$"),
     lambda m: f"The channel statistics must be fetched from DC {m.group(1)}."),
    (re.compile(r"^ALLOW_PAYMENT_REQUIRED_(\d+)$"),
     lambda m: f"This peer charges {m.group(1)} Telegram Stars per message."),
    (re.compile(r"^STORY_SEND_FLOOD_(WEEKLY|MONTHLY)_(\d+)$"),
     lambda m: (f"The {m.group(1).lower()} story limit is spent: the account "
                f"may post stories again {_when(retry_at(m.group(2)))}.")),
]


def retry_at(value, now: Optional[float] = None) -> int:
    """The unixtime a limit named by ``<CODE>_<n>`` lifts at.

    Telegram's documentation calls the number of ``STORY_SEND_FLOOD_WEEKLY_n``
    seconds to wait, while the server was seen sending the unixtime itself
    (2026-10-05). A value past 2001-09-09 can only be a unixtime; a smaller
    one is a delay counted from ``now``.
    """
    n = int(value)
    if n >= 1_000_000_000:
        return n
    return int((time.time() if now is None else now) + n)


def _when(unixtime: int) -> str:
    stamp = datetime.fromtimestamp(unixtime, tz=timezone.utc)
    return "after " + stamp.strftime("%Y-%m-%d %H:%M UTC")


def get_error_description(error_code: str) -> Optional[str]:
    """Look up a human-readable description for a Telegram RPC error code.

    Args:
        error_code: The error type string (e.g., ``"PRIVACY_PREMIUM_REQUIRED"``).

    Returns:
        Description string, or ``None`` if not found.
    """
    # Exact match
    desc = ERROR_DESCRIPTIONS.get(error_code)
    if desc:
        return desc

    # Dynamic pattern match
    for pattern, formatter in _DYNAMIC_PATTERNS:
        m = pattern.match(error_code)
        if m:
            return formatter(m)

    return None


def parse_error_code(error_message: str) -> str:
    """Extract the RPC error code from an error message string.

    Handles formats like:
    - ``"PRIVACY_PREMIUM_REQUIRED"`` (direct code)
    - ``"403 PRIVACY_PREMIUM_REQUIRED"`` (code + message)
    - ``"messages.sendMessage failed: 403 PRIVACY_PREMIUM_REQUIRED"`` (method + code + message)

    Returns:
        The extracted error code string (e.g., ``"PRIVACY_PREMIUM_REQUIRED"``).
    """
    if not error_message:
        return "UNKNOWN"

    # Try to extract "METHOD: CODE MESSAGE" pattern
    m = re.search(r"(\d+)\s+([A-Z][A-Z0-9_]+)", error_message)
    if m:
        return m.group(2)

    # Try bare uppercase error code
    m = re.match(r"^([A-Z][A-Z0-9_]+)$", error_message.strip())
    if m:
        return m.group(1)

    return error_message.strip()
