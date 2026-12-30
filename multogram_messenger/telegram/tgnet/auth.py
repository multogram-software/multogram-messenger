"""
tgnet.auth
==========

Persistent MTProto auth connection — keeps the auth_key alive across
multiple RPC calls (required for captcha retry, 2FA, email verify, etc).

Includes automatic reconnection: if the TCP connection drops (idle
timeout, network reset, server-side close), the transport is
re-established transparently using the saved auth_key and the
request is retried.

Usage::

    from tgnet.auth import AuthConnection

    conn = AuthConnection(dc=2)
    result = conn.send_init(send_code_bytes)
    conn.close()
"""

from __future__ import annotations

import time
from types import SimpleNamespace
from typing import Any, Dict, Optional

import logging

from multogram_messenger.identity.constants import LAYER
from multogram_messenger.telegram.tgnet.datacenter import Datacenter
from multogram_messenger.telegram.tgnet.fair_lock import FairRLock
from multogram_messenger.telegram.tgnet.handshake import Handshake
from multogram_messenger.identity.profile import ClientProfile
from multogram_messenger.telegram.tgnet.session import Session
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import wire_bytes
from multogram_messenger.telegram.tgnet.tl.functions import (
    InitConnection, InvokeWithLayer,
)
from multogram_messenger.telegram.tgnet.tl.parsers import find_rpc_result
from multogram_messenger.identity import platforms
from multogram_messenger.telegram.tgnet.tl.primitives import TLReader, RawTL
from multogram_messenger.telegram.tgnet.tl.types import JsonObject
from multogram_messenger.telegram.tgnet.transport import ObfuscatedTransport

log = logging.getLogger(__name__)

# Maximum number of automatic reconnection attempts per RPC call
_MAX_RECONNECT_ATTEMPTS = 2

# How many times one RPC may re-derive the clock offset and resend. One
# correction is enough for a stable clock; the cap stops a server that
# keeps refusing our message ids from spinning the receive loop.
_MAX_CLOCK_CORRECTIONS = 2

# Connection errors that indicate a dropped TCP connection
_CONNECTION_ERRORS = (
    ConnectionError, ConnectionResetError, ConnectionAbortedError,
    BrokenPipeError, OSError, TimeoutError,
)

# Wall-clock budget for one RPC, spanning every reconnect and resend it
# triggers. A request the server cannot answer at all — a constructor id the
# layer no longer accepts, a route that silently drops the frame — otherwise
# holds the caller for the whole retry ladder, and since the session lock is
# held across the call, every other request on that session queues behind it.
# Bounding the call turns that into a normal, reportable failure.
_RPC_DEADLINE_SEC = 45.0

# Pauses before repeating a request Telegram answered with an internal error
# that asks for exactly that — ``MSGID_DECREASE_RETRY`` and the other
# ``*_RETRY`` 500 errors, refused before the request ran (see
# :func:`_asks_for_retry`). Growing pauses, as the official clients use;
# all of them stay inside the call's deadline.
_SERVER_RETRY_PAUSES_SEC = (0.5, 1.0, 2.0)


def _asks_for_retry(result: Any) -> bool:
    """Whether ``result`` is an RPC error the server wants repeated.

    Telegram names these explicitly: a 500-class error whose code ends in
    ``_RETRY`` was refused before the request was executed, so repeating
    it cannot apply the request twice. Other 500 errors may have run
    partially and are left to the caller.
    """
    if not isinstance(result, dict):
        return False
    code = result.get("error_code")
    message = str(result.get("error_message") or "")
    return isinstance(code, int) and code >= 500 and message.endswith("_RETRY")


# Longest single blocking read. The deadline above caps the whole call; this
# only bounds one frame, so the receive loop gets to re-check the deadline
# between frames instead of committing to it in one read.
_FRAME_TIMEOUT_SEC = 15.0


class RpcTimeout(RuntimeError):
    """One RPC exceeded :data:`_RPC_DEADLINE_SEC`.

    Deliberately NOT an ``OSError`` / ``TimeoutError``: those form the
    dropped-connection family and buy a reconnect and a resend. A budget that
    has already run out must not buy another attempt, so this carries a type
    :meth:`AuthConnection._is_connection_error` does not recognise.
    """


