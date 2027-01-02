"""A new version of the messenger: trusted, downloaded and put in place."""

import asyncio
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from Crypto.PublicKey import ECC
from Crypto.Signature import eddsa

from multogram_messenger import __main__, __version__, repository
from multogram_messenger.messenger import releases
from multogram_messenger.updates import handover, installation, release, updater
from multogram_messenger.updates.installation import Installation
from multogram_messenger.updates.updater import Failure, Updater

KEY = ECC.generate(curve='Ed25519')
KEYS = {'test': base64.b64encode(KEY.public_key().export_key(format='raw')).decode()}
NEW = '9.1.0'
CHANGELOG = '''# Changelog

## Unreleased

- Nobody has it yet.

## 9.1.0

- A `thing` with a [link](https://example.com), told
  in two lines.
- **Another** one.

## 9.0.0

A word.

- First.

## 1.0.0

- Old.
'''


def signed(sums, key=KEY, name='test'):
    signature = eddsa.new(key, 'rfc8032').sign(sums)
    return json.dumps({'format': 1, 'key': name, 'signature':
                       base64.urlsafe_b64encode(signature).decode().rstrip('=')}).encode()


# ---------------------------------------------------------------- the trust


def test_signed_checksums_are_read():
    sums = f'{"a" * 64}  one.zip\n{"b" * 64} *two-setup.exe\n'.encode()
    assert release.checksums(sums, signed(sums), KEYS) == {
        'one.zip': 'a' * 64, 'two-setup.exe': 'b' * 64}


def test_others_are_not_trusted():
    sums = f'{"a" * 64}  one.zip\n'.encode()
    good = signed(sums)
    stranger = ECC.generate(curve='Ed25519')
    for listed, signature in (
            (sums.replace(b'a', b'c'), good), (sums, signed(sums, stranger)),
            (sums, signed(sums, name='unknown')), (sums, b''), (sums, b'[]'), (sums, b'null'),
            (sums, good.replace(b'"format": 1', b'"format": 2')),
            (sums, b'{"format": 1, "key": "test"}'),
            (sums, b'{"format": 1, "key": "test", "signature": "AAAA"}'),
            (b'../one.zip', signed(b'../one.zip'))):
        with pytest.raises(release.Untrusted):
            release.checksums(listed, signature, KEYS)


def test_shipped_keys_are_keys():
    for name, key in release.KEYS.items():
        assert len(base64.b64decode(key)) == 32, name


def test_what_is_new():
    assert release.news(CHANGELOG, '9.1.0', '1.0.0') == [
        {'version': '9.1.0', 'changes': ['A thing with a link, told in two lines.', 'Another one.']},
        {'version': '9.0.0', 'changes': ['A word.', 'First.']}]
    assert [n['version'] for n in release.news(CHANGELOG, '9.1.0', '9.0.0')] == ['9.1.0']
    assert release.news(CHANGELOG, '9.0.0', '9.0.0') == []


def test_both_lists_of_changes_tell_about_the_same_versions():
    root = Path(release.__file__).resolve().parents[2]
    versions = [release._SECTION.findall((root / name).read_text(encoding='utf-8'))
                for name in updater._CHANGELOGS.values()]
    english, russian = ([name for name, _ in found] for found in versions)
    assert english == russian and english


def test_newer():
    assert release.newer('1.10.0', '1.9.9') and not release.newer('1.1.0', '1.1.0')
    assert not release.newer('', '1.0.0') and not release.newer('soon', '1.0.0')


# ------------------------------------------------------------- the download


