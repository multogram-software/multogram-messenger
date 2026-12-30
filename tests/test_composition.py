"""Everything the code names exists: requests, attributes, late imports."""

import ast
import importlib
import inspect
from pathlib import Path

import pytest

import multogram_messenger
from multogram_messenger.messenger.service import MessengerService

ROOT = Path(multogram_messenger.__file__).parent
MODULES = sorted(
    '.'.join(('multogram_messenger',) + p.relative_to(ROOT).with_suffix('').parts)
    .removesuffix('.__init__')
    for p in ROOT.rglob('*.py') if p.name != '__main__.py')


def _source(module):
    return ast.parse(Path(module.__file__).read_text(encoding='utf-8'))


@pytest.mark.parametrize('name', MODULES)
def test_late_imports_resolve(name):
    """``from x import y`` inside functions fails only when it runs: check now."""
    module = importlib.import_module(name)
    for node in ast.walk(_source(module)):
        if isinstance(node, ast.ImportFrom) and not node.level \
                and (node.module or '').startswith('multogram_messenger'):
            target = importlib.import_module(node.module)
            for alias in node.names:
                if not hasattr(target, alias.name):
                    importlib.import_module(f'{node.module}.{alias.name}')


def test_service_attributes_exist():
    """No mixin calls a method or reads a field that no other one provides."""
    trees = [(cls, _source(inspect.getmodule(cls))) for cls in MessengerService.__mro__[:-1]]
    known, used = set(dir(MessengerService)), {}
    for cls, tree in trees:
        body = next(n for n in tree.body
                    if isinstance(n, ast.ClassDef) and n.name == cls.__name__)
        for node in ast.walk(body):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) \
                    and node.value.id == 'self':
                if isinstance(node.ctx, ast.Store):
                    known.add(node.attr)
                else:
                    used.setdefault(node.attr, f'{cls.__name__}:{node.lineno}')
    assert {n: where for n, where in used.items() if n not in known} == {}


def _calls(name):
    """``(file, call)`` of every call of ``….name(…)`` in the package."""
    for path in ROOT.rglob('*.py'):
        for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
            if isinstance(node, ast.Call) and getattr(node.func, 'attr', '') == name:
                yield path.relative_to(ROOT).as_posix(), node


def test_nothing_goes_past_the_proxy():
    """One place opens a session file and one opens a socket; every other
    connection is made from an open one and is told its proxy."""
    assert {file for file, _ in _calls('from_session')} == {'messenger/sessions.py'}
    assert {file for file, _ in _calls('create_connection')} == {'telegram/tgnet/transport.py'}
    for name in ('from_session', 'from_auth_key'):
        for file, call in _calls(name):
            assert 'proxy' in {k.arg for k in call.keywords}, f'{file}:{call.lineno}'
