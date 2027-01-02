"""The release file on its way here, and the press that installs it.

A download survives a lost connection and a closed messenger: it goes on from
the byte it stopped at. The file gets its name only after its checksum matched
the signed one, and the checksum is counted once more right before the file is
used.
"""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
import subprocess
import threading
import time
import urllib.error
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from multogram_messenger import __version__, paths, repository

from . import handover, installation, release
from .installation import Installation

log = logging.getLogger(__name__)

_CHUNK = 256 * 1024
_TIMEOUT = 30
#: Pauses between attempts that brought nothing.
_PAUSES = (1, 2, 5, 10, 20)
#: No release file comes close: something else is being sent instead.
_LARGEST = 500 << 20
#: Unpacked, copied and with the old version still beside it, a release takes
#: several times its size.
_SPACE = 12
#: Seconds for the new version to unpack, copy itself and close this one.
_TAKEOVER = 150
#: What is new, by the language of the page. The first one is always there.
_CHANGELOGS = {'en': 'CHANGELOG.md', 'ru': 'CHANGELOG.ru.md'}


class Failure(Exception):
    """Why an update stopped, by a name the page has a text for."""

    def __init__(self, code: str, text: str = ''):
        super().__init__(text or code)
        self.code = code


@dataclass(frozen=True)
class Offer:
    """What is known about a version after asking GitHub about it."""

    version: str
    news: Dict[str, List[Dict[str, Any]]]           # by language
    name: str = ''                                  # the file for this copy
    sha256: str = ''
    size: int = 0

    @property
    def installable(self) -> bool:
        """Signed, and for a copy that can be replaced."""
        return bool(self.sha256)


class _Stopped(Exception):
    """The user changed their mind."""


