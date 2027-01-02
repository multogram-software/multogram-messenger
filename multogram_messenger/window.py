"""Opening the messenger: a window of its own when a Chromium browser is
installed, a tab of the default browser otherwise."""

from __future__ import annotations

import os
import shutil
import sys
import webbrowser
from pathlib import Path
from typing import Iterator, Optional

from multogram_messenger import programs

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


def open_window(address: str) -> None:
    for browser in _candidates():
        if browser and Path(browser).is_file():
            try:
                programs.start([browser, f'--app={address}', '--window-size=1280,860'])
                return
            except OSError:
                continue
    programs.own_libraries_aside()
    webbrowser.open(address)
