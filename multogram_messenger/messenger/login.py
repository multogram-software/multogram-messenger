"""Signing in to an account by phone number.

The user brings their own ``api_id`` and ``api_hash`` from
https://my.telegram.org: the messenger has none of its own and does not suggest
any. Signing in works for existing accounts only; a number without an account
is told to register in the official application.

Steps, one message each: ``login_start`` (sends the code), ``login_code``,
``login_password`` when the account has two-step verification. The finished
session is saved as ``<phone>.session`` with its ``.json`` beside it, and the
account appears in the catalogue like an imported one.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any, Dict, Optional

from multogram_messenger import paths
from multogram_messenger.identity.profile import ClientProfile, own_profile
from multogram_messenger.telegram.support.responses import describe_proxy_unavailable
from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.proxy import ProxyConfig, ProxyUnavailable
from multogram_messenger.telegram.tgnet.session_reader import (
    SessionData, SessionFormat, write_telethon_session,
)
from multogram_messenger.telegram.tgnet.srp import compute_srp_check
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.account import GetPassword
from multogram_messenger.telegram.tgnet.tl.functions.auth import (
    CheckPassword, SendCode, SignIn,
)
from multogram_messenger.telegram.tgnet.tl.parsers import (
    parse_auth_result, parse_auth_sent_code,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import (
    CodeSettings, EmailVerificationCode,
)

log = logging.getLogger(__name__)

#: A sign-in left alone this long is dropped with its connection.
LOGIN_TIMEOUT = 600

_DELIVERY = {
    schema.SENT_CODE_TYPE_APP: 'app',
    schema.SENT_CODE_TYPE_SMS: 'sms',
    schema.SENT_CODE_TYPE_CALL: 'call',
    schema.SENT_CODE_TYPE_FRAGMENT_SMS: 'fragment',
    schema.SENT_CODE_TYPE_EMAIL_CODE: 'email',
}

_MESSAGES = {
    'PHONE_NUMBER_INVALID': 'Telegram does not know this phone number format',
    'PHONE_NUMBER_BANNED': 'Telegram has banned this phone number',
    'PHONE_NUMBER_UNOCCUPIED': 'There is no Telegram account with this number. '
                               'Register it in the official application first',
    'PHONE_CODE_INVALID': 'The code is not right',
    'PHONE_CODE_EXPIRED': 'The code has expired, request a new one',
    'PASSWORD_HASH_INVALID': 'The password is not right',
    'API_ID_INVALID': 'api_id and api_hash do not match. Copy both from '
                      'my.telegram.org',
    'API_ID_PUBLISHED_FLOOD': 'This api_id is public and Telegram limits it. '
                              'Use your own from my.telegram.org',
}

#: Failures the same sign-in can go on after.
_RETRYABLE = {'PHONE_CODE_INVALID', 'PASSWORD_HASH_INVALID'}


class SignInByEmail(SignIn):
    """``auth.signIn`` with a code Telegram sent to the account's e-mail."""

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR) + TL.int32(2)
                + TL.string(self.phone_number) + TL.string(self.phone_code_hash)
                + EmailVerificationCode(self.phone_code).serialize())


class LoginError(Exception):

    def __init__(self, code: str, text: Optional[str] = None):
        super().__init__(text or _MESSAGES.get(code) or code)
        self.code = code


@dataclass
class Login:
    """One sign-in in progress."""
    id: str
    phone: str
    api_hash: str
    conn: AuthConnection
    proxy: Optional[ProxyConfig]
    code_hash: str = ''
    by_email: bool = False
    touched: float = 0.0


