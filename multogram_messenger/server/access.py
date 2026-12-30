"""Who may talk to the local server.

The server holds signed-in Telegram accounts, and any web page the user has
open can send requests to ``127.0.0.1``. Three checks keep those out:

* a secret, new on every launch, that the messenger's own window gets in its
  address and trades for a cookie no script can read;
* the ``Host`` header must name this server (a foreign domain made to resolve
  to 127.0.0.1 does not);
* a browser's ``Origin`` header must be this server's own.
"""

from __future__ import annotations

import hmac
import secrets
from typing import Iterable, Optional
from urllib.parse import urlsplit

from aiohttp import web

COOKIE = 'multogram_messenger'
PARAMETER = 'token'

_LOCAL = {'127.0.0.1', 'localhost', '[::1]'}


class Access:

    def __init__(self, port: int, token: Optional[str] = None,
                 hosts: Iterable[str] = ()):
        self.token = token or secrets.token_urlsafe(32)
        self.port = port
        self._hosts = _LOCAL | {h.lower() for h in hosts}

    def host_allowed(self, host: str) -> bool:
        name = host.lower()
        name = name if name.endswith(']') else name.rsplit(':', 1)[0]
        return name in self._hosts

    def origin_allowed(self, request: web.Request) -> bool:
        origin = request.headers.get('Origin')
        if origin is None:
            # Not a cross-site request made by a browser script; the cookie
            # decides. A socket always carries one.
            return request.headers.get('Upgrade', '').lower() != 'websocket'
        return urlsplit(origin).netloc.lower() == request.host.lower()

    def signed_in(self, request: web.Request) -> bool:
        return self._matches(request.cookies.get(self.cookie_name, ''))

    @property
    def cookie_name(self) -> str:
        # Cookies ignore ports: two messengers on one computer need two names.
        return f'{COOKIE}_{self.port}'

    def _matches(self, value: str) -> bool:
        return hmac.compare_digest(value.encode(), self.token.encode())

    @web.middleware
    async def middleware(self, request: web.Request, handler):
        if not self.host_allowed(request.host):
            raise web.HTTPForbidden(text='Unknown host')
        if request.path == '/' and PARAMETER in request.query:
            if not self._matches(request.query[PARAMETER]):
                raise web.HTTPForbidden(text='This link is from an earlier launch')
            answer = web.Response(status=302, headers={'Location': '/'})
            answer.set_cookie(self.cookie_name, self.token, httponly=True,
                              samesite='Strict', path='/')
            return answer
        if request.path != '/healthz':
            if not self.signed_in(request):
                raise web.HTTPForbidden(
                    text='Open the messenger from its own window or link')
            if not self.origin_allowed(request):
                raise web.HTTPForbidden(text='Foreign origin')
        return await handler(request)
