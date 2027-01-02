"""The daily look for news: one public file of this project's repository."""

from __future__ import annotations

import json
from typing import Any, Dict

from multogram_messenger import repository

URL = repository.SOURCE.format(at='main', path='multogram_messenger/layers/updates.json')


def fetch(url: str = '') -> Dict[str, Any]:
    """The file as it is now.

    Raises:
        OSError, ValueError: It could not be reached, or is not JSON.
    """
    return json.loads(repository.read(url or URL))
