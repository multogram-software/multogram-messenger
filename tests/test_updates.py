"""``scripts/layers.py``: what the scheduled job on GitHub does to the repository."""

import importlib.util
import json
import shutil
import subprocess
from pathlib import Path

import pytest
from Crypto.PublicKey import ECC

from test_layers import KEYS, SURFACE, published

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location('layers_script', ROOT / 'scripts' / 'layers.py')
script = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(script)


@pytest.fixture
def repository(tmp_path):
    """A copy with nothing published yet, under git."""
    for name in script.READMES:
        shutil.copy(ROOT / name, tmp_path / name)
    file = tmp_path / script.UPDATES
    file.parent.mkdir(parents=True)
    file.write_text('{\n "release": "",\n "layers": null\n}\n', encoding='utf-8')
    script.update(tmp_path, None)                   # tables for the empty list
    for command in (['init', '-q'], ['add', '--all'],
                    ['-c', 'user.name=t', '-c', 'user.email=t@example.com',
                     '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start']):
        subprocess.run(['git', *command], cwd=tmp_path, check=True, capture_output=True)
    return tmp_path


def changed(repository):
    done = subprocess.run(['git', 'status', '--porcelain'], cwd=repository, check=True,
                          capture_output=True, text=True)
    return {line[3:] for line in done.stdout.splitlines()}


def news(serial=1, **more):
    """A list ahead of everything the repository will ever hold: these tests
    run there after every update."""
    return published(serial, android={'99.1.2': 999}, layers={'999': [SURFACE]},
                     issued_at='2099-01-02T03:04:05Z', **more)


def test_nothing_new_changes_nothing(repository):
    assert script.update(repository, None, '', KEYS) == ''
    assert changed(repository) == set()


def test_a_new_layer_reaches_the_file_and_both_tables(repository):
    line = script.update(repository, news(), '', KEYS)
    assert line.startswith('Telegram API layers ') and line.endswith(', 999, 2099-01-02')
    assert changed(repository) == {script.UPDATES, *script.READMES}
    for name in script.READMES:
        text = (repository / name).read_text(encoding='utf-8')
        assert ', 999 | ' in text and '–99.1.2 | ' in text and ' | 2099-01-02 |' in text
    assert script.unexpected(repository) == []
    assert script.update(repository, news(), '', KEYS) == ''        # the next run


def test_a_release_is_told_without_a_new_list(repository):
    assert script.update(repository, None, 'v1.2.0', KEYS) == 'Latest release 1.2.0'
    assert changed(repository) == {script.UPDATES}
    assert script.update(repository, None, '', KEYS) == ''
    kept = json.loads((repository / script.UPDATES).read_text(encoding='utf-8'))
    assert kept == {'release': '1.2.0', 'layers': None}


def test_a_list_that_cannot_be_trusted_changes_nothing(repository):
    forged = news()
    forged['payload'] = forged['payload'].replace('999', '998')
    for bad in (forged, news(key=ECC.generate(curve='Ed25519')), {'format': 1}, 'text'):
        with pytest.raises(ValueError):
            script.update(repository, bad, 'v9.9.9', KEYS)
        assert changed(repository) == set()


def test_an_older_list_is_refused(repository):
    script.update(repository, news(serial=5), '', KEYS)
    before = (repository / script.UPDATES).read_bytes()
    with pytest.raises(ValueError):
        script.update(repository, news(serial=4), '', KEYS)
    assert (repository / script.UPDATES).read_bytes() == before


def test_another_file_is_noticed(repository):
    script.update(repository, news(), '', KEYS)
    (repository / 'multogram_messenger' / 'stray.py').write_text('', encoding='utf-8')
    assert script.unexpected(repository) == ['multogram_messenger/stray.py']


def test_a_readme_without_its_table_is_an_error(repository):
    (repository / 'README.md').write_text('# Nothing here\n', encoding='utf-8')
    with pytest.raises(ValueError):
        script.update(repository, news(), '', KEYS)
    assert changed(repository) == {'README.md'}                     # nothing half-written


def test_a_silent_service_is_not_an_error(monkeypatch, repository, capsys):
    def silent():
        raise script.Unreachable('no answer')
    monkeypatch.setattr(script, 'fetch', silent)
    monkeypatch.setattr(script, 'ROOT', repository)
    monkeypatch.setattr('sys.argv', ['layers.py'])
    assert script.main() == 0
    assert '::warning::' in capsys.readouterr().err
    assert changed(repository) == set()


def test_ranges():
    assert script.ranges({221, 222, 223, 236, 238, 239}) == '221–223, 236, 238–239'


def test_the_tables_here_are_current():
    assert script.tables(ROOT, script.table(script.packaged('updates.json')['layers'])) == {}
