"""Starting other programs from the packed application.

It runs with settings of its own that the programs it starts would inherit:
on Linux LD_LIBRARY_PATH names its libraries, which a browser would load
instead of the system's, and on Windows its folder is searched for libraries.
"""

from __future__ import annotations

import contextlib
import os
import subprocess
import sys
from typing import Iterator, Mapping, Optional, Sequence


def start(command: Sequence[str], env: Optional[Mapping[str, str]] = None,
          folder: Optional[str] = None) -> subprocess.Popen:
    """Start a program that goes on when the messenger ends.

    Args:
        env: Added to the environment of the messenger.
        folder: Where it runs.

    Raises:
        OSError: It cannot be started.
    """
    own_libraries_aside()
    options = {}
    if sys.platform == 'win32':
        options['creationflags'] = (subprocess.DETACHED_PROCESS
                                    | subprocess.CREATE_NEW_PROCESS_GROUP)
    else:
        options['start_new_session'] = True
    with _own_folder_aside():
        return subprocess.Popen(
            command, env={**os.environ, **(env or {})}, cwd=folder, close_fds=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, **options)


def own_libraries_aside() -> None:
    """On Linux, whatever is started from now on finds the libraries of the
    system. The messenger itself has found its own by now."""
    if getattr(sys, 'frozen', False) and sys.platform.startswith('linux'):
        before = os.environ.pop('LD_LIBRARY_PATH_ORIG', None)
        os.environ.pop('LD_LIBRARY_PATH', None)
        if before:
            os.environ['LD_LIBRARY_PATH'] = before


@contextlib.contextmanager
def _own_folder_aside() -> Iterator[None]:
    """On Windows, a program started meanwhile does not look for libraries in
    the folder of the messenger."""
    if not getattr(sys, 'frozen', False) or sys.platform != 'win32':
        yield
        return
    import ctypes
    kernel = ctypes.WinDLL('kernel32')
    kernel.SetDllDirectoryW(None)
    try:
        yield
    finally:
        kernel.SetDllDirectoryW(ctypes.c_wchar_p(sys._MEIPASS))
