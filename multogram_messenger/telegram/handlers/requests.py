"""One thin wrapper per request, over ``telegram.actions``.

Every method named ``_action_<name>`` accepts ``(session, params)`` and
delegates to the matching helper in ``telegram.actions``. The
wrappers exist solely to:

* normalize loose parameter shapes (single value / comma-separated /
  list, frontend aliases like ``q`` for ``query``);
* fail fast with a structured error when a required field is missing;
* pump the result into the per-session message cache when the underlying
  action returns a slice of messages, so future reply enrichment hits
  the cache instead of paying for an RPC.
"""

from __future__ import annotations

import json
from typing import Any, Dict, Optional

from multogram_messenger.telegram.session.model import TelegramSession


class ActionHandlersMixin:
    """All ``_action_*`` thin wrappers."""

    # ------------------------------------------------------------------
    # Messaging
    # ------------------------------------------------------------------

    # Parameters that address a specific existing message. Their presence on a
    # ``send_message`` call signals the caller meant to comment/reply, since
    # ``send_message`` composes a brand-new message and ignores them.
    _MESSAGE_SELECTOR_KEYS = (
        'msg_id', 'message_id', 'date', 'search_text', 'keywords',
        'reply_to', 'reply_to_msg_id',
    )

    def _safe_peer_type(self, sess: TelegramSession,
                        target: str) -> Optional[str]:
        """Resolve ``target`` to a peer_type, tolerating failures.

        Prefers the resolver cache; falls back to a live resolve. Returns
        ``None`` when the target cannot be resolved — callers degrade to a
        generic guidance message rather than raising on the error path.
        """
        peer_type = sess.resolver.cached_peer_type(target)
        if peer_type:
            return peer_type
        try:
            return sess.resolver.resolve(target).peer_type
        except Exception:
            return None

    def _guard_send_message(self, sess: TelegramSession,
                            params: Dict[str, Any]
                            ) -> Optional[Dict[str, Any]]:
        """Detect ``send_message`` misuse and return a guidance error, or None.

        ``send_message`` posts a standalone message. When the caller also
        supplied a message selector (msg_id / date / search_text / keywords /
        reply_to) they almost certainly wanted to respond to an existing
        message: on a channel that means commenting under the post
        (``send_comment``); on a user chat or group that means
        replying to it (``reply_message``).
        """
        from multogram_messenger.telegram.actions import build_action_error
        if not any(params.get(k) for k in self._MESSAGE_SELECTOR_KEYS):
            return None
        target = params.get('target', '')
        peer_type = self._safe_peer_type(sess, target)
        if peer_type == 'channel':
            return build_action_error('USE_SEND_COMMENT', target=target)
        return build_action_error(
            'USE_REPLY_MESSAGE', target=target, peer_type=peer_type,
        )

    def _action_send_message(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            send_message, build_action_error,
        )
        target = params.get('target', '')
        text = params.get('text', '')
        mode = params.get('mode', 'text')
        content = params.get('content')
        html = bool(params.get('html', False))
        disable_inline = bool(params.get('disable_inline', False))
        if not target:
            return build_action_error('TARGET_REQUIRED')
        guidance = self._guard_send_message(sess, params)
        if guidance:
            return guidance
        return send_message(sess.conn, target, text, resolver=sess.resolver,
                            content=content, mode=mode, html=html,
                            session_path=sess.session_file,
                            disable_inline=disable_inline)

    def _action_send_comment(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            send_comment, build_action_error,
        )
        target = params.get('target', '')
        text = params.get('text', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        mode = params.get('mode', 'text')
        content = params.get('content')
        html = bool(params.get('html', False))
        reply_to_msg_id = int(params.get('reply_to_msg_id', 0) or 0)
        if not target:
            return build_action_error('TARGET_REQUIRED')
        return send_comment(sess.conn, target, text=text,
                            resolver=sess.resolver,
                            msg_id=msg_id, date=date,
                            search_text=search_text, keywords=keywords,
                            content=content, mode=mode, html=html,
                            session_path=sess.session_file,
                            reply_to_msg_id=reply_to_msg_id)

    # ------------------------------------------------------------------
    # Discussions (comment threads under channel posts)
    # ------------------------------------------------------------------

    def _action_get_discussion(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            get_discussion, build_action_error,
        )
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        if not target:
            return build_action_error('TARGET_REQUIRED')
        return get_discussion(sess.conn, target, msg_id,
                              resolver=sess.resolver)

    def _action_get_replies(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            get_replies, build_action_error,
        )
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        if not target:
            return build_action_error('TARGET_REQUIRED')
        result = get_replies(
            sess.conn, target, msg_id,
            limit=int(params.get('limit', 50) or 50),
            offset_id=int(params.get('offset_id', 0) or 0),
            offset_date=int(params.get('offset_date', 0) or 0),
            add_offset=int(params.get('add_offset', 0) or 0),
            min_id=int(params.get('min_id', 0) or 0),
            max_id=int(params.get('max_id', 0) or 0),
            resolver=sess.resolver,
            enrich_replies=self._parse_bool(
                params.get('enrich_replies', True), default=True),
        )
        # Same cache-warming policy as ``parse_messages``: a live comment
        # answering one of these resolves its preview without an RPC.
        self._cache_messages_from_result(sess, result)
        return result

    def _action_read_discussion(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            read_discussion, build_action_error,
        )
        target = params.get('target', '')
        if not target:
            return build_action_error('TARGET_REQUIRED')
        return read_discussion(
            sess.conn, target, self._parse_message_id(params),
            int(params.get('read_max_id', 0) or 0),
            resolver=sess.resolver,
        )

    def _action_get_messages_views(self, sess: TelegramSession,
                                   params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            get_messages_views, build_action_error,
        )
        target = params.get('target', '')
        if not target:
            return build_action_error('TARGET_REQUIRED')
        msg_ids = self._parse_int_list(params.get('msg_ids')
                                       or params.get('message_ids')
                                       or params.get('ids')) or []
        return get_messages_views(
            sess.conn, target, msg_ids, resolver=sess.resolver,
            increment=self._parse_bool(params.get('increment', False),
                                       default=False),
        )

    def _action_reply_message(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import (
            reply_message, build_action_error,
        )
        target = params.get('target', '')
        text = params.get('text', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        mode = params.get('mode', 'text')
        content = params.get('content')
        html = bool(params.get('html', False))
        if not target:
            return build_action_error('TARGET_REQUIRED')
        return reply_message(sess.conn, target, text=text,
                             resolver=sess.resolver,
                             msg_id=msg_id, date=date,
                             search_text=search_text, keywords=keywords,
                             content=content, mode=mode, html=html,
                             session_path=sess.session_file)

    def _action_send_reaction(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import send_reaction
        target = params.get('target', '')
        emoji = params.get('emoji', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        custom_emoji_id = int(params.get('custom_emoji_id', 0) or 0)
        big = bool(params.get('big', False))
        if not target:
            return {'success': False, 'error': 'target is required'}
        return send_reaction(sess.conn, target, emoji=emoji,
                             custom_emoji_id=custom_emoji_id,
                             msg_id=msg_id, date=date,
                             search_text=search_text, keywords=keywords,
                             big=big, resolver=sess.resolver)

    def _action_forward_message(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import forward_message
        source = params.get('source', '') or params.get('target', '')
        dest = params.get('destination', '') or params.get('dest', '')
        msg_id = self._parse_message_id(params)
        msg_ids = params.get('msg_ids')
        if isinstance(msg_ids, str):
            msg_ids = [int(x.strip()) for x in msg_ids.split(',') if x.strip()]
        elif isinstance(msg_ids, int):
            msg_ids = [msg_ids]
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        silent = bool(params.get('silent', False))
        drop_author = bool(params.get('drop_author', False))
        if not source or not dest:
            return {'ok': False, 'error': 'source and destination are required'}
        return forward_message(sess.conn, source, dest,
                               resolver=sess.resolver,
                               msg_id=msg_id, msg_ids=msg_ids,
                               date=date, search_text=search_text,
                               keywords=keywords,
                               silent=silent, drop_author=drop_author)

    def _action_edit_message(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import edit_message
        target = params.get('target', '')
        text = params.get('text', '')
        content = params.get('content')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        html = bool(params.get('html', False))
        no_webpage = bool(params.get('no_webpage', False))
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return edit_message(sess.conn, target, text=text,
                            resolver=sess.resolver,
                            msg_id=msg_id, date=date,
                            search_text=search_text, keywords=keywords,
                            no_webpage=no_webpage, html=html,
                            content=content)

    def _action_delete_message(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import delete_message
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        revoke = self._parse_bool(params.get('revoke', True), default=True)

        # ``msg_ids`` accepts list, comma-separated string, or single int.
        raw_ids = (params.get('msg_ids')
                   or params.get('message_ids')
                   or params.get('ids'))
        msg_ids = self._parse_int_list(raw_ids)

        if not target:
            return {'ok': False, 'error': 'target is required'}
        return delete_message(
            sess.conn, target, resolver=sess.resolver,
            msg_id=msg_id, msg_ids=msg_ids, date=date,
            search_text=search_text, keywords=keywords, revoke=revoke,
        )

    def _action_pin_message(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import pin_message
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        silent = self._parse_bool(params.get('silent', True), default=True)
        pm_oneside = self._parse_bool(
            params.get('pm_oneside', False), default=False
        )
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return pin_message(
            sess.conn, target, resolver=sess.resolver,
            msg_id=msg_id, date=date,
            search_text=search_text, keywords=keywords,
            silent=silent, pm_oneside=pm_oneside,
        )

    def _action_unpin_message(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import unpin_message
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        date = self._parse_post_date(params)
        search_text = params.get('search_text', '')
        keywords = self._parse_keywords(params.get('keywords'))
        silent = self._parse_bool(params.get('silent', True), default=True)
        pm_oneside = self._parse_bool(
            params.get('pm_oneside', False), default=False
        )
        unpin_all = self._parse_bool(
            params.get('unpin_all', False), default=False
        )
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return unpin_message(
            sess.conn, target, resolver=sess.resolver,
            msg_id=msg_id, date=date,
            search_text=search_text, keywords=keywords,
            silent=silent, pm_oneside=pm_oneside, unpin_all=unpin_all,
        )

    def _action_search_messages(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import search_messages
        target = params.get('target', '')
        # The query field accepts the friendly aliases used elsewhere in
        # the module (search_text / q / text).
        query = (params.get('query')
                 or params.get('search_text')
                 or params.get('q')
                 or params.get('text')
                 or '')
        keywords = self._parse_keywords(params.get('keywords'))
        # Cap limit at the server's ceiling so accidental ``limit=10000``
        # from the frontend doesn't sail off into clamp territory.
        limit = int(params.get('limit', 20) or 20)
        offset_id = int(params.get('offset_id', 0) or 0)
        add_offset = int(params.get('add_offset', 0) or 0)
        min_date = int(params.get('min_date', 0) or 0)
        max_date = int(params.get('max_date', 0) or 0)
        min_id = int(params.get('min_id', 0) or 0)
        max_id = int(params.get('max_id', 0) or 0)
        filter_value = (params.get('filter')
                        or params.get('filter_type')
                        or '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        result = search_messages(
            sess.conn, target, query=str(query),
            resolver=sess.resolver, limit=limit,
            offset_id=offset_id, add_offset=add_offset,
            min_date=min_date, max_date=max_date,
            min_id=min_id, max_id=max_id,
            filter=filter_value, keywords=keywords,
        )
        # Same cache-warming policy as ``parse_messages`` — anything the
        # user searched is fair game for a live reply lookup.
        self._cache_messages_from_result(sess, result)
        return result

    # ------------------------------------------------------------------
    # Bots
    # ------------------------------------------------------------------

    def _action_get_bot_buttons(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.get_bot_buttons import (
            get_bot_buttons,
        )
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        limit = int(params.get('limit', 10) or 10)
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return get_bot_buttons(sess.conn, target, msg_id=msg_id,
                               limit=limit, resolver=sess.resolver)

    def _action_click_button(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.bot_actions import (
            click_button,
        )
        target = params.get('target', '')
        msg_id = self._parse_message_id(params)
        button_data = params.get('button_data', b'')
        button_text = params.get('button_text', '')
        button_index = int(params.get('button_index', -1) or -1)
        limit = int(params.get('limit', 10) or 10)
        if isinstance(button_data, str) and button_data:
            # Support hex-encoded data from frontend.
            try:
                button_data = bytes.fromhex(button_data)
            except ValueError:
                button_data = button_data.encode('utf-8')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return click_button(
            sess.conn, target,
            msg_id=msg_id, button_data=button_data,
            button_text=button_text, button_index=button_index,
            limit=limit, game=self._flag(params.get('game')),
            password=str(params.get('password') or ''),
            resolver=sess.resolver)

    @staticmethod
    def _flag(value: Any) -> bool:
        """A boolean parameter that may arrive as a string."""
        if isinstance(value, str):
            return value.strip().lower() in ('1', 'true', 'yes', 'on')
        return bool(value)

    def _action_get_inline_results(self, sess: TelegramSession,
                                   params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.inline_query import (
            get_inline_bot_results,
        )
        bot = params.get('bot', '')
        if not bot:
            return {'ok': False, 'error': 'bot is required'}
        return get_inline_bot_results(
            sess.conn, bot, params.get('target') or bot,
            query=str(params.get('query') or ''),
            offset=str(params.get('offset') or ''),
            resolver=sess.resolver)

    def _action_send_inline_result(self, sess: TelegramSession,
                                   params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.inline_query import (
            send_inline_result,
        )
        target = params.get('target', '')
        query_id = params.get('query_id')
        result_id = params.get('result_id')
        if not target or not query_id or result_id in (None, ''):
            return {'ok': False,
                    'error': 'target, query_id and result_id are required'}
        return send_inline_result(
            sess.conn, target, int(query_id), str(result_id),
            reply_to_msg_id=int(params.get('reply_to') or 0),
            hide_via=self._flag(params.get('hide_via')),
            resolver=sess.resolver)

    def _action_share_phone(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.bot_requests import (
            share_phone,
        )
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return share_phone(sess.conn, target,
                           reply_to_msg_id=int(params.get('reply_to') or 0),
                           resolver=sess.resolver)

    def _action_send_location(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.bot_requests import (
            send_location,
        )
        target = params.get('target', '')
        if not target or params.get('latitude') in (None, '') \
                or params.get('longitude') in (None, ''):
            return {'ok': False,
                    'error': 'target, latitude and longitude are required'}
        return send_location(
            sess.conn, target, float(params['latitude']),
            float(params['longitude']),
            accuracy=int(float(params.get('accuracy') or 0)),
            reply_to_msg_id=int(params.get('reply_to') or 0),
            resolver=sess.resolver)

    def _action_send_requested_peers(self, sess: TelegramSession,
                                     params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.bot_requests import (
            send_requested_peers,
        )
        target = params.get('target', '')
        peers = params.get('peers') or []
        if isinstance(peers, (str, int)):
            peers = [p.strip() for p in str(peers).split(',') if p.strip()]
        msg_id = self._parse_message_id(params)
        if not target or not msg_id or params.get('button_id') is None:
            return {'ok': False,
                    'error': 'target, msg_id and button_id are required'}
        return send_requested_peers(
            sess.conn, target, msg_id, int(params['button_id']), peers,
            resolver=sess.resolver)

    def _action_start_bot(self, sess: TelegramSession,
                          params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import start_bot
        target = params.get('target', '')
        start_param = params.get('start_param', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return start_bot(sess.conn, target, start_param=start_param,
                         resolver=sess.resolver)

    # ------------------------------------------------------------------
    # Entity management
    # ------------------------------------------------------------------

    def _action_create_channel(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import create_channel
        title = params.get('title', '')
        if not title:
            return {'ok': False, 'error': 'title is required'}
        return create_channel(
            sess.conn, title,
            about=params.get('about', ''),
            username=params.get('username', ''),
            photo=params.get('photo', ''),
            session_path=sess.session_file,
            resolver=sess.resolver,
            reactions=params.get('reactions'))

    def _action_create_group(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import create_group
        title = params.get('title', '')
        if not title:
            return {'ok': False, 'error': 'title is required'}
        return create_group(
            sess.conn, title,
            about=params.get('about', ''),
            username=params.get('username', ''),
            photo=params.get('photo', ''),
            session_path=sess.session_file,
            resolver=sess.resolver,
            reactions=params.get('reactions'))

    def _action_rename_entity(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import rename_entity
        target = params.get('target', '')
        new_title = str(params.get('new_title') or '').strip()
        # Optional: the chat's public @username, set on its own or with the title.
        new_username = str(params.get('new_username') or '').strip()
        if not target or not (new_title or new_username):
            return {'ok': False, 'error': 'target and new_title or new_username are required'}
        return rename_entity(sess.conn, target, new_title,
                             resolver=sess.resolver, username=new_username)

    def _action_get_entity_info(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        """Resolve and describe a Telegram entity (user / chat / channel).

        Two ways to address the target:

          * Explicit indicator — pass exactly one of ``id``, ``phone``,
            ``username``, ``name``, ``url``. Skips auto-detection and
            uses the matching resolver path directly. Best when the
            caller already knows what kind of identifier it has.

          * Auto-detect — pass ``target`` (legacy behaviour). The
            resolver inspects the value and picks an indicator. Use
            this for free-form input (e.g. user-typed search box).

        Link handling covers every shape the frontend may forward:

          * ``t.me/+hash`` / ``t.me/joinchat/<hash>`` — invite previews
            via ``messages.checkChatInvite`` (no join performed).
          * ``t.me/<username>`` (with or without message id) — public
            user / bot / channel / supergroup via
            ``contacts.resolveUsername``.
          * ``t.me/c/<id>`` (with or without message id) — private
            channel by raw id; the resolver searches the account's
            dialogs and returns a clean ``CHANNEL_NOT_ACCESSIBLE``
            error when the account is not a member.

        On resolver failures (peer not found / not accessible / bad
        input) the response is a structured ``{ success: false,
        error, error_code }`` envelope rather than a wire-level
        ``USER_ID_INVALID`` — the downstream entity probe only runs
        once we know the resolver yielded a usable peer.
        """
        from multogram_messenger.telegram.actions.peer import parse_target
        from multogram_messenger.telegram.actions.entity_info import (
            get_invite_info, get_entity_info as build_entity_info,
        )

        # Explicit indicator dispatch. The order here defines precedence
        # when more than one is provided; usually the caller passes only
        # one. ``url`` is checked before ``id`` because a t.me link with
        # a numeric private-channel id should still go through the link
        # parser to extract the message id.
        indicator_kinds = ("url", "username", "phone", "id", "name")
        explicit_kind = next(
            (k for k in indicator_kinds if params.get(k) not in (None, "")),
            None,
        )

        def _build_error(exc: Exception,
                         default_code: str = "RESOLVE_FAILED") -> Dict[str, Any]:
            """Turn an exception raised by the resolver / RPC layer
            into the structured response shape the frontend expects.

            Looks for, in priority order:
              1. ``exc.error_code`` — explicitly set by the resolver
                 (e.g. ``CHANNEL_NOT_ACCESSIBLE``).
              2. The symbolic code Telegram returned in
                 ``ActionError.message`` (``USER_ID_INVALID``,
                 ``CHANNEL_INVALID``, ``FLOOD_WAIT_<n>``, ...). Picks
                 the first ``UPPER_SNAKE_CASE`` token from the message
                 so a ``"FLOOD_WAIT_30"`` surfaces as
                 ``"FLOOD_WAIT_30"`` and not ``"RESOLVE_FAILED"``.
              3. ``default_code`` as the fallback.
            """
            code = getattr(exc, "error_code", None)
            if not code:
                msg_attr = getattr(exc, "message", None) or str(exc)
                import re as _re
                m = _re.search(r"\b([A-Z][A-Z0-9_]{3,})\b", msg_attr)
                if m:
                    code = m.group(1)
            code = code or default_code
            return {
                "success":    False,
                "error":      str(exc),
                "error_code": code,
            }

        msg_id = 0  # parsed out of the URL when present

        if explicit_kind:
            value = params[explicit_kind]
            try:
                # ``url`` may carry an invite hash → checkChatInvite path.
                if explicit_kind == "url":
                    parsed = parse_target(str(value).strip())
                    if parsed["kind"] == "invite":
                        return get_invite_info(sess.conn, parsed["value"])
                    # Carry through any message id the URL referenced
                    # so the caller can correlate the entity probe
                    # with the specific message the link points at.
                    msg_id = parsed.get("msg_id") or 0
                peer = sess.resolver.resolve_indicator(explicit_kind, value)
            except ValueError as e:
                return _build_error(e)
            except Exception as e:
                # MTProto / parser failures from inside the resolver
                # — keep the action contract uniform: never re-raise.
                self.logger.warning(
                    "[telegram] get_entity_info resolver error for "
                    f"{explicit_kind}={value!r}: {e}"
                )
                return _build_error(e)
            try:
                info = build_entity_info(sess.conn, peer)
            except Exception as e:
                return _build_error(e, default_code="ENTITY_INFO_FAILED")
            if msg_id:
                info["msg_id"] = msg_id
            self._attach_user_available_reactions(sess, info)
            self._attach_default_reactions_limit(sess, info)
            return info

        # Legacy path — free-form target with auto-detection.
        target = params.get('target', '')
        if not target:
            return {
                'success': False,
                'error': ('Provide one of: id, phone, username, name, url, '
                          'or target'),
                'error_code': 'MISSING_INDICATOR',
            }

        try:
            parsed = parse_target(target)
        except ValueError as e:
            return _build_error(e, default_code="INVALID_TARGET")

        if parsed["kind"] == "invite":
            return get_invite_info(sess.conn, parsed["value"])

        msg_id = parsed.get("msg_id") or 0
        try:
            peer = sess.resolver.resolve(target)
        except ValueError as e:
            return _build_error(e)
        except Exception as e:
            self.logger.warning(
                f"[telegram] get_entity_info resolver error for "
                f"target={target!r}: {e}"
            )
            return _build_error(e)

        try:
            info = build_entity_info(sess.conn, peer)
        except Exception as e:
            return _build_error(e, default_code="ENTITY_INFO_FAILED")
        if msg_id:
            info["msg_id"] = msg_id
        self._attach_user_available_reactions(sess, info)
        self._attach_default_reactions_limit(sess, info)
        return info

    def _ensure_global_reactions_catalog(
        self, sess: TelegramSession,
    ) -> Optional[Dict[str, Any]]:
        """Return the cached ``messages.getAvailableReactions`` catalog,
        lazy-fetching it once per session when it hasn't been primed
        by ``web_start_session``. Returns ``None`` only when even the
        lazy fetch failed — callers degrade to leaving the response
        field absent / unchanged in that case.
        """
        if sess.available_reactions is not None:
            return sess.available_reactions
        try:
            from multogram_messenger.telegram.actions.available_reactions import (
                get_available_reactions,
            )
            with sess.lock:
                fetched = get_available_reactions(sess.conn, hash_val=0)
            # Drop bookkeeping fields before caching — keep just the
            # ``ChatReactions``-shaped envelope.
            sess.available_reactions = {
                "type":      fetched.get("type", "some"),
                "reactions": list(fetched.get("reactions") or []),
            }
            return sess.available_reactions
        except Exception as exc:
            self.logger.info(
                f"[telegram] available_reactions lazy fetch failed: {exc}"
            )
            return None

    def _attach_user_available_reactions(self, sess: TelegramSession,
                                         info: Dict[str, Any]) -> None:
        """Inject the global reaction catalog onto an
        ``get_entity_info`` response when the wire-level
        ``available_reactions`` doesn't already carry a concrete
        emoji list:

        * **user** (1-on-1) — Telegram exposes no per-peer setting at
          all; the picker the official client renders is always built
          from ``messages.getAvailableReactions``. We unconditionally
          stamp the global catalog onto user responses.
        * **channel / chat with** ``type: "all"`` — ``channelFull``
          ships only the marker ``ChatReactionsAll``, NOT the actual
          reactions list. Frontends should never have to interpret
          that marker — they want the same emoji array a user-peer
          response carries. We expand the marker by replacing the
          ``available_reactions`` field with the cached global
          catalog. The original ``allow_user_reactions`` flag is
          preserved as metadata so the renderer can still tell
          "wide-open by admin" from "explicit subset".
        * **channel / chat with** ``type: "some"`` / ``"none"`` — the
          wire already specifies an explicit set (or "no reactions");
          left untouched.

        Lazy-fetches the global catalog the first time it's needed
        (it may not have been primed yet). Failures are
        swallowed — a missing field is preferable to a hard error
        when all the surrounding info parsed cleanly.
        """
        if not isinstance(info, dict):
            return
        peer_type = info.get("type")
        if peer_type not in ("user", "channel", "chat"):
            return

        if peer_type == "user":
            catalog = self._ensure_global_reactions_catalog(sess)
            if catalog is None:
                return
            info["available_reactions"] = catalog
            return

        # channel / chat: only expand the "all" marker.
        current = info.get("available_reactions")
        if not isinstance(current, dict) or current.get("type") != "all":
            return

        catalog = self._ensure_global_reactions_catalog(sess)
        if catalog is None:
            return

        # Preserve the original "allow_user_reactions" hint so the
        # frontend can still distinguish admin-wide-open from an
        # explicit subset; everything else is replaced with the
        # materialised emoji list.
        allow_user = bool(current.get("allow_user_reactions"))
        info["available_reactions"] = {
            "type":      catalog.get("type", "some"),
            "reactions": list(catalog.get("reactions") or []),
            "allow_user_reactions": allow_user,
            # Tag the source so frontends that want to know the
            # original wire intent can still discriminate.
            "expanded_from": "all",
        }

    def _resolve_default_reactions_limit(
        self, sess: TelegramSession,
    ) -> Optional[int]:
        """Return the cached ``reactions_uniq_max`` default for the
        calling account, lazily fetching ``help.getAppConfig`` if it
        hasn't been primed yet.

        The result is a plain int (the non-Premium default; Telegram
        Premium accounts get a higher cap but we don't currently
        differentiate). ``None`` is returned only when even the
        lazy fetch failed — callers should fall back to a sensible
        hard-coded default in that case.
        """
        config = self._session_app_config(sess)
        if config is None:
            return None
        value = config.get("reactions_uniq_max")
        return value if isinstance(value, int) and value > 0 else None

    def _session_app_config(
        self, sess: TelegramSession, fresh: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """The session's ``help.getAppConfig``, fetched once and cached.

        ``fresh`` fetches it again even when it is cached, for a value
        that can change while the session is open (an account frozen
        mid-session). None when it could not be fetched.
        """
        if sess.app_config is None or fresh:
            try:
                from multogram_messenger.telegram.actions.app_config import (
                    get_app_config,
                )
                with sess.lock:
                    fetched = get_app_config(sess.conn, hash_val=0)
                if fetched and not fetched.get("not_modified"):
                    sess.app_config = fetched
            except Exception as exc:
                self.logger.info(
                    f"[telegram] app_config fetch failed: {exc}"
                )
                if sess.app_config is None:
                    return None
        return sess.app_config if isinstance(sess.app_config, dict) else None

    # Hard fallback if even the lazy ``help.getAppConfig`` fetch
    # can't recover the live default (e.g. session got disconnected
    # during the probe). Matches what the Android client uses as its
    # baked-in default — keeps the contract "always an int" honest.
    _FALLBACK_REACTIONS_UNIQ_MAX: int = 11

    def _attach_default_reactions_limit(
        self, sess: TelegramSession, info: Dict[str, Any],
    ) -> None:
        """Ensure ``reactions_limit`` is always an int on the
        ``get_entity_info`` response.

        * Channel / supergroup / basic-chat peers — the per-peer
          custom cap is already stamped onto ``info`` by the parser
          when the chat configured one; we only overwrite the
          ``None`` placeholder with the global default.
        * User peers — there is no per-peer cap, so we always emit
          the global default.

        The frontend now gets a stable ``reactions_limit: int``
        contract across every peer type, matching the cap the
        official client actually enforces.
        """
        if not isinstance(info, dict):
            return
        if info.get("reactions_limit") is not None:
            # The parser already lifted a custom cap off the wire —
            # keep it as-is.
            return
        default = self._resolve_default_reactions_limit(sess)
        if default is None:
            default = self._FALLBACK_REACTIONS_UNIQ_MAX
        info["reactions_limit"] = default

    def _action_remove_entity(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import delete_entity
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return delete_entity(sess.conn, target, resolver=sess.resolver)

    # ------------------------------------------------------------------
    # Parsing
    # ------------------------------------------------------------------

    def _action_parse_messages(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import get_messages
        from multogram_messenger.telegram.actions.read_history import (
            read_history,
        )
        target = params.get('target', '')
        limit = int(params.get('limit', 10) or 10)
        # Slice anchor & range — proxied straight through to
        # messages.getHistory so the frontend can paginate / window by
        # ID or date the same way the official client does.
        offset_id = int(params.get('offset_id', 0) or 0)
        offset_date = int(params.get('offset_date', 0) or 0)
        add_offset = int(params.get('add_offset', 0) or 0)
        min_id = int(params.get('min_id', 0) or 0)
        max_id = int(params.get('max_id', 0) or 0)
        mark_read = self._parse_bool(params.get('mark_read', False),
                                     default=False)
        # Reply previews cost one extra batched RPC. On by default
        # because every modern Telegram client renders them; the
        # frontend can opt out with ``enrich_replies: false`` for
        # latency-sensitive fetches (e.g. quick polling).
        enrich_replies = self._parse_bool(
            params.get('enrich_replies', True), default=True
        )
        # Read marks need a second RPC (messages.getPeerDialogs). Same
        # default policy as enrich_replies — modern UIs render the
        # ✓/✓✓ checkmarks so the extra round-trip is usually worth it.
        include_read_marks = self._parse_bool(
            params.get('include_read_marks', True), default=True
        )
        if not target:
            return {'ok': False, 'error': 'target is required'}
        result = get_messages(
            sess.conn, target, limit=limit,
            offset_id=offset_id, offset_date=offset_date,
            add_offset=add_offset, min_id=min_id, max_id=max_id,
            resolver=sess.resolver, enrich_replies=enrich_replies,
            include_read_marks=include_read_marks,
        )
        # Pump the slice into the per-session message cache so any later
        # push event whose reply_to_msg_id points into this window
        # resolves from cache without touching the network. Also
        # captures the embedded reply parents (the `reply_to` block on
        # each replier carries id / text / peer / from for the parent),
        # which are ordinarily older than the slice itself and would
        # otherwise have to be re-fetched on the listener path.
        self._cache_messages_from_result(sess, result)
        if mark_read:
            try:
                read_history(sess.conn, target, max_id=0,
                             resolver=sess.resolver)
            except Exception:
                pass
        return result

    def _action_parse_users(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import get_participants
        target = params.get('target', '')
        limit = int(params.get('limit', 200) or 200)
        offset = int(params.get('offset', 0) or 0)
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return get_participants(sess.conn, target, limit=limit,
                                offset=offset, resolver=sess.resolver)

    # ------------------------------------------------------------------
    # Account / privacy
    # ------------------------------------------------------------------

    def _action_edit_profile(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.edit_profile import (
            edit_profile,
        )
        # The `fields` control chooses WHICH profile attributes to write; the
        # ones left out keep their current values. That choice is applied
        # here, where the parameter has already been resolved, and not at the
        # point where the payload is assembled: a field list computed at
        # runtime is still an unresolved reference there, matches no field
        # name, and strips the whole payload — leaving a call that names a
        # value to write and writes nothing.
        #
        # A `fields` the action carries but leaves empty selects NOTHING: the
        # action is there for its personal channel alone. Reading it as "no
        # selection, apply every value" handed over every empty field of the
        # form -- and an empty photo deletes every profile photo. Only a
        # call that names no `fields` at all keeps applying the values it gives.
        selected = self._parse_selection(params.get('fields'))
        if selected is None and params.get('fields') is not None:
            selected = []

        def chosen(name: str) -> Any:
            if selected is not None and name not in selected:
                return None
            return params.get(name)

        # The personal channel, in the action's additional settings: set
        # while its switch is on -- an index among the account's own
        # entities, or the channel's id / @username / link; empty takes it off.
        personal_channel = None
        if self._parse_bool(params.get('set_personal_channel', False), default=False):
            personal_channel = params.get('personal_channel')
            if personal_channel is None:
                personal_channel = ''

        return edit_profile(
            sess.conn,
            first_name=chosen('first_name'),
            last_name=chosen('last_name'),
            about=chosen('about'),
            username=chosen('username'),
            photo=chosen('photo'),
            session_path=sess.session_file,
            # What an empty photo removes: every photo (default) or only
            # the avatar shown now, so the previous one shows again.
            photo_clear=str(params.get('photo_clear') or 'all'),
            personal_channel=personal_channel,
            resolver=sess.resolver,
        )

    def _action_change_privacy(self, sess: TelegramSession,
                               params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import set_privacy
        key = params.get('key', '')
        value = params.get('value', '')
        if not key or not value:
            return {'ok': False, 'error': 'key and value are required'}
        return set_privacy(sess.conn, key, value)

    def _action_get_account_info(self, sess: TelegramSession,
                                 params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import get_self_info
        info = get_self_info(sess.conn)
        resolver = getattr(sess, 'resolver', None)
        if resolver is not None:
            resolver.remember_self(info.get('user'))
        # Where and as what this session talks to Telegram: its home DC
        # and the device / app it introduced itself as.
        dc = getattr(sess.conn, 'dc', None)
        if dc is not None:
            info['dc_id'] = getattr(dc, 'id', None)
        profile = getattr(sess.conn, 'profile', None)
        if profile is not None:
            info['device'] = {
                'device_model': getattr(profile, 'device_model', None),
                'system_version': getattr(profile, 'system_version', None),
                'app_version': getattr(profile, 'app_version', None),
                'lang_code': getattr(profile, 'lang_code', None),
                'layer': getattr(profile, 'layer', None),
            }
        # Whether Telegram has frozen the account: {since, until,
        # appeal_url} (unixtimes; `until` is when it is deleted unless an
        # appeal is accepted), or None. Read afresh, because a freeze can
        # land while the session is open.
        from multogram_messenger.telegram.actions.app_config import (
            account_freeze,
        )
        config = self._session_app_config(sess, fresh=True)
        info['frozen'] = account_freeze(config)
        return info

    def _action_get_privacy_settings(self, sess: TelegramSession,
                                     params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.privacy import (
            get_all_privacy, get_privacy,
        )
        key = params.get('key', '')
        if not key or key.lower() == 'all':
            return get_all_privacy(sess.conn)
        return get_privacy(sess.conn, key)

    # ------------------------------------------------------------------
    # User actions
    # ------------------------------------------------------------------

    def _action_join_target(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import join_target
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return join_target(sess.conn, target, resolver=sess.resolver)

    def _action_leave_target(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import leave_target
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return leave_target(sess.conn, target, resolver=sess.resolver,
                            session_path=sess.session_file)

    def _action_view_messages(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import view_messages
        target = params.get('target', '')
        limit = int(params.get('limit', 10) or 10)
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return view_messages(sess.conn, target, limit=limit,
                             resolver=sess.resolver)

    def _action_add_contact(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import add_contact
        target = params.get('target', '')
        first_name = params.get('first_name', '')
        last_name = params.get('last_name', '')
        phone = params.get('phone', '')
        if not target or not first_name:
            return {'ok': False, 'error': 'target and first_name are required'}
        return add_contact(sess.conn, target, first_name=first_name,
                           last_name=last_name, phone=phone,
                           resolver=sess.resolver)

    def _action_block_user(self, sess: TelegramSession,
                           params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import block_user
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return block_user(sess.conn, target, resolver=sess.resolver)

    def _action_unblock_user(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import unblock_user
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return unblock_user(sess.conn, target, resolver=sess.resolver)

    def _action_set_typing(self, sess: TelegramSession,
                           params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import set_typing
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return set_typing(sess.conn, target, resolver=sess.resolver)

    def _action_read_history(self, sess: TelegramSession,
                             params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions import read_history
        target = params.get('target', '')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        # Up to the newest message the reader has actually seen; 0 (the
        # default) reads the whole history.
        try:
            max_id = max(0, int(params.get('max_id', 0) or 0))
        except (TypeError, ValueError):
            return {'ok': False, 'error': 'max_id must be an integer',
                    'error_code': 'INVALID_PARAM'}
        return read_history(sess.conn, target, max_id=max_id,
                            resolver=sess.resolver)

    def _action_delete_chat(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.delete_chat import (
            delete_chat,
        )
        target = params.get('target', '')
        revoke = str(params.get('revoke', '')).lower() in ('true', '1', 'yes')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        return delete_chat(sess.conn, target, revoke=revoke,
                           resolver=sess.resolver)

    # ------------------------------------------------------------------
    # Dialogs / search
    # ------------------------------------------------------------------

    def _action_get_dialogs(self, sess: TelegramSession,
                            params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.get_dialogs import (
            get_dialogs,
        )
        limit = int(params.get('limit', 30) or 30)
        folder_id = int(params.get('folder_id', 0) or 0)
        pinned_only = self._parse_bool(
            params.get('pinned_only', False), default=False
        )
        # Optional client-side filter: only dialogs with unread messages
        # (or a manual unread mark). Pagination still walks the full
        # list — see ``get_dialogs`` for the cursor semantics.
        unread_only = self._parse_bool(
            params.get('unread_only', False), default=False
        )

        # Pagination cursor — pass back the previous page's
        # ``next_offset`` triple to fetch the following slice. All three
        # default to "head of list" (``inputPeerEmpty`` + 0).
        try:
            offset_date = int(params.get('offset_date', 0) or 0)
        except (TypeError, ValueError):
            offset_date = 0
        try:
            offset_id = int(params.get('offset_id', 0) or 0)
        except (TypeError, ValueError):
            offset_id = 0
        offset_peer = params.get('offset_peer')
        if isinstance(offset_peer, str):
            try:
                offset_peer = json.loads(offset_peer)
            except (ValueError, TypeError):
                offset_peer = None
        if not isinstance(offset_peer, dict):
            offset_peer = None

        return get_dialogs(
            sess.conn, limit=limit, folder_id=folder_id,
            pinned_only=pinned_only,
            offset_date=offset_date, offset_id=offset_id,
            offset_peer=offset_peer,
            unread_only=unread_only,
            # Seed the session-shared resolver cache from every page.
            # Subsequent ``parse_messages`` / ``send_message`` calls for
            # any peer in the result then resolve the access_hash
            # without paying for another dialog scan.
            resolver=sess.resolver,
        )

    def _action_get_peer_dialogs(self, sess: TelegramSession,
                                 params: Dict[str, Any]) -> Dict[str, Any]:
        """Fetch dialog state for an explicit set of peers.

        Wraps :func:`actions.get_dialogs.get_peer_dialogs`
        (``messages.getPeerDialogs#e470bcfd``). Accepts the peer batch
        under any of the friendly aliases the rest of the module uses
        (``targets`` / ``peers`` / ``target``); a comma-separated
        string is also accepted so the same field can be reused
        verbatim from a single-target frontend control. Each entry
        may be a target string, a ``ResolvedPeer`` instance, or a
        peer descriptor dict — see ``get_peer_dialogs`` for the full
        contract.
        """
        from multogram_messenger.telegram.actions.get_dialogs import (
            get_peer_dialogs,
        )

        targets = (params.get('targets')
                   or params.get('peers')
                   or params.get('target'))
        if targets in (None, ''):
            return {'ok': False, 'error': 'targets is required'}

        # Normalize the loose shapes the frontend may emit into a list.
        # Comma-separated strings are split so a single text field can
        # carry multiple peers; a single string without commas resolves
        # as a one-element list.
        if isinstance(targets, str):
            if ',' in targets:
                targets = [t.strip() for t in targets.split(',') if t.strip()]
            else:
                targets = [targets]
        elif isinstance(targets, dict):
            # A single peer descriptor — wrap so the lower layer's loop
            # body sees a uniform list shape.
            targets = [targets]
        elif not isinstance(targets, list):
            targets = [targets]

        if not targets:
            return {'ok': False, 'error': 'targets is required'}

        backfill_missing = self._parse_bool(
            params.get('backfill_missing', True), default=True
        )

        return get_peer_dialogs(
            sess.conn, targets,
            resolver=sess.resolver,
            backfill_missing=backfill_missing,
        )

    def _action_get_dialog_filters(self, sess: TelegramSession,
                                   params: Dict[str, Any]) -> Dict[str, Any]:
        """Return the account's dialog filters (chat folders).

        Wraps ``messages.getDialogFilters`` and surfaces the parsed list
        under ``filters`` along with a ``tags_enabled`` flag the
        official client uses to render the colored tag stripe next to
        each tab.
        """
        from multogram_messenger.telegram.actions.get_dialog_filters import (
            get_dialog_filters,
        )
        return get_dialog_filters(sess.conn)

    def _action_get_top_peers(self, sess: TelegramSession,
                              params: Dict[str, Any]) -> Dict[str, Any]:
        """Fetch the account's frequently-contacted peers.

        Wraps :func:`actions.get_top_peers.get_top_peers`
        (``contacts.getTopPeers``). The ``categories`` field accepts
        either a list of category names or a comma-separated string,
        so the same field can be reused verbatim from a single-select
        frontend control without per-shape special-casing.
        """
        from multogram_messenger.telegram.actions.get_top_peers import (
            get_top_peers,
        )
        from multogram_messenger.telegram.tgnet.tl.functions.contacts import (
            GetTopPeers as _GetTopPeers,
        )

        # Categories: accept list, CSV string, single string, or
        # ``None`` (defaults to ``['correspondents']`` server-side).
        raw_categories = params.get('categories')
        if raw_categories in (None, ''):
            categories = None
        elif isinstance(raw_categories, str):
            if ',' in raw_categories:
                categories = [c.strip() for c in raw_categories.split(',')
                              if c.strip()]
            else:
                categories = [raw_categories.strip()]
        elif isinstance(raw_categories, (list, tuple)):
            categories = [str(c).strip() for c in raw_categories
                          if str(c).strip()]
        else:
            return {'ok': False,
                    'error': 'categories must be a string or list'}

        # Reject unknown category names early — the lower layer would
        # raise ValueError but the websocket dispatcher gives the
        # frontend a cleaner error envelope this way.
        if categories is not None:
            unknown = [c for c in categories
                       if c not in _GetTopPeers.CATEGORY_FLAGS]
            if unknown:
                return {'ok': False,
                        'error': f"Unknown categories: {unknown}",
                        'allowed': sorted(
                            _GetTopPeers.CATEGORY_FLAGS.keys())}

        offset = int(params.get('offset', 0) or 0)
        limit = int(params.get('limit', 100) or 100)
        hash_val = int(params.get('hash', 0) or 0)

        return get_top_peers(
            sess.conn,
            categories=categories,
            offset=offset,
            limit=limit,
            hash_val=hash_val,
            resolver=sess.resolver,
        )

    def _action_check_user_username(self, sess: TelegramSession,
                                    params: Dict[str, Any]
                                    ) -> Dict[str, Any]:
        """Probe whether ``username`` is available for the calling
        account via ``account.checkUsername``.

        Returns the structured ``{ success, username, scope,
        available }`` shape ``check_user_username`` emits. Telegram
        format / policy errors (``USERNAME_INVALID``,
        ``USERNAME_OCCUPIED``, ...) propagate as ActionError and the
        websocket layer turns them into the canonical error
        envelope.
        """
        from multogram_messenger.telegram.actions.check_username import (
            check_user_username,
        )
        username = params.get('username') or params.get('handle') or ''
        return check_user_username(sess.conn, username)

    def _action_search_entities(self, sess: TelegramSession,
                                params: Dict[str, Any]) -> Dict[str, Any]:
        from multogram_messenger.telegram.actions.search_entities import (
            search_entities,
        )
        query = params.get('query', '') or params.get('q', '') \
            or params.get('text', '')
        limit = int(params.get('limit', 20) or 20)
        include_messages = self._parse_bool(
            params.get('include_messages', True), default=True
        )
        # Optional separate cap on the global message-search slice.
        # Falls back to ``limit`` inside the action when omitted.
        messages_limit_raw = params.get('messages_limit')
        messages_limit = (int(messages_limit_raw)
                          if messages_limit_raw not in (None, '')
                          else None)
        if not str(query).strip():
            return {'ok': False, 'error': 'query is required'}
        return search_entities(
            sess.conn, query=str(query), limit=limit,
            resolver=sess.resolver,
            include_messages=include_messages,
            messages_limit=messages_limit,
        )
