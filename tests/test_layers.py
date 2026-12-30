"""An account speaks the layer of the version it names, or asks the user."""

import base64
import json
import subprocess
import sys
from pathlib import Path

import pytest
from Crypto.PublicKey import ECC
from Crypto.Signature import eddsa

from multogram_messenger.identity import constants
from multogram_messenger.identity.fields import stated_layer
from multogram_messenger.identity.profile import profile_from_data
from multogram_messenger.layers import book as book_module
from multogram_messenger.layers import packaged, signed
from multogram_messenger.layers.book import DAY, Book, UnknownLayer
from multogram_messenger.layers.signed import Refused, open_list
from multogram_messenger.layers.table import Malformed, read_version, table_of

ROOT = Path(__file__).resolve().parent.parent
SURFACE = packaged('surface.json')['id']
OTHER = '0' * 24
KEY = ECC.generate(curve='Ed25519')
KEYS = {'test': base64.b64encode(KEY.public_key().export_key(format='raw')).decode()}

ANDROID = {'app_id': 4, 'device_model': 'Pixel 8', 'system_version': 'SDK 34',
           'lang_pack': 'android'}
DESKTOP = {'app_id': 2040, 'device_model': 'PC', 'system_version': 'Windows 10',
           'lang_pack': 'tdesktop'}
IOS = {'app_id': 8, 'device_model': 'iPhone', 'system_version': '18.0', 'lang_pack': 'ios'}
OWN = {'app_id': 12345, 'device_model': 'PC', 'system_version': 'Linux'}


def published(serial=1, key=KEY, **news):
    """A signed list as the service makes it."""
    text = json.dumps({'format': 1, 'kind': 'messenger-layers', 'serial': serial,
                       'issued_at': '2027-01-05T10:00:00Z', **news})
    signature = eddsa.new(key, 'rfc8032').sign(text.encode())
    return {'format': 1, 'key': 'test', 'payload': text,
            'signature': base64.urlsafe_b64encode(signature).decode().rstrip('=')}


def update(serial=1, release='', **news):
    return {'release': release, 'layers': published(serial, **news)}


def known():
    """What was known when layer 236 was the newest. The files shipped here grow
    by themselves, and these tests have to pass with whatever arrives."""
    shipped = packaged('known.json')
    listed = {platform: {version: n for version, n in shipped[platform].items() if n <= 236}
              for platform in ('android', 'desktop')}
    listed['desktop']['7.5.2'] = 237
    return {**shipped, **listed, 'read_at': '2026-12-23', 'current': {'ios': 236, 'macos': 236},
            'written_for': [n for n in shipped['written_for'] if n <= 236]}


def ship(monkeypatch, surface=SURFACE):
    files = {'known.json': known(), 'surface.json': {'id': surface},
             'updates.json': {'release': '', 'layers': None}}
    monkeypatch.setattr(book_module, 'packaged', files.get)


@pytest.fixture
def book(tmp_path, monkeypatch):
    ship(monkeypatch)
    return Book(tmp_path / 'layers.json', KEYS)


def again(book):
    """The same book after the messenger is started anew."""
    return Book(book._file, KEYS)


def layer(book, data, account='a'):
    profile = profile_from_data(data)
    return book.layer_for(account, profile.platform, profile.app_version, stated_layer(data))


# ------------------------------------------------------------- what is known


@pytest.mark.parametrize('application, version, expected', [
    (ANDROID, '12.6.4 (65461)', 224), (ANDROID, '13.0.3 (71831)', 231),
    (ANDROID, '13.4.1 (73821)', 236), (ANDROID, '13.4.1', 236),
    (DESKTOP, '6.9.3 x64', 227), (DESKTOP, '7.4.7', 234),
    (DESKTOP, '7.4 x64', 233),                      # Desktop leaves the zero out
    (DESKTOP, '6.9.3 x64 Microsoft Store', 227),
    (DESKTOP, '7.4.5 x64', 233),                    # a beta
    (ANDROID, '12.7.2 (67431)', 225), (ANDROID, '12.10.0', 229),
])
def test_a_known_version_has_its_layer(book, application, version, expected):
    assert layer(book, {**application, 'app_version': version}) == expected


@pytest.mark.parametrize('application, version', [
    (DESKTOP, '5.1.7 x64'), (ANDROID, '12.2.9 (63371)'), (ANDROID, 'unusual'),
    (OWN, '1.0'), (OWN, '99.0')])                   # one's own versions mean nothing
