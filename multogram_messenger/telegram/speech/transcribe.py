"""The packs that ``transcribe.cpp`` runs."""

from __future__ import annotations

import array
import logging
import os
import re
from pathlib import Path
from typing import Callable, Optional

from multogram_messenger.telegram.speech.catalog import Pack
from multogram_messenger.telegram.speech.errors import SpeechError
from multogram_messenger.telegram.speech.runtime import threads

log = logging.getLogger(__name__)

#: A model that names the language it heard puts it in front of the text.
_LANGUAGE_NOTE = re.compile(r'^\s*language\s+\w+\s*(?:<asr_text>)?\s*', re.IGNORECASE)
_MARKS = re.compile(r'<[^<>]{1,40}>')


class TranscribeRuntime:

    name = 'transcribe'

    def __init__(self, library: Callable[[], Optional[Path]]):
        """``library`` says where the native library is, when it is known."""
        self._library = library
        self._module = None
        self._problem: Optional[str] = None

    def problem(self) -> Optional[str]:
        self._import()
        return self._problem

    def open(self, pack: Pack, path: Path) -> 'TranscribeModel':
        module = self._import()
        if module is None:
            raise SpeechError('SPEECH_UNAVAILABLE', self._problem or 'No library')
        try:
            model = module.Model(str(path), backend='cpu')
        except module.errors.ModelFileNotFound as exc:
            raise SpeechError('SPEECH_PACK_MISSING', str(exc)) from exc
        except module.errors.ModelLoadError as exc:
            raise SpeechError('SPEECH_PACK_BROKEN', str(exc)) from exc
        except module.errors.TranscribeError as exc:
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        return TranscribeModel(pack, model, module.errors)

    def _import(self):
        if self._module is not None or self._problem is not None:
            return self._module
        try:
            library = self._library()
            if library is not None:
                os.environ.setdefault('TRANSCRIBE_LIBRARY', str(library))
            import transcribe_cpp
            # It reports every model and every piece to the console otherwise.
            transcribe_cpp.set_log_callback(
                lambda _level, message: log.debug('%s', message.rstrip()))
            self._module = transcribe_cpp
        except Exception as exc:             # a missing package or a refused library
            self._problem = f'{type(exc).__name__}: {exc}'
            log.warning('transcribe.cpp does not run here: %s', self._problem)
        return self._module


class TranscribeModel:

    def __init__(self, pack: Pack, model, errors):
        self._pack, self._model, self._errors = pack, model, errors
        self._session = model.session(n_threads=threads())

    def run(self, samples: array.array, language: Optional[str]) -> str:
        hint = {'language': language} if language and self._pack.needs_language else {}
        errors = self._errors
        try:
            text = self._session.run(samples, **hint).text
        except errors.Aborted as exc:
            raise SpeechError('SPEECH_CANCELLED', 'Stopped') from exc
        except errors.OutputTruncated as exc:
            text = getattr(getattr(exc, 'partial_result', None), 'text', '') or ''
        except errors.InputTooShort:
            text = ''
        except errors.TranscribeError as exc:
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        return _MARKS.sub(' ', _LANGUAGE_NOTE.sub('', text)).strip()

    def cancel(self) -> None:
        self._session.cancel()

    def close(self) -> None:
        self._session.close()
        self._model.close()
