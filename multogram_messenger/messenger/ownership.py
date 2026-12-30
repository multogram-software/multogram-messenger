"""One session, one process.

Telegram revokes an authorization that speaks from two connections it cannot
reconcile (``AUTH_KEY_DUPLICATED``), and the account is logged out. Inside one
process the session pool prevents that; between processes a lock file named
after the authorization does.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, Optional

from multogram_messenger import paths

log = logging.getLogger(__name__)

# The lock covers one byte far past the record, which therefore stays readable
# to the process that is refused (a locked range is not, on Windows).
_LOCK_OFFSET = 1 << 20


def _lock(fd: int) -> bool:
    try:
        if sys.platform == 'win32':
            import msvcrt
            os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


class SessionClaim:
    """This process's hold on one authorization."""

    __slots__ = ('_fd',)

    def __init__(self, fd: Optional[int]):
        self._fd = fd

    def release(self) -> None:
        fd, self._fd = self._fd, None
        if fd is not None:
            os.close(fd)                    # closing drops the lock


class SessionOwnership:

    def __init__(self, directory: Optional[Path] = None) -> None:
        self._directory = Path(directory or paths.LOCKS_DIR)

    def _path(self, auth_key_id: str) -> Path:
        return self._directory / f'{auth_key_id}.lock'

    def claim(self, auth_key_id: str, session_file: str) -> Optional[SessionClaim]:
        """The claim, or None when another process holds the authorization.

        A lock folder that cannot be used gives an unguarded claim and a
        warning: refusing every session over it would be worse.
        """
        try:
            paths.private_dir(self._directory)
            fd = os.open(str(self._path(auth_key_id)), os.O_RDWR | os.O_CREAT, 0o600)
        except OSError as exc:
            log.warning('Session locks are off, %s is unusable: %s',
                        self._directory, exc)
            return SessionClaim(None)
        if not _lock(fd):
            os.close(fd)
            return None
        record = {'pid': os.getpid(), 'process': Path(sys.executable).name,
                  'session_file': str(session_file), 'since': int(time.time())}
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            os.ftruncate(fd, 0)
            os.write(fd, json.dumps(record).encode('utf-8'))
        except OSError:
            pass                            # the lock is the claim, not the record
        return SessionClaim(fd)

    def holder(self, auth_key_id: str) -> Dict[str, Any]:
        """What the process holding the authorization wrote about itself."""
        try:
            data = json.loads(self._path(auth_key_id).read_bytes()[:4096]
                              .decode('utf-8').strip('\x00 \n') or '{}')
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}
