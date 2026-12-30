"""Keeps ``layers/updates.json`` and the tables of both READMEs up to date.

    python scripts/layers.py                    take the newest signed list
    python scripts/layers.py --release v1.0.1   and say which release is the latest
    python scripts/layers.py --tables           only write the tables anew, offline
    python scripts/layers.py --check            say whether they are current, offline
    python scripts/layers.py --only             fail if git sees any other file changed

The list is made and signed by the service of multogram.com that reads every
release of Telegram. A list that is not signed with a known key, is damaged or
older than the one here is refused, and nothing changes. A scheduled job runs
this script on GitHub: see «layers» on the Actions tab.
"""

import argparse
import json
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from multogram_messenger.layers import packaged  # noqa: E402
from multogram_messenger.layers.signed import KEYS, open_list  # noqa: E402
from multogram_messenger.layers.table import Table, format_version, table_of  # noqa: E402

#: The same service at two addresses.
SOURCES = ('https://api.multogram.com/api/v1/telegram/messenger-layers',
           'https://api.multogram.app/api/v1/telegram/messenger-layers')

UPDATES = 'multogram_messenger/layers/updates.json'
READMES = {
    'README.md': ('API layers', 'Telegram for Android', 'Telegram Desktop', 'Updated'),
    'README.ru.md': ('Слои API', 'Telegram для Android', 'Telegram Desktop', 'Обновлено'),
}
_BLOCK = re.compile(r'(<!-- layers:start -->\n).*?(\n<!-- layers:end -->)', re.S)


class Unreachable(Exception):
    """No address answered. The next run tries again."""


# --------------------------------------------------------------------- the list


def fetch(addresses=SOURCES):
    """The signed list as the service has it now, None while it has none."""
    reasons = []
    for address in addresses:
        request = urllib.request.Request(address, headers={
            'User-Agent': 'multogram-messenger', 'Accept': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=30) as answer:
                return json.loads(answer.read(1 << 20))['data']['list']
        except (OSError, ValueError, KeyError, TypeError) as exc:
            reasons.append(f'{address}: {exc}')
    raise Unreachable('; '.join(reasons))


def table(envelope, keys=KEYS) -> Table:
    """What the messenger knows with ``envelope`` taken."""
    known = table_of(packaged('known.json'), packaged('surface.json')['id'])
    return known if envelope is None else known.extended(open_list(envelope, keys))


def chosen(kept, offered, keys=KEYS):
    """The list to keep: the offered one when it is newer.

    Raises:
        ValueError: The offered one cannot be trusted, or is older.
    """
    if offered is None:
        return kept
    new, old = table(offered, keys).serial, table(kept, keys).serial
    if new < old:
        raise ValueError(f'the service offers list {new}, older than {old} here')
    return offered if new > old else kept


# ------------------------------------------------------------------- the tables


def ranges(numbers) -> str:
    """``221-237, 239``"""
    spans = []
    for number in sorted(numbers):
        if spans and number == spans[-1][1] + 1:
            spans[-1][1] = number
        else:
            spans.append([number, number])
    return ', '.join(f'{a}–{b}' if a != b else f'{a}' for a, b in spans)


def block(known: Table, titles) -> str:
    versions = ['–'.join(format_version(v) for v in known.span(platform))
                for platform in ('android', 'desktop')]
    return (f'\n| {" | ".join(titles)} |\n|{" --- |" * len(titles)}\n'
            f'| {" | ".join([ranges(known.speaks), *versions, known.updated])} |\n')


def written(text: str, known: Table, titles) -> str:
    """The README with its table made anew."""
    fresh, count = _BLOCK.subn(lambda m: m[1] + block(known, titles) + m[2], text)
    if count != 1:
        raise ValueError('the README has no place for the table')
    return fresh


def tables(root: Path, known: Table) -> dict:
    """The READMEs that have to change: ``{path: text}``."""
    changed = {}
    for name, titles in READMES.items():
        text = (root / name).read_text(encoding='utf-8')
        fresh = written(text, known, titles)
        if fresh != text:
            changed[root / name] = fresh
    return changed


# ------------------------------------------------------------------------- runs


def unexpected(root: Path) -> list:
    """The files changed here that this script has no business with."""
    status = subprocess.run(['git', 'status', '--porcelain', '--untracked-files=all', '-z'],
                            cwd=root, check=True, capture_output=True, text=True,
                            encoding='utf-8').stdout
    changed = [entry[3:] for entry in status.split('\0') if entry]
    return [path for path in changed if path not in (UPDATES, *READMES)]


def update(root: Path, offered, release: str = '', keys=KEYS) -> str:
    """Take ``offered`` into the repository. Returns what is new, in a line for
    the commit, or nothing when everything stays."""
    file = root / UPDATES
    kept = json.loads(file.read_text(encoding='utf-8'))
    fresh = {'release': release.removeprefix('v') or kept['release'],
             'layers': chosen(kept['layers'], offered, keys)}
    news = []
    known = table(fresh['layers'], keys)
    if fresh['layers'] != kept['layers']:
        news.append(f'Telegram API layers {ranges(known.speaks)}, {known.updated}')
    if fresh['release'] != kept['release']:
        news.append(f'latest release {fresh["release"]}')
    # Everything is computed before anything is written.
    changed = tables(root, known)
    if news:
        changed[file] = json.dumps(fresh, indent=1) + '\n'
    for path, text in changed.items():
        path.write_text(text, encoding='utf-8', newline='\n')
    line = '; '.join(news) or ('table of API layers' if changed else '')
    return line[:1].upper() + line[1:]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--release', default='', help='the latest published release')
    for name in ('tables', 'check', 'only'):
        parser.add_argument(f'--{name}', action='store_true')
    args = parser.parse_args()
    if args.only:
        others = unexpected(ROOT)
        print('\n'.join(others) or 'nothing else changed')
        return 1 if others else 0
    if args.check:
        behind = tables(ROOT, table(packaged('updates.json')['layers']))
        print('\n'.join(f'{path.name} is behind: python scripts/layers.py --tables'
                        for path in behind) or 'the tables are current')
        return 1 if behind else 0
    try:
        offered = None if args.tables else fetch()
    except Unreachable as exc:
        # Not a failure of the repository: the service itself watches for a
        # list that is not delivered.
        print(f'::warning::The service did not answer, the next run tries again. {exc}',
              file=sys.stderr)
        offered = None
    if args.release and not re.fullmatch(r'v?\d+\.\d+\.\d+', args.release):
        args.release = ''                           # a trial release, or none yet
    try:
        print(update(ROOT, offered, args.release))
    except ValueError as exc:                       # Refused and Malformed among them
        print(f'::error::Nothing is changed: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
