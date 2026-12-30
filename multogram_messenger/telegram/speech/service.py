"""What the speech module can do, whoever asks.

One service holds the packs and the recogniser of the whole program: a pack is
downloaded once and one model is in memory, however many ask.
"""

from __future__ import annotations

import asyncio
import itertools
import logging
import re
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional

from multogram_messenger.telegram.speech.catalog import PACKS, Pack, find_pack
from multogram_messenger.telegram.speech.errors import SpeechError
from multogram_messenger.telegram.speech.library import Library
from multogram_messenger.telegram.speech.recognizer import Recognizer
from multogram_messenger.telegram.speech.sound import Sound, pieces
from multogram_messenger.telegram.speech.store import PackStore

log = logging.getLogger(__name__)

Push = Callable[[Dict[str, Any]], Awaitable[None]]

#: Scripts written without spaces between words.
_UNSPACED = re.compile('[\u0e00-\u0eff\u3040-\u30ff\u3400-\u9fff]$')


class SpeechService:

    def __init__(self, folder: Path, library: Optional[Library] = None):
        """``folder`` is where the language packs are kept."""
        self._library = library or Library()
        self._obtained = False
        self._packs = PackStore(folder, self._pack_changed)
        self._recognizer = Recognizer(self._library.path)
        self._numbers = itertools.count(1)
        self._jobs: Dict[str, _Job] = {}
        self._watchers: Dict[Any, _Watcher] = {}

    def close(self) -> None:
        """Stop everything and let the model go. Blocks for a moment."""
        self._watchers.clear()
        for job in list(self._jobs.values()):
            job.stopped = True
        self._packs.close()
        self._recognizer.close()

    # ------------------------------------------------------------- the packs

    async def status(self) -> Dict[str, Any]:
        """Whether speech can be recognised here, and how far each pack is."""
        return await asyncio.to_thread(self._status)

    def _status(self) -> Dict[str, Any]:
        problem = None
        if self._to_obtain():
            library = 'absent'                   # comes along when it is needed
        else:
            problem = self._recognizer.problem()
            library = 'unavailable' if problem else 'ready'
        status = {'available': problem is None, 'library': library,
                  'packs': self._packs.describe()}
        if problem:
            status['problem'] = problem
        return status

    def describe(self, pack_id: Any) -> Dict[str, Any]:
        """How far one pack is."""
        return self._packs.describe_one(_known(pack_id))

    def problem(self) -> Optional[str]:
        """Why the packs would be of no use here, as far as it can be told
        without loading the library."""
        if self._library.path() is not None or self._to_obtain():
            return None
        return 'This application was built without speech recognition'

    async def download(self, pack_id: Any, wait: bool = False) -> Dict[str, Any]:
        """Start the download of a pack or go on with it. ``wait``: answer
        when it is ready to use."""
        pack = _known(pack_id)
        # Half a gigabyte would be of no use where the library does not run.
        await self._prepare()
        await asyncio.to_thread(self._packs.download, pack)
        if wait:
            if over := self._packs.over(pack):
                await asyncio.shield(asyncio.wrap_future(over))
            state = self._packs.describe_one(pack)
            if state['state'] == 'failed':
                raise SpeechError('SPEECH_DOWNLOAD_FAILED',
                                  f'The pack {pack.id} was not downloaded: {state["failure"]}')
            if state['state'] != 'ready':
                raise SpeechError('SPEECH_CANCELLED', f'The download of {pack.id} was stopped')
        return await self.status()

    async def pause(self, pack_id: Any) -> Dict[str, Any]:
        """Stop a download; what has arrived stays."""
        await asyncio.to_thread(self._packs.pause, _known(pack_id))
        return await self.status()

    async def remove(self, pack_id: Any) -> Dict[str, Any]:
        """Delete a pack, or the part of it that has arrived."""
        pack = _known(pack_id)
        await asyncio.to_thread(self._recognizer.release, pack)   # an open file stays
        await asyncio.to_thread(self._packs.remove, pack)
        return await self.status()

    def watch(self, listener: Any, push: Push) -> None:
        """Tell ``push`` of every change of a pack, until :meth:`forget`."""
        self._watchers[listener] = _Watcher(push, self._packs.describe_one)

    def forget(self, listener: Any) -> None:
        self._watchers.pop(listener, None)

    def _pack_changed(self, pack: Pack) -> None:
        for watcher in list(self._watchers.values()):
            watcher.changed(pack)

    # ----------------------------------------------------------- recognition

    async def recognize(self, open_sound: Callable[[], Sound], *, pack: Any = None,
                        language: Any = None, owner: Any = None, name: Any = None,
                        heard: Optional[Push] = None) -> Dict[str, Any]:
        """Sound to text, however long it is.

        ``open_sound`` gives the sound, on a thread of its own; it is closed
        here. ``pack`` or ``language`` say what to recognise it with; with
        neither, a downloaded pack that hears the language itself does.
        ``heard`` is told of every piece as soon as it is text. :meth:`stop`
        ends the work by whose it is and its ``name``, from this moment on.
        """
        language = _code(language)
        chosen = self._choose(pack, language)
        key = str(next(self._numbers))
        self._jobs[key] = _Job(owner, name)
        told: List[Dict[str, Any]] = []
        try:
            await self._prepare()
            with await asyncio.to_thread(open_sound) as sound:
                seconds = round(sound.seconds, 2)
                cut = pieces(sound)
                while (piece := await asyncio.to_thread(next, cut, None)) is not None:
                    self._go_on(key)
                    text = '' if piece.silent else await self._piece(
                        key, chosen, piece.data, language)
                    self._go_on(key)
                    told.append({'start': round(piece.start, 2), 'end': round(piece.end, 2),
                                 'text': text})
                    if heard is not None:
                        await heard({'seconds': seconds, **told[-1]})
        finally:
            del self._jobs[key]
        return {'text': _joined([piece['text'] for piece in told]), 'pack': chosen.id,
                'seconds': seconds, 'pieces': told}

    def _go_on(self, key: str) -> None:
        if self._jobs[key].stopped:
            raise SpeechError('SPEECH_CANCELLED', 'Stopped')

    async def _piece(self, key: str, pack: Pack, data: bytes, language: Optional[str]) -> str:
        future = await asyncio.to_thread(
            self._recognizer.submit, pack, self._packs.path(pack), data,
            language if language in pack.languages else None, key)
        if self._jobs[key].stopped:              # while it was being handed over
            self._recognizer.cancel(key)
        return await asyncio.wrap_future(future)

    def stop(self, owner: Any, name: Any = None) -> int:
        """End the work of this name, or all there is of this owner. How many
        there were."""
        found = [key for key, job in self._jobs.items()
                 if job.owner == owner and name in (None, job.name)]
        for key in found:
            self._jobs[key].stopped = True
            self._recognizer.cancel(key)
        return len(found)

    def _choose(self, pack_id: Any, language: Optional[str]) -> Pack:
        if pack_id:
            candidates = [_known(pack_id)]
        elif language:
            candidates = [pack for pack in PACKS if language in pack.languages]
            if not candidates:
                raise SpeechError('SPEECH_LANGUAGE_UNKNOWN',
                                  f'There is no language pack for {language!r}')
        else:
            candidates = [pack for pack in PACKS if not pack.needs_language]
        for pack in candidates:
            if self._packs.ready(pack):
                return pack
        raise SpeechError('SPEECH_PACK_MISSING',
                          f'The language pack {candidates[0].id} is not downloaded')

    # ----------------------------------------------------------- the library

    def _to_obtain(self) -> bool:
        return not self._obtained and self._library.obtainable()

    async def _prepare(self) -> None:
        """Have the library in place, or say why it cannot be."""
        if await asyncio.to_thread(self._to_obtain):
            await self._library.obtain()
            self._obtained = True
        problem = await asyncio.to_thread(self._recognizer.problem)
        if problem:
            raise SpeechError('SPEECH_UNAVAILABLE', problem)


