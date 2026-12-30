"""The table of versions and layers, and the choice made from it."""

from __future__ import annotations

import re
from dataclasses import dataclass, replace
from typing import Any, Dict, FrozenSet, Mapping, Optional, Tuple

Version = Tuple[int, int, int]

#: What a layer may look like. Anything else is a damaged file, not a layer.
LAYERS = range(200, 1000)

_VERSION = re.compile(r'(\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?(?![\d.])')
_PUBLISHED = re.compile(r'\d{1,3}\.\d{1,3}\.\d{1,3}( beta)?')
_SURFACE = re.compile(r'[0-9a-f]{24}')


class Malformed(ValueError):
    """The data is not a table of versions."""


@dataclass(frozen=True)
class Choice:
    """The layer for one account.

    Attributes:
        layer: The layer to speak.
        source: Where it comes from: ``stated`` in the ``.json``, the
            ``version`` named there, the ``current`` release of an application
            whose versions are not listed, or the ``base`` for all the others.
        unknown: The account's own layer is newer than anything known here and
            ``layer`` is only the closest one: not to be used without asking.
        needed: The account's own layer, when that much is known.
    """

    layer: int
    source: str
    unknown: bool = False
    needed: Optional[int] = None


@dataclass(frozen=True)
class Table:
    """Everything known about versions and layers. It only ever grows: what an
    account has once introduced itself with stays true."""

    surface: str
    written_for: FrozenSet[int]                     # layers of the parsers
    base: int                                       # for applications not listed
    versions: Mapping[str, Mapping[Version, int]]
    beta: FrozenSet[Tuple[str, Version]]
    current: Mapping[str, int]                      # applications not listed by version
    updated: str                                    # YYYY-MM-DD
    allowed: FrozenSet[int] = frozenset()           # newer layers that change nothing
    serial: int = 0

    # ------------------------------------------------------------ questions

    @property
    def speaks(self) -> FrozenSet[int]:
        return self.written_for | self.allowed

    def newest(self) -> int:
        """The newest layer proven to work: for an application of one's own,
        whose version says nothing about the layer."""
        return max(self.speaks)

    def closest(self, wanted: int) -> int:
        """The newest layer spoken here that is not newer than ``wanted``."""
        return max((n for n in self.speaks if n <= wanted), default=self.base)

    def choose(self, platform: str, app_version: str,
               stated: Optional[int] = None) -> Choice:
        """The layer of an account of ``platform`` whose file names this
        version and, maybe, a layer."""
        if stated in self.speaks:
            return Choice(stated, 'stated')
        if stated in LAYERS and stated > min(self.speaks):
            return Choice(self.closest(stated), 'stated', unknown=True, needed=stated)

        listed = self.versions.get(platform)
        version = read_version(app_version)
        if listed and version:
            layer = listed.get(version)
            if layer in self.speaks:
                return Choice(layer, 'version')
            if layer is not None and layer > min(self.speaks):
                return Choice(self.closest(layer), 'version', unknown=True, needed=layer)
            if layer is None and version > self._last(platform):
                return Choice(self._closest_version(platform), 'version', unknown=True)
        if platform in self.current:
            return Choice(self.current[platform], 'current')
        return Choice(self.base, 'base')

    def span(self, platform: str) -> Tuple[Version, Version]:
        """The oldest and the newest released version listed whose layer is
        spoken here."""
        fit = [v for v, layer in self.versions[platform].items()
               if layer in self.speaks and (platform, v) not in self.beta]
        return min(fit), max(fit)

    def _last(self, platform: str) -> Version:
        # Few follow the beta channel, and it runs ahead: a release above the
        # last known one is new even when a later beta is listed.
        return max(v for v in self.versions[platform] if (platform, v) not in self.beta)

    def _closest_version(self, platform: str) -> int:
        return self.versions[platform][self.span(platform)[1]]

    # -------------------------------------------------------------- growing

    def extended(self, news: Mapping[str, Any]) -> 'Table':
        """This table and what a published list adds to it. A version already
        here keeps its layer."""
        versions, beta = {}, set(self.beta)
        for platform, known in self.versions.items():
            fresh, fresh_beta = _read_versions(news.get(platform) or {})
            versions[platform] = {**fresh, **known}
            beta |= {(platform, v) for v in fresh_beta if v not in known}
        allowed = set(self.allowed)
        for layer, surfaces in _mapping(news.get('layers') or {}).items():
            if not (isinstance(surfaces, list)
                    and all(isinstance(s, str) and _SURFACE.fullmatch(s) for s in surfaces)):
                raise Malformed(f'layer {layer} names no surfaces')
            if self.surface in surfaces:
                allowed.add(_layer(layer))
        grown = replace(self, versions=versions, beta=frozenset(beta),
                        allowed=frozenset(allowed) - self.written_for)
        current = {name: _layer(layer)
                   for name, layer in _mapping(news.get('current') or {}).items()
                   if name in self.current}
        issued = str(news.get('issued_at') or '')[:10]
        return replace(
            grown, serial=max(self.serial, int(news.get('serial') or 0)),
            updated=max(self.updated, issued),
            current={**self.current,
                     **{n: layer for n, layer in current.items() if layer in grown.speaks}})

    def as_news(self) -> Dict[str, Any]:
        """The table in the form :meth:`extended` reads: to be kept on disk."""
        news = {platform: {format_version(v) + (' beta' if (platform, v) in self.beta else ''): layer
                           for v, layer in sorted(listed.items())}
                for platform, listed in self.versions.items()}
        return {**news, 'serial': self.serial, 'issued_at': self.updated,
                'current': dict(self.current),
                'layers': {str(layer): [self.surface] for layer in sorted(self.allowed)}}


def table_of(known: Mapping[str, Any], surface: str) -> Table:
    """The table a copy of the messenger starts with (``known.json``)."""
    read = {platform: _read_versions(known[platform]) for platform in ('android', 'desktop')}
    return Table(
        surface=surface, written_for=frozenset(known['written_for']), base=known['base'],
        versions={platform: listed for platform, (listed, _beta) in read.items()},
        beta=frozenset((p, v) for p, (_listed, beta) in read.items() for v in beta),
        current=dict(known['current']), updated=known['read_at'])


def read_version(text: Any) -> Optional[Version]:
    """The version an application states: ``13.0.3 (71831)``, ``6.9.3 x64``;
    Telegram Desktop leaves a zero out, ``7.4 x64`` is 7.4.0."""
    found = _VERSION.match(str(text or '').strip())
    return tuple(int(part or 0) for part in found.groups()) if found else None


def format_version(version: Version) -> str:
    return '.'.join(map(str, version))


def _read_versions(listed: Any) -> Tuple[Dict[Version, int], FrozenSet[Version]]:
    versions, beta = {}, set()
    for name, layer in _mapping(listed).items():
        if not _PUBLISHED.fullmatch(name):
            raise Malformed(f'{name!r} is not a version')
        versions[read_version(name)] = _layer(layer)
        if name.endswith(' beta'):
            beta.add(read_version(name))
    return versions, frozenset(beta)


def _mapping(value: Any) -> Mapping[str, Any]:
    if not isinstance(value, dict):
        raise Malformed('not a list of versions')
    return value


def _layer(value: Any) -> int:
    try:
        layer = int(value)
    except (TypeError, ValueError):
        layer = 0
    if isinstance(value, bool) or layer not in LAYERS:
        raise Malformed(f'{value!r} is not a layer')
    return layer
