"""This copy of the messenger: what it is made of and how it can be replaced.

Only a packed application can be: one installed with Python belongs to the
tool that installed it, and a copy in a folder nobody may write to stays as it
is. Those are told where to get the new version.
"""

from __future__ import annotations

import os
import platform
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

#: How release files name the systems they are for.
_SYSTEMS = {
    ('win32', 'amd64'): 'windows-x64',
    ('darwin', 'arm64'): 'macos-arm64',
    ('darwin', 'x86_64'): 'macos-x64',
    ('linux', 'x86_64'): 'linux-x64',
}


@dataclass(frozen=True)
class Installation:
    """A packed messenger.

    Attributes:
        program: What the system starts.
        place: The folder whose contents are the messenger: the one of the
            program, or the whole ``.app``.
        by_installer: The installer for Windows put it there, and only it can
            keep what Windows knows about it right.
    """

    program: Path
    place: Path
    by_installer: bool = False

    @classmethod
    def of(cls, program: Path) -> Installation:
        if program.parent.name == 'MacOS' and program.parent.parent.name == 'Contents':
            return cls(program, program.parents[2])
        return cls(program, program.parent, (program.parent / 'unins000.exe').is_file())

    def file(self, version: str) -> Optional[str]:
        """The name of the release file that brings ``version`` here."""
        system = _SYSTEMS.get((sys.platform, platform.machine().lower()))
        if system is None:
            return None
        ending = '-setup.exe' if self.by_installer else \
            '.tar.gz' if system.startswith('linux') else '.zip'
        return f'Multogram-Messenger-{version}-{system}{ending}'

    def replaceable(self) -> bool:
        # macOS starts a program it does not trust yet from a hidden copy that
        # nobody can write to. Moved to another folder, it starts from there.
        if self.file('0') is None or 'AppTranslocation' in self.place.parts:
            return False
        if self.by_installer:
            return True
        if sys.platform != 'win32':
            return os.access(self.place, os.W_OK)
        try:
            tempfile.TemporaryFile(dir=self.place).close()
            return True
        except OSError:
            return False


def packed() -> bool:
    return bool(getattr(sys, 'frozen', False))


def this() -> Optional[Installation]:
    """This copy, when it can be replaced."""
    if not packed():
        return None
    here = Installation.of(Path(sys.executable).resolve())
    return here if here.replaceable() else None
