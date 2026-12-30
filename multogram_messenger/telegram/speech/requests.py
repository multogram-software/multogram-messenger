"""The speech requests: plain payloads in, plain answers out.

An answer is either ``{'data': ...}`` or ``{'error': {'code', 'message'}}``;
nothing is raised.
"""

from __future__ import annotations

import base64
import binascii
import logging
from typing import Any, Awaitable, Callable, Dict, Optional

from multogram_messenger.telegram.speech.errors import SpeechError
from multogram_messenger.telegram.speech.recognizer import SAMPLE_RATE
from multogram_messenger.telegram.speech.service import SpeechService
from multogram_messenger.telegram.speech.sound import Sound

log = logging.getLogger(__name__)

#: ``send(event, data)``: how a listener hears what it did not ask for.
Send = Callable[[str, Dict[str, Any]], Awaitable[None]]

#: The longest sound inside a request.
MAX_SOUND_SECONDS = 600


class SpeechRequests:

    def __init__(self, service: SpeechService,
                 open_file: Optional[Callable[[str], Sound]] = None):
        """Without ``open_file`` nobody can name a file of this computer: sound
        comes only inside a request."""
        self._service = service
        self._open_file = open_file
        self._answers = {
            'speech_status': self._status,
            'speech_download': self._download,
            'speech_pause': self._pause,
            'speech_remove': self._remove,
            'speech_recognize': self._recognize,
            'speech_stop': self._stop,
        }

    async def answer(self, kind: str, payload: Any, asker: Any = None,
                     send: Optional[Send] = None) -> Dict[str, Any]:
        """``asker`` is whoever the request came from, any object: it stops
        only work of its own. Without ``send`` there are no events."""
        answer = self._answers.get(kind)
        if answer is None:
            return _error('UNKNOWN_TYPE', f'Unknown speech request: {kind}')
        try:
            return {'data': await answer(payload if isinstance(payload, dict) else {},
                                         asker, send)}
        except SpeechError as exc:
            return _error(exc.code, str(exc))
        except Exception as exc:
            log.exception('%s failed', kind)
            return _error('SPEECH_FAILED', f'{type(exc).__name__}: {exc}')

    # -------------------------------------------------------------- requests

    async def _status(self, payload, asker, send) -> Dict[str, Any]:
        self._watch(payload, asker, send)
        return await self._service.status()

    async def _download(self, payload, asker, send) -> Dict[str, Any]:
        self._watch(payload, asker, send)
        return await self._service.download(payload.get('pack'), bool(payload.get('wait')))

    async def _pause(self, payload, asker, send) -> Dict[str, Any]:
        return await self._service.pause(payload.get('pack'))

    async def _remove(self, payload, asker, send) -> Dict[str, Any]:
        return await self._service.remove(payload.get('pack'))

    async def _recognize(self, payload, asker, send) -> Dict[str, Any]:
        job = payload.get('job')

        async def heard(piece: Dict[str, Any]) -> None:
            await send('speech_piece', {'job': job, **piece})

        return await self._service.recognize(
            lambda: self._sound(payload), pack=payload.get('pack'),
            language=payload.get('language'), owner=id(asker), name=job,
            heard=heard if send is not None and payload.get('watch') else None)

    async def _stop(self, payload, asker, send) -> Dict[str, Any]:
        return {'stopped': self._service.stop(id(asker), payload.get('job'))}

    def _watch(self, payload: Dict[str, Any], asker: Any, send: Optional[Send]) -> None:
        """``watch`` turns the news of the packs on or off; without it they
        stay as they are."""
        if send is None or not isinstance(payload.get('watch'), bool):
            return
        if payload['watch']:
            self._service.watch(id(asker), lambda pack: send('speech_pack', {'pack': pack}))
        else:
            self._service.forget(id(asker))

    def _sound(self, payload: Dict[str, Any]) -> Sound:
        sound, file = payload.get('sound'), payload.get('file')
        if bool(sound) == bool(file):
            raise SpeechError('SPEECH_BAD_AUDIO', 'Either sound or file is needed')
        if file:
            if self._open_file is None:
                raise SpeechError('SPEECH_BAD_AUDIO', 'Files are not read here')
            return self._open_file(str(file))
        try:
            data = base64.b64decode(sound, validate=True)
        except (binascii.Error, ValueError, TypeError) as exc:
            raise SpeechError('SPEECH_BAD_AUDIO', 'Not base64') from exc
        if len(data) > MAX_SOUND_SECONDS * SAMPLE_RATE * 2:
            raise SpeechError('SPEECH_BAD_AUDIO', f'Longer than {MAX_SOUND_SECONDS} seconds')
        return Sound(data)


def _error(code: str, message: str) -> Dict[str, Any]:
    return {'error': {'code': code, 'message': message}}
