"""TinyASR, Telegram's own speech recognition: what the messenger recognises
speech with unless another pack is there already.

Its models are small and quick, so there is one for every few languages. The
library itself is a WebAssembly module, the same file on every system.
"""

from .packs import PACKS
from .runtime import TinyAsrRuntime

__all__ = ['PACKS', 'TinyAsrRuntime']
