"""Speech to text with the pack that is needed.

One piece of sound at a time, on a thread of its own: the messenger uses several
cores, two at once would only slow each other down. The model takes most of a
gigabyte of memory, so it is let go after a few minutes without work.
"""

from __future__ import annotations

import array
import logging
import os
import re
import sys
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, Optional

from multogram_messenger.telegram.speech.catalog import Pack
from multogram_messenger.telegram.speech.errors import SpeechError
from multogram_messenger.telegram.speech.library import Library

log = logging.getLogger(__name__)

SAMPLE_RATE = 16_000
#: The longest piece accepted at once; longer sound is cut at pauses (:mod:`.sound`).
MAX_SECONDS = 60
#: How long a model stays in memory without work.
IDLE_SECONDS = 180

#: A model that names the language it heard puts it in front of the text.
_LANGUAGE_NOTE = re.compile(r'^\s*language\s+\w+\s*(?:<asr_text>)?\s*', re.IGNORECASE)
_MARKS = re.compile(r'<[^<>]{1,40}>')


class _Job:
    def __init__(self) -> None:
        self.cancelled = False
        self.answered = False
        self.answer: 'Future[str]' = Future()
        self.answer.set_running_or_notify_cancel()    # only answered, never withdrawn


class Recognizer:

    def __init__(self, library: Callable[[], Optional[Path]] = Library().path,
                 idle_seconds: float = IDLE_SECONDS):
        self._library = library
        self._idle_seconds = idle_seconds
        self._worker = ThreadPoolExecutor(1, thread_name_prefix='speech')
        self._lock = threading.Lock()
        self._jobs: Dict[str, _Job] = {}
        self._running: Optional[_Job] = None
        self._engine = None
        self._problem: Optional[str] = None
        self._loaded: Optional[Pack] = None
        self._model = self._session = None
        self._idle: Optional[threading.Timer] = None
        self._used_at = 0.0

    # ------------------------------------------------------------ requests

    def problem(self) -> Optional[str]:
        """Why nothing can be recognised here, or None when it can."""
        self._import()
        return self._problem

    def submit(self, pack: Pack, path: Path, sound: bytes,
               language: Optional[str], job_id: str) -> 'Future[str]':
        """``sound`` is 16-bit little-endian mono at 16 kHz."""
        samples = _samples(sound)
        job = _Job()
        with self._lock:
            self._jobs[job_id] = job
        job.answer.add_done_callback(lambda _answer: self._forget(job_id, job))
        self._worker.submit(self._serve, job, pack, path, samples, language)
        return job.answer

    def cancel(self, job_id: str) -> None:
        """A piece that waits is skipped. One in work is answered at once too,
        but not every model can be interrupted: the next piece may have to wait
        until this one is through."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            job.cancelled = True
            if self._running is job and self._session is not None:
                self._session.cancel()
        self._answer(job, error=SpeechError('SPEECH_CANCELLED', 'Stopped'))

    def release(self, pack: Optional[Pack] = None) -> None:
        """Let the model go (of ``pack`` only, when named)."""
        self._worker.submit(self._unload, pack).result()

    def close(self) -> None:
        with self._lock:
            jobs = list(self._jobs)
        for job_id in jobs:
            self.cancel(job_id)
        self._worker.submit(self._unload, None)
        self._worker.shutdown(wait=True)

    def _answer(self, job: _Job, text: str = '', error: Optional[BaseException] = None) -> None:
        with self._lock:
            if job.answered:
                return
            job.answered = True
        if error is not None:
            job.answer.set_exception(error)
        else:
            job.answer.set_result(text)

    def _forget(self, job_id: str, job: _Job) -> None:
        with self._lock:
            if self._jobs.get(job_id) is job:
                del self._jobs[job_id]

    # ------------------------------------------------- on the worker thread

    def _serve(self, job: _Job, *piece) -> None:
        try:
            self._answer(job, self._run(job, *piece))
        except BaseException as exc:
            self._answer(job, error=exc)

    def _run(self, job: _Job, pack: Pack, path: Path, samples: array.array,
             language: Optional[str]) -> str:
        with self._lock:
            if job.cancelled:
                raise SpeechError('SPEECH_CANCELLED', 'Stopped')
        self._load(pack, path)
        with self._lock:
            if job.cancelled:
                raise SpeechError('SPEECH_CANCELLED', 'Stopped')
            self._running = job
        hint = {'language': language} if language and pack.needs_language else {}
        errors = self._engine.errors
        try:
            text = self._session.run(samples, **hint).text
        except errors.Aborted as exc:
            raise SpeechError('SPEECH_CANCELLED', 'Stopped') from exc
        except errors.OutputTruncated as exc:
            text = getattr(getattr(exc, 'partial_result', None), 'text', '') or ''
        except errors.InputTooShort:
            text = ''
        except errors.TranscribeError as exc:
            if job.cancelled:
                raise SpeechError('SPEECH_CANCELLED', 'Stopped') from exc
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        finally:
            with self._lock:
                self._running = None
            self._used_at = time.monotonic()
            self._arm_idle()
        if job.cancelled:
            raise SpeechError('SPEECH_CANCELLED', 'Stopped')
        return _MARKS.sub(' ', _LANGUAGE_NOTE.sub('', text)).strip()

    def _import(self):
        if self._engine is not None or self._problem is not None:
            return self._engine
        try:
            library = self._library()
            if library is not None:
                os.environ.setdefault('TRANSCRIBE_LIBRARY', str(library))
            import transcribe_cpp
            # It reports every model and every piece to the console otherwise.
            transcribe_cpp.set_log_callback(
                lambda _level, message: log.debug('%s', message.rstrip()))
            self._engine = transcribe_cpp
        except Exception as exc:             # a missing package or a refused library
            self._problem = f'{type(exc).__name__}: {exc}'
            log.warning('Speech recognition is off: %s', self._problem)
        return self._engine

    def _load(self, pack: Pack, path: Path) -> None:
        if self._loaded is pack:
            return
        engine = self._import()
        if engine is None:
            raise SpeechError('SPEECH_UNAVAILABLE', self._problem or 'No engine')
        self._unload(None)
        started = time.monotonic()
        try:
            model = engine.Model(str(path), backend='cpu')
        except engine.errors.ModelFileNotFound as exc:
            raise SpeechError('SPEECH_PACK_MISSING', str(exc)) from exc
        except engine.errors.ModelLoadError as exc:
            raise SpeechError('SPEECH_PACK_BROKEN', str(exc)) from exc
        except engine.errors.TranscribeError as exc:
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        session = model.session(n_threads=_threads())
        with self._lock:
            self._model, self._session, self._loaded = model, session, pack
        log.info('Language pack %s loaded in %.1f s', pack.id, time.monotonic() - started)

    def _unload(self, pack: Optional[Pack]) -> None:
        if self._loaded is None or (pack is not None and self._loaded is not pack):
            return
        with self._lock:
            model, session = self._model, self._session
            self._model = self._session = self._loaded = None
        session.close()
        model.close()

    # ------------------------------------------------------------ idleness

    def _arm_idle(self) -> None:
        if self._idle is not None:
            self._idle.cancel()
        self._idle = threading.Timer(self._idle_seconds, self._on_idle)
        self._idle.daemon = True
        self._idle.start()

    def _on_idle(self) -> None:
        try:
            self._worker.submit(self._unload_if_idle)
        except RuntimeError:                 # closed meanwhile
            pass

    def _unload_if_idle(self) -> None:
        if time.monotonic() - self._used_at >= self._idle_seconds * 0.9:
            self._unload(None)


def _threads() -> int:
    """Half of the cores, four at most. The threads wait for each other, so on a
    busy computer one more of them slows all the others down."""
    return max(1, min(4, (os.cpu_count() or 4) // 2))


def _samples(sound: bytes) -> array.array:
    if not sound or len(sound) % 2:
        raise SpeechError('SPEECH_BAD_AUDIO', 'Not 16-bit sound')
    if len(sound) > MAX_SECONDS * SAMPLE_RATE * 2:
        raise SpeechError('SPEECH_BAD_AUDIO', f'Longer than {MAX_SECONDS} seconds')
    whole = array.array('h')
    whole.frombytes(sound)
    if sys.byteorder == 'big':
        whole.byteswap()
    return array.array('f', [value / 32768 for value in whole])
