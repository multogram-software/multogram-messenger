"""The daily look for news: one public file of this project's repository.

The request goes from this computer directly, not through the proxy of any
account, and carries nothing about the user, the accounts or the computer.
"""

from __future__ import annotations

import json
import ssl
import urllib.request
from typing import Any, Dict

REPOSITORY = 'https://github.com/multogram-software/multogram-messenger'
RELEASES = f'{REPOSITORY}/releases/latest'
URL = ('https://raw.githubusercontent.com/multogram-software/multogram-messenger/main/'
       'multogram_messenger/layers/updates.json')

_TIMEOUT = 15
_MAX_BYTES = 1 << 20


def fetch(url: str = '') -> Dict[str, Any]:
    """The file as it is now.

    Raises:
        OSError, ValueError: It could not be reached, or is not JSON.
    """
    request = urllib.request.Request(
        url or URL, headers={'User-Agent': 'multogram-messenger', 'Accept': 'application/json'})
    # The system's proxy settings apply, as for any other program.
    with urllib.request.urlopen(request, timeout=_TIMEOUT, context=_tls()) as answer:
        body = answer.read(_MAX_BYTES + 1)
    if len(body) > _MAX_BYTES:
        raise ValueError('the file is too large')
    return json.loads(body)


def _tls() -> ssl.SSLContext:
    """The system's certificates and, where they are few, certifi's."""
    context = ssl.create_default_context()
    try:
        import certifi
        context.load_verify_locations(certifi.where())
    except (ImportError, OSError):
        pass
    return context
