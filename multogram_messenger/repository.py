"""The project's repository on GitHub: the one place besides Telegram that the
messenger asks by itself.

The requests go from this computer directly, not through the proxy of any
account, and carry nothing about the user, the accounts or the computer.
"""

from __future__ import annotations

import functools
import ssl
import urllib.request
from typing import Any

PAGE = 'https://github.com/multogram-software/multogram-messenger'
#: Where a person sees and downloads the newest release.
RELEASES = f'{PAGE}/releases/latest'
#: A file of the source as it is at a branch or a tag.
SOURCE = 'https://raw.githubusercontent.com/multogram-software/multogram-messenger/{at}/{path}'

_TIMEOUT = 15


def ask(url: str, method: str = 'GET', timeout: float = _TIMEOUT, **headers: str) -> Any:
    """The answer to one request, to be closed by the caller.

    Raises:
        OSError: It could not be reached, or refused.
    """
    request = urllib.request.Request(
        url, method=method, headers={'User-Agent': 'multogram-messenger', **headers})
    # The system's proxy settings apply, as for any other program.
    return urllib.request.urlopen(request, timeout=timeout, context=_tls())


def read(url: str, limit: int = 1 << 20) -> bytes:
    """A small file.

    Raises:
        OSError, ValueError: It could not be reached, or is not small.
    """
    with ask(url) as answer:
        body = answer.read(limit + 1)
    if len(body) > limit:
        raise ValueError('the file is too large')
    return body


@functools.lru_cache(maxsize=1)
def _tls() -> ssl.SSLContext:
    """The system's certificates and, where they are few, certifi's."""
    context = ssl.create_default_context()
    try:
        import certifi
        context.load_verify_locations(certifi.where())
    except (ImportError, OSError):
        pass
    return context