class Site:
    """GitHub, as far as a download sees it."""

    def __init__(self):
        self.files, self.asked = {}, []
        self.cut = 0                    # every answer ends after so many bytes
        self.wait = threading.Event()   # holds the answers back when cleared
        self.wait.set()
        site = self

        class Handler(BaseHTTPRequestHandler):

            def do_HEAD(self):
                self._answer(body=False)

            def do_GET(self):
                self._answer(body=True)

            def _answer(self, body):
                name = urllib.parse.urlsplit(self.path).path.rsplit('/', 1)[-1]
                site.asked.append((self.command, name, self.headers.get('Range')))
                data = site.files.get(name)
                if data is None:
                    return self.send_error(404)
                start = int((self.headers.get('Range') or 'bytes=0-')[6:-1])
                self.send_response(206 if start else 200)
                self.send_header('Content-Length', str(len(data) - start))
                self.end_headers()
                if not body:
                    return
                part = data[start:start + site.cut] if site.cut else data[start:]
                half = len(part) // 2
                self.wfile.write(part[:half])
                self.wfile.flush()
                site.wait.wait(20)
                try:
                    self.wfile.write(part[half:])
                except OSError:         # the download was cancelled
                    pass

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.address = f'http://127.0.0.1:{self.server.server_port}'
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()

    def release(self, version=NEW, key=KEY, **files):
        """Publish one: every file of ``files`` under its name."""
        self.files.update(files)
        sums = ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n'
                       for name, data in files.items()).encode()
        self.files.update({release.SUMS: sums, release.SIGNATURE: signed(sums, key),
                           'CHANGELOG.md': CHANGELOG.encode(),
                           'CHANGELOG.ru.md': CHANGELOG.replace('Another', 'Другое').encode()})


@pytest.fixture
def site(monkeypatch):
    site = Site()
    monkeypatch.setattr(repository, 'ask', repository.ask.__wrapped__)
    monkeypatch.setattr(repository, 'PAGE', site.address)
    monkeypatch.setattr(repository, 'SOURCE', site.address + '/{at}/{path}')
    monkeypatch.setattr(release, 'KEYS', KEYS)
    monkeypatch.setattr(updater, '_PAUSES', (0.01, 0.01))
    yield site
    site.wait.set()
    site.server.shutdown()
    site.server.server_close()


@pytest.fixture
def launched():
    """Started in a way that an update can repeat."""
    handover.remember(['--port', '8710'], 'token')
    yield
    handover._launch = None


@pytest.fixture
def copy(tmp_path, monkeypatch, launched):
    """A packed messenger on a system there are files for."""
    monkeypatch.setattr(Installation, 'file', lambda self, version: f'App-{version}.zip')
    place = tmp_path / 'App'
    place.mkdir()
    (place / 'app.exe').write_bytes(b'old')
    return Installation.of(place / 'app.exe')


DATA = os.urandom(900_000)
FILE = f'App-{NEW}.zip'


@pytest.fixture
def update(tmp_path, copy, site):
    site.release(**{FILE: DATA})
    return Updater(tmp_path / 'updates', copy, version='1.0.0')


def settled(update, version=NEW):
    """The state once the work in the background has ended."""
    update._thread.join(20)
    assert not update._thread.is_alive()
    return update.state(version)


def test_an_offer_says_what_is_known(update, site):
    offer = update.offer(NEW)
    assert (offer.name, offer.size, offer.installable) == (FILE, len(DATA), True)
    assert [n['version'] for n in offer.news['en']] == ['9.1.0', '9.0.0']
    assert offer.news['ru'][0]['changes'][1] == 'Другое one.'
    asked = len(site.asked)
    assert update.offer(NEW) is offer and len(site.asked) == asked
    assert update.state(NEW)['state'] == 'offered'


def test_one_language_is_enough(update, site):
    del site.files['CHANGELOG.ru.md']
    assert list(update.offer(NEW).news) == ['en']


def test_a_release_without_a_signature_is_only_told_about(update, site):
    del site.files[release.SIGNATURE]
    offer = update.offer(NEW)
    assert offer.news and not offer.installable
    update.download(NEW)
    assert settled(update) == {'state': 'failed', 'failure': 'UNTRUSTED',
                               'received': 0, 'size': 0}


def test_a_forged_release_is_only_told_about(update, site):
    site.release(key=ECC.generate(curve='Ed25519'), **{FILE: DATA})
    assert not update.offer(NEW).installable


def test_a_release_without_a_file_for_this_copy(update, site):
    site.release(**{'Other.zip': DATA})
    assert not update.offer(NEW).installable


def test_a_copy_that_cannot_be_replaced(tmp_path, site):
    site.release(**{FILE: DATA})
    offer = Updater(tmp_path, None, version='1.0.0').offer(NEW)
    assert offer.news and not offer.installable


