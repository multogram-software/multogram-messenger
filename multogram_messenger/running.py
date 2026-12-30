"""One messenger per data folder.

Started a second time, the messenger opens the window of the first instead of
running beside it: two of them would compete for the same sessions. The
address of the running one, its token included, lies in the data folder, which
only the user can read and where the sessions themselves are. The same file
lets ``--quit`` close it, which the installer does before an update.
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import sys
import time
import urllib.request
from typing import Optional

from multogram_messenger import paths


def _file():
    return paths.DATA_DIR / 'running.json'


def announce(origin: str, address: str) -> None:
    paths.ensure_data_dirs()
    file = _file()
    file.touch(mode=0o600)
    file.write_text(json.dumps({'pid': os.getpid(), 'origin': origin,
                                'address': address}), encoding='utf-8')


def withdraw() -> None:
    if (_read() or {}).get('pid') == os.getpid():
        _file().unlink(missing_ok=True)


def address() -> Optional[str]:
    """The address of the messenger already running on this data, or None."""
    known = _read()
    if not known:
        return None
    # Straight to this computer, whatever proxy the system is set to use.
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with direct.open(f"{known['origin']}/healthz", timeout=2) as answer:
            alive = json.load(answer)
    except (OSError, ValueError, KeyError):
        return None                                 # it crashed or was killed
    return known.get('address') if alive.get('pid') == known.get('pid') else None


def close(wait: float = 25.0) -> bool:
    """Close the messenger running on this data and wait for its process to
    end. True when none is left running."""
    link = address()
    if not link:
        return True
    known = _read() or {}
    browser = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    try:
        browser.open(link, timeout=5).close()       # trades the token for the cookie
        browser.open(urllib.request.Request(f"{known['origin']}/quit", b'', method='POST'),
                     timeout=5).close()
    except (OSError, KeyError):
        return False
    return _ended(known['pid'], wait)


def _ended(pid: int, wait: float) -> bool:
    """Whether the messenger ends within ``wait`` seconds."""
    if sys.platform == 'win32':                     # its files are free only with the process
        import ctypes
        kernel = ctypes.WinDLL('kernel32')
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x00100000, False, pid)         # SYNCHRONIZE
        if not handle:
            return True
        try:
            return kernel.WaitForSingleObject(ctypes.c_void_p(handle), int(wait * 1000)) == 0
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
    until = time.monotonic() + wait
    while time.monotonic() < until:
        # An ended process stays listed until its parent asks about it, so the
        # word of the messenger itself counts first: it withdraws last of all.
        if (_read() or {}).get('pid') != pid:
            return True
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.2)
    return False


def _read() -> Optional[dict]:
    try:
        known = json.loads(_file().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return known if isinstance(known, dict) else None
