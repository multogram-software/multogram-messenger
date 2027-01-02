"""What a release is made of, and whether to trust it.

GitHub builds the files of a release. Their checksums are then signed on the
authors' own computer with a key GitHub does not have, so that whoever gets
into the repository still cannot send a program to the people who use this one.
A release without that signature is never installed from here.

::

    SHA256SUMS       "<sha256>  <file name>", a line for each file
    SHA256SUMS.sig   {"format": 1, "key": "<name of the key>",
                      "signature": "<base64url, Ed25519 over the bytes of SHA256SUMS>"}
"""

from __future__ import annotations

import base64
import json
import re
from typing import Any, Dict, List, Mapping

from Crypto.Signature import eddsa

from multogram_messenger import repository
from multogram_messenger.layers.table import read_version

#: The public halves of the keys releases are signed with, raw, in base64.
KEYS: Dict[str, str] = {}

FORMAT = 1
SUMS = 'SHA256SUMS'
SIGNATURE = f'{SUMS}.sig'

_LINE = re.compile(r'([0-9a-f]{64}) [ *]([\w.+-]+)')
_SECTION = re.compile(r'^## (\d+\.\d+\.\d+)\b[^\n]*\n(.*?)(?=^## |\Z)', re.M | re.S)


class Untrusted(ValueError):
    """Not a release of the authors of this messenger."""


def address(version: str, name: str) -> str:
    """Where a file of a release is. Never read from anywhere: only the
    version comes from outside."""
    return f'{repository.PAGE}/releases/download/v{version}/{name}'


def checksums(sums: bytes, signature: bytes, keys: Mapping[str, str] = None) -> Dict[str, str]:
    """``{file name: sha256}`` of a release.

    Raises:
        Untrusted: The signature does not hold, or the text is not a list.
    """
    try:
        signed = json.loads(signature)
        key = (KEYS if keys is None else keys).get(str(signed['key']))
        if signed['format'] != FORMAT or key is None:
            raise Untrusted(f"signed with an unknown key: {signed['key']!r}")
        public = eddsa.import_public_key(base64.b64decode(key))
        eddsa.new(public, 'rfc8032').verify(sums, _bytes(signed['signature']))
    except Untrusted:
        raise
    except (ValueError, TypeError, KeyError) as exc:
        raise Untrusted('the signature does not hold') from exc
    listed = {}
    for line in sums.decode('ascii', 'replace').splitlines():
        found = _LINE.fullmatch(line)
        if not found:
            raise Untrusted(f'not a checksum: {line[:80]!r}')
        listed[found[2]] = found[1]
    return listed


def _bytes(text: Any) -> bytes:
    text = str(text)
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


def newer(version: str, than: str) -> bool:
    return (read_version(version) or (0,)) > (read_version(than) or (0,))


def news(changelog: str, version: str, installed: str) -> List[Dict[str, Any]]:
    """What ``version`` brings to somebody who has ``installed``: the sections
    of CHANGELOG.md between the two, the newest first."""
    return [{'version': name, 'changes': _changes(text)}
            for name, text in _SECTION.findall(changelog)
            if newer(name, installed) and not newer(name, version)]


def _changes(text: str) -> List[str]:
    """The points of a section, without the marks of Markdown."""
    points: List[str] = []
    for line in text.strip().splitlines():
        if line.startswith((' ', '\t')) and points:
            points[-1] += ' ' + line.strip()
        elif line.strip():
            points.append(line.strip())
    return [re.sub(r'^[-*] |`|\*\*', '', re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', point))
            for point in points]
