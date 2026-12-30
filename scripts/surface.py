"""What this messenger uses of Telegram's API: ``layers/surface.json``.

    python scripts/surface.py            write the file anew
    python scripts/surface.py --check    say whether it is current

The file lists every constructor and method the sources name, by its id or by
its name, and the form each request is written in. A name stands for each form
the object ever had and for the objects it holds: whoever reads a message reads
its media, its reply and its reactions as well. The service that follows Telegram compares a new
API layer with it: a layer that touches none of these is one this messenger
already speaks. The name of the list (``id``) is what a layer is allowed for,
so it has to follow the code: a test fails while it does not.
"""

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKAGE = ROOT / 'multogram_messenger'
FILE = PACKAGE / 'layers' / 'surface.json'
sys.path.insert(0, str(ROOT))

_ID = re.compile(r'\b0x([0-9A-Fa-f]{8})\b')
_NAME = re.compile(r"""(["'])([a-z][A-Za-z0-9_.]*)\1""")
#: The whole schema as Telegram publishes it: it names everything there is.
PUBLISHED = PACKAGE / 'telegram' / 'tgnet' / 'tl' / 'published.py'


def ids() -> list:
    """Every eight-digit hex number of the sources and every constructor they
    name. A number that is not an id of the API (a mask) is nothing to the side
    that compares."""
    from multogram_messenger.telegram.tgnet.tl.published import CONSTRUCTORS

    found, names = set(), set()
    for path in PACKAGE.rglob('*.py'):
        if path != PUBLISHED:
            source = path.read_text(encoding='utf-8')
            found.update(int(n, 16) for n in _ID.findall(source))
            names.update(match[2] for match in _NAME.finditer(source))
    read = [form for form in CONSTRUCTORS if form.name in names]
    held = {_item(declared) for form in read for _name, declared in form.params}
    found.update(form.id for form in read)
    found.update(form.id for form in CONSTRUCTORS if form.type in held)
    return sorted(f'{n:08x}' for n in found)


def _item(declared: str) -> str:
    """``flags.1?Vector<MessageEntity>`` holds ``MessageEntity``."""
    return declared.rsplit('?', 1)[-1].replace('>', '').rsplit('<', 1)[-1]


def forms(layer: int) -> dict:
    """The form of every request that has several, as written on ``layer`` --
    the layer's own and, by platform, those of applications with their own."""
    from multogram_messenger.telegram.tgnet.tl import schema
    from multogram_messenger.telegram.tgnet.tl.forms import LayerForms

    tables = [value for value in vars(schema).values() if isinstance(value, LayerForms)]
    platforms = sorted({name for table in tables for name in table._platforms})
    written = {'default': sorted(f'{t.at(layer):08x}' for t in tables)}
    for platform in platforms:
        written[platform] = sorted(f'{t.at(layer, platform):08x}' for t in tables)
    return written


def surface() -> dict:
    from multogram_messenger.layers import packaged

    layer = max(packaged('known.json')['written_for'])
    used, written = ids(), forms(layer)
    text = '|'.join((','.join(used),
                     ';'.join(f'{name}={",".join(listed)}' for name, listed in sorted(written.items())),
                     str(layer)))
    return {'id': hashlib.sha256(text.encode()).hexdigest()[:24],
            'schema_layer': layer, 'ids': used, 'forms': written}


def text() -> str:
    return json.dumps(surface(), indent=1) + '\n'


def main() -> int:
    current = FILE.read_text(encoding='utf-8') if FILE.exists() else ''
    fresh = text()
    if current == fresh:
        print('surface.json is current')
        return 0
    if '--check' in sys.argv:
        print('surface.json is behind the code: python scripts/surface.py')
        return 1
    FILE.write_text(fresh, encoding='utf-8', newline='\n')
    print('surface.json written')
    return 0


if __name__ == '__main__':
    sys.exit(main())