def test_silence_of_the_site_is_a_failure_to_try_again(update, site, monkeypatch):
    def silent(*_, **__):
        raise OSError('no route')
    monkeypatch.setattr(repository, 'ask', silent)
    with pytest.raises(Failure) as failed:
        update.offer(NEW)
    assert failed.value.code == 'NETWORK'


def test_a_download_ends_ready(update):
    update.download(NEW)
    assert settled(update)['state'] == 'ready'
    assert [f.name for f in update.folder.iterdir()] == [FILE]
    assert (update.folder / FILE).read_bytes() == DATA


def test_lost_connections_are_continued(update, site):
    site.cut = 300_000
    update.download(NEW)
    assert settled(update)['state'] == 'ready'
    ranges = [asked[2] for asked in site.asked if asked[:2] == ('GET', FILE)]
    assert ranges == [None, 'bytes=300000-', 'bytes=600000-']


def test_a_server_gone_for_good_is_a_failure(update, site):
    update.offer(NEW)
    del site.files[FILE]
    update.download(NEW)
    assert settled(update)['failure'] == 'NETWORK'


def test_a_changed_file_is_not_taken(update, site):
    site.files[FILE] = DATA[:-1] + bytes([DATA[-1] ^ 1])
    update.download(NEW)
    assert settled(update)['failure'] == 'DAMAGED'
    assert list(update.folder.iterdir()) == []


def test_a_download_is_cancelled_and_continued(update, site):
    update.offer(NEW)
    site.wait.clear()
    update.download(NEW)
    until = time.monotonic() + 10
    while not update.state(NEW)['received'] and time.monotonic() < until:
        time.sleep(0.01)
    assert update.state(NEW)['state'] == 'downloading'
    update._stop.set()                  # the button, before the server goes on
    site.wait.set()
    assert settled(update)['state'] == 'offered'
    kept = (update.folder / f'{FILE}.part').stat().st_size
    assert 0 < kept < len(DATA)
    update.download(NEW)
    assert settled(update)['state'] == 'ready'
    assert ('GET', FILE, f'bytes={kept}-') in site.asked


def test_a_full_disk_is_noticed_first(update, monkeypatch):
    monkeypatch.setattr(updater, '_SPACE', 1 << 50)
    update.download(NEW)
    assert settled(update)['failure'] == 'NO_SPACE'


def test_the_file_is_checked_again_before_it_is_used(update, monkeypatch):
    update.download(NEW)
    settled(update)
    (update.folder / FILE).write_bytes(b'something else')
    monkeypatch.setattr(handover, 'begin', lambda *_: pytest.fail('it was started'))
    update.install(NEW)
    assert settled(update)['failure'] == 'DAMAGED'
    assert update.state(NEW)['failure'] == 'DAMAGED' and not (update.folder / FILE).exists()


def test_a_newcomer_that_gives_up_is_a_failure(update, monkeypatch):
    update.download(NEW)
    settled(update)
    begun = []

    def begin(here, file, version, folder):
        begun.append((here, file.name, version))
        return subprocess.Popen([sys.executable, '-c', 'raise SystemExit(1)'])
    monkeypatch.setattr(handover, 'begin', begin)
    update.install(NEW)
    assert settled(update)['failure'] == 'INSTALL'
    assert begun == [(update.here, FILE, NEW)]
    assert (update.folder / FILE).exists()          # to be tried again


def test_a_newcomer_that_hangs_is_stopped(update, monkeypatch):
    update.download(NEW)
    settled(update)
    hung = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
    monkeypatch.setattr(handover, 'begin', lambda *_: hung)
    monkeypatch.setattr(updater, '_TAKEOVER', 0.2)
    update.install(NEW)
    assert settled(update)['failure'] == 'INSTALL'
    assert hung.wait(5) != 0


def test_leftovers_are_removed(update):
    folder = update.folder
    (folder / 'unpacked').mkdir(parents=True)
    (folder / 'unpacked' / 'app.exe').touch()
    for name in ('App-1.0.0.zip', FILE, 'App-9.2.0.zip.part'):
        (folder / name).touch()
    update.tidy('9.2.0')
    assert [f.name for f in folder.iterdir()] == ['App-9.2.0.zip.part']
    update.tidy('1.0.0')                            # this version is the newest now
    assert list(folder.iterdir()) == []


