"""Requests on an open session: the messenger's vocabulary.

:meth:`RequestsMixin._handlers` is the complete list of what the page may ask
for. A request that is not in it does not exist.
"""

from __future__ import annotations

import asyncio
import re
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict

from multogram_messenger.telegram.actions.errors import ActionError

# A flood limit this short is waited out once: Telegram refuses such a request
# before running it, so asking again is safe. A longer one is the user's to see.
SHORT_FLOOD_WAIT = 5

_FLOOD_WAIT = re.compile(r'FLOOD_WAIT_(\d+)')

_CANCELLED = {'ok': False, 'error': 'Cancelled', 'error_code': 'ACTION_CANCELLED'}


class RequestsMixin:

    def _init_requests(self) -> None:
        # Media has threads of its own: a screen of thumbnails must not keep
        # a message waiting.
        self._media_executor = ThreadPoolExecutor(32, thread_name_prefix='media')
        self._requests_executor = ThreadPoolExecutor(16, thread_name_prefix='request')
        self._session_handlers = self._handlers()
        self._free_handlers = {
            # These manage their own connections or need none.
            'download_media': self._handle_download_media_unlocked,
            'save_to_disk': self._handle_save_to_disk_unlocked,
            'cancel_download': self._handle_cancel_download,
        }

    def _handlers(self) -> Dict[str, Callable]:
        return {
            # Messages
            'send_message': self._action_send_message,
            'send_comment': self._action_send_comment,
            'reply_message': self._action_reply_message,
            'edit_message': self._action_edit_message,
            'delete_message': self._action_delete_message,
            'forward_message': self._action_forward_message,
            'pin_message': self._action_pin_message,
            'unpin_message': self._action_unpin_message,
            'send_reaction': self._action_send_reaction,
            'send_location': self._action_send_location,
            'parse_messages': self._action_parse_messages,
            'search_messages': self._action_search_messages,
            'view_messages': self._action_view_messages,
            'read_history': self._action_read_history,
            'set_typing': self._action_set_typing,
            # Comments under channel posts
            'get_discussion': self._action_get_discussion,
            'get_replies': self._action_get_replies,
            'read_discussion': self._action_read_discussion,
            'get_messages_views': self._action_get_messages_views,
            # Chats and people
            'get_dialogs': self._action_get_dialogs,
            'get_dialog_filters': self._action_get_dialog_filters,
            'get_peer_dialogs': self._action_get_peer_dialogs,
            'get_top_peers': self._action_get_top_peers,
            'get_entity_info': self._action_get_entity_info,
            'search_entities': self._action_search_entities,
            'parse_users': self._action_parse_users,
            'join_target': self._action_join_target,
            'leave_target': self._action_leave_target,
            'delete_chat': self._action_delete_chat,
            'create_channel': self._action_create_channel,
            'create_group': self._action_create_group,
            'rename_entity': self._action_rename_entity,
            'remove_entity': self._action_remove_entity,
            'add_contact': self._action_add_contact,
            'block_user': self._action_block_user,
            'unblock_user': self._action_unblock_user,
            # Sponsored messages (messenger.sponsored)
            'get_sponsored_messages': self._sponsored_get,
            'view_sponsored_message': self._sponsored_view,
            'click_sponsored_message': self._sponsored_click,
            # Bots
            'start_bot': self._action_start_bot,
            'get_bot_buttons': self._action_get_bot_buttons,
            'click_button': self._action_click_button,
            'get_inline_results': self._action_get_inline_results,
            'send_inline_result': self._action_send_inline_result,
            'share_phone': self._action_share_phone,
            'send_requested_peers': self._action_send_requested_peers,
            # The account
            'get_account_info': self._action_get_account_info,
            'edit_profile': self._action_edit_profile,
            'check_user_username': self._action_check_user_username,
            'get_privacy_settings': self._action_get_privacy_settings,
            'change_privacy': self._action_change_privacy,
        }

    def handles(self, action: str) -> bool:
        return action in self._session_handlers or action in self._free_handlers

    async def _dispatch_sync(self, action: str, params: Dict[str, Any]) -> Dict[str, Any]:
        """Run a request on a worker thread; protocol I/O is blocking."""
        pool = self._media_executor if action in self._free_handlers \
            else self._requests_executor
        return await asyncio.get_running_loop().run_in_executor(
            pool, self._execute_sync, action, params)

    def _execute_sync(self, action: str, params: Dict[str, Any]) -> Dict[str, Any]:
        if params.get('_cancelled'):
            return dict(_CANCELLED)
        if action in self._free_handlers:
            return self._free_handlers[action](params)
        handler = self._session_handlers.get(action)
        if handler is None:
            return {'ok': False, 'error': f'Unknown request: {action}',
                    'error_code': 'UNKNOWN_ACTION'}
        session = self._get_session(params.get('session_id') or '')
        if session is None:
            return {'ok': False, 'error': 'This account is not open',
                    'error_code': 'NO_SESSION'}
        result = self._sanitize_result(self._run(handler, session, params, action))
        if isinstance(result, dict) and 'ok' in result:
            result.setdefault('success', result.pop('ok'))
        return result

    def _run(self, handler, session, params, action: str) -> Any:
        try:
            result = handler(session, params)
            wait = _flood_wait_in(result)
        except ActionError as exc:
            wait = exc.flood_wait or 0
            if not 0 < wait <= SHORT_FLOOD_WAIT:
                raise
        if 0 < wait <= SHORT_FLOOD_WAIT:
            self.logger.info('%s: waiting out a limit of %s s', action, wait)
            time.sleep(wait + 0.5)
            result = handler(session, params)
        return result


def _flood_wait_in(result: Any) -> int:
    """The flood limit a handler answered with instead of raising it."""
    if not isinstance(result, dict) or not (
            result.get('success') is False or result.get('ok') is False):
        return 0
    found = _FLOOD_WAIT.search(f"{result.get('error_code')} {result.get('error')}")
    return int(found.group(1)) if found else 0
