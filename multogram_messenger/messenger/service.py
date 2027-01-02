"""The messenger service: everything the page can ask, behind one method.

A browser tab is a *client*: an object with an ``_client_id`` and a ``send``
coroutine (see ``server.channel``). :meth:`MessengerService.handle` answers one
message of a client; updates from Telegram are pushed to it as they arrive.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any, Dict, List, Optional

from multogram_messenger import paths, tinyasr
from multogram_messenger.telegram.actions.media_cache import get_media_cache
from multogram_messenger.telegram.actions.media_download import (
    DEFAULT_MAX_BYTES, get_download_cache, reset_dc_connections,
)
from multogram_messenger.telegram.actions.media_streamer import (
    get_http_server, get_stream_registry, shutdown_http_server,
)
from multogram_messenger.telegram.catalogue.database.sessions_db import (
    SessionsDatabase,
)
from multogram_messenger.telegram.catalogue.handlers import WebHandlersMixin
from multogram_messenger.telegram.catalogue.lifecycle import WebClientLifecycleMixin
from multogram_messenger.telegram.catalogue.speech import SpeechHandlersMixin
from multogram_messenger.telegram.handlers.requests import ActionHandlersMixin
from multogram_messenger.telegram.handlers.media import MediaHandlersMixin
from multogram_messenger.telegram.speech import (
    PACKS, SpeechRequests, SpeechService,
)
from multogram_messenger.telegram.support.parsers import SupportParsersMixin
from multogram_messenger.telegram.support.responses import SupportResponsesMixin
from multogram_messenger.telegram.updates.broadcaster import UpdatesBroadcasterMixin
from multogram_messenger.telegram.updates.enrichment import UpdatesEnrichmentMixin
from multogram_messenger.telegram.updates.seeding import UpdatesSeedingMixin
from multogram_messenger.telegram.updates.subscriptions import (
    UpdatesSubscriptionMixin,
)

from .layers import LayersMixin
from .login import LoginMixin
from .releases import ReleasesMixin
from .requests import RequestsMixin
from .sessions import SessionPoolMixin
from .sponsored import SponsoredMixin

#: Fields of a message that address it rather than describe the request.
_ENVELOPE = ('action', 'action_type', 'params')


class MessengerService(
    SessionPoolMixin,
    LayersMixin,
    ReleasesMixin,
    RequestsMixin,
    LoginMixin,
    SponsoredMixin,
    # The Telegram side, one mixin per concern.
    SupportParsersMixin,
    SupportResponsesMixin,
    ActionHandlersMixin,
    MediaHandlersMixin,
    UpdatesSubscriptionMixin,
    UpdatesBroadcasterMixin,
    UpdatesEnrichmentMixin,
    UpdatesSeedingMixin,
    WebClientLifecycleMixin,
    SpeechHandlersMixin,
    WebHandlersMixin,
):

    module_name = 'telegram'

    def __init__(self, cache_limit: int = DEFAULT_MAX_BYTES,
                 failed_update: bool = False) -> None:
        """
        Args:
            failed_update: This launch was to bring a newer version and did not.
        """
        self.logger = logging.getLogger('multogram_messenger')
        self._cache_limit = cache_limit
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._sessions_db = SessionsDatabase(paths.CATALOGUE_FILE)
        self._updates_listeners: Dict[str, Any] = {}
        self._updates_subscribers: Dict[str, Dict[str, Any]] = {}
        self._updates_lock = threading.RLock()
        self._eager_fetch_semaphore: Optional[asyncio.Semaphore] = None
        self._init_sessions()
        self._init_requests()
        self._init_layers()
        self._init_releases(failed_update)
        self._init_login()
        self._init_sponsored()
        # For a language several packs know, the first one is taken.
        self._speech = SpeechService(paths.SPEECH_DIR, packs=(*tinyasr.PACKS, *PACKS),
                                     runtimes=[tinyasr.TinyAsrRuntime()])
        self._speech_answers = SpeechRequests(self._speech)

    # ----------------------------------------------------------- lifecycle

    async def start(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._eager_fetch_semaphore = asyncio.Semaphore(6)
        get_media_cache().clear()
        get_download_cache(max_bytes=self._cache_limit)
        await get_http_server().start()
        await self._sessions_db.initialise()
        self._layers_watch = asyncio.create_task(self._watch_layers())
        self._releases_tidying = asyncio.create_task(self._tidy_releases())

    async def stop(self) -> None:
        for task in (self._layers_watch, self._releases_tidying):
            if task is not None:
                task.cancel()
        await asyncio.to_thread(self._updater.close)
        with self._updates_lock:
            listeners = list(self._updates_listeners.values())
            self._updates_listeners.clear()
            self._updates_subscribers.clear()
        for listener in listeners:
            listener.stop()
        self._close_login()
        await asyncio.to_thread(self._speech.close)
        get_stream_registry().abandon_all()
        await shutdown_http_server()
        await asyncio.to_thread(self._close_all_sessions)
        reset_dc_connections()
        get_media_cache().clear()
        self._requests_executor.shutdown(wait=False, cancel_futures=True)
        self._media_executor.shutdown(wait=False, cancel_futures=True)

    def _speech_requests(self):
        return self._speech_answers

    async def accounts(self, ids=None) -> List[Dict[str, Any]]:
        """The catalogue, whole or the entries of ``ids``."""
        if isinstance(ids, list) and ids:
            return await self._sessions_db.get_many(ids)
        return await self._sessions_db.list_sessions()

    # ------------------------------------------------------------ messages

    async def handle(self, message: Dict[str, Any], client) -> Dict[str, Any]:
        """Answer one message of ``client``."""
        kind = message.get('type')
        request_id = message.get('request_id')
        if not isinstance(kind, str) or not kind:
            return self._error_response(request_id, 'MISSING_TYPE',
                                        'Message type is required')
        if kind in self._login_messages:
            return await self._handle_login(message)
        if kind in self._layers_messages:
            return await self._handle_layers(message)
        if kind in self._releases_messages:
            return await self._handle_releases(message)
        if self.is_web_message(kind):
            return await self.handle_web_message(message, client)
        if self.handles(kind):
            return await self._handle_request(message)
        return self._error_response(request_id, 'UNKNOWN_TYPE',
                                    f'Unknown request: {kind}')

    async def _handle_request(self, message: Dict[str, Any]) -> Dict[str, Any]:
        request_id = message.get('request_id')
        payload = message.get('payload')
        payload = payload if isinstance(payload, dict) else {}
        params = {k: v for k, v in payload.items() if k not in _ENVELOPE}
        try:
            result = await self._dispatch_sync(message['type'], params)
        except asyncio.CancelledError:
            # The worker thread cannot be interrupted, but a request that has
            # not started yet sees the mark and does not run.
            params['_cancelled'] = True
            raise
        except Exception as exc:
            result = self._build_error_info(exc)
            self.logger.warning('%s: %s', message['type'], result.get('error'))
        if result.get('ok') or result.get('success'):
            return self._success_response(request_id, {'result': result})
        return self._error_response_from_result(
            request_id, result, default_code='ACTION_FAILED')
