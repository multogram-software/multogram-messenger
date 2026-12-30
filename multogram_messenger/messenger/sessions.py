"""The pool of open sessions.

**One authorization is one connection.** Whichever file, or copy of a file, an
account is opened from, and however many browser tabs open it, they share a
single session: a second connection speaking for the same authorization is what
gets it revoked.
"""

from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional, Set

from multogram_messenger import paths
from multogram_messenger.identity.fields import stated_layer
from multogram_messenger.identity.profile import profile_from_data
from multogram_messenger.layers.book import UnknownLayer
from multogram_messenger.telegram.actions.media_download import reset_dc_connections
from multogram_messenger.telegram.actions.media_streamer import get_stream_registry
from multogram_messenger.telegram.actions.peer import PeerResolver
from multogram_messenger.telegram.session.model import TelegramSession
from multogram_messenger.telegram.support.responses import describe_proxy_unavailable
from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.proxy import ProxyConfig, ProxyUnavailable
from multogram_messenger.telegram.tgnet.session_reader import read_session

from .ownership import SessionOwnership


def session_path(value: str) -> Path:
    """The file a stored ``session_file`` names; a bare name is looked up in
    the messenger's own sessions folder."""
    path = Path(value).expanduser()
    return path if path.is_absolute() else paths.SESSIONS_DIR / path


