"""Tries the packed application where it was built: a module or a file missing
from the package shows here, not at the user's.

    python packaging/try_out.py            # it starts, gives its page and replaces an old
                                           # copy of itself; the installer works
    python packaging/try_out.py look.png   # it opens its window; a picture of the screen
"""

import asyncio
import base64
import gzip
import http.cookiejar
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import aiohttp

DIST = Path(__file__).resolve().parent.parent / 'dist'
PROGRAM = {
    'win32': DIST / 'Multogram Messenger' / 'Multogram Messenger.exe',
    'darwin': DIST / 'Multogram Messenger.app' / 'Contents' / 'MacOS' / 'Multogram Messenger',
}.get(sys.platform, DIST / 'multogram-messenger' / 'multogram-messenger')
PORT, TOKEN = 8799, 'a-token-to-try-the-build'
ORIGIN = f'http://127.0.0.1:{PORT}'

# Everything started from here, the installer too, keeps to this folder.
DATA = Path(tempfile.mkdtemp())
os.environ['MULTOGRAM_MESSENGER_DATA'] = str(DATA)

browser = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def start(program, *options):
    app = subprocess.Popen([str(program), '--port', str(PORT), '--token', TOKEN, *options])
    for _ in range(60):
        try:
            browser.open(f'{ORIGIN}/healthz', timeout=5).close()
            return app
        except OSError:
            if app.poll() is not None:
                sys.exit(f'It ended with code {app.returncode}')
            time.sleep(1)
    app.kill()
    sys.exit('It did not start in a minute')


def quit_(program, app):
    subprocess.run([str(program), '--quit'], check=True, timeout=60)
    assert app.wait(5) == 0


def gives_its_page(program):
    page = browser.open(f'{ORIGIN}/?token={TOKEN}', timeout=5).read()
    assert b'standalone/shell.js' in page
    for name in ('js/app.js', 'standalone/shell.js', 'i18n/en.json'):
        assert browser.open(f'{ORIGIN}/{name}', timeout=5).status == 200


async def hears():
    """The speech libraries came along and load on this system. A pack is not
    downloaded for it: TinyASR has to run to find out that this one is none."""
    async with aiohttp.ClientSession(cookie_jar=aiohttp.CookieJar(unsafe=True)) as page:
        (await page.get(f'{ORIGIN}/?token={TOKEN}')).close()
        async with page.ws_connect(f'{ORIGIN}/', headers={'Origin': ORIGIN}) as ws:
            async def ask(request, **payload):
                await ws.send_json({'type': request, 'request_id': request, 'payload': payload})
                while (answer := await ws.receive_json(timeout=60)).get('request_id') != request:
                    pass
                return answer
            packs = (await ask('web_speech_status'))['data']['packs']
            models = {pack['model'] for pack in packs}
            assert {'TinyASR', 'Parakeet Ultra'} <= models, f'speech to text has only {models}'
            pack = packs[0]
            file = DATA / 'speech' / f'{pack["id"]}.tzf.gz'
            file.parent.mkdir(exist_ok=True)
            file.write_bytes(gzip.compress(b'not a model'))
            os.truncate(file, pack['size'])
            noise = bytes(range(256)) * 125      # a second of it: silence is not listened to
            refused = await ask('web_speech_recognize', pack=pack['id'], language='en',
                                sound=base64.b64encode(noise).decode())
            file.unlink()
    assert refused['error']['code'] == 'SPEECH_PACK_BROKEN', refused


def health():
    with browser.open(f'{ORIGIN}/healthz', timeout=5) as answer:
        return json.load(answer)


def resuming(version):
    """The environment an update gives to the next version. The messenger of the
    trial has no window to come back to."""
    told = {'options': ['--port', str(PORT), '--no-window'], 'token': TOKEN, 'version': version}
    return {**os.environ, 'MULTOGRAM_MESSENGER_RESUME': json.dumps(told),
            'PYINSTALLER_RESET_ENVIRONMENT': '1'}


def comes_back(program, before):
    """Another messenger answers at the same address, with the same token."""
    for _ in range(60):
        try:
            if health()['pid'] != before:
                break
        except OSError:
            pass
        time.sleep(1)
    else:
        sys.exit('The messenger did not come back after the update')
    gives_its_page(program)