class Updater:

    def __init__(self, folder: Path, here: Optional[Installation] = None,
                 version: str = __version__, failure: str = ''):
        """
        Args:
            folder: Where release files are kept until they are installed.
            here: This copy, None when it cannot be replaced.
            failure: Why the update started before this launch did not work.
        """
        self.folder, self.here, self.installed = Path(folder), here, version
        self._lock = threading.Lock()
        self._offers: Dict[str, Offer] = {}
        self._state = ''                            # downloading, checking, installing
        self._received = self._size = 0
        self._failure = failure
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    # --------------------------------------------------------------- state

    def state(self, version: str) -> Dict[str, Any]:
        """Where the update to ``version`` stands: ``offered``, ``downloading``,
        ``checking``, ``ready``, ``installing`` or ``failed``."""
        with self._lock:
            state, failure = self._state, self._failure
            received, size = self._received, self._size
        if not state:
            state = 'failed' if failure else 'ready' if self._ready(version) else 'offered'
        return {'state': state, 'failure': failure or None, 'received': received, 'size': size}

    def _ready(self, version: str) -> bool:
        name = self.here.file(version) if self.here else None
        return bool(name) and (self.folder / name).is_file()

    # --------------------------------------------------------------- offer

    def offer(self, version: str) -> Offer:
        """Ask GitHub what ``version`` brings and what of it is for this copy.

        Raises:
            Failure: ``NETWORK``.
        """
        with self._lock:
            known = self._offers.get(version)
        if known:
            return known
        try:
            offer = Offer(version, self._news(version), *self._file_for(version))
        except (OSError, ValueError) as exc:
            raise Failure('NETWORK', str(exc)) from exc
        with self._lock:
            self._offers[version] = offer
        return offer

    def _news(self, version: str) -> Dict[str, List[Dict[str, Any]]]:
        news = {}
        for language, path in _CHANGELOGS.items():
            try:
                text = repository.read(repository.SOURCE.format(at=f'v{version}', path=path))
            except urllib.error.HTTPError as exc:
                if not news or exc.code != 404:
                    raise
                continue
            news[language] = release.news(text.decode('utf-8', 'replace'), version,
                                          self.installed)
        return news

    def _file_for(self, version: str) -> tuple:
        """Name, checksum and size of the file for this copy; nothing when it
        has to be taken by hand."""
        name = self.here.file(version) if self.here and handover.possible() else None
        if not name:
            return ()
        try:
            listed = release.checksums(
                repository.read(release.address(version, release.SUMS)),
                repository.read(release.address(version, release.SIGNATURE)))
        except release.Untrusted as exc:
            log.warning('Version %s is not to be installed: %s', version, exc)
            return ()
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            log.warning('Version %s is not signed', version)
            return ()
        if name not in listed:
            log.warning('Version %s has no %s', version, name)
            return ()
        with repository.ask(release.address(version, name), method='HEAD') as answer:
            size = int(answer.headers.get('Content-Length') or 0)
        if not 0 < size <= _LARGEST:
            raise ValueError(f'{name} of {size} bytes')
        return name, listed[name], size

    # ------------------------------------------------------------- changes

    def download(self, version: str) -> None:
        """Bring the file of ``version`` here; does nothing while busy."""
        self._run('downloading', self._download, version)

    def install(self, version: str) -> None:
        """Start the new version in place of this one. This messenger is asked
        to close when the new one is ready to change the files."""
        self._run('installing', self._install, version)

    def cancel(self) -> None:
        """Stop a download, keeping what has arrived."""
        with self._lock:
            thread = self._thread if self._state in ('downloading', 'checking') else None
        if thread:
            self._stop.set()
            thread.join(timeout=5)

    def _run(self, state: str, work: Callable[[str], None], version: str) -> None:
        with self._lock:
            if self._state:
                return
            self._state, self._failure = state, ''
            self._received = self._size = 0
            self._stop.clear()
            self._thread = threading.Thread(
                target=self._work, args=(work, version), name='update', daemon=True)
            self._thread.start()

    def _work(self, work: Callable[[str], None], version: str) -> None:
        failure = ''
        try:
            work(version)
        except _Stopped:
            pass
        except Failure as exc:
            failure = exc.code
            log.warning('The update to %s stopped: %s', version, exc)
        except OSError as exc:
            failure = 'DISK'
            log.warning('The update to %s stopped: %s', version, exc)
        except Exception:
            failure = 'INSTALL'
            log.exception('The update to %s failed', version)
        finally:
            with self._lock:
                self._state, self._failure = '', failure

    def _trusted(self, version: str) -> Offer:
        offer = self.offer(version)
        if not offer.installable:
            raise Failure('UNTRUSTED', 'nothing signed for this copy')
        return offer

    # ------------------------------------------------------------ download

    def _download(self, version: str) -> None:
        offer = self._trusted(version)
        paths.private_dir(self.folder)
        self._clear(keep=offer.name)
        target = self.folder / offer.name
        if target.is_file():
            return
        partial = self.folder / f'{offer.name}.part'
        self._tell(_size(partial), offer.size)
        if shutil.disk_usage(self.folder).free < offer.size * _SPACE:
            raise Failure('NO_SPACE')
        self._fetch(release.address(version, offer.name), partial, offer.size)
        self._tell(offer.size, offer.size, 'checking')
        if self._checksum(partial) != offer.sha256:
            partial.unlink()
            raise Failure('DAMAGED', 'the checksum does not match')
        _rename(partial, target)
        log.info('Version %s is ready to be installed', version)

    def _tell(self, received: int, size: int, state: str = 'downloading') -> None:
        with self._lock:
            self._state, self._received, self._size = state, received, size

    def _fetch(self, url: str, partial: Path, size: int) -> None:
        """Bring the missing bytes, however many connections it takes."""
        if _size(partial) > size:
            partial.unlink()
        attempt = 0
        while (before := _size(partial)) < size:
            try:
                self._fetch_once(url, partial, size)
                reason = 'the connection was closed early'
            except _Stopped:
                raise
            except _Broken as exc:
                reason = str(exc)
            if _size(partial) > before:
                attempt = 0
                continue
            if attempt == len(_PAUSES):
                raise Failure('NETWORK', reason)
            if self._stop.wait(_PAUSES[attempt]):
                raise _Stopped
            attempt += 1

    def _fetch_once(self, url: str, partial: Path, size: int) -> None:
        start = _size(partial)
        headers = {'Accept-Encoding': 'identity'}
        if start:
            headers['Range'] = f'bytes={start}-'
        try:
            answer = repository.ask(url, timeout=_TIMEOUT, **headers)
        except OSError as exc:
            raise _Broken(str(exc)) from exc
        with answer:
            if start and answer.status != 206:
                start = 0                           # the server starts from scratch
            with open(partial, 'ab' if start else 'wb') as file:
                received = start
                while True:
                    if self._stop.is_set():
                        raise _Stopped
                    try:
                        chunk = answer.read1(_CHUNK)
                    except Exception as exc:        # http.client has a dozen of them
                        raise _Broken(str(exc)) from exc
                    if not chunk:
                        return
                    received += len(chunk)
                    if received > size:
                        raise Failure('DAMAGED', 'more data than the file has')
                    file.write(chunk)
                    self._tell(received, size)

    def _checksum(self, file: Path) -> str:
        digest = hashlib.sha256()
        with open(file, 'rb') as data:
            while chunk := data.read(4 << 20):
                if self._stop.is_set():
                    raise _Stopped
                digest.update(chunk)
        return digest.hexdigest()

    # ------------------------------------------------------------- install

    def _install(self, version: str) -> None:
        offer = self._trusted(version)
        file = self.folder / offer.name
        if self._checksum(file) != offer.sha256:    # it has been lying on the disk
            file.unlink()
            raise Failure('DAMAGED', 'the file has changed since it was downloaded')
        try:
            newcomer = handover.begin(self.here, file, version, self.folder / 'unpacked')
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            raise Failure('INSTALL', str(exc)) from exc
        log.info('Version %s takes over', version)
        # Whoever succeeds closes this messenger. Still being here when the
        # newcomer ends means that it did not.
        try:
            code = newcomer.wait(_TAKEOVER)
        except subprocess.TimeoutExpired:
            newcomer.kill()                         # no file changes before this one closes
            raise Failure('INSTALL', 'the new version does not go on') from None
        raise Failure('INSTALL', f'the new version ended with code {code}')

    def tidy(self, version: str) -> None:
        """Remove what earlier updates left. The file of ``version``, when it
        is newer than this one, is still to be installed."""
        waits = self.here and release.newer(version, self.installed)
        with self._lock:
            if not self._state:
                self._clear(keep=waits and self.here.file(version))
            self._failure = self._failure if waits else ''

    def _clear(self, keep: Optional[str]) -> None:
        for entry in self.folder.iterdir() if self.folder.is_dir() else ():
            if keep and entry.name.startswith(keep):
                continue
            try:
                shutil.rmtree(entry) if entry.is_dir() else entry.unlink()
            except OSError as exc:                  # a program in it has not ended yet
                log.info('%s stays for now: %s', entry.name, exc)

    def close(self) -> None:
        self.cancel()


class _Broken(Exception):
    """The connection, not the file."""


def _size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _rename(source: Path, target: Path) -> None:
    """An antivirus may hold a file that has just been written."""
    for pause in (0.2, 0.5, 1, 2):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            time.sleep(pause)
    os.replace(source, target)


def updater(failure: str = '') -> Updater:
    """The one of this messenger."""
    return Updater(paths.UPDATES_DIR, installation.this(), failure=failure)
