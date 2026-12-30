"""Opening the messenger: a window of its own when a Chromium browser is
installed, a tab of the default browser otherwise."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import webbrowser
from pathlib import Path
from typing import Iterator, Optional

_WINDOWS = (
    r'Microsoft\Edge\Application\msedge.exe',
    r'Google\Chrome\Application\chrome.exe',
    r'BraveSoftware\Brave-Browser\Application\brave.exe',
)
_MAC = (
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
)
_LINUX = ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge',
          'brave-browser')


def _candidates() -> Iterator[Optional[str]]:
    if sys.platform == 'win32':
        for root in ('ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'):
            for tail in _WINDOWS:
                yield str(Path(os.environ.get(root) or 'C:/') / tail)
    elif sys.platform == 'darwin':
        yield from _MAC
    else:
        for name in _LINUX:
            yield shutil.which(name)


def _own_libraries_aside() -> None:
    """The packed application for Linux runs with LD_LIBRARY_PATH set to its
    own libraries. A browser started with it would load them instead of the
    system's and could fail to start."""
    if getattr(sys, 'frozen', False) and sys.platform.startswith('linux'):
        before = os.environ.pop('LD_LIBRARY_PATH_ORIG', None)
        os.environ.pop('LD_LIBRARY_PATH', None)
        if before:
            os.environ['LD_LIBRARY_PATH'] = before


def open_window(address: str) -> None:
    _own_libraries_aside()
    for browser in _candidates():
        if browser and Path(browser).is_file():
            try:
                subprocess.Popen(
                    [browser, f'--app={address}', '--window-size=1280,860'],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL)
                return
            except OSError:
                continue
    webbrowser.open(address)