def handover():
    """This package takes the place of a copy of it that is running."""
    place = {'darwin': PROGRAM.parents[2]}.get(sys.platform, PROGRAM.parent)
    old = Path(tempfile.mkdtemp()) / place.name
    shutil.copytree(place, old, symlinks=True)
    program = old / PROGRAM.relative_to(place)
    stale = program.parent / '_internal' if sys.platform != 'darwin' else old / 'Contents' / 'Resources'
    stale = stale / 'left-by-an-older-version.txt'
    stale.write_text('')
    app = start(program, '--no-window')
    before = health()['pid']
    done = subprocess.run([str(PROGRAM), '--replace', str(program)], env=resuming('newer'),
                          timeout=120)
    assert done.returncode == 0, f'the replacing ended with code {done.returncode}'
    assert app.wait(5) == 0, 'the old one was not closed'
    comes_back(program, before)
    assert not stale.exists(), 'the files are still the old ones'
    left = [f.name for f in old.rglob('*') if f.suffix in ('.new', '.old')]
    assert not left, f'left behind: {left}'
    subprocess.run([str(program), '--quit'], check=True, timeout=60)
    print('A new version takes the place of an old one')


def installed() -> bool:
    """Whether somebody uses the messenger on this computer: trying the installer
    would take the place of their copy and then remove its shortcuts."""
    import winreg
    uninstall = r'Software\Microsoft\Windows\CurrentVersion\Uninstall'
    app_id = re.search(r'^AppId=\{(\{.+\})$', (DIST.parent / 'packaging' / 'setup.iss')
                       .read_text(encoding='utf-8-sig'), re.M)[1]
    try:
        winreg.OpenKey(winreg.HKEY_CURRENT_USER, rf'{uninstall}\{app_id}_is1').Close()
        return True
    except OSError:
        return False


def installer():
    """Install, update over a running messenger, uninstall."""
    setup = next((DIST / 'packed').glob('*-setup.exe'))
    folder = Path(tempfile.mkdtemp()) / 'an app'
    silent = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART']
    program = folder / PROGRAM.name
    subprocess.run([setup, *silent, f'/DIR={folder}'], check=True, timeout=180)
    app = start(program, '--no-window')
    gives_its_page(program)
    asyncio.run(hears())
    stale = folder / '_internal' / 'left-by-an-older-version.txt'
    stale.write_text('')
    subprocess.run([setup, *silent, f'/DIR={folder}'], check=True, timeout=180)
    assert app.wait(5) == 0, 'the update did not close the running one'
    assert program.exists() and not stale.exists()
    app = start(program, '--no-window')
    before = health()['pid']
    subprocess.run([setup, *silent, f'/DIR={folder}'], env=resuming('newer'), check=True,
                   timeout=180)
    assert app.wait(5) == 0, 'the update from the window did not close the running one'
    comes_back(program, before)
    subprocess.run([program, '--quit'], check=True, timeout=60)
    (DATA / 'accounts.db').touch()
    app = start(program, '--no-window')
    subprocess.run([folder / 'unins000.exe', *silent], check=True, timeout=120)
    for _ in range(30):                             # it finishes from a copy of itself
        if not program.exists():
            break
        time.sleep(1)
    assert app.wait(5) == 0 and not program.exists()
    assert (DATA / 'accounts.db').exists()
    print('The installer works')


def no_greeting():
    """Chrome that never ran here greets first and covers the window. Where it
    did run, nothing is touched."""
    home = Path.home()
    if sys.platform == 'darwin':
        profile = home / 'Library' / 'Application Support' / 'Google' / 'Chrome'
    elif sys.platform.startswith('linux'):
        profile = home / '.config' / 'google-chrome'
        chrome = shutil.which('google-chrome')
        if chrome and not profile.exists():
            stand_in = DATA / 'bin' / 'google-chrome'
            stand_in.parent.mkdir()
            stand_in.write_text(f'#!/bin/sh\nexec "{chrome}" --no-first-run "$@"\n')
            stand_in.chmod(0o755)
            os.environ['PATH'] = f'{stand_in.parent}{os.pathsep}{os.environ["PATH"]}'
    else:
        return
    if not profile.exists():
        profile.mkdir(parents=True)
        (profile / 'First Run').touch()


def look(picture):
    """The real window. For a person to see: a system nobody here has."""
    from PIL import ImageGrab
    no_greeting()
    app = start(PROGRAM)
    try:
        for _ in range(40):
            with browser.open(f'{ORIGIN}/healthz', timeout=5) as answer:
                if json.load(answer)['windows']:
                    break
            time.sleep(1)
        else:
            print('No window connected in 40 seconds')
        time.sleep(10)                              # a slow machine is still loading
        ImageGrab.grab().save(picture)
    finally:
        quit_(PROGRAM, app)


if len(sys.argv) > 1:
    look(sys.argv[1])
else:
    app = start(PROGRAM, '--no-window')
    try:
        gives_its_page(PROGRAM)
        asyncio.run(hears())
        quit_(PROGRAM, app)
        handover()
    finally:
        app.kill()
        log = DATA / 'messenger.log'
        print(log.read_text(encoding='utf-8') if log.exists() else 'no log')
    if sys.platform == 'win32':
        if installed():
            print('The messenger is installed here, so the installer was not tried')
        else:
            installer()
    print('The packed application works')
