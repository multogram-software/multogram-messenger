"""Runs the TinyASR packs.

``tinyasr.wasm`` is the library as Telegram publishes it, and wasmtime runs
it. It recognises speech in whole words with their times; where nobody speaks
is found by Silero VAD, which comes along. The interface is the one of its
header, ``tinyasr.h``: whatever is handed over is copied into the memory of the
module first.
"""

from __future__ import annotations

import array
import gzip
import json
import logging
import threading
import time
import zlib
from pathlib import Path
from typing import Iterator, Optional

from multogram_messenger.telegram.speech.catalog import Pack
from multogram_messenger.telegram.speech.errors import SpeechError

log = logging.getLogger(__name__)

_LIBRARY = Path(__file__).with_name('tinyasr.wasm')
_VOICE_DETECTOR = Path(__file__).with_name('silero_vad.onnx.gz')

#: Handed over at once: between two of these a recognition can be stopped.
_SECOND = 16_000
#: Room for the reason of a refusal.
_REASON = 512
#: The width of its search: 0 leaves it to the library.
_BEAM = 0


class TinyAsrRuntime:

    name = 'tinyasr'

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._wasmtime = self._engine = self._module = None
        self._problem: Optional[str] = None

    def problem(self) -> Optional[str]:
        with self._lock:
            if self._engine is None and self._problem is None:
                try:
                    self._start()
                except Exception as exc:        # a missing package or a refused module
                    self._problem = f'{type(exc).__name__}: {exc}'
                    log.warning('TinyASR does not run here: %s', self._problem)
            return self._problem

    def _start(self) -> None:
        import wasmtime
        config = wasmtime.Config()
        config.wasm_relaxed_simd = True
        engine = wasmtime.Engine(config)
        wasmtime.Module.validate(engine, _LIBRARY.read_bytes())
        self._wasmtime, self._engine = wasmtime, engine

    def open(self, pack: Pack, path: Path) -> 'TinyAsrModel':
        if problem := self.problem():
            raise SpeechError('SPEECH_UNAVAILABLE', problem)
        with self._lock:
            if self._module is None:            # half a second, once
                self._module = self._wasmtime.Module.from_file(self._engine, str(_LIBRARY))
        return TinyAsrModel(self._wasmtime, self._engine, self._module, pack, path)


class TinyAsrModel:

    def __init__(self, wasmtime, engine, module, pack: Pack, path: Path) -> None:
        self._wasmtime, self._engine, self._module = wasmtime, engine, module
        self._pack, self._path = pack, path
        self._stopped = threading.Event()
        self._store = self._exports = None
        self._load()

    # ------------------------------------------------------------ the model

    def _load(self) -> None:
        try:
            model = gzip.decompress(self._path.read_bytes())
        except FileNotFoundError as exc:
            raise SpeechError('SPEECH_PACK_MISSING', str(exc)) from exc
        except (EOFError, gzip.BadGzipFile, zlib.error) as exc:
            raise SpeechError('SPEECH_PACK_BROKEN', str(exc)) from exc
        detector = gzip.decompress(_VOICE_DETECTOR.read_bytes())
        try:
            self._instantiate()
            self._reason = self._call('tinyasr_alloc', _REASON)
            parts = [(self._put(data), len(data)) for data in (model, detector)]
            self._models = self._call('tinyasr_load', *parts[0], *parts[1], self._reason, _REASON)
            for part in parts:
                self._call('tinyasr_dealloc', *part)
            refused = None if self._models else self._text(self._reason)
        except (self._wasmtime.Trap, self._wasmtime.WasmtimeError) as exc:
            self.close()
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        if refused is not None:
            self.close()
            raise SpeechError('SPEECH_PACK_BROKEN', refused)

    def _instantiate(self) -> None:
        wasmtime = self._wasmtime
        self._store = wasmtime.Store(self._engine)
        linker = wasmtime.Linker(self._engine)
        linker.define_func('env', 'now', wasmtime.FuncType([], [wasmtime.ValType.f64()]),
                           time.monotonic)
        self._exports = linker.instantiate(self._store, self._module).exports(self._store)
        self._memory = self._exports['memory']

    def close(self) -> None:
        store, self._store, self._exports = self._store, None, None
        if store is not None:
            store.close()

    def cancel(self) -> None:
        self._stopped.set()

    # ---------------------------------------------------------- recognition

    def run(self, samples: array.array, language: Optional[str]) -> str:
        self._stopped.clear()
        if self._store is None:                 # it failed the last time
            self._load()
        try:
            words = list(self._words(samples, language or self._pack.languages[0]))
        except (self._wasmtime.Trap, self._wasmtime.WasmtimeError) as exc:
            # What it was at stays half done in its memory: it starts afresh.
            self.close()
            raise SpeechError('SPEECH_FAILED', str(exc)) from exc
        return ''.join(('' if word.get('join') else ' ') + word['text'] for word in words).strip()

    def _words(self, samples: array.array, language: str) -> Iterator[dict]:
        code = language.encode() + b'\0'
        name = self._put(code)
        file = self._call('tinyasr_file_new', self._models, name, _BEAM, self._reason, _REASON)
        self._call('tinyasr_dealloc', name, len(code))
        if not file:
            raise SpeechError('SPEECH_FAILED', self._text(self._reason))
        try:
            for start in range(0, len(samples), _SECOND):
                part = samples[start:start + _SECOND]
                data = part.tobytes()
                sound = self._put(data)
                self._call('tinyasr_file_push', file, sound, len(part))
                self._call('tinyasr_dealloc', sound, len(data))
                yield from self._ready(file)
            self._call('tinyasr_file_finish', file)
            yield from self._ready(file)
        finally:
            if self._store is not None:
                self._call('tinyasr_file_free', file)

    def _ready(self, file: int) -> Iterator[dict]:
        while not self._stopped.is_set():
            found = self._call('tinyasr_file_next', file)
            if not found:
                return
            yield from json.loads(self._text(found))
        raise SpeechError('SPEECH_CANCELLED', 'Stopped')

    # ------------------------------------------------ the memory of the module

    def _call(self, name: str, *values) -> Optional[int]:
        return self._exports[name](self._store, *values)

    def _put(self, data: bytes) -> int:
        place = self._call('tinyasr_alloc', len(data))
        self._memory.write(self._store, data, place)
        return place

    def _text(self, place: int) -> str:
        """The text at ``place``, up to its closing zero."""
        found = bytearray()
        while b'\0' not in found:
            start = place + len(found)
            part = self._memory.read(self._store, start, min(
                start + 4096, self._memory.data_len(self._store)))
            if not part:
                break
            found += part
        return bytes(found).split(b'\0', 1)[0].decode('utf-8', 'replace')
