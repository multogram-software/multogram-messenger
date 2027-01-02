"""One version takes the place of another while the window stays open.

The running messenger starts the new one, or its installer, and goes on
working. The newcomer does the rest: it brings its files, asks the running one
to close (:func:`running.close`), changes the files and starts the messenger
again at the same address and with the same token, so the page that is open
finds it there. Should anything go wrong, the files that were there are put
back and the old version is started again.

What the next messenger has to know travels in its environment, which also
gets through the installer (``packaging/setup.iss``). The version that was
expected is a part of it: another one starting means that the update failed.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import tarfile
import time
import zipfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from multogram_messenger import programs, running

from .installation import Installation

log = logging.getLogger(__name__)

#: ``{"options": […], "token": "…", "version": "…"}``
RESUME = 'MULTOGRAM_MESSENGER_RESUME'
#: The option a new version is started with to take the place of a program.
REPLACE = '--replace'

#: An antivirus may hold files that have just been written or closed.
_PAUSES = (0.2, 0.5, 1, 2, 4, 8)

_launch: Optional[Dict[str, Any]] = None


# ------------------------------------------------------- what is handed over


def remember(options: List[str], token: str) -> None:
    """How the messenger that runs now was started. Without it there is no
    window to come back to, and no update from it."""
    global _launch
    _launch = {'options': options, 'token': token}


def possible() -> bool:
    return _launch is not None


def resumed() -> Dict[str, Any]:
    """What the version before this one left, once; empty at a usual start."""
    try:
        told = json.loads(os.environ.pop(RESUME, '') or '{}')
        return told if isinstance(told, dict) else {}
    except ValueError:
        return {}


def _environment(told: Dict[str, Any]) -> Dict[str, str]:
    return {RESUME: json.dumps(told),
            # Without it the packed application takes itself for a part of the
            # one that started it.
            'PYINSTALLER_RESET_ENVIRONMENT': '1'}


# ----------------------------------------------------- in the version leaving


def begin(here: Installation, file: Path, version: str, folder: Path) -> subprocess.Popen:
    """Start what brings ``version``: ``file``, checked already.

    Args:
        folder: For what has to be unpacked. Emptied first.

    Raises:
        OSError, ValueError: It cannot be unpacked or started.
    """
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True, exist_ok=True)
    if here.by_installer:
        command = [str(file), '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART',
                   f'/DIR={here.place}', f'/LOG={folder / "setup.log"}']
    else:
        _unpack(file, folder)
        command = [str(_program_in(folder, here)), REPLACE, str(here.program)]
    return programs.start(command, env=_environment({**(_launch or {}), 'version': version}),
                          folder=str(folder))


def _unpack(file: Path, folder: Path) -> None:
    if sys.platform == 'darwin':                    # keeps the links and rights of an .app
        subprocess.run(['ditto', '-x', '-k', str(file), str(folder)], check=True,
                       stdin=subprocess.DEVNULL, capture_output=True)
    elif file.name.endswith('.zip'):
        with zipfile.ZipFile(file) as archive:
            archive.extractall(folder)
    else:
        with tarfile.open(file) as archive:
            archive.extractall(folder, filter='data')


def _program_in(folder: Path, here: Installation) -> Path:
    """The program of an unpacked release: where ``here`` has its own."""
    tail = here.program.relative_to(here.place)
    for top in sorted(folder.iterdir()):
        program = top / tail
        if program.is_file():
            return program
        # The user may have renamed the program; the release has one of its own.
        others = [p for p in program.parent.glob(f'*{tail.suffix}') if p.is_file()]
        if program.parent.is_dir() and len(others) == 1:
            return others[0]
    raise FileNotFoundError(f'no program in {folder}')


# ---------------------------------------------------- in the version arriving


def replace(program: Path, close: Callable[[], bool] = running.close) -> int:
    """Put this copy in the place of the one ``program`` starts, and start it
    there. Returns the exit code: anything but zero means the old version was
    left as it is, or put back."""
    here, there = Installation.of(Path(sys.executable).resolve()), Installation.of(program)
    env = _environment(resumed())
    names = {entry.name: program.name if entry == here.program else entry.name
             for entry in here.place.iterdir()}
    try:
        for source, target in names.items():        # the old one still works meanwhile
            _bring(here.place / source, there.place / f'{target}.new')
    except OSError as exc:
        log.error('The new version cannot be copied: %s', exc)
        _remove(there.place, names.values(), '.new')
        return 1
    if not close():
        log.error('The running messenger did not close')
        _remove(there.place, names.values(), '.new')
        return 1
    try:
        _swap(there.place, list(names.values()))
    except OSError as exc:
        log.error('The files cannot be changed, the old version goes on: %s', exc)
        _remove(there.place, names.values(), '.new')
        programs.start([str(program)], env=env, folder=str(there.place))
        return 1
    programs.start([str(program)], env=env, folder=str(there.place))
    _remove(there.place, names.values(), '.old')
    return 0


def _bring(source: Path, target: Path) -> None:
    _delete(target)
    if source.is_dir():
        shutil.copytree(source, target, symlinks=True)
    else:
        shutil.copy2(source, target)


def _swap(place: Path, names: List[str]) -> None:
    """``name.new`` becomes ``name`` for all of them, or for none."""
    done = []
    try:
        for name in names:
            _delete(place / f'{name}.old')
            if (place / name).exists():
                _move(place / name, place / f'{name}.old')
            done.append(name)
            _move(place / f'{name}.new', place / name)
    except OSError:
        for name in reversed(done):
            if (place / f'{name}.old').exists():
                _delete(place / name)
                _move(place / f'{name}.old', place / name)
        raise


def _move(source: Path, target: Path) -> None:
    for pause in _PAUSES:
        try:
            os.rename(source, target)
            return
        except PermissionError:
            time.sleep(pause)
    os.rename(source, target)


def _delete(path: Path) -> None:
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def _remove(place: Path, names, ending: str) -> None:
    """What is left of a change. Nothing depends on it going."""
    for name in names:
        try:
            _delete(place / f'{name}{ending}')
        except OSError as exc:
            log.info('%s%s stays: %s', name, ending, exc)
