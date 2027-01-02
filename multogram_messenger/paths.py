"""Where the messenger keeps its data.

One folder per user holds everything: the sessions, the catalogue of accounts,
the media cache and the locks. ``MULTOGRAM_MESSENGER_DATA`` (or ``--data``)
points it elsewhere.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

DATA_ENV = "MULTOGRAM_MESSENGER_DATA"


def default_data_dir() -> Path:
    override = os.environ.get(DATA_ENV)
    if override:
        return Path(override).expanduser().resolve()
    home = Path.home()
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")
    elif sys.platform == "darwin":
        base = home / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or home / ".local" / "share")
    return base / "Multogram Messenger"


def use(folder) -> None:
    """Keep the data in ``folder``. Called before anything reads the paths."""
    global DATA_DIR, SESSIONS_DIR, CACHE_DIR, LOCKS_DIR, UPLOADS_DIR, SPEECH_DIR
    global UPDATES_DIR, CATALOGUE_FILE, LAYERS_FILE
    DATA_DIR = Path(folder).expanduser().resolve()
    SESSIONS_DIR = DATA_DIR / "sessions"
    CACHE_DIR = DATA_DIR / "cache"
    LOCKS_DIR = DATA_DIR / "locks"
    UPLOADS_DIR = DATA_DIR / "uploads"
    SPEECH_DIR = DATA_DIR / "speech"        # language packs, made on demand
    UPDATES_DIR = DATA_DIR / "updates"      # a release on its way here
    CATALOGUE_FILE = DATA_DIR / "accounts.db"
    LAYERS_FILE = DATA_DIR / "layers.json"  # see the package ``layers``


use(default_data_dir())


def private_dir(path: Path) -> Path:
    """Create ``path`` readable by the current user only (on systems with
    POSIX permissions; a Windows profile folder is private already)."""
    path.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        path.chmod(0o700)
    return path


def ensure_data_dirs() -> None:
    for folder in (DATA_DIR, SESSIONS_DIR, CACHE_DIR, LOCKS_DIR, UPLOADS_DIR):
        private_dir(folder)


def inside(path: Path, folder: Path) -> bool:
    """Whether ``path`` is a file below ``folder``, symlinks followed."""
    try:
        path.resolve().relative_to(folder.resolve())
        return True
    except (ValueError, OSError):
        return False


def sendable(path) -> Path:
    """The file to send: one the user gave to the page, or made from it.

    The page is told everything Telegram shows, so a page tricked by a message
    must not be able to name just any file of this computer.
    """
    found = Path(path).expanduser().resolve()
    if not (inside(found, UPLOADS_DIR) or inside(found, CACHE_DIR)):
        raise ValueError(f"The messenger was not given this file: {found.name}")
    return found


def downloadable(path) -> Path:
    """Where a download may be written: a place inside ``uploads``."""
    found = Path(path).expanduser().resolve()
    if not inside(found, UPLOADS_DIR):
        raise ValueError(f"Not a place for downloads: {found.name}")
    return found
