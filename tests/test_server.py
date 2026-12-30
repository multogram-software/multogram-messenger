"""The local server, asked the way a browser asks it. Nothing reaches Telegram:
the only connections go to a proxy that is not there."""

import asyncio
import hashlib
import json
import os
import socket
import subprocess
import sys
import time

import aiohttp
import pytest

from multogram_messenger import paths
from multogram_messenger.server.access import Access
from multogram_messenger.server.app import Server
from multogram_messenger.telegram.tgnet.session_reader import (
    SessionData, SessionFormat, write_telethon_session,
)

TOKEN = 'a-token-for-tests-only'
NOBODY = 'socks5://127.0.0.1:1'
PROFILE = {'app_id': 12345, 'device_model': 'PC', 'system_version': 'Linux',
           'app_version': '1.0'}


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def serve(scenario, tmp_path):
    """Run ``scenario(browser, url)`` against a server with empty data."""
    async def run():
        port = free_port()
        paths.use(tmp_path)
        server = Server('127.0.0.1', port, Access(port, TOKEN))
        await server.start()
        url = f'http://127.0.0.1:{port}'
        try:
            async with aiohttp.ClientSession(
                    cookie_jar=aiohttp.CookieJar(unsafe=True)) as browser:
                await scenario(browser, url)
        finally:
            await server.stop()
    asyncio.run(asyncio.wait_for(run(), 60))


async def ask(ws, kind, payload=None):
    await ws.send_json({'type': kind, 'request_id': kind, 'payload': payload or {}})
    while True:
        answer = await ws.receive_json(timeout=40)
        if answer.get('request_id') == kind:
            return answer


async def signed_in(browser, url):
    async with browser.get(f'{url}/?token={TOKEN}') as page:
        assert page.status == 200 and 'token' not in str(page.url)
    return await browser.ws_connect(f'{url}/', headers={'Origin': url})


async def give(browser, url, name, body, **query):
    async with browser.post(f'{url}/files', params={'name': name, **query}, data=body) as r:
        return (await r.json())['path'] if r.status == 200 else r.status


def session_file(tmp_path):
    key = os.urandom(256)
    path = tmp_path / 'made.session'
    write_telethon_session(str(path), SessionData(
        dc_id=2, auth_key=key, auth_key_id=hashlib.sha1(key).digest()[-8:],
        server_salt=0, time_diff=0, format=SessionFormat.TELETHON))
    return path.read_bytes()


# ------------------------------------------------------------------- access


def test_strangers_are_refused(tmp_path):
    async def scenario(browser, url):
        for path in ('/', '/index.html', '/files?path=x', '/?token=wrong'):
            async with browser.get(url + path) as answer:
                assert answer.status == 403, path
        ws = await signed_in(browser, url)
        await ws.close()
        port = url.rsplit(':', 1)[1]
        for headers in ({}, {'Origin': 'https://evil.example'},
                        {'Origin': url, 'Host': f'evil.example:{port}'}):
            with pytest.raises(aiohttp.WSServerHandshakeError) as refused:
                await browser.ws_connect(f'{url}/', headers=headers)
            assert refused.value.status == 403, headers
        async with browser.post(f'{url}/files', params={'name': 'a'}, data=b'',
                                headers={'Origin': 'https://evil.example'}) as answer:
            assert answer.status == 403
    serve(scenario, tmp_path)


def test_page_may_run_only_its_own_scripts(tmp_path):
    async def scenario(browser, url):
        await (await signed_in(browser, url)).close()
        async with browser.get(url) as page:
            text = await page.text()
            assert "script-src 'self';" in page.headers['Content-Security-Policy']
        assert '<script>' not in text
        for name in ('standalone/shell.js', 'js/app.js', 'i18n/en.json'):
            async with browser.get(f'{url}/{name}') as answer:
                assert answer.status == 200, name
    serve(scenario, tmp_path)


# -------------------------------------------------------------------- files


