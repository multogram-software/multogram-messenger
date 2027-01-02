"""Downloading the language packs and keeping them on disk.

A download survives everything short of its removal: a lost connection is
picked up where it broke, a closed application goes on from the same byte the
next time. The file gets its name only after its SHA-256 matched, so a file
that has the name is good.
"""

from __future__ import annotations

import functools
import hashlib
import logging
import os
import shutil
import ssl
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import Future
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Optional

from multogram_messenger.telegram.speech.catalog import Pack

log = logging.getLogger(__name__)

_CHUNK = 256 * 1024
_TIMEOUT = 30
#: Pauses between attempts that brought nothing; one that brought anything
#: starts the count again.
_PAUSES = (1, 2, 5, 10, 20)
#: A running download is told about at most this often.
_NEWS_INTERVAL = 0.5
#: Left free on the disk besides the pack itself.
_SPARE_SPACE = 200 * 1024 * 1024


class _Download:
    """One pack on its way."""

    def __init__(self, received: int):
        self.received = received
        self.checking = False
        self.stop = threading.Event()
        self.thread: Optional[threading.Thread] = None
        self.told_at = 0.0
        #: Set when the download is over, whatever came of it.
        self.over: 'Future[None]' = Future()


class _Failed(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class PackStore:

    def __init__(self, folder: Path, packs: Iterable[Pack],
                 changed: Callable[[Pack], None] = lambda pack: None):
        """``changed`` hears of every change of a pack, on whatever thread
        made it."""
        self.folder = Path(folder)
        self._packs = tuple(packs)
        self._changed = changed
        self._lock = threading.Lock()
        self._downloads: Dict[str, _Download] = {}
        self._failures: Dict[str, str] = {}

    # --------------------------------------------------------------- state

    def path(self, pack: Pack) -> Path:
        return self.folder / _name(pack)

    def _partial(self, pack: Pack) -> Path:
        return self.folder / f'{_name(pack)}.part'

    def ready(self, pack: Pack) -> bool:
        return _size(self.path(pack)) == pack.size

    def describe_one(self, pack: Pack) -> Dict[str, Any]:
        """``state`` is ``absent``, ``paused`` (a part is on disk),
        ``downloading``, ``checking``, ``failed`` or ``ready``."""
        with self._lock:
            download = self._downloads.get(pack.id)
            failure = self._failures.get(pack.id)
        if download is not None:
            state = 'checking' if download.checking else 'downloading'
            received = download.received
        elif self.ready(pack):
            state, received = 'ready', pack.size
        else:
            received = _size(self._partial(pack))
            state = 'failed' if failure else 'paused' if received else 'absent'
        described = {
            'id': pack.id, 'state': state, 'size': pack.size,
            'received': received, 'languages': list(pack.languages),
            'model': pack.model, 'authors': pack.authors,
            'license': pack.license, 'page': pack.page,
        }
        if state == 'failed':
            described['failure'] = failure
        return described

    # ------------------------------------------------------------- changes

    def download(self, pack: Pack) -> None:
        """Start or go on; does nothing for a pack that is here or coming."""
        with self._lock:
            if pack.id in self._downloads or self.ready(pack):
                return
            self._failures.pop(pack.id, None)
            download = _Download(_size(self._partial(pack)))
            self._downloads[pack.id] = download
            download.thread = threading.Thread(
                target=self._run, args=(pack, download),
                name=f'speech-pack-{pack.id}', daemon=True)
            download.thread.start()
        self._changed(pack)

    def over(self, pack: Pack) -> 'Optional[Future[None]]':
        """Done when the download that runs now is over; None without one."""
        with self._lock:
            download = self._downloads.get(pack.id)
        return download.over if download else None

    def pause(self, pack: Pack) -> None:
        """Stop a download, keeping what has arrived."""
        with self._lock:
            download = self._downloads.get(pack.id)
        if download is None:
            return
        download.stop.set()
        download.thread.join(timeout=5)

    def remove(self, pack: Pack) -> None:
        self.pause(pack)
        with self._lock:
            self._failures.pop(pack.id, None)
        for path in (self._partial(pack), self.path(pack)):
            path.unlink(missing_ok=True)
        self._changed(pack)

    def close(self) -> None:
        for pack in self._packs:
            self.pause(pack)

    # ------------------------------------------------------------ download

    def _run(self, pack: Pack, download: _Download) -> None:
        failure = None
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            self._fetch(pack, download)
            if not download.stop.is_set():
                self._accept(pack, download)
        except _Failed as exc:
            failure = exc.code
            log.warning('Language pack %s: %s', pack.id, exc)
        except OSError as exc:
            failure = 'DISK'
            log.warning('Language pack %s could not be written: %s', pack.id, exc)
        except Exception:
            failure = 'NETWORK'
            log.exception('Language pack %s failed', pack.id)
        finally:
            with self._lock:
                self._downloads.pop(pack.id, None)
                if failure and not download.stop.is_set():
                    self._failures[pack.id] = failure
            self._changed(pack)
            download.over.set_result(None)

    def _fetch(self, pack: Pack, download: _Download) -> None:
        """Bring the missing bytes, however many connections it takes."""
        partial = self._partial(pack)
        if _size(partial) > pack.size:
            partial.unlink()
        missing = pack.size - _size(partial)
        if shutil.disk_usage(self.folder).free < missing + _SPARE_SPACE:
            raise _Failed('NO_SPACE', 'not enough space on the disk')
        attempt = 0
        while not download.stop.is_set():
            before = _size(partial)
            download.received = before
            if before == pack.size:
                return
            try:
                self._fetch_once(pack, partial, download)
                reason = 'the connection was closed early'
            except (urllib.error.URLError, ConnectionError, TimeoutError,
                    ssl.SSLError, _Interrupted) as exc:
                reason = str(exc) or type(exc).__name__
            if _size(partial) > before:
                attempt = 0
                continue
            if attempt == len(_PAUSES):
                raise _Failed('NETWORK', reason)
            log.info('Language pack %s: %s; trying again', pack.id, reason)
            download.stop.wait(_PAUSES[attempt])
            attempt += 1

    def _fetch_once(self, pack: Pack, partial: Path, download: _Download) -> None:
        start = _size(partial)
        request = urllib.request.Request(
            pack.url, headers={'User-Agent': 'speech', 'Accept-Encoding': 'identity'})
        if start:
            request.add_header('Range', f'bytes={start}-')
        # The system's proxy settings apply, as for any other program.
        with urllib.request.urlopen(request, timeout=_TIMEOUT,
                                    context=_tls()) as answer:
            if start and answer.status != 206:
                start = 0                        # the server starts from scratch
            with open(partial, 'ab' if start else 'wb') as file:
                download.received = start
                while not download.stop.is_set():
                    try:
                        chunk = answer.read(_CHUNK)
                    except Exception as exc:     # http.client has a dozen of them
                        raise _Interrupted(str(exc)) from exc
                    if not chunk:
                        return
                    file.write(chunk)
                    download.received += len(chunk)
                    if download.received > pack.size:
                        raise _Failed('DAMAGED', 'more data than the pack has')
                    if time.monotonic() - download.told_at >= _NEWS_INTERVAL:
                        download.told_at = time.monotonic()
                        self._changed(pack)

    def _accept(self, pack: Pack, download: _Download) -> None:
        download.checking = True
        self._changed(pack)
        partial = self._partial(pack)
        digest = hashlib.sha256()
        with open(partial, 'rb') as file:
            while chunk := file.read(4 << 20):
                if download.stop.is_set():
                    return
                digest.update(chunk)
        if digest.hexdigest() != pack.sha256:
            partial.unlink()
            raise _Failed('DAMAGED', 'the checksum does not match')
        _replace(partial, self.path(pack))
        log.info('Language pack %s is ready', pack.id)


class _Interrupted(Exception):
    """The connection broke in the middle of an answer."""


def _name(pack: Pack) -> str:
    """A repository may keep its files in folders, this one does not."""
    return pack.file.rpartition('/')[2]


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


@functools.lru_cache(maxsize=1)
def _tls() -> ssl.SSLContext:
    """The system's certificates and, where they are few, certifi's."""
    context = ssl.create_default_context()
    try:
        import certifi
        context.load_verify_locations(certifi.where())
    except (ImportError, OSError):
        pass
    return context


def _replace(source: Path, target: Path) -> None:
    """An antivirus may hold a file that has just been written."""
    for pause in (0.2, 0.5, 1, 2):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            time.sleep(pause)
    os.replace(source, target)