class _Job:

    def __init__(self, owner: Any, name: Any):
        self.owner, self.name = owner, name
        self.stopped = False


class _Watcher:
    """Tells one listener about the packs: in order, and only the newest state
    of each when the listener is slower than the news."""

    def __init__(self, push: Push, describe: Callable[[Pack], Dict[str, Any]]):
        self._push, self._describe = push, describe
        self._loop = asyncio.get_running_loop()
        self._news: Dict[str, Pack] = {}
        self._task: Optional[asyncio.Task] = None

    def changed(self, pack: Pack) -> None:
        """Called on any thread."""
        try:
            self._loop.call_soon_threadsafe(self._note, pack)
        except RuntimeError:                     # the messenger is closing
            pass

    def _note(self, pack: Pack) -> None:
        self._news[pack.id] = pack
        if self._task is None or self._task.done():
            self._task = self._loop.create_task(self._tell())

    async def _tell(self) -> None:
        while self._news:
            pack = self._news.pop(next(iter(self._news)))
            try:
                await self._push(self._describe(pack))
            except Exception as exc:             # it left; its connection says so too
                log.debug('News of a language pack were not delivered: %s', exc)
                return


def _known(pack_id: Any) -> Pack:
    pack = find_pack(str(pack_id or ''))
    if pack is None:
        raise SpeechError('SPEECH_PACK_UNKNOWN', f'There is no language pack {pack_id!r}')
    return pack


def _code(language: Any) -> Optional[str]:
    """``pt-BR`` is ``pt`` here."""
    return re.split('[-_]', str(language or '').strip().lower())[0] or None


def _joined(texts: List[str]) -> str:
    whole = ''
    for text in filter(None, texts):
        whole += text if not whole or _UNSPACED.search(whole) else f' {text}'
    return whole
