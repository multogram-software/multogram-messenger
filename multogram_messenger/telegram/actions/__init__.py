"""What the messenger does in Telegram, one module per kind of request.

Each function takes an authenticated ``AuthConnection`` and a target
(username, phone, id or t.me link), resolves the peer, makes the TL request
and returns a dict.
"""

# --- Core ---
from multogram_messenger.telegram.actions.action_errors import (
    build_action_error,
)

# --- Message actions ---
from multogram_messenger.telegram.actions.send_message import send_message
from multogram_messenger.telegram.actions.send_comment import send_comment
from multogram_messenger.telegram.actions.discussion import (
    get_discussion, get_replies, read_discussion,
)
from multogram_messenger.telegram.actions.message_views import (
    get_messages_views,
)
from multogram_messenger.telegram.actions.send_reaction import send_reaction
from multogram_messenger.telegram.actions.reply_message import reply_message
from multogram_messenger.telegram.actions.edit_message import edit_message
from multogram_messenger.telegram.actions.delete_message import delete_message
from multogram_messenger.telegram.actions.pin_message import (
    pin_message, unpin_message,
)
from multogram_messenger.telegram.actions.search_messages import (
    search_messages,
)
from multogram_messenger.telegram.actions.forward_message import (
    forward_message,
)
from multogram_messenger.telegram.actions.read_history import read_history

# --- Bot ---
from multogram_messenger.telegram.actions.bot_actions import start_bot

# --- Entity management ---
from multogram_messenger.telegram.actions.entity_manager import (
    create_channel, create_group, rename_entity, delete_entity,
)

# --- Profile & privacy ---
from multogram_messenger.telegram.actions.privacy import set_privacy

# --- User actions ---
from multogram_messenger.telegram.actions.user_actions import (
    view_messages, join_target, leave_target, add_contact, block_user,
    unblock_user, set_typing,
)

# --- Info retrieval ---
from multogram_messenger.telegram.actions.user_info import get_self_info
from multogram_messenger.telegram.actions.parse_data import get_messages
from multogram_messenger.telegram.actions.parse_users import get_participants

__all__ = [
    'send_message',
    'send_comment',
    'send_reaction',
    'reply_message',
    'edit_message',
    'delete_message',
    'pin_message',
    'unpin_message',
    'search_messages',
    'forward_message',
    'read_history',
    'get_discussion',
    'get_replies',
    'read_discussion',
    'get_messages_views',
    'start_bot',
    'create_channel',
    'create_group',
    'rename_entity',
    'delete_entity',
    'set_privacy',
    'view_messages',
    'join_target',
    'leave_target',
    'add_contact',
    'block_user',
    'unblock_user',
    'set_typing',
    'get_self_info',
    'get_messages',
    'get_participants',
]
