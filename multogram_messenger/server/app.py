"""The application: one port on this computer for everything."""

from __future__ import annotations

import asyncio
import logging
import os
import time
from pathlib import Path
from typing import Optional

from aiohttp import web

from multogram_messenger import __version__, paths
from multogram_messenger.messenger.service import MessengerService

from . import files
from .access import Access
from .channel import Client

log = logging.getLogger(__name__)

WEB_DIR = Path(__file__).resolve().parent.parent / 'web'
STANDALONE_DIR = Path(__file__).resolve().parent.parent / 'standalone'

#: The page may load only itself, media from this computer and map tiles.
_CSP = '; '.join((
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http://127.0.0.1:*",
    "media-src 'self' data: blob: http://127.0.0.1:*",
    "font-src 'self' data:",
    "connect-src 'self' data: blob: http://127.0.0.1:* {socket}",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
))

SERVICE = web.AppKey('service', MessengerService)
CLIENTS = web.AppKey('clients', set)


class Server:

    def __init__(self, host: str, port: int, access: Access,
                 service: Optional[MessengerService] = None):
        self.host, self.port, self.access = host, port, access
        self.app = web.Application(middlewares=[access.middleware, _headers],
                                   client_max_size=0)
        self.app[SERVICE] = service or MessengerService()
        self.app[CLIENTS] = set()
        self.app.router.add_get('/', self._root)
        self.app.router.add_get('/healthz', self._health)
        self.app.router.add_post('/quit', self._quit)
        files.add_routes(self.app)
        self.app.router.add_static('/standalone/', STANDALONE_DIR)
        self.app.router.add_static('/', WEB_DIR)
        self._runner: Optional[web.AppRunner] = None
        self._left_at: Optional[float] = None       # when the last tab closed
        self.asked_to_quit = asyncio.Event()

    async def start(self) -> None:
        paths.ensure_data_dirs()
        files.empty_uploads()
        await self.app[SERVICE].start()
        self._runner = web.AppRunner(self.app, access_log=None)
        await self._runner.setup()
        await web.TCPSite(self._runner, self.host, self.port).start()

    async def stop(self) -> None:
        for socket in list(self.app[CLIENTS]):
            await socket.close()
        if self._runner is not None:
            await self._runner.cleanup()
        await self.app[SERVICE].stop()

    async def somebody_came(self, within: float) -> bool:
        """Whether a tab connects in the first ``within`` seconds."""
        until = time.monotonic() + within
        while not self.app[CLIENTS] and time.monotonic() < until:
            await asyncio.sleep(0.2)
        return bool(self.app[CLIENTS])

    async def everyone_left(self, grace: float = 15.0) -> None:
        """Returns once every tab is closed. A reload or a computer waking up
        reconnects within the ``grace`` seconds and does not count."""
        while True:
            await asyncio.sleep(1)
            if self._left_at and time.monotonic() - self._left_at > grace:
                return

    async def _health(self, _request: web.Request) -> web.Response:
        return web.json_response({'ok': True, 'version': __version__, 'pid': os.getpid(),
                                  'windows': len(self.app[CLIENTS])})

    async def _quit(self, _request: web.Request) -> web.Response:
        self.asked_to_quit.set()
        return web.json_response({'ok': True})

    async def _root(self, request: web.Request) -> web.StreamResponse:
        if request.headers.get('Upgrade', '').lower() == 'websocket':
            return await self._socket(request)
        return web.FileResponse(WEB_DIR / 'index.html')

    async def _socket(self, request: web.Request) -> web.WebSocketResponse:
        socket = web.WebSocketResponse(heartbeat=30, max_msg_size=64 << 20)
        await socket.prepare(request)
        name, _, port = request.host.rpartition(':')
        endpoint = {'host': name or request.host,
                    'port': int(port) if port.isdigit() else 80}
        self.app[CLIENTS].add(socket)
        self._left_at = None
        try:
            await Client(self.app[SERVICE], socket, endpoint).serve()
        finally:
            self.app[CLIENTS].discard(socket)
            if not self.app[CLIENTS]:
                self._left_at = time.monotonic()
        return socket


@web.middleware
async def _headers(request: web.Request, handler):
    response = await handler(request)
    if not response.prepared:
        response.headers.setdefault('X-Content-Type-Options', 'nosniff')
        response.headers.setdefault('Referrer-Policy', 'no-referrer')
        response.headers.setdefault('Cache-Control', 'no-cache')
        response.headers.setdefault(
            'Content-Security-Policy', _CSP.format(socket=f'ws://{request.host}'))
    return response
