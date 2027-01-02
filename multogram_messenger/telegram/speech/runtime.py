"""What runs a language pack.

:class:`.recognizer.Recognizer` keeps the order — one piece at a time, a model
let go when idle — and leaves the model itself to a runtime. Models of another
kind need a runtime of their own and packs that name it, nothing else.
"""

from __future__ import annotations

import array
import os
from pathlib import Path
from typing import Optional, Protocol

from multogram_messenger.telegram.speech.catalog import Pack


class Model(Protocol):
    """A language pack in memory. Used by one thread, except :meth:`cancel`."""

    def run(self, samples: array.array, language: Optional[str]) -> str:
        """The text of one piece, 16 kHz mono floats; empty when nothing was
        said. ``language`` is None when nobody knows it. Raises
        ``SPEECH_CANCELLED`` when :meth:`cancel` ended it."""

    def cancel(self) -> None:
        """End the piece in work, where the model can be interrupted at all.
        Called on any thread."""

    def close(self) -> None:
        """Give the memory back."""


class Runtime(Protocol):

    #: What a pack names in ``Pack.runtime``.
    name: str

    def problem(self) -> Optional[str]:
        """Why it does not work on this computer, or None when it does."""

    def open(self, pack: Pack, path: Path) -> Model:
        """Load a pack. Raises ``SPEECH_PACK_BROKEN`` when the file is of no
        use, ``SPEECH_PACK_MISSING`` when it is not there."""


def threads() -> int:
    """Half of the cores, four at most. The threads wait for each other, so on a
    busy computer one more of them slows all the others down."""
    return max(1, min(4, (os.cpu_count() or 4) // 2))
