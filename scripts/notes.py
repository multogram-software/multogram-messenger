"""The section of CHANGELOG.md about one version, for the release page.

    python scripts/notes.py 1.2.0
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def notes(version: str) -> str:
    text = (ROOT / 'CHANGELOG.md').read_text(encoding='utf-8')
    found = re.search(rf'^## {re.escape(version)}\b[^\n]*\n(.*?)(?=^## |\Z)', text, re.M | re.S)
    if not found or not found.group(1).strip():
        raise SystemExit(f'CHANGELOG.md says nothing about {version}')
    return found.group(1).strip()


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    print(notes(sys.argv[1].removeprefix('v')))
