"""What this copy of the messenger knows about layers, kept between launches.

One small file in the data folder: the list taken last, everything taken
before it, and the accounts whose layer does not follow from their ``.json``
alone. Those keep the layer they were first opened with.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

from . import packaged
from .signed import KEYS, Refused, open_list
from .table import Choice, Table, table_of

log = logging.getLogger(__name__)

DAY = 24 * 3600
#: A check that failed is repeated sooner than the daily one.
RETRY = 3 * 3600

_RELEASE = re.compile(r'\d{1,4}\.\d{1,4}\.\d{1,4}')


class UnknownLayer(Exception):
    """The account's layer is not known here. ``choice.layer`` is the closest
    one, and only the user can decide to use it."""

    def __init__(self, choice: Choice):
        super().__init__('This version of Telegram is not known to the messenger yet')
        self.choice = choice


class Book:

    def __init__(self, file: Path, keys: Mapping[str, str] = KEYS):
        self._file, self._keys = file, keys
        self._lock = threading.RLock()
        self._list: Any = None                      # the signed list taken last
        self._accounts: Dict[str, Dict[str, Any]] = {}
        self._next_check = 0.0
        self.checks = True                          # the user may turn them off
        self.release = ''                           # the newest version published
        self.table: Table = table_of(packaged('known.json'), packaged('surface.json')['id'])
        self._load()

    # ---------------------------------------------------- the published list

    def take(self, update: Any) -> bool:
        """Take what ``updates.json`` of the repository says; whether anything
        was new.

        Raises:
            Refused: The list is not signed by a known key, is damaged, or is
                older than the one taken before. Nothing changes.
        """
        if not isinstance(update, dict):
            raise Refused('not a file of updates')
        with self._lock:
            release = str(update.get('release') or '')
            news = self._extend(update.get('layers'))
            changed = news or (release != self.release)
            if _RELEASE.fullmatch(release):
                self.release = release
            if changed:
                self._save()
            return changed

    def _extend(self, envelope: Any) -> bool:
        if envelope is None:                        # nothing published yet
            return False
        news = open_list(envelope, self._keys)
        if news['serial'] < self.table.serial:
            raise Refused(f"list {news['serial']} is older than {self.table.serial}")
        if news['serial'] == self.table.serial:
            return False
        self.table = self.table.extended(news)
        self._list = envelope
        log.info('List of layers %s taken: up to layer %s',
                 self.table.serial, self.table.newest())
        return True

    # -------------------------------------------------------------- accounts

    def layer_for(self, account: str, platform: str, app_version: str,
                  stated: Optional[int]) -> int:
        """The layer to open ``account`` (its authorization key id) with.

        Raises:
            UnknownLayer: Nobody has agreed to open this one yet.
        """
        choice = self.table.choose(platform, app_version, stated)
        named = _named(platform, app_version, stated)
        with self._lock:
            kept = self._accounts.get(account)
            if kept and kept['named'] != named:     # the .json was changed
                kept = None
            if choice.unknown:
                if kept and kept['agreed'] and kept['layer'] in self.table.speaks:
                    return kept['layer']
                raise UnknownLayer(choice)
            if choice.source == 'current':
                # The next release of the application moves the table on, and
                # this installation has not been updated with it.
                if kept is None:
                    self._keep(account, choice.layer, named, agreed=False)
                    return choice.layer
                if kept['layer'] not in self.table.speaks:
                    raise UnknownLayer(Choice(self.table.closest(kept['layer']), 'current',
                                              unknown=True, needed=kept['layer']))
                return kept['layer']
            if account in self._accounts:           # now it follows from the .json
                del self._accounts[account]
                self._save()
        if choice.source == 'base' and platform in self.table.versions:
            log.info('Version %s of %s is not listed: layer %s is used',
                     app_version, platform, choice.layer)
        return choice.layer

    def agree(self, account: str, platform: str, app_version: str,
              stated: Optional[int], layer: int) -> None:
        """The user wants this account opened with ``layer``, the closest one."""
        with self._lock:
            self._keep(account, layer, _named(platform, app_version, stated), agreed=True)

    def _keep(self, account: str, layer: int, named: str, agreed: bool) -> None:
        self._accounts[account] = {'layer': layer, 'named': named, 'agreed': agreed}
        self._save()

    # ---------------------------------------------------------------- checks

    def due(self) -> bool:
        """Whether it is time to look for news."""
        now = time.time()
        # A clock that was set back must not postpone the check for years.
        return self.checks and not now < self._next_check <= now + DAY

    def checked(self, reached: bool) -> None:
        with self._lock:
            self._next_check = time.time() + (DAY if reached else RETRY)
            self._save()

    def allow_checks(self, allowed: bool) -> None:
        with self._lock:
            self.checks = bool(allowed)
            self._save()

    # ------------------------------------------------------------------ disk

    def _load(self) -> None:
        kept = _read(self._file)
        try:
            if kept.get('taken'):
                self.table = self.table.extended({**kept['taken'], 'serial': 0})
        except (ValueError, TypeError, AttributeError) as exc:
            log.warning('What was known about layers is damaged: %s', exc)
        shipped = packaged('updates.json')
        for envelope in (shipped.get('layers'), kept.get('list')):
            try:
                self._extend(envelope)
            except ValueError as exc:
                log.info('A list of layers is passed over: %s', exc)
        accounts = kept.get('accounts')
        for account, entry in (accounts if isinstance(accounts, dict) else {}).items():
            if isinstance(entry, dict) and isinstance(entry.get('layer'), int):
                self._accounts[account] = {
                    'layer': entry['layer'], 'named': str(entry.get('named')),
                    'agreed': entry.get('agreed') is True}
        self.checks = kept.get('checks') is not False
        if isinstance(kept.get('next_check'), (int, float)):
            self._next_check = kept['next_check']
        self.release = str(kept.get('release') or shipped.get('release') or '')

    def _save(self) -> None:
        text = json.dumps({
            'checks': self.checks, 'next_check': self._next_check, 'release': self.release,
            'accounts': self._accounts, 'taken': self.table.as_news(), 'list': self._list,
        }, indent=1)
        temporary = self._file.with_suffix('.new')
        try:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            temporary.write_text(text, encoding='utf-8')
            os.replace(temporary, self._file)
        except OSError as exc:
            log.warning('%s is not saved: %s', self._file.name, exc)


def _named(platform: str, app_version: str, stated: Optional[int]) -> str:
    """What the ``.json`` says about the application, as one line."""
    return f'{platform} {app_version}' + (f', layer {stated}' if stated else '')


def _read(file: Path) -> Dict[str, Any]:
    try:
        kept = json.loads(file.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        log.warning('%s cannot be read: %s', file.name, exc)
        return {}
    return kept if isinstance(kept, dict) else {}