def test_others_get_the_base(book, application, version):
    assert layer(book, {**application, 'app_version': version}) == constants.LAYER == 224


def test_a_stated_layer_is_taken(book):
    for stated in (221, '230', 236):
        assert layer(book, {**ANDROID, 'app_version': '13.0.3', 'layer': stated}) == int(stated)
    for unusable in (211, 0, -5, 'x', None, True, 10 ** 6):
        assert layer(book, {**ANDROID, 'app_version': '13.0.3', 'layer': unusable}) == 231


def test_versions_are_read():
    assert read_version('13.0.3 (71831)') == (13, 0, 3)
    assert read_version(' 7.4 x64') == (7, 4, 0)
    for text in ('', None, 'x', '7', '1.2.3.4', 71831):
        assert read_version(text) is None, text


# ---------------------------------------------------------- what is not known


@pytest.mark.parametrize('data, closest, needed', [
    ({**ANDROID, 'app_version': '13.9.0 (80001)'}, 236, None),
    ({**DESKTOP, 'app_version': '7.9 x64'}, 236, None),
    ({**DESKTOP, 'app_version': '7.5.2 x64'}, 236, 237),
    ({**ANDROID, 'app_version': '13.0.3', 'layer': 240}, 236, 240),
    ({**OWN, 'app_version': '1.0', 'layer': 237}, 236, 237)])
def test_an_unknown_layer_waits_for_the_user(book, data, closest, needed):
    with pytest.raises(UnknownLayer) as asked:
        layer(book, data)
    assert (asked.value.choice.layer, asked.value.choice.needed) == (closest, needed)

    profile = profile_from_data(data)
    book.agree('a', profile.platform, profile.app_version, stated_layer(data), closest)
    assert layer(book, data) == layer(again(book), data) == closest
    with pytest.raises(UnknownLayer):               # each account is asked about
        layer(book, data, account='b')
    with pytest.raises(UnknownLayer):               # and each version
        layer(book, {**data, 'app_version': '99.1.0', 'layer': 999})


def test_what_was_agreed_ends_when_the_version_is_known(book):
    data = {**DESKTOP, 'app_version': '7.9 x64'}
    book.agree('a', 'desktop', '7.9 x64', None, 236)
    book.take(update(1, desktop={'7.8.0': 237}, layers={'237': [SURFACE]}))
    assert layer(book, data) == 236                 # still not listed: as agreed
    book.take(update(2, desktop={'7.9.0': 237}))
    assert layer(book, data) == 237
    assert 'a' not in again(book)._accounts


def test_an_application_without_versions_keeps_its_first_layer(book):
    data = {**IOS, 'app_version': '13.5'}
    assert layer(book, data) == 236
    book.take(update(1, current={'ios': 237}, layers={'237': [SURFACE]}))
    book = again(book)
    assert layer(book, data) == 236                 # this phone was not updated
    assert layer(book, data, account='b') == 237
    assert layer(book, {**data, 'app_version': '13.6'}) == 237


# -------------------------------------------------------- the published list


def test_news_are_taken_without_a_new_version(book):
    data = {**ANDROID, 'app_version': '13.5.0 (74001)'}
    with pytest.raises(UnknownLayer):
        layer(book, data)
    assert book.take(update(3, android={'13.5.0': 237}, layers={'237': [OTHER, SURFACE]}))
    assert layer(book, data) == layer(again(book), data) == 237
    assert layer(book, {**OWN, 'app_version': '1', 'layer': 237}) == 237
    assert book.table.newest() == 237 and book.table.updated == '2027-01-05'
    assert not book.take(update(3))                 # the same number is the same list


def test_a_layer_for_another_messenger_is_not_ours(book):
    book.take(update(1, android={'13.5.0': 237}, layers={'237': [OTHER]}))
    with pytest.raises(UnknownLayer) as asked:
        layer(book, {**ANDROID, 'app_version': '13.5.0'})
    assert (asked.value.choice.layer, asked.value.choice.needed) == (236, 237)
    assert book.table.newest() == 236