# ------------------------------------------------------------- the handover


def test_this_copy_is_not_packed():
    assert installation.this() is None


def test_release_files_by_system(tmp_path, monkeypatch):
    def name(system, machine, path, setup=False):
        program = tmp_path / path
        program.parent.mkdir(parents=True, exist_ok=True)
        if setup:
            (program.parent / 'unins000.exe').touch()
        monkeypatch.setattr(sys, 'platform', system)
        monkeypatch.setattr(installation.platform, 'machine', lambda: machine)
        here = Installation.of(program)
        try:
            return here.file('1.2.0'), here.place.name
        finally:
            monkeypatch.undo()
    assert name('win32', 'AMD64', 'a/M.exe') == (
        'Multogram-Messenger-1.2.0-windows-x64.zip', 'a')
    assert name('win32', 'AMD64', 'b/M.exe', setup=True) == (
        'Multogram-Messenger-1.2.0-windows-x64-setup.exe', 'b')
    assert name('darwin', 'arm64', 'M.app/Contents/MacOS/M') == (
        'Multogram-Messenger-1.2.0-macos-arm64.zip', 'M.app')
    assert name('linux', 'x86_64', 'c/m') == (
        'Multogram-Messenger-1.2.0-linux-x64.tar.gz', 'c')
    assert name('linux', 'aarch64', 'd/m') == (None, 'd')


@pytest.fixture
def arriving(tmp_path, monkeypatch):
    """The program of a new version, and the folder of the old one."""
    started = []
    monkeypatch.setattr(handover.programs, 'start', lambda command, env=None, folder=None:
                        started.append((command, json.loads(env[handover.RESUME]))))
    monkeypatch.setattr(handover, '_PAUSES', (0.01,))
    for folder, text in (('new', 'new'), ('old', 'old')):
        (tmp_path / folder / '_internal' / 'deep').mkdir(parents=True)
        (tmp_path / folder / '_internal' / 'deep' / 'library').write_text(text)
        (tmp_path / folder / 'app.exe').write_text(text)
    (tmp_path / 'old' / 'app.exe').rename(tmp_path / 'old' / 'my app.exe')
    (tmp_path / 'old' / '_internal' / 'gone').touch()
    (tmp_path / 'old' / 'notes.txt').write_text('of the user')
    monkeypatch.setattr(sys, 'executable', str(tmp_path / 'new' / 'app.exe'))
    monkeypatch.setenv(handover.RESUME, json.dumps({'token': 't', 'version': NEW}))
    return tmp_path / 'old' / 'my app.exe', started


def files(folder):
    return {str(f.relative_to(folder)).replace(os.sep, '/'): f.read_text()
            for f in folder.rglob('*') if f.is_file()}


OLD = {'my app.exe': 'old', '_internal/deep/library': 'old', '_internal/gone': '',
       'notes.txt': 'of the user'}


def test_a_new_version_takes_the_place(arriving):
    program, started = arriving
    assert handover.replace(program, close=lambda: True) == 0
    assert files(program.parent) == {'my app.exe': 'new', '_internal/deep/library': 'new',
                                     'notes.txt': 'of the user'}
    assert started == [([str(program)], {'token': 't', 'version': NEW})]


def test_a_running_messenger_that_does_not_close_is_left_alone(arriving):
    program, started = arriving
    assert handover.replace(program, close=lambda: False) == 1
    assert files(program.parent) == OLD and started == []


def test_a_failed_change_is_undone(arriving, monkeypatch):
    program, started = arriving
    move = handover._move

    def fails_on_the_last(source, target):
        if source.name.startswith('app.exe.new') or source.name == 'my app.exe.new':
            raise PermissionError('held')
        move(source, target)
    monkeypatch.setattr(handover, '_move', fails_on_the_last)
    assert handover.replace(program, close=lambda: True) == 1
    assert files(program.parent) == OLD
    assert started == [([str(program)], {'token': 't', 'version': NEW})]    # the old one again


