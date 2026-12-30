"""Keeping up with new versions of Telegram: the messenger's side.

An account opens with the layer its ``.json`` stands for. When nobody here
knows that layer yet, the messenger looks for news once and then asks the user
(``standalone/layers.js``); it never opens such an account by itself.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from multogram_messenger import __version__, paths
from multogram_messenger.identity.profile import ClientProfile
from multogram_messenger.layers import download
from multogram_messenger.layers.book import Book, UnknownLayer
from multogram_messenger.layers.table import Choice, read_version

from .sessions import session_path

log = logging.getLogger(__name__)

#: The first check waits until the window is open and the accounts are in.
FIRST_CHECK = 30
_LOOK_AT_CLOCK = 3600
#: An unknown version asks for news at once, but not at every attempt.
_URGENT_PAUSE = 600

_APPLICATIONS = {'android': 'Telegram for Android', 'desktop': 'Telegram Desktop',
                 'ios': 'Telegram for iOS', 'macos': 'Telegram for macOS'}


@dataclass(frozen=True)
class Question:
    """An account waiting for the user's decision."""
    account: str
    platform: str
    app_version: str
    stated: Optional[int]
    choice: Choice


class LayersMixin:

    _layers_messages = ('layers_state', 'layers_settings', 'layers_question', 'layers_agree')

    def _init_layers(self) -> None:
        self._layers = Book(paths.LAYERS_FILE)
        self._layer_questions: Dict[str, Question] = {}     # session file -> question
        self._layers_watch: Optional[asyncio.Task] = None
        self._layers_looking = threading.Lock()
        self._layers_urgent_at = float('-inf')

    # ------------------------------------------------------------- opening

    def _layer_for(self, path: Path, account: str, profile: ClientProfile,
                   stated: Optional[int]) -> int:
        """The layer for the account of ``path``.

        Raises:
            UnknownLayer: The user has to be asked first.
        """
        about = (account, profile.platform, profile.app_version, stated)
        try:
            return self._layers.layer_for(*about)
        except UnknownLayer:
            self._look_at_once()
        try:
            return self._layers.layer_for(*about)
        except UnknownLayer as unknown:
            self._layer_questions[str(path)] = Question(*about, unknown.choice)
            raise

    def _look_at_once(self) -> None:
        if self._layers.checks and time.monotonic() - self._layers_urgent_at > _URGENT_PAUSE:
            self._layers_urgent_at = time.monotonic()
            self._look_for_news()

    # ---------------------------------------------------------------- news

    async def _watch_layers(self) -> None:
        await asyncio.sleep(FIRST_CHECK)
        while True:
            if self._layers.due():
                await asyncio.to_thread(self._look_for_news)
            await asyncio.sleep(_LOOK_AT_CLOCK)

    def _look_for_news(self) -> None:
        with self._layers_looking:
            try:
                update = download.fetch()
            except (OSError, ValueError) as exc:
                log.info('No news about Telegram versions: %s', exc)
                self._layers.checked(reached=False)
                return
            try:
                self._layers.take(update)
            except ValueError as exc:               # Refused among them
                log.warning('The list of Telegram versions is not taken: %s', exc)
            self._layers.checked(reached=True)

    # ------------------------------------------------------------ messages

    async def _handle_layers(self, message: Dict[str, Any]) -> Dict[str, Any]:
        request_id = message.get('request_id')
        payload = message.get('payload') or {}
        kind = message['type']
        if kind == 'layers_settings':
            await asyncio.to_thread(self._layers.allow_checks, payload.get('checks') is True)
        if kind in ('layers_state', 'layers_settings'):
            return self._success_response(request_id, self._layers_state())

        question = await self._question_about(payload.get('id'))
        if question is None:
            return self._error_response(request_id, 'NOTHING_TO_ASK',
                                        'This account does not wait for a decision')
        if kind == 'layers_agree':
            await asyncio.to_thread(
                self._layers.agree, question.account, question.platform,
                question.app_version, question.stated, question.choice.layer)
            return self._success_response(request_id, {'layer': question.choice.layer})
        return self._success_response(request_id, {
            'application': _APPLICATIONS.get(question.platform, ''),
            'version': question.app_version,
            'needed': question.choice.needed,
            'layer': question.choice.layer,
            'checks': self._layers.checks,
        })

    async def _question_about(self, account_id: Any) -> Optional[Question]:
        record = await self._sessions_db.get_session(account_id) if account_id else None
        if record is None:
            return None
        return self._layer_questions.get(str(session_path(record['session_file'])))

    def _layers_state(self) -> Dict[str, Any]:
        table, release = self._layers.table, self._layers.release
        newer = (read_version(release) or (0,)) > read_version(__version__)
        return {
            'checks': self._layers.checks,
            'oldest': min(table.speaks),
            'newest': table.newest(),
            'updated': table.updated,
            'version': __version__,
            'release': release if newer else None,
            'page': download.RELEASES,
        }