def test_a_skipped_layer_is_not_spoken(book):
    book.take(update(1, layers={'238': [SURFACE]}))
    assert layer(book, {**OWN, 'app_version': '1', 'layer': 238}) == 238
    with pytest.raises(UnknownLayer) as asked:
        layer(book, {**OWN, 'app_version': '1', 'layer': 237})
    assert asked.value.choice.layer == 236


def test_what_is_known_does_not_change(book):
    book.take(update(1, android={'13.5.0': 237}, layers={'237': [SURFACE]}))
    book.take(update(2, android={'13.4.1': 230, '13.5.0': 230}, layers={}))
    for app in (book, again(book)):
        assert layer(app, {**ANDROID, 'app_version': '13.4.1'}) == 236
        assert layer(app, {**ANDROID, 'app_version': '13.5.0'}) == 237


def test_bad_lists_change_nothing(book):
    book.take(update(5, android={'13.5.0': 236}))
    before = book.table
    good = published(6, android={'13.6.0': 236})
    changed = {**good, 'payload': good['payload'].replace('13.6.0', '13.7.0')}
    another = published(6, key=ECC.generate(curve='Ed25519'))
    for bad in (update(4), {'layers': changed}, {'layers': another},
                {'layers': {**good, 'key': 'unknown'}}, {'layers': {**good, 'signature': ''}},
                {'layers': {**good, 'format': 2}}, {'layers': 'text'}, {'layers': []}, [], None,
                update(6, kind='messenger-news'), update(True), update(0),
                update(6, android=['13.6.0']), update(6, android={'13.6.0': 9}),
                update(6, android={'13': 236}), update(6, layers={'237': SURFACE})):
        with pytest.raises((Refused, Malformed)):
            book.take(bad)
        assert book.table is before, bad
    assert book.take({'layers': good})


def test_nothing_published_yet_is_fine(book):
    assert not book.take({'release': '', 'layers': None})
    assert book.take({'release': '1.2.3', 'layers': None})
    assert again(book).release == '1.2.3'


def test_a_damaged_book_is_started_anew(book):
    for text in ('', '{', '[]', '{"taken": 5}', '{"taken": {"android": {"x": 1}}, "accounts": []}',
                 '{"list": {"format": 1}, "accounts": {"a": 1}, "next_check": "soon"}'):
        book._file.write_text(text, encoding='utf-8')
        assert layer(again(book), {**ANDROID, 'app_version': '13.4.1'}) == 236, text


def test_a_new_messenger_forgets_what_the_old_one_was_allowed(book, monkeypatch):
    book.take(update(1, android={'13.5.0': 237}, layers={'237': [SURFACE]}))
    ship(monkeypatch, surface=OTHER)
    with pytest.raises(UnknownLayer) as asked:
        layer(again(book), {**ANDROID, 'app_version': '13.5.0'})
    assert asked.value.choice.needed == 237


# ---------------------------------------------------------------- the checks


def test_once_a_day(book, monkeypatch):
    now = [1_800_000_000.0]
    monkeypatch.setattr(book_module.time, 'time', lambda: now[0])
    assert book.due()
    book.checked(reached=True)
    assert not again(book).due()
    now[0] += DAY
    assert again(book).due()
    book.checked(reached=False)                     # sooner after a failure
    now[0] += 4 * 3600
    assert book.due()
    book.checked(reached=True)
    now[0] -= 400 * DAY                             # the clock was set back
    assert book.due()
    book.allow_checks(False)
    assert not again(book).due()


# --------------------------------------------------------- what is shipped


def test_shipped_files_agree():
    known, shipped = packaged('known.json'), packaged('updates.json')
    table = table_of(known, SURFACE)
    assert table.base == constants.LAYER and table.base in table.written_for
    assert all(n >= min(table.speaks) for listed in table.versions.values() for n in listed.values())
    for listed in table.versions.values():          # layers never fall as versions rise
        layers = [listed[v] for v in sorted(listed)]
        assert layers == sorted(layers)
    if shipped['layers'] is not None:
        open_list(shipped['layers'])
    for name, key in signed.KEYS.items():
        assert len(base64.b64decode(key)) == 32, name


def test_surface_follows_the_code():
    """A constructor added to the code changes what a layer is allowed for.
    When this fails: python scripts/surface.py"""
    answer = subprocess.run([sys.executable, str(ROOT / 'scripts' / 'surface.py'), '--check'],
                            capture_output=True, text=True)
    assert answer.returncode == 0, answer.stdout + answer.stderr
