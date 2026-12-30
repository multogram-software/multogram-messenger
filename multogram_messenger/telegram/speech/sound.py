"""Sound as the recogniser takes it: mono, 16-bit, 16 kHz, in short pieces.

It is cut at the pauses, so no word is lost between two pieces.
"""

from __future__ import annotations

import array
import sys
from dataclasses import dataclass
from typing import Iterator

from multogram_messenger.telegram.speech.errors import SpeechError
from multogram_messenger.telegram.speech.recognizer import SAMPLE_RATE

#: Longer sound is cut at a pause near the first length, never past the second.
PIECE_SECONDS = 25
PIECE_MAX_SECONDS = 29

#: Loudness is looked at in windows of 20 ms, a pause is a fifth of a second.
_WINDOW = SAMPLE_RATE // 50
_PAUSE = 10
#: A piece no window of which is louder counts as silence (about -54 dB).
_SILENCE = 65


@dataclass(frozen=True)
class Piece:
    start: float
    end: float
    data: bytes
    #: Nothing is said in it: there is nothing to recognise.
    silent: bool


class Sound:
    """Samples that are already as they have to be."""

    def __init__(self, data: bytes):
        if not data or len(data) % 2:
            raise SpeechError('SPEECH_BAD_AUDIO', 'Not 16-bit sound')
        self._data = data
        self._at = 0
        self.seconds = len(data) / 2 / SAMPLE_RATE

    def read(self, count: int) -> bytes:
        """The next ``count`` samples, fewer at the end."""
        start, self._at = self._at, self._at + count * 2
        return self._data[start:self._at]

    def close(self) -> None:
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc) -> None:
        self.close()


def pieces(sound: Sound) -> Iterator[Piece]:
    most = PIECE_MAX_SECONDS * 50
    held, start = b'', 0
    while True:
        # One sample more than a piece holds says whether this is the last one.
        while len(held) <= most * _WINDOW * 2:
            more = sound.read(most * _WINDOW + 1 - len(held) // 2)
            if not more:
                break
            held += more
        if not held:
            return
        loud = _loudness(held)
        left = round(sound.seconds * 50) - start
        if len(held) <= most * _WINDOW * 2:
            end = len(loud)
        else:
            # A last piece of a second or two on its own would tell the
            # recogniser nothing of what it is about.
            usual = min(PIECE_SECONDS * 50, left // 2)
            end = _quietest(loud, max(_PAUSE, usual - 5 * 50), most)
        data, held = held[:end * _WINDOW * 2], held[end * _WINDOW * 2:]
        begins = start * _WINDOW / SAMPLE_RATE
        yield Piece(begins, begins + len(data) / 2 / SAMPLE_RATE, data,
                    max(loud[:end]) <= _SILENCE)
        start += end


def _samples(data: bytes) -> array.array:
    samples = array.array('h')
    samples.frombytes(data)
    if sys.byteorder == 'big':
        samples.byteswap()
    return samples


def _loudness(data: bytes) -> list:
    """How loud each window is, on average."""
    samples = _samples(data)
    return [sum(map(abs, window)) / len(window) for window in
            (samples[at:at + _WINDOW] for at in range(0, len(samples), _WINDOW))]


def _quietest(loud: list, first: int, last: int) -> int:
    """The middle of the quietest pause between two windows."""
    best = min(range(first, last - _PAUSE + 1),
               key=lambda at: (sum(loud[at:at + _PAUSE]), -at))
    return best + _PAUSE // 2