class AuthConnection:
    """Single MTProto connection for auth and post-auth flows.

    Automatically reconnects when the underlying TCP connection drops.
    The auth_key is preserved across reconnections so no re-authentication
    is needed.
    """

    def __init__(self, dc: int = 2, profile: ClientProfile = None,
                 proxy=None, framing: Optional[str] = None):
        self.dc = Datacenter.preset(dc)
        if profile is None:
            raise ValueError("a connection needs the profile of its application")
        self.profile = profile
        # Framing scheme inside the obfuscation -- a connection fingerprint
        # the server sees before any initConnection field. The application
        # the profile introduces decides it unless a caller names one.
        self.framing = framing or platforms.by_name(self.profile.platform).framing
        self.transport: Optional[ObfuscatedTransport] = None
        self.session: Optional[Session] = None
        self._init_done: bool = False

        # One request at a time travels this connection: it is request /
        # response, and a reconnect replaces the socket under it. Every
        # thread that shares the connection -- the page's requests,
        # the updates enrichment -- queues here, one
        # delivery at a time and in arrival order, so they interleave
        # instead of one waiting out the other's whole job.
        self._io_lock = FairRLock()

        # Optional proxy used for every TCP connect (initial + reconnect).
        # Reused across reconnection attempts so traffic for the lifetime
        # of this connection always flows through the same proxy.
        #
        # Callers hand over whatever they have -- a ProxyConfig (which also
        # feeds the report and the HTTP layers), a URL, or a ready
        # python_socks proxy. The transport only understands the last one, so
        # the conversion happens here, once, at the boundary.
        from multogram_messenger.telegram.tgnet.proxy import as_proxy
        self._proxy = as_proxy(proxy)

        # Saved auth credentials for reconnection
        self._auth_key: Optional[bytes] = None
        self._auth_key_id: Optional[bytes] = None
        self._server_salt: int = 0
        self._time_diff: int = 0

    @classmethod
    def from_auth_key(cls, *,
                      dc_id: int,
                      auth_key: bytes,
                      auth_key_id: bytes,
                      server_salt: int = 0,
                      time_diff: int = 0,
                      profile: "ClientProfile" = None,
                      proxy=None,
                      framing: Optional[str] = None) -> "AuthConnection":
        """Build a connection from raw auth credentials.

        Skips both the DH handshake and any session-file I/O — the
        caller already has a valid auth_key for the target DC. Used
        by the media-download path to spawn parallel worker
        connections that reuse a previously-migrated auth_key
        instead of repeating ``exportAuthorization`` /
        ``importAuthorization`` per worker (which would otherwise
        serialize on the home connection and defeat the parallelism).
        """
        conn = cls(dc=int(dc_id), profile=profile, proxy=proxy,
                   framing=framing)
        conn._auth_key = auth_key
        conn._auth_key_id = auth_key_id
        conn._server_salt = int(server_salt or 0)
        conn._time_diff = int(time_diff or 0)
        conn._connect_transport()
        return conn

    @classmethod
    def from_session(cls, path: str,
                     profile: "ClientProfile" = None,
                     proxy=None) -> "AuthConnection":
        """Create a connection from a saved ``.session`` file.

        Connects the transport and restores the auth_key so RPC calls
        can be made immediately (the first call is auto-wrapped with
        ``invokeWithLayer`` + ``initConnection``).

        Supports multiple session formats:
          - Internal (JSON with hex-encoded auth_key)
          - Telethon (SQLite binary database)
          - Pyrogram (SQLite binary database)
          - TG Snake (JSON with camelCase fields)

        Args:
            path: Path to the ``.session`` file (any supported format).
            profile: Optional ClientProfile to use for initConnection.
                     When provided, overrides the default device profile
                     so the session authenticates with the correct
                     device_model, app_version, lang_code, etc.
            proxy:  Optional ``python_socks.sync.Proxy`` instance. When
                    provided, the TCP connection is tunnelled through the
                    proxy and the local IP is never exposed to Telegram.
        """
        from multogram_messenger.telegram.tgnet.session_reader import (
            read_session,
        )

        session_data = read_session(path)

        conn = cls(dc=session_data.dc_id, profile=profile, proxy=proxy)

        # Save auth credentials for reconnection
        conn._auth_key = session_data.auth_key
        conn._auth_key_id = session_data.auth_key_id
        conn._server_salt = session_data.server_salt
        conn._time_diff = session_data.time_diff

        conn._connect_transport()
        return conn

    def open_parallel(self) -> "AuthConnection":
        """A second connection to this connection's DC on the same
        authorization, for traffic that must not queue behind the
        session's requests (file parts, the updates stream).

        It inherits the device profile, the framing and the proxy, so
        Telegram sees one client from one address -- an authorization
        reached from two addresses at once is revoked
        (``AUTH_KEY_DUPLICATED``). Every parallel connection of a session has
        to come from here.
        """
        return AuthConnection.from_auth_key(
            dc_id=self.dc.id,
            auth_key=self._auth_key,
            auth_key_id=self._auth_key_id,
            server_salt=(self.session.server_salt
                         if self.session and isinstance(
                             self.session.server_salt, int)
                         else self._server_salt),
            time_diff=getattr(self.session, "time_diff", self._time_diff),
            profile=self.profile,
            proxy=self._proxy,
            framing=self.framing,
        )

    def _connect_transport(self) -> None:
        """Open a new TCP connection and create an MTProto session
        using the saved auth_key. Does NOT perform a DH handshake."""
        # Close existing transport if any
        if self.transport:
            try:
                self.transport.close()
            except Exception:
                pass

        self.transport = ObfuscatedTransport.connect(
            self.dc, proxy=self._proxy, framing=self.framing)
        hr = SimpleNamespace(
            auth_key=self._auth_key,
            auth_key_id=self._auth_key_id,
            server_salt=self._server_salt,
            time_diff=self._time_diff,
        )
        self.session = Session(hr, self.transport)

    @property
    def is_connected(self) -> bool:
        """Check if the TCP socket is still alive (non-blocking).

        Uses a zero-length recv with MSG_PEEK to test the socket
        without consuming any data. Returns False if the connection
        is dead, True if it appears alive.
        """
        if not self.transport or not self.transport._s:
            return False
        import select
        sock = self.transport._s
        try:
            # Check if socket has data or error pending
            readable, _, errored = select.select([sock], [], [sock], 0)
            if errored:
                return False
            if readable:
                # Data available — peek without consuming
                data = sock.recv(1, 0x02)  # MSG_PEEK
                if not data:
                    return False  # EOF = peer closed
            return True
        except Exception:
            return False

    def _reconnect(self) -> None:
        """Re-establish the TCP connection and MTProto session.

        Called automatically when a connection error is detected.
        The auth_key is reused (no handshake), but initConnection
        must be re-sent on the new TCP connection.
        """
        log.info("Reconnecting to DC %s...", self.dc.id)
        # Carry over what the old session learned. The new transport is
        # built from these fields, so a salt or clock offset discovered
        # the hard way would otherwise have to be discovered again.
        if self.session:
            salt = self.session.server_salt
            if isinstance(salt, int):
                self._server_salt = salt
            self._time_diff = getattr(
                self.session, 'time_diff', self._time_diff)
        self._connect_transport()
        # Reset init flag — new TCP connection requires initConnection
        self._init_done = False
        log.info("Reconnected to DC %s", self.dc.id)

    def _is_connection_error(self, exc: Exception) -> bool:
        """Check if an exception indicates a dropped TCP connection."""
        from multogram_messenger.telegram.tgnet.proxy import ProxyUnavailable
        if isinstance(exc, ProxyUnavailable):
            # Worth another connect only when the proxy may let it through.
            return exc.transient
        if isinstance(exc, _CONNECTION_ERRORS):
            return True
        # Windows-specific error codes
        msg = str(exc)
        if "WinError 10053" in msg or "WinError 10054" in msg:
            return True
        if "peer closed connection" in msg:
            return True
        return False

    def connect(self) -> None:
        """Full connect with DH handshake (for new sessions only)."""
        self.transport = ObfuscatedTransport.connect(
            self.dc, proxy=self._proxy, framing=self.framing)
        hs = Handshake(self.dc, self.transport).execute()
        self.session = Session(hs, self.transport)
        # Save auth credentials for reconnection
        self._auth_key = hs.auth_key
        self._auth_key_id = hs.auth_key_id
        self._server_salt = hs.server_salt
        self._time_diff = hs.time_diff

    def send_init(self, inner_bytes: bytes,
                  deadline: Optional[float] = None) -> Dict[str, Any]:
        """invokeWithLayer(initConnection(query)) — first request.

        ``deadline`` is an ``time.monotonic()`` instant shared with the
        caller's retry ladder; omitted, this call gets a budget of its own.
        """
        with self._io_lock:
            return self._send_init_locked(inner_bytes, deadline)

    def _send_init_locked(self, inner_bytes: bytes,
                          deadline: Optional[float]) -> Dict[str, Any]:
        if not self.session:
            self.connect()
        p = self.profile

        # The params object and the language pack are the application's:
        # Telegram Android and Telegram Desktop fill them differently (see
        # tgnet.platforms).
        params = JsonObject(platforms.by_name(p.platform).init_params(p))

        ic = InitConnection(
            api_id=p.api_id, device_model=p.device_model,
            system_version=p.system_version, app_version=p.app_version,
            system_lang_code=p.system_lang_code, lang_pack=p.lang_pack,
            lang_code=p.lang_code, params=params,
            query=RawTL(inner_bytes))
        # The layer comes from the profile rather than from
        # tgnet.constants: a version of the application and its layer
        # belong together.
        envelope = InvokeWithLayer(p.layer or LAYER, ic)
        serialized = envelope.serialize()
        sent_msg_id = self.session.send(serialized)
        result = self._recv(
            _resend_data=serialized,
            _expected_req_msg_id=sent_msg_id,
            deadline=deadline,
        )
        # The connection is initialised. The flag matters for callers that
        # invoked send_init directly too: without it the next send() would
        # wrap the request in a second initConnection, and a reconnect would
        # not know the initialisation has to be repeated.
        self._init_done = True
        return result

    @property
    def layer(self) -> int:
        """The layer this connection states in ``invokeWithLayer`` -- the
        schema every request sent on it is written in (see
        :mod:`tgnet.tl.forms`)."""
        return self.profile.layer or LAYER

    @property
    def platform(self) -> str:
        """The client this connection introduced itself as (a
        :mod:`tgnet.platforms` name) -- what decides the requests that
        application writes in a form of its own (see :mod:`tgnet.tl.forms`)."""
        return platforms.by_name(self.profile.platform).name

    def serialize(self, request: Any) -> bytes:
        """The wire bytes of ``request`` on this connection.

        ``request`` is either bytes already serialized, or a request object:
        one whose form depends on the layer (:class:`~tgnet.tl.forms.
        LayerBound`) is written in this connection's layer -- and one whose
        form depends on the client too (:class:`~tgnet.tl.forms.
        PlatformBound`) as this connection's platform writes it --, any other
        through its own ``serialize()``.
        """
        return wire_bytes(request, self.layer, self.platform)

    def send(self, request: Any) -> Dict[str, Any]:
        """Send a request, auto-wrapping with initConnection on first call.

        ``request`` is a request object or its serialized bytes (see
        :meth:`serialize`); an object is written in this connection's layer.

        Automatically reconnects and retries if the TCP connection has
        dropped since the last request, and repeats a request the server
        refused with an error asking for a retry (:func:`_asks_for_retry`).
        Everything shares one deadline, so a server that never answers costs
        a bounded amount of time rather than one socket timeout per attempt.
        """
        data = self.serialize(request)
        deadline = time.monotonic() + _RPC_DEADLINE_SEC
        for pause in _SERVER_RETRY_PAUSES_SEC + (None,):
            initialising = not self._init_done
            result = self._send_reconnecting(data, deadline)
            if (pause is None or not _asks_for_retry(result)
                    or time.monotonic() + pause >= deadline):
                return result
            # A refused first request may not have initialised the
            # connection either; wrapping the repeat again is harmless.
            if initialising:
                self._init_done = False
            log.warning("Server asked to retry (%s %s) — repeating in %.1fs",
                        result.get("error_code"), result.get("error_message"),
                        pause)
            time.sleep(pause)
        return result

    def _send_reconnecting(self, data: bytes,
                           deadline: float) -> Dict[str, Any]:
        """One delivery of ``data``, reconnecting if the TCP connection
        dropped since the last request.

        Holds the connection for the delivery only -- the retry pauses of
        :meth:`send` happen outside it, so a server asking to wait never
        makes the other users of the connection wait too.
        """
        with self._io_lock:
            return self._deliver(data, deadline)

    def _deliver(self, data: bytes, deadline: float) -> Dict[str, Any]:
        for attempt in range(_MAX_RECONNECT_ATTEMPTS + 1):
            try:
                if not self._init_done:
                    result = self.send_init(data, deadline=deadline)
                    self._init_done = True
                    return result
                return self.send_raw(data, deadline=deadline)
            except Exception as e:
                if (self._is_connection_error(e)
                        and attempt < _MAX_RECONNECT_ATTEMPTS
                        and self._auth_key is not None
                        and time.monotonic() < deadline):
                    log.warning("Connection lost (attempt %d/%d): %s",
                                attempt + 1, _MAX_RECONNECT_ATTEMPTS, e)
                    try:
                        self._reconnect()
                    except Exception as re_err:
                        log.error("Reconnection failed: %s", re_err)
                        from multogram_messenger.telegram.tgnet.proxy import (
                            ProxyUnavailable,
                        )
                        if isinstance(re_err, ProxyUnavailable):
                            # The proxy is why the request cannot go out;
                            # the dropped socket before it says nothing.
                            raise re_err from e
                        raise e from re_err
                    continue
                raise

    def send_raw(self, data: bytes,
                 deadline: Optional[float] = None) -> Dict[str, Any]:
        """Send raw TL on existing session (no initConnection).

        Captures the freshly minted ``msg_id`` from
        :meth:`Session.send` so :meth:`_recv` can correlate the
        eventual ``rpc_result`` and ignore stale responses left over
        from any previous request that was abandoned mid-recv.

        ``deadline`` is an ``time.monotonic()`` instant shared with the
        caller's retry ladder; omitted, this call gets a budget of its own.
        """
        with self._io_lock:
            sent_msg_id = self.session.send(data)
            return self._recv(
                _resend_data=data,
                _expected_req_msg_id=sent_msg_id,
                deadline=deadline,
            )

    def _recv(
        self, *,
        _resend_data: bytes = None,
        _expected_req_msg_id: Optional[int] = None,
        deadline: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Read frames until the matching RPC result is found.

        Handles MTProto service messages transparently:
        - ``bad_server_salt``: updates the salt and resends the last request.
        - ``bad_msg_notification``: for the clock-skew codes, re-derives the
          time offset from the server's own message id and resends; other
          codes are logged rather than swallowed.
        - ``new_session_created``, ``msgs_ack``: skipped silently (expected
          after session restore).
        - ``msg_container``: unpacked and scanned for rpc_result inside.

        When ``_expected_req_msg_id`` is supplied, only the
        ``rpc_result`` whose ``req_msg_id`` matches is returned. Any
        rpc_result for a different request is silently dropped — this
        prevents a stale response from a previous, abandoned request
        being mistaken for the answer to the current send (the cause
        of the ``boolTrue``-instead-of-``messages.Messages``
        cross-talk we have seen in production logs).
        """
        # Loop budget needs to be wide enough to cover legitimate
        # service-message + stale-response noise without giving up on
        # the real rpc_result. 64 frames is well past anything we
        # expect on a healthy connection. The frame count alone is not a
        # bound on time, though — 64 silent frames is 16 minutes of socket
        # timeouts — so the wall clock bounds it as well.
        if deadline is None:
            deadline = time.monotonic() + _RPC_DEADLINE_SEC
        clock_corrections = 0
        for _ in range(64):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RpcTimeout(
                    "No RPC result within "
                    f"{_RPC_DEADLINE_SEC:.0f}s — the server did not answer "
                    "this request")
            self.transport.settimeout(min(_FRAME_TIMEOUT_SEC, remaining))
            try:
                body = self.session.recv()
            except Exception as e:
                if self._is_connection_error(e):
                    raise ConnectionError(str(e)) from e
                break

            if len(body) < 4:
                continue

            cid = int.from_bytes(body[:4], "little", signed=False)

            # --- bad_server_salt: update salt and resend ---
            if cid == schema.BAD_SERVER_SALT:
                self._handle_bad_salt(body)
                if _resend_data is not None:
                    log.debug("Resending after bad_server_salt")
                    new_msg_id = self.session.send(_resend_data)
                    # The resend has its own msg_id, so correlate
                    # against it from this point on.
                    _expected_req_msg_id = new_msg_id
                continue

            # --- bad_msg_notification: the server names what to fix ---
            if cid == schema.BAD_MSG_NOTIFICATION:
                if (self._handle_bad_msg(body)
                        and _resend_data is not None
                        and clock_corrections < _MAX_CLOCK_CORRECTIONS):
                    clock_corrections += 1
                    # The resend carries a new msg_id minted against the
                    # corrected offset; correlate against that from here.
                    _expected_req_msg_id = self.session.send(_resend_data)
                continue

            # --- service messages: skip ---
            if cid in (schema.NEW_SESSION_CREATED,
                       schema.MSGS_ACK):
                log.debug("Skipping service message 0x%08X", cid)
                continue

            # --- try to extract rpc_result ---
            result = find_rpc_result(body, _expected_req_msg_id)
            if result is None:
                continue
            if "__stale_req_msg_id__" in result:
                log.debug(
                    "Dropping stale rpc_result for req_msg_id=%d "
                    "(expected %s) — left over from a previous, "
                    "abandoned send",
                    result["__stale_req_msg_id__"],
                    _expected_req_msg_id,
                )
                continue
            return result

        raise RuntimeError("No RPC result received")

    # bad_msg_notification codes that mean "your clock disagrees with
    # ours" (MTProto spec, mtproto_service). All three are corrected the
    # same way: re-derive the offset from the server's own message id and
    # send the request again. Every other code describes a condition this
    # connection cannot fix by retrying, so it is reported instead.
    _CLOCK_SKEW_CODES = frozenset({
        16,   # msg_id too low — the local clock is behind
        17,   # msg_id too high — the local clock is ahead
        20,   # message too old to be processed
    })

    def _handle_bad_msg(self, body: bytes) -> bool:
        """Act on ``bad_msg_notification``; True when a resend can succeed.

        Without this the server's answer to a skewed clock — the one frame
        that says which way and by how much — would be dropped, and the
        request it refers to would never be answered: the receive loop
        waits out its socket timeout, reconnects, and meets the same
        refusal, until the caller gives up with nothing to show for it.
        """
        try:
            r = TLReader(body)
            r.uint32()          # constructor (BAD_MSG_NOTIFICATION)
            r.int64()           # bad_msg_id
            r.int32()           # bad_msg_seqno
            code = r.int32()
        except Exception as e:
            log.warning("Failed to parse bad_msg_notification: %s", e)
            return False

        if code not in self._CLOCK_SKEW_CODES:
            log.warning(
                "bad_msg_notification code %d — not retryable", code)
            return False

        server_msg_id = getattr(self.session, 'last_server_msg_id', 0)
        if not server_msg_id:
            log.warning(
                "bad_msg_notification code %d but no server message id "
                "to measure the offset against", code)
            return False

        offset = self.session.update_time_offset(server_msg_id)
        # Keep it across reconnects: the transport is rebuilt from these
        # fields, and re-learning the offset costs another failed round.
        self._time_diff = offset
        log.warning(
            "Local clock is %+d s away from Telegram (bad_msg_notification "
            "code %d) — message ids corrected, resending", -offset, code)
        return True

    def _handle_bad_salt(self, body: bytes) -> None:
        """Parse ``bad_server_salt`` and update the session salt."""
        try:
            r = TLReader(body)
            r.uint32()          # constructor (BAD_SERVER_SALT)
            r.int64()           # bad_msg_id
            r.int32()           # bad_msg_seqno
            r.int32()           # error_code
            new_salt = r.int64()
            self.session.server_salt = new_salt
            self._server_salt = new_salt
            log.debug("Server salt updated to %d", new_salt)
        except Exception as e:
            log.warning("Failed to parse bad_server_salt: %s", e)

    def open_migrated_connection(self, target_dc: int) -> "AuthConnection":
        """Build an :class:`AuthConnection` authorised against ``target_dc``.

        Telegram stores files on multiple datacenters; an account
        authenticated against DC ``A`` cannot fetch a file located on
        DC ``B`` directly. The standard Android client recipe is:

          1. Call ``auth.exportAuthorization(dc_id=B)`` on the home
             connection. The server returns a one-shot
             ``auth.exportedAuthorization{id, bytes}`` token.
          2. Open a fresh TCP socket to DC ``B``, run the DH
             handshake, and obtain a brand-new auth_key for it.
          3. Call ``auth.importAuthorization(id, bytes)`` on the new
             connection. Once the server accepts the token the
             connection is fully authorised for DC ``B``.

        The returned connection holds its own auth_key and routes
        through the same proxy as ``self``. The caller is responsible
        for closing it (or letting :func:`reset_dc_connections` in
        ``actions.media_download`` do so on session destroy).
        """
        from multogram_messenger.telegram.tgnet.tl.functions.auth import (
            ExportAuthorization, ImportAuthorization,
        )

        # Step 1 — ask the home DC for a transfer token.
        exp_req = ExportAuthorization(int(target_dc))
        exp_result = self.send(exp_req.serialize())
        if "error_code" in exp_result:
            raise RuntimeError(
                f"auth.exportAuthorization failed: "
                f"{exp_result.get('error_code')} "
                f"{exp_result.get('error_message', '')}"
            )
        raw = exp_result.get("raw") or b""
        user_id, token_bytes = _parse_exported_authorization(raw)

        # Step 2 — fresh transport + DH handshake on the target DC.
        new_conn = AuthConnection(
            dc=int(target_dc),
            profile=self.profile,
            proxy=self._proxy,
            framing=self.framing,
        )
        new_conn.connect()  # populates session + auth_key

        # Step 3 — redeem the transfer token on the new connection.
        imp_req = ImportAuthorization(user_id, token_bytes)
        imp_result = new_conn.send(imp_req.serialize())
        if "error_code" in imp_result:
            try:
                new_conn.close()
            except Exception:
                pass
            raise RuntimeError(
                f"auth.importAuthorization failed: "
                f"{imp_result.get('error_code')} "
                f"{imp_result.get('error_message', '')}"
            )
        log.info(
            "Migrated authorisation home_dc=%s → target_dc=%s",
            self.dc.id, target_dc,
        )
        return new_conn

    def close(self) -> None:
        if self.transport:
            self.transport.close()
            self.transport = None


def _parse_exported_authorization(raw: bytes) -> tuple:
    """Parse ``auth.exportedAuthorization#b434e2b8 id:long bytes:bytes``.

    Returns ``(user_id, token_bytes)``. Raises ``RuntimeError`` when
    the server replied with anything else (e.g. a constructor we don't
    yet model).
    """
    if not raw or len(raw) < 4:
        raise RuntimeError("Empty auth.exportAuthorization response")
    r = TLReader(raw)
    cid = r.uint32()
    if cid != schema.AUTH_EXPORTED_AUTHORIZATION:
        raise RuntimeError(
            f"Unexpected auth.exportAuthorization constructor 0x{cid:08X}"
        )
    user_id = r.int64()
    token = r.string()
    return user_id, token