def test_files_go_there_and_back(tmp_path):
    async def scenario(browser, url):
        await (await signed_in(browser, url)).close()
        path = await give(browser, url, '../../письмо.txt', b'hello')
        assert paths.inside(path := paths.Path(path), paths.UPLOADS_DIR)
        assert path.name == 'письмо.txt'
        async with browser.get(f'{url}/files', params={'path': str(path)}) as answer:
            assert await answer.read() == b'hello'
            assert answer.headers['Content-Disposition'].startswith('attachment')
        outside = tmp_path / 'secret.txt'
        outside.write_text('secret')
        for name in (outside, path.parent / '..' / '..' / 'secret.txt'):
            async with browser.get(f'{url}/files', params={'path': str(name)}) as answer:
                assert answer.status == 404
        assert await give(browser, url, 'run.exe', b'', kind='session') == 400
    serve(scenario, tmp_path)


def test_same_session_file_is_kept_once(tmp_path):
    async def scenario(browser, url):
        await (await signed_in(browser, url)).close()
        kept = [await give(browser, url, 'a.session', body, kind='session')
                for body in (b'one', b'one', b'two')]
        assert kept[0] == kept[1] != kept[2]
        assert len(list(paths.SESSIONS_DIR.iterdir())) == 2
    serve(scenario, tmp_path)


def test_page_cannot_name_other_files(tmp_path):
    paths.use(tmp_path)
    paths.ensure_data_dirs()
    outside = tmp_path / 'secret.txt'
    outside.write_text('secret')
    for check in (paths.sendable, paths.downloadable):
        with pytest.raises(ValueError):
            check(outside)
        check(paths.UPLOADS_DIR / 'x' / 'photo.jpg')


# ----------------------------------------------------------------- accounts


def test_account_from_files(tmp_path):
    async def scenario(browser, url):
        ws = await signed_in(browser, url)
        port = int(url.rsplit(':', 1)[1])
        hello = (await ask(ws, 'web_init', {'include_sessions': True}))['data']
        assert (hello['host'], hello['port'], hello['sessions']) == ('127.0.0.1', port, [])

        files = {
            'session_file': await give(browser, url, 'a.session',
                                       session_file(tmp_path), kind='session'),
            'api_data': await give(browser, url, 'a.json',
                                   json.dumps(PROFILE).encode(), kind='session')}
        made = await ask(ws, 'web_create_session',
                         {'name': 'a', 'proxy_url': NOBODY, **files})
        assert made['success'], made
        account = made['data']['session']['id']

        started = await ask(ws, 'web_start_session', {'id': account})
        assert not started['success']
        assert started['error']['code'].startswith('PROXY'), started
        listed = (await ask(ws, 'web_list_sessions'))['data']['sessions']
        assert [entry['id'] for entry in listed] == [account]
        assert (await ask(ws, 'web_delete_session', {'id': account}))['success']
        await ws.close()
    serve(scenario, tmp_path)


def test_proxy_of_the_json_is_offered(tmp_path):
    async def scenario(browser, url):
        ws = await signed_in(browser, url)
        session = await give(browser, url, 'a.session', session_file(tmp_path), kind='session')

        async def offered(proxy):
            described = json.dumps({**PROFILE, 'proxy': proxy}).encode()
            answer = await ask(ws, 'web_validate_session', {
                'session_file': session,
                'api_data': await give(browser, url, 'a.json', described, kind='session')})
            assert answer['data']['ok'], answer
            return answer['data']['proxy'], answer['data']['proxy_unreadable']

        whole = {'url': 'socks5://user:p%40ss@10.0.0.1:1080', 'needs_login': False}
        for spelling in ({'type': 'socks5', 'host': '10.0.0.1', 'port': 1080, 'username': 'user', 'password': 'p@ss'},
                         {'scheme': 'socks5', 'hostname': '10.0.0.1', 'port': '1080', 'user': 'user', 'pass': 'p@ss'},
                         [2, '10.0.0.1', 1080, True, 'user', 'p@ss'], '10.0.0.1:1080:user:p%40ss'):
            assert await offered(spelling) == (whole, False), spelling
        no_login = {'type': 'http', 'host': '10.0.0.1', 'port': 80, 'auth': True}
        assert await offered(no_login) == ({'url': 'http://10.0.0.1:80', 'needs_login': True}, False)
        for empty in (None, {}, {'type': 'socks5', 'host': '', 'port': ''}):
            assert await offered(empty) == (None, False), empty
        for unusable in ({'type': 'socks5', 'host': '10.0.0.1'}, {'type': 'mtproto', 'host': 'h', 'port': 443}):
            assert await offered(unusable) == (None, True), unusable
        await ws.close()
    serve(scenario, tmp_path)


