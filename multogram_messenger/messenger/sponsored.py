"""Sponsored messages of channels and bots.

Telegram shows them in large channels and some bots, and its API terms ask
every client to do the same (https://core.telegram.org/api/terms, 3.3). They
are Telegram's own: this project adds none and earns nothing from them. An
account with Premium that turned them off gets an empty answer.

https://core.telegram.org/api/sponsored-messages
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Dict, List, Tuple

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_object
from multogram_messenger.telegram.tgnet.tl.message_entities import (
    describe_entities, render_html,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL

log = logging.getLogger(__name__)

GET = 0x3D6CE850                    # messages.getSponsoredMessages
VIEW = 0x269E3643                   # messages.viewSponsoredMessage
CLICK = 0x8235057E                  # messages.clickSponsoredMessage

#: Telegram asks clients to keep an answer for five minutes.
KEEP = 300


class SponsoredMixin:

    def _init_sponsored(self) -> None:
        self._sponsored: Dict[Tuple[str, str], Tuple[float, List[Dict[str, Any]]]] = {}
        self._sponsored_lock = threading.Lock()

    def _sponsored_get(self, session, params: Dict[str, Any]) -> Dict[str, Any]:
        target = params.get('target')
        if not target:
            return {'ok': False, 'error': 'target is required'}
        key = (session.session_id, str(target))
        with self._sponsored_lock:
            now = time.monotonic()
            self._sponsored = {k: v for k, v in self._sponsored.items() if v[0] > now}
            kept = self._sponsored.get(key)
        if kept is None:
            peer = (session.resolver or PeerResolver(session.conn)).resolve(target)
            raw = check_rpc_result(session.conn.send(
                TL.int32(GET) + TL.int32(0) + peer.to_input_peer()),
                'messages.getSponsoredMessages')
            kept = (now + KEEP, read_list(raw))
            with self._sponsored_lock:
                self._sponsored[key] = kept
        return {'ok': True, 'messages': kept[1]}

    def _sponsored_view(self, session, params: Dict[str, Any]) -> Dict[str, Any]:
        """The whole text has been on the screen."""
        return self._sponsored_tell(session, TL.int32(VIEW), params)

    def _sponsored_click(self, session, params: Dict[str, Any]) -> Dict[str, Any]:
        """The user followed its link."""
        return self._sponsored_tell(session, TL.int32(CLICK) + TL.int32(0), params)

    @staticmethod
    def _sponsored_tell(session, head: bytes, params: Dict[str, Any]) -> Dict[str, Any]:
        random_id = bytes.fromhex(str(params.get('random_id') or ''))
        if not random_id:
            return {'ok': False, 'error': 'random_id is required'}
        check_rpc_result(session.conn.send(head + TL.string(random_id)), 'sponsored message')
        return {'ok': True}


def read_list(raw: bytes) -> List[Dict[str, Any]]:
    """The messages of an answer. One that carries something unknown is left
    out: the others are still good."""
    answer = read_object(raw)
    name = answer.name if answer is not None else raw[:4].hex()
    if name == 'messages.sponsoredMessages':
        return [_describe(item) for item in answer.items('messages')
                if item.name == 'sponsoredMessage']
    if name != 'messages.sponsoredMessagesEmpty':
        log.warning('Unknown list of sponsored messages: %s', name)
    return []


def _describe(message: TLObject) -> Dict[str, Any]:
    text = message.get('message')
    entities = describe_entities(message.items('entities'), text)
    return {
        'random_id': message.get('random_id').hex(),
        'url': message.get('url'),
        'title': message.get('title'),
        'text': text,
        'text_html': render_html(text, entities) if entities else '',
        'button': message.get('button_text'),
        'recommended': message.flag('recommended'),
        'sponsor_info': message.get('sponsor_info', ''),
        'additional_info': message.get('additional_info', ''),
    }
