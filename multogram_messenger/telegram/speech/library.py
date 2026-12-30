"""Where the recognition library is.

The library is native code of its own, separate from the Python that calls it:
an installed package, or a folder next to the executable.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Optional

FILE = {'win32': 'transcribe.dll', 'darwin': 'libtranscribe.dylib'}.get(
    sys.platform, 'libtranscribe.so')
_PACKAGE = 'transcribe_cpp_native'


class Library:

    def path(self) -> Optional[Path]:
        """The library's file, or None when it is not here."""
        folders = []
        if spec := importlib.util.find_spec(_PACKAGE):
            folders += [Path(place) / '_native'
                        for place in spec.submodule_search_locations or ()]
        folders.append(Path(sys.executable).parent / _PACKAGE / '_native')
        return next((folder / FILE for folder in folders
                     if (folder / FILE).is_file()), None)

    def obtainable(self) -> bool:
        """Whether :meth:`obtain` would bring a library that is not here."""
        return False

    async def obtain(self) -> None:
        """Bring the library. Raises ``SPEECH_UNAVAILABLE`` when it cannot."""