class SessionPoolMixin:
    """Opens, shares and closes Telegram sessions."""

    def _init_sessions(self) -> None:
        self.sessions: Dict[str, TelegramSession] = {}
        self.total_created = 0
        self.total_destroyed = 0
        self._sessions_lock = threading.RLock()
        self._file_index: Dict[str, str] = {}       # file path -> session id
        self._key_index: Dict[str, str] = {}        # auth key id -> session id
        self._claims: Dict[str, Any] = {}           # session id -> claim
        self._opening: Dict[str, threading.Lock] = {}
        self._session_clients: Dict[str, Set[str]] = {}
        self._client_sessions: Dict[str, Set[str]] = {}
        self._ownership = SessionOwnership()

    # ------------------------------------------------------------- opening

    def _handle_start_session(self, params: Dict[str, Any],
                              client_id: Optional[str] = None) -> Dict[str, Any]:
        """Open the session of a ``.session`` file, or join it when it is open.

        ``params`` carries the file, the values of its ``.json`` and, when the
        account uses one, the proxy. Every connection of the session goes
        through that proxy, reconnects and downloads included.
        """
        name = params.get('session_file')
        if not name:
            return _refusal('MISSING_PARAM', 'session_file is required')
        path = session_path(name)
        if not path.is_file():
            return _refusal('FILE_NOT_FOUND', f'Session file not found: {path}')
        try:
            proxy = ProxyConfig.from_params(params)
        except ValueError as exc:
            return _refusal('INVALID_PROXY', f'Invalid proxy: {exc}')
        try:
            profile = profile_from_data(params)
        except ValueError as exc:
            return _refusal('INVALID_PROFILE', str(exc))
        try:
            key = read_session(str(path)).auth_key_id
        except Exception as exc:                    # broken or foreign file
            return _refusal('SESSION_UNREADABLE',
                            f'{path.name} is not a session this messenger reads: {exc}')
        key_id = key.hex() if key else str(path.resolve())
        try:
            profile.layer = self._layer_for(path, key_id, profile, stated_layer(params))
        except UnknownLayer as exc:
            return _refusal('LAYER_UNKNOWN', str(exc))

        with self._sessions_lock:
            turn = self._opening.setdefault(key_id, threading.Lock())
        with turn:
            return self._open_or_join(path, key_id, proxy, profile, client_id)

    def _open_or_join(self, path: Path, key_id: str, proxy, profile,
                      client_id: Optional[str]) -> Dict[str, Any]:
        with self._sessions_lock:
            existing = self.sessions.get(self._key_index.get(key_id, ''))
        if existing is not None and not existing.active:
            self._close_session(existing.session_id)
            existing = None
        replaced = None
        if existing is not None:
            shared = self._held_by_others(existing.session_id, client_id)
            if shared or existing.proxy_config == proxy:
                return self._join(existing, proxy, shared, client_id)
            replaced = existing                     # same account, another proxy

        claim = None
        if replaced is None:
            claim = self._ownership.claim(key_id, str(path))
            if claim is None:
                return self._open_elsewhere(key_id, path)

        # The new connection is opened before the old one is let go, so a proxy
        # that refuses leaves the running session as it was.
        conn = None
        try:
            conn = AuthConnection.from_session(
                str(path), profile=profile, proxy=proxy.build() if proxy else None)
            session = TelegramSession(
                session_id=str(uuid.uuid4()), conn=conn, resolver=PeerResolver(conn),
                session_file=str(path), proxy_config=proxy, auth_key_id=key_id)
        except Exception as exc:
            if conn is not None:
                conn.close()
            if claim is not None:
                claim.release()
            return self._not_opened(exc, path, proxy)

        with self._sessions_lock:
            if replaced is not None:
                claim = self._claims.pop(replaced.session_id, None)
            self.sessions[session.session_id] = session
            self._file_index[str(path.resolve())] = session.session_id
            self._key_index[key_id] = session.session_id
            self._claims[session.session_id] = claim
            self.total_created += 1
        if replaced is not None:
            self._close_session(replaced.session_id)
        self._track_client_session(client_id, session.session_id)
        self.logger.info('Session opened: %s (%s, layer %s, proxy %s)', path.name,
                         profile.platform, profile.layer,
                         proxy.summary() if proxy else 'none')
        return {
            'ok': True,
            'session_id': session.session_id,
            'session_file': str(path),
            'reused': False,
            'proxy': proxy.summary() if proxy else None,
        }

    def _join(self, session: TelegramSession, proxy, shared: bool,
              client_id: Optional[str]) -> Dict[str, Any]:
        """One more client of a running session. It keeps the proxy it runs
        with; a client asking for another one is told so."""
        session.touch()
        self._track_client_session(client_id, session.session_id)
        active = session.proxy_config.summary() if session.proxy_config else None
        result = {
            'ok': True,
            'session_id': session.session_id,
            'session_file': session.session_file,
            'reused': True,
            'shared': shared,
            'proxy': active,
        }
        if session.proxy_config != proxy:
            result['egress_conflict'] = {
                'requested': proxy.summary() if proxy else None, 'active': active}
        return result

    def _open_elsewhere(self, key_id: str, path: Path) -> Dict[str, Any]:
        holder = self._ownership.holder(key_id)
        who = f"{holder.get('process')} (pid {holder.get('pid')})" \
            if holder.get('pid') else 'another process'
        result = _refusal(
            'SESSION_IN_USE',
            f'This session is already open in {who}. Telegram logs out a session '
            f'used from two places at once; close it there first.')
        result['session_file'] = str(path)
        return result

    def _not_opened(self, exc: Exception, path: Path, proxy) -> Dict[str, Any]:
        if isinstance(exc, ProxyUnavailable):
            self.logger.warning('%s: the proxy refused the connection (%s)',
                                path.name, exc)
            result = describe_proxy_unavailable(exc, proxy)
        else:
            self.logger.error('%s did not open: %s', path.name, exc, exc_info=exc)
            result = _refusal('SESSION_START_FAILED', str(exc) or type(exc).__name__)
        result['session_file'] = str(path)
        return result

    # ------------------------------------------------------------- closing

    def _handle_destroy_session(self, params: Dict[str, Any],
                                client_id: Optional[str] = None) -> Dict[str, Any]:
        """Let go of a session; it closes once no other client holds it."""
        session_id = params.get('session_id')
        if not session_id or session_id not in self.sessions:
            return _refusal('SESSION_NOT_FOUND', f'Session not found: {session_id}')
        self._untrack_client_session(client_id, session_id)
        if self._held_by_others(session_id, client_id):
            return {'ok': True, 'session_id': session_id,
                    'destroyed': False, 'shared': True}
        self._close_session(session_id)
        return {'ok': True, 'session_id': session_id, 'destroyed': True}

    def _close_session(self, session_id: str) -> None:
        # The updates listener has a connection of its own: it goes first.
        self._drop_session_subscriptions(session_id)
        with self._sessions_lock:
            session = self.sessions.pop(session_id, None)
            for index in (self._file_index, self._key_index):
                for key in [k for k, sid in index.items() if sid == session_id]:
                    del index[key]
            claim = self._claims.pop(session_id, None)
            for client in self._session_clients.pop(session_id, set()):
                owned = self._client_sessions.get(client)
                if owned is not None:
                    owned.discard(session_id)
        if session is not None:
            try:
                get_stream_registry().abandon_session(session.session_file)
                reset_dc_connections(session.session_file)
            except Exception as exc:
                self.logger.debug('Media of %s not released: %s', session_id, exc)
            session.close()
            self.total_destroyed += 1
            self.logger.info('Session closed: %s', Path(session.session_file).name)
        # Free for other processes only now that its connection is gone.
        if claim is not None:
            claim.release()

    def _close_all_sessions(self) -> None:
        for session_id in list(self.sessions):
            self._close_session(session_id)

    # ------------------------------------------------------------- clients

    def _get_session(self, session_id: str) -> Optional[TelegramSession]:
        session = self.sessions.get(session_id)
        if session is not None and session.active:
            session.touch()
            return session
        return None

    def _held_by_others(self, session_id: str, client_id: Optional[str]) -> bool:
        with self._sessions_lock:
            return bool(self._session_clients.get(session_id, set()) - {client_id})

    def _track_client_session(self, client_id: Optional[str], session_id: str) -> None:
        if client_id:
            with self._sessions_lock:
                self._client_sessions.setdefault(client_id, set()).add(session_id)
                self._session_clients.setdefault(session_id, set()).add(client_id)

    def _untrack_client_session(self, client_id: Optional[str], session_id: str) -> None:
        if client_id:
            with self._sessions_lock:
                self._client_sessions.get(client_id, set()).discard(session_id)
                self._session_clients.get(session_id, set()).discard(client_id)

    def release_client(self, client_id: str) -> None:
        """A browser tab is gone: close what only it was using."""
        self._drop_client_subscriptions(client_id)
        with self._sessions_lock:
            owned = self._client_sessions.pop(client_id, set())
            for session_id in owned:
                self._session_clients.get(session_id, set()).discard(client_id)
        for session_id in owned:
            if not self._held_by_others(session_id, client_id):
                self._close_session(session_id)

    def _summarize_session(self, session: TelegramSession) -> Dict[str, Any]:
        return {
            'session_id': session.session_id,
            'session_file': session.session_file,
            'created_at': int(session.created_at * 1000),
            'last_activity': int(session.last_activity * 1000),
            'idle_seconds': int(time.time() - session.last_activity),
            'active': session.active,
            'connected': bool(session.conn.is_connected),
            'proxy': session.proxy_config.summary() if session.proxy_config else None,
        }


def _refusal(code: str, text: str) -> Dict[str, Any]:
    return {'ok': False, 'error': text, 'error_code': code}
