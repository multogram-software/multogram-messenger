"""New versions of the messenger itself: what the page can ask about them.

Nothing here happens unasked. The daily look for news (``LayersMixin``) only
says that a version is out; it is downloaded when the user presses a button and
installed when they press another one (``standalone/releases.js``).
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

from multogram_messenger import __version__, repository
from multogram_messenger.updates import installation, release
from multogram_messenger.updates.updater import Failure, Updater, updater

#: The program that brought this version has ended by then, and its files can go.
_TIDY_AFTER = 20


class ReleasesMixin:

    _releases_messages = ('release_state', 'release_look', 'release_offer',
                          'release_download', 'release_cancel', 'release_install')

    def _init_releases(self, failed_update: bool) -> None:
        self._updater: Updater = updater('INSTALL' if failed_update else '')
        self._releases_tidying: Optional[asyncio.Task] = None

    async def _tidy_releases(self) -> None:
        await asyncio.sleep(_TIDY_AFTER)
        await asyncio.to_thread(self._updater.tidy, self._layers.release)

    def _newest_release(self) -> Optional[str]:
        """The version that is out, when it is newer than this one."""
        newest = self._layers.release
        return newest if release.newer(newest, __version__) else None

    async def _handle_releases(self, message: Dict[str, Any]) -> Dict[str, Any]:
        request_id, kind = message.get('request_id'), message['type']
        if kind == 'release_look' and not await asyncio.to_thread(self._look_for_news):
            return self._error_response(request_id, 'NETWORK', 'GitHub does not answer')
        version = self._newest_release()
        if kind in ('release_state', 'release_look'):
            return self._success_response(request_id, self._releases_state(version))
        if version is None:
            return self._error_response(request_id, 'NOTHING_NEW', 'This is the newest version')
        if kind == 'release_offer':
            try:
                offer = await asyncio.to_thread(self._updater.offer, version)
            except Failure as exc:
                return self._error_response(request_id, exc.code, str(exc))
            return self._success_response(request_id, {
                **self._releases_state(version),
                'news': offer.news,
                'file_size': offer.size,
                'way': 'install' if offer.installable else
                       'page' if installation.packed() else 'python',
            })
        if kind == 'release_cancel':
            await asyncio.to_thread(self._updater.cancel)
        elif kind == 'release_download':
            self._updater.download(version)
        else:
            self._updater.install(version)
        return self._success_response(request_id, self._releases_state(version))

    def _releases_state(self, version: Optional[str]) -> Dict[str, Any]:
        return {'version': __version__, 'release': version, 'page': repository.RELEASES,
                **(self._updater.state(version) if version else {'state': 'newest'})}