def test_no_room_for_the_copy(arriving, monkeypatch):
    program, started = arriving

    def full(*_):
        raise OSError('no space left')
    monkeypatch.setattr(handover.shutil, 'copy2', full)
    assert handover.replace(program, close=lambda: pytest.fail('it was closed')) == 1
    assert files(program.parent) == OLD and started == []


def test_the_program_of_an_archive_is_found(tmp_path, copy):
    for name in ('Messenger/app.exe', 'Messenger/_internal/python.dll'):
        (tmp_path / 'unpacked' / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / 'unpacked' / name).touch()
    program = tmp_path / 'unpacked' / 'Messenger' / 'app.exe'
    assert handover._program_in(tmp_path / 'unpacked', copy) == program
    renamed = Installation(copy.place / 'mine.exe', copy.place)
    assert handover._program_in(tmp_path / 'unpacked', renamed) == program
    program.unlink()
    with pytest.raises(FileNotFoundError):
        handover._program_in(tmp_path / 'unpacked', copy)


def test_what_is_told_is_told_once(monkeypatch):
    monkeypatch.setenv(handover.RESUME, '{"token": "t"}')
    assert handover.resumed() == {'token': 't'} and handover.resumed() == {}
    for damaged in ('{', '[]', '5'):
        monkeypatch.setenv(handover.RESUME, damaged)
        assert handover.resumed() == {}


def test_the_options_are_repeated():
    args = __main__.parse_args(['--host', '0.0.0.0', '--token', 'x' * 20, '--verbose',
                                '--allow-host', 'my.name', '--port', '0'])
    told = {'options': __main__.started_with(args, 9123), 'token': args.token}
    assert args.token not in told['options']
    again = __main__.resumed_args(told)
    assert vars(again) == {**vars(args), 'port': 9123}
    lost = __main__.resumed_args({'options': ['--gone'], 'token': 'x' * 20})
    assert (lost.token, lost.host, lost.port) == ('x' * 20, '127.0.0.1', 0)


def test_any_port_is_better_than_none_after_an_update():
    import socket
    with socket.socket() as taken:
        taken.bind(('127.0.0.1', 0))
        taken.listen()
        port = taken.getsockname()[1]
        with pytest.raises(SystemExit):
            __main__.choose_port('127.0.0.1', port)
        assert __main__.choose_port('127.0.0.1', port, another=True) not in (0, port)


# ------------------------------------------------------------ what the page asks


class Service(releases.ReleasesMixin):

    def __init__(self, update, newest):
        self._updater, self.reached = update, True
        self._layers = type('Book', (), {'release': newest})()

    def _look_for_news(self):
        return self.reached

    def _success_response(self, request_id, data):
        return {'request_id': request_id, 'data': data}

    def _error_response(self, request_id, code, message):
        return {'request_id': request_id, 'error': code}

    def ask(self, kind):
        return asyncio.run(self._handle_releases({'type': kind, 'request_id': 1}))


def test_the_newest_version_has_nothing_to_offer(update):
    for newest in ('', __version__, '0.0.1'):
        service = Service(update, newest)
        assert service.ask('release_state')['data'] == {
            'version': __version__, 'release': None, 'page': repository.RELEASES,
            'state': 'newest'}
        assert service.ask('release_download')['error'] == 'NOTHING_NEW'
    service.reached = False
    assert service.ask('release_look')['error'] == 'NETWORK'


def test_an_update_is_offered_downloaded_and_waits(update):
    service = Service(update, NEW)
    offer = service.ask('release_offer')['data']
    assert (offer['way'], offer['file_size'], offer['state']) == ('install', len(DATA), 'offered')
    service.ask('release_download')
    service.ask('release_cancel')
    assert settled(update)['state'] in ('offered', 'ready')
    service.ask('release_download')
    settled(update)
    assert service.ask('release_look')['data']['state'] == 'ready'


def test_a_copy_from_python_is_updated_by_python(tmp_path, site):
    site.release(**{FILE: DATA})
    service = Service(Updater(tmp_path, None), NEW)
    assert service.ask('release_offer')['data']['way'] == 'python'
