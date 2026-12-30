"""Which API layer an account speaks, and how the messenger keeps up.

A Telegram application states its version and its API layer together, and one
follows from the other: Telegram Desktop 7.4.7 speaks layer 234 and nothing
else. So the layer of an account is not a setting but a fact about the version
named in its ``.json``, and this package is where those facts are:

``known.json``      the versions known when this copy was made, and the layers
                    its parsers were written for;
``updates.json``    what became known since: a signed list this repository
                    receives by itself (``scripts/layers.py``) and the
                    application downloads once a day;
``surface.json``    every part of Telegram's API this messenger uses. A new
                    layer is allowed for exactly one surface: the one it was
                    compared with and found to change nothing in.

:mod:`table` answers questions, :mod:`signed` checks the signature,
:mod:`book` remembers, :mod:`download` fetches. Nothing here talks to Telegram.
"""

import json
from pathlib import Path

FOLDER = Path(__file__).resolve().parent


def packaged(name: str) -> dict:
    """One of the ``.json`` files above, as shipped with this copy."""
    return json.loads((FOLDER / name).read_text(encoding='utf-8'))