class LoginMixin:

    _login_messages = ('login_start', 'login_code', 'login_password', 'login_cancel')

    def _init_login(self) -> None:
        self._login: Optional[Login] = None
        self._login_turn = threading.Lock()

    async def _handle_login(self, message: Dict[str, Any]) -> Dict[str, Any]:
        request_id = message.get('request_id')
        payload = message.get('payload') or {}
        step = {
            'login_start': self._login_start,
            'login_code': self._login_code,
            'login_password': self._login_password,
            'login_cancel': self._login_cancel,
        }[message['type']]
        try:
            result = await asyncio.to_thread(self._login_step, step, payload)
        except LoginError as exc:
            return self._error_response(request_id, exc.code, str(exc))
        except ProxyUnavailable as exc:
            described = describe_proxy_unavailable(exc, None)
            return self._error_response(
                request_id, described['error_code'], described['error'])
        except (ValueError, OSError) as exc:
            return self._error_response(request_id, 'LOGIN_FAILED', str(exc))
        if result.get('status') == 'signed_in':
            result['account'] = await self._sessions_db.create_session(
                result.pop('record'))
        return self._success_response(request_id, result)

    def _login_step(self, step, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._login_turn:                      # one step at a time
            if self._login and time.time() - self._login.touched > LOGIN_TIMEOUT:
                self._close_login()
            try:
                return step(payload)
            except LoginError as exc:
                if exc.code not in _RETRYABLE:
                    self._close_login()
                raise

    # --------------------------------------------------------------- steps

    def _login_start(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        self._close_login()
        phone = re.sub(r'\D', '', str(payload.get('phone') or ''))
        api_hash = str(payload.get('api_hash') or '').strip().lower()
        api_id = str(payload.get('api_id') or '').strip()
        if not 7 <= len(phone) <= 15:
            raise LoginError('PHONE_NUMBER_INVALID')
        if not api_id.isdigit() or not re.fullmatch(r'[0-9a-f]{32}', api_hash):
            raise LoginError('API_ID_INVALID', 'Enter your api_id (a number) and '
                             'api_hash (32 characters) from my.telegram.org')
        proxy = ProxyConfig.from_params(payload)
        # Written into the .json with the rest: the account keeps this layer.
        profile = own_profile(int(api_id), str(payload.get('lang') or 'en')[:8],
                              layer=self._layers.table.newest())

        request = SendCode(phone_number=phone, api_id=profile.api_id,
                           api_hash=api_hash, settings=CodeSettings())
        conn = _connect(2, profile, proxy)
        answer = conn.send(request.serialize())
        moved = re.match(r'(?:PHONE|NETWORK)_MIGRATE_(\d+)',
                         str(answer.get('error_message') or ''))
        if moved:                                   # the account lives elsewhere
            conn.close()
            conn = _connect(int(moved.group(1)), profile, proxy)
            answer = conn.send(request.serialize())
        try:
            sent = parse_auth_sent_code(_raw(answer))
            if not sent.get('phone_code_hash') or 'type_constructor' not in sent \
                    or sent['type_constructor'] == schema.SENT_CODE_TYPE_EMAIL_SETUP:
                raise LoginError('LOGIN_UNSUPPORTED', 'Telegram asks for a step '
                                 'this messenger does not have. Sign in with the '
                                 'official application')
        except LoginError:
            conn.close()
            raise
        delivery = _DELIVERY.get(sent['type_constructor'], 'other')
        self._login = Login(uuid.uuid4().hex, phone, api_hash, conn, proxy,
                            sent['phone_code_hash'], delivery == 'email', time.time())
        return {'status': 'code_sent', 'login_id': self._login.id,
                'delivery': delivery,
                'timeout': sent.get('timeout') or 0}

    def _login_code(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        login = self._current(payload)
        code = re.sub(r'\s', '', str(payload.get('code') or ''))
        request = SignInByEmail if login.by_email else SignIn
        answer = login.conn.send(request(
            phone_number=login.phone, phone_code_hash=login.code_hash,
            phone_code=code).serialize())
        if 'SESSION_PASSWORD_NEEDED' in str(answer.get('error_message') or ''):
            return {'status': 'password_needed', 'login_id': login.id}
        if parse_auth_result(_raw(answer)).get('type') == 'signUpRequired':
            raise LoginError('PHONE_NUMBER_UNOCCUPIED')
        return self._finish(login)

    def _login_password(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        login = self._current(payload)
        settings = _raw(login.conn.send(GetPassword().serialize()))
        proof = compute_srp_check(settings, str(payload.get('password') or ''))
        if proof is None:
            raise LoginError('LOGIN_UNSUPPORTED', 'This password scheme is not '
                             'supported yet')
        _raw(login.conn.send(CheckPassword(proof).serialize()))
        return self._finish(login)

    def _login_cancel(self, _payload: Dict[str, Any]) -> Dict[str, Any]:
        self._close_login()
        return {'status': 'cancelled'}

    # ------------------------------------------------------------- helpers

    def _current(self, payload: Dict[str, Any]) -> Login:
        login = self._login
        if login is None or login.id != payload.get('login_id'):
            raise LoginError('LOGIN_EXPIRED', 'This sign-in has expired, start again')
        login.touched = time.time()
        return login

    def _finish(self, login: Login) -> Dict[str, Any]:
        """Save the session and hand its catalogue record back."""
        name = _free_name(login.phone)
        session_file = paths.SESSIONS_DIR / f'{name}.session'
        mtproto = login.conn.session
        write_telethon_session(str(session_file), SessionData(
            dc_id=login.conn.dc.id, auth_key=mtproto.auth_key,
            auth_key_id=mtproto.auth_key_id,
            server_salt=mtproto.server_salt if isinstance(mtproto.server_salt, int) else 0,
            time_diff=getattr(mtproto, 'time_diff', 0),
            format=SessionFormat.TELETHON))
        data_file = session_file.with_suffix('.json')
        data_file.write_text(json.dumps(
            _session_data(login.conn.profile, login), indent=2), encoding='utf-8')
        for path in (session_file, data_file):
            path.chmod(0o600)
        record = {'session_file': str(session_file), 'api_data': str(data_file),
                  'phone': login.phone}
        if login.proxy is not None:
            record['proxy_url'] = login.proxy.to_url()
        self._close_login()
        log.info('Signed in, session saved: %s', session_file.name)
        return {'status': 'signed_in', 'record': record}

    def _close_login(self) -> None:
        login, self._login = self._login, None
        if login is not None:
            login.conn.close()


def _connect(dc: int, profile: ClientProfile, proxy) -> AuthConnection:
    conn = AuthConnection(dc=dc, profile=profile,
                          proxy=proxy.build() if proxy else None)
    conn.connect()
    return conn


def _raw(answer: Dict[str, Any]) -> bytes:
    """The body of an answer; an RPC error becomes a :class:`LoginError`."""
    if 'error_code' not in answer:
        return answer.get('raw') or b''
    code = str(answer.get('error_message') or 'LOGIN_FAILED')
    wait = re.match(r'FLOOD_WAIT_(\d+)', code)
    if wait:
        raise LoginError('FLOOD_WAIT', 'Too many attempts. Telegram asks to wait '
                         f'{wait.group(1)} s')
    raise LoginError(code)


def _session_data(profile: ClientProfile, login: Login) -> Dict[str, Any]:
    return {
        'app_id': profile.api_id,
        'app_hash': login.api_hash,
        'device_model': profile.device_model,
        'system_version': profile.system_version,
        'app_version': profile.app_version,
        'lang_code': profile.lang_code,
        'system_lang_code': profile.system_lang_code,
        'layer': profile.layer,
        'phone': login.phone,
    }


def _free_name(phone: str) -> str:
    name, n = phone, 1
    while (paths.SESSIONS_DIR / f'{name}.session').exists():
        n += 1
        name = f'{phone}-{n}'
    return name
