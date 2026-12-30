"""One browser tab: its socket and the requests it has running."""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any, Dict

from aiohttp import WSMsgType, web

log = logging.getLogger(__name__)


class Client:

    def __init__(self, service, socket: web.WebSocketResponse, endpoint: Dict[str, Any]):
        self._client_id = str(uuid.uuid4())
        self._service = service
        self._socket = socket
        self._endpoint = endpoint
        self._running: Dict[str, asyncio.Task] = {}
        self._tasks = set()

    async def send(self, text: str) -> None:
        if self._socket.closed:
            raise ConnectionResetError('The tab is closed')
        await self._socket.send_str(text)

    async def serve(self) -> None:
        """Read messages until the tab goes; every one is its own task, so a
        slow request keeps nobody waiting."""
        try:
            async for frame in self._socket:
                if frame.type is not WSMsgType.TEXT:
                    continue
                try:
                    message = json.loads(frame.data)
                except ValueError:
                    message = None
                if not isinstance(message, dict):
                    await self._answer(None, 'INVALID_MESSAGE', 'Not a JSON object')
                    continue
                task = asyncio.create_task(self._process(message))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
                request_id = message.get('request_id')
                if isinstance(request_id, str):
                    self._running[request_id] = task
        finally:
            for task in list(self._tasks):
                task.cancel()
            await asyncio.to_thread(self._service.release_client, self._client_id)

    async def _process(self, message: Dict[str, Any]) -> None:
        request_id = message.get('request_id')
        kind = message.get('type')
        try:
            if kind == 'web_init':
                answer = await self._introduce(message)
            elif kind == 'stop_action':
                answer = self._stop(message)
            elif kind == 'ping':
                answer = _envelope(request_id, {'pong': True})
            else:
                started = time.monotonic()
                answer = await self._service.handle(message, self)
                answer['execution_time'] = int((time.monotonic() - started) * 1000)
            await self.send(json.dumps(answer, default=str))
        except asyncio.CancelledError:
            if not self._socket.closed:
                await self._answer(request_id, 'ACTION_CANCELLED', 'Cancelled',
                                   cancelled=True)
        except ConnectionResetError:
            pass                                    # nobody left to answer
        except Exception as exc:
            log.exception('%s failed', kind)
            await self._answer(request_id, 'INTERNAL_ERROR', str(exc))
        finally:
            self._running.pop(request_id, None)

    async def _introduce(self, message: Dict[str, Any]) -> Dict[str, Any]:
        """The page asks where to connect; here it is this same server."""
        payload = message.get('payload') or {}
        data = dict(self._endpoint)
        if payload.get('include_sessions') or payload.get('session_ids'):
            accounts = await self._service.accounts(payload.get('session_ids'))
            data.update(sessions=accounts, sessions_count=len(accounts))
        return _envelope(message.get('request_id'), data)

    def _stop(self, message: Dict[str, Any]) -> Dict[str, Any]:
        target = message.get('target_request_id')
        task = self._running.get(target)
        if task is not None:
            task.cancel()
        return _envelope(message.get('request_id'),
                         {'request_id': target, 'cancelled': task is not None})

    async def _answer(self, request_id, code: str, text: str, **extra) -> None:
        try:
            await self.send(json.dumps({
                'request_id': request_id, 'success': False,
                'error': {'code': code, 'message': text},
                'timestamp': int(time.time() * 1000), **extra}))
        except ConnectionResetError:
            pass


def _envelope(request_id, data: Dict[str, Any]) -> Dict[str, Any]:
    return {'request_id': request_id, 'success': True, 'data': data,
            'timestamp': int(time.time() * 1000)}
