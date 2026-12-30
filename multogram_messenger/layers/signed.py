"""The signature of the published list.

The list is made and signed by the service that reads every release of
Telegram; this repository and the application only pass it on. Whoever could
change it on the way could make accounts introduce themselves wrongly, so an
unsigned or changed list is not taken at all.

::

    {"format": 1, "key": "<name of the key>", "payload": "<JSON text>",
     "signature": "<base64url, Ed25519 over the UTF-8 bytes of payload>"}
"""

from __future__ import annotations

import base64
import json
from typing import Any, Dict, Mapping

from Crypto.Signature import eddsa

#: The public halves of the keys lists are signed with, raw, in base64.
KEYS: Dict[str, str] = {
    'm2026': 'hVLLmk/C8zQj6dv+UUidXuvlYBmxqHqxj6IixXkO1T8=',
}

FORMAT = 1
KIND = 'messenger-layers'


class Refused(ValueError):
    """Not a list this messenger trusts."""


def open_list(envelope: Any, keys: Mapping[str, str] = KEYS) -> Dict[str, Any]:
    """What a signed list says.

    Raises:
        Refused: The signature does not hold, or it is another document.
    """
    if not isinstance(envelope, dict) or envelope.get('format') != FORMAT:
        raise Refused('not a list of this format')
    text, key = envelope.get('payload'), keys.get(str(envelope.get('key')))
    if not isinstance(text, str) or key is None:
        raise Refused(f"signed with an unknown key: {envelope.get('key')!r}")
    try:
        public = eddsa.import_public_key(base64.b64decode(key))
        eddsa.new(public, 'rfc8032').verify(text.encode('utf-8'),
                                            _bytes(envelope.get('signature')))
    except (ValueError, TypeError) as exc:
        raise Refused('the signature does not hold') from exc
    news = json.loads(text)
    # The key signs nothing else today; the name keeps it so tomorrow.
    if news.get('kind') != KIND or news.get('format') != FORMAT:
        raise Refused(f"another document: {news.get('kind')!r}")
    if type(news.get('serial')) is not int or news['serial'] < 1:
        raise Refused('the list has no number')
    return news


def _bytes(text: Any) -> bytes:
    text = str(text or '')
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


__all__ = ['KEYS', 'Refused', 'open_list']