def test_sign_in_says_what_is_wrong(tmp_path):
    async def scenario(browser, url):
        ws = await signed_in(browser, url)
        phone = {'phone': '+1 000 000 0000', 'api_id': '12345', 'proxy_url': NOBODY}
        for payload, code in (
                ({}, 'PHONE_NUMBER_INVALID'),
                ({**phone, 'api_hash': 'short'}, 'API_ID_INVALID')):
            assert (await ask(ws, 'login_start', payload))['error']['code'] == code
        assert (await ask(ws, 'login_code', {'code': '1'}))['error']['code'] == 'LOGIN_EXPIRED'
        assert (await ask(ws, 'login_cancel'))['success']
        await ws.close()
    serve(scenario, tmp_path)


def test_unknown_requests_do_not_exist(tmp_path):
    async def scenario(browser, url):
        ws = await signed_in(browser, url)
        for kind in ('web_register', 'create_account', '_run'):
            answer = await ask(ws, kind)
            assert answer['error']['code'] == 'UNKNOWN_TYPE', kind
        await ws.send_str('not json')
        assert not (await ws.receive_json(timeout=5))['success']
        await ws.close()
    serve(scenario, tmp_path)


def test_quit_closes_the_running_one(tmp_path):
    program = [sys.executable, '-m', 'multogram_messenger', '--no-window', '--data', str(tmp_path)]
    quiet = {'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
    assert subprocess.run([*program, '--quit'], timeout=30, **quiet).returncode == 0   # nothing to close
    port = str(free_port())
    for _ in range(2):                              # the same port is free again at once
        running = subprocess.Popen([*program, '--port', port], **quiet)
        try:
            for _ in range(100):
                if (tmp_path / 'running.json').exists():
                    break
                time.sleep(0.2)
            assert subprocess.run([*program, '--quit'], timeout=40, **quiet).returncode == 0
            if sys.platform == 'win32':
                assert running.poll() is not None   # its files are free by then
            assert running.wait(5) == 0
            assert not (tmp_path / 'running.json').exists()
        finally:
            running.kill()


def test_strangers_cannot_quit(tmp_path):
    async def scenario(browser, url):
        async with browser.post(f'{url}/quit') as answer:
            assert answer.status == 403
        await (await signed_in(browser, url)).close()
        async with browser.post(f'{url}/quit', headers={'Origin': 'https://example.com'}) as answer:
            assert answer.status == 403
        async with browser.post(f'{url}/quit') as answer:
            assert answer.status == 200
    serve(scenario, tmp_path)


def test_ends_after_the_last_tab(tmp_path):
    async def run():
        port = free_port()
        paths.use(tmp_path)
        server = Server('127.0.0.1', port, Access(port, TOKEN))
        await server.start()
        try:
            left = asyncio.create_task(server.everyone_left(grace=0.5))
            await asyncio.sleep(1.6)
            assert not left.done()                  # nobody has come yet
            async with aiohttp.ClientSession(
                    cookie_jar=aiohttp.CookieJar(unsafe=True)) as browser:
                ws = await signed_in(browser, f'http://127.0.0.1:{port}')
                await asyncio.sleep(1.6)
                assert not left.done()
                await ws.close()
            await asyncio.wait_for(left, 5)
        finally:
            await server.stop()
    asyncio.run(run())
