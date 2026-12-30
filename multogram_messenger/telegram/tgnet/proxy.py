"""
tgnet.proxy
===========

Proxy configuration helper for the MTProto transport layer.

Wraps ``python_socks`` so the underlying TCP connection can tunnel
through HTTP/HTTPS/SOCKS4/SOCKS5 proxies. The same ``ProxyConfig``
instance is reused on reconnects, so traffic for a given session
never leaks through the local network once a proxy is set.

Every tunnel is opened by :func:`open_tunnel`, which repeats the refusals
a proxy recovers from by itself and reports the rest as
:class:`ProxyUnavailable` -- one failure type for every way a proxy can
say no, instead of the library's three.
"""

from __future__ import annotations

import logging
import socket
import time
from typing import Any, Dict, Optional

from python_socks import (
    ProxyConnectionError, ProxyError, ProxyTimeoutError, ProxyType,
)
from python_socks.sync import Proxy

log = logging.getLogger(__name__)


# Mapping of frontend type strings to python_socks types.
# HTTPS uses the same CONNECT method as HTTP, just over TLS to the proxy
# itself (which python_socks does not handle, so we accept it as an
# alias of HTTP for compatibility).
_PROXY_TYPE_MAP = {
    "http":     ProxyType.HTTP,
    "https":    ProxyType.HTTP,
    "socks4":   ProxyType.SOCKS4,
    "socks4a":  ProxyType.SOCKS4,
    "socks5":   ProxyType.SOCKS5,
    "socks5h":  ProxyType.SOCKS5,
}


# The proxy spelling is shared by the whole module and lives in the
# transport layer; it is re-exported here so the MTProto layer stays
# self-contained.
from multogram_messenger.identity.addresses import normalize_url


class ProxyConfig:
    """Validated proxy configuration.

    Holds the data needed both to build a ``python_socks`` proxy
    (for connecting) and to render a sanitized summary (for reporting
    without leaking credentials).
    """

    __slots__ = ("type", "host", "port", "username", "password", "rdns")

    def __init__(
        self,
        type: str,
        host: str,
        port: int,
        username: Optional[str] = None,
        password: Optional[str] = None,
        rdns: bool = True,
    ):
        self.type = type.lower()
        self.host = host
        self.port = int(port)
        self.username = username or None
        self.password = password or None
        self.rdns = bool(rdns)

    # ------------------------------------------------------------------
    # Construction
    # ------------------------------------------------------------------

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> Optional["ProxyConfig"]:
        """Build a ProxyConfig from a dict, or return None if data is empty.

        An empty payload — ``None``, ``""``, ``{}``, or a dict where the
        ``type``/``host``/``port`` fields are all empty — is treated as
        "no proxy" and produces ``None``. Raises ``ValueError`` only when
        the data is partially filled (i.e. the caller clearly intended to
        configure a proxy but the configuration is invalid).
        """
        if data is None:
            return None
        if isinstance(data, str):
            data = data.strip()
            if not data:
                return None
            return cls.from_url(data)
        if not isinstance(data, dict):
            raise ValueError("proxy must be an object, a URL string, or null")
        if not data:
            return None

        # A row of a proxies table names the scheme `protocol` and the user
        # `login`; both spellings describe the same proxy.
        ptype = str(data.get("type") or data.get("protocol") or "").strip().lower()
        host = str(data.get("host") or "").strip()
        port_raw = data.get("port")
        port_str = "" if port_raw is None else str(port_raw).strip()

        # All-empty proxy block: silently no-op so the frontend can submit
        # an empty proxy section when the user has the proxy toggle off.
        if not ptype and not host and not port_str:
            return None

        if not ptype:
            raise ValueError("proxy.type is required")
        if ptype not in _PROXY_TYPE_MAP:
            raise ValueError(
                f"Unsupported proxy type: '{ptype}'. "
                f"Expected one of: http, https, socks4, socks5"
            )
        if not host:
            raise ValueError("proxy.host is required")
        if not port_str:
            raise ValueError("proxy.port is required")
        try:
            port = int(port_str)
        except ValueError:
            raise ValueError(
                f"proxy.port must be an integer, got: {port_raw!r}")
        if not 0 < port < 65536:
            raise ValueError(f"proxy.port out of range: {port}")

        username = data.get("username") or data.get("user") or data.get("login")
        password = data.get("password") or data.get("pass")
        if username is not None:
            username = str(username)
        if password is not None:
            password = str(password)

        rdns_raw = data.get("rdns")
        rdns = True if rdns_raw is None else bool(rdns_raw)

        return cls(ptype, host, port, username, password, rdns)

    @classmethod
    def from_url(cls, url: str) -> "ProxyConfig":
        """Build a ProxyConfig from a proxy string.

        Accepts every spelling :func:`normalize_url` understands, not just a
        full ``socks5://user:pass@host:port`` URL -- the operator should not
        have to retype what a vendor handed them.
        """
        from urllib.parse import urlparse, unquote

        parsed = urlparse(normalize_url(url))
        if not parsed.scheme:
            raise ValueError(f"proxy URL is missing the scheme: {url!r}")
        ptype = parsed.scheme.lower()
        if ptype not in _PROXY_TYPE_MAP:
            raise ValueError(
                f"Unsupported proxy URL scheme: '{ptype}'. "
                f"Expected one of: http, https, socks4, socks5"
            )
        if not parsed.hostname:
            raise ValueError(f"proxy URL is missing the host: {url!r}")
        if parsed.port is None:
            raise ValueError(f"proxy URL is missing the port: {url!r}")

        username = unquote(parsed.username) if parsed.username else None
        password = unquote(parsed.password) if parsed.password else None

        return cls(
            type=ptype,
            host=parsed.hostname,
            port=parsed.port,
            username=username,
            password=password,
        )

    @classmethod
    def from_params(cls, params: Dict[str, Any]) -> Optional["ProxyConfig"]:
        """Pull proxy data from a flat params dict.

        Accepts (in priority order):
          1. ``params['proxy']`` as a dict or URL string.
          2. ``params['proxy_url']`` as a URL string.
          3. Flattened ``proxy_type`` / ``proxy_host`` / ``proxy_port``
             / ``proxy_username`` / ``proxy_password`` keys.

        An explicit falsy ``proxy_enabled`` toggle disables the proxy up
        front, so stale descriptor fields left over from a UI that always
        submits the proxy section (gated by an on/off checkbox) are ignored.
        An empty / blank value at any level is treated as "no proxy" and
        produces ``None``. Raises ``ValueError`` only on partially-filled
        but invalid data.
        """
        # Honor an explicit enable/disable toggle: a value that is present and
        # explicitly false wins over any leftover proxy_type/host descriptor
        # fields. An absent toggle preserves the descriptor-driven behaviour.
        enabled = params.get("proxy_enabled")
        if enabled is not None:
            is_off = (enabled.strip().lower() in ("", "false", "0", "no", "off")
                      if isinstance(enabled, str) else not bool(enabled))
            if is_off:
                return None

        nested = params.get("proxy")
        if nested:
            return cls.from_dict(nested)

        url = params.get("proxy_url")
        if url:
            if not isinstance(url, str):
                raise ValueError("proxy_url must be a string")
            url = url.strip()
            if url:
                return cls.from_url(url)
            return None

        ptype = params.get("proxy_type")
        ptype_str = str(ptype or "").strip()
        if not ptype_str:
            return None
        flat = {
            "type":     ptype_str,
            "host":     params.get("proxy_host"),
            "port":     params.get("proxy_port"),
            "username": params.get("proxy_username"),
            "password": params.get("proxy_password"),
            "rdns":     params.get("proxy_rdns"),
        }
        return cls.from_dict(flat)

    # ------------------------------------------------------------------
    # Build / compare / report
    # ------------------------------------------------------------------

    def build(self) -> Proxy:
        """Construct a python_socks proxy instance."""
        return Proxy.create(
            proxy_type=_PROXY_TYPE_MAP[self.type],
            host=self.host,
            port=self.port,
            username=self.username,
            password=self.password,
            rdns=self.rdns,
        )

    def to_url(self) -> str:
        """Rebuild the full proxy URL, credentials included.

        What the catalogue stores with an account.
        Never log the result -- use :meth:`summary` for that.
        """
        from urllib.parse import quote

        auth = ""
        if self.username:
            auth = quote(self.username, safe="")
            if self.password:
                auth += f":{quote(self.password, safe='')}"
            auth += "@"
        return f"{self.type}://{auth}{self.host}:{self.port}"

    def summary(self) -> Dict[str, Any]:
        """Return a JSON-safe summary that omits credentials."""
        return {
            "type": self.type,
            "host": self.host,
            "port": self.port,
            "auth": bool(self.username),
        }

    def to_dict(self) -> Dict[str, Any]:
        """The whole proxy, credentials included, as :meth:`from_dict` reads
        it: for the account's own ``.json``, which is to connect wherever it
        is carried. Never report or log it -- use :meth:`summary` for that.
        """
        data = self.summary()
        if self.username:
            data["username"] = self.username
            data["password"] = self.password or ""
        return data

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, ProxyConfig):
            return NotImplemented
        return (
            self.type == other.type
            and self.host == other.host
            and self.port == other.port
            and self.username == other.username
            and self.password == other.password
        )

    def __repr__(self) -> str:
        auth = f"{self.username}@" if self.username else ""
        return f"ProxyConfig({self.type}://{auth}{self.host}:{self.port})"


def as_proxy(value: Any) -> Optional[Proxy]:
    """Coerce anything proxy-shaped into a ``python_socks`` object.

    A proxy has two forms in this module and they must not be confused:
    :class:`ProxyConfig` describes the address (the report and the URL for the
    HTTP layers are built from it), while ``python_socks.sync.Proxy`` knows
    how to open a connection. The transport needs the second, callers find the
    first more convenient -- so the coercion lives here rather than in every
    caller.

    Accepts ``None``, a :class:`ProxyConfig`, a ready ``Proxy``, a string in
    any spelling (see :func:`normalize_url`) and a descriptor dict.
    """
    if value is None:
        return None
    if isinstance(value, Proxy):
        return value
    if isinstance(value, ProxyConfig):
        return value.build()
    if isinstance(value, str):
        value = value.strip()
        return ProxyConfig.from_url(value).build() if value else None
    if isinstance(value, dict):
        config = ProxyConfig.from_dict(value)
        return config.build() if config else None
    raise ValueError(f"unrecognised proxy of type {type(value).__name__}")


# ---------------------------------------------------------------------------
# Opening a tunnel
# ---------------------------------------------------------------------------

class ProxyUnavailable(ConnectionError):
    """The proxy did not open a tunnel to the destination.

    A ``ConnectionError``, so every layer that already survives a dropped
    connection -- the RPC reconnect ladder, the updates stream, the file
    workers -- survives this too. ``transient`` tells the two kinds of refusal
    apart: one that describes the moment (the proxy's exit failed, the route
    is down, the reply timed out) and passes on its own, and one that repeats
    until the proxy settings change (credentials, ruleset, wrong protocol).
    """

    def __init__(self, reason: str, transient: bool):
        super().__init__(reason)
        self.reason = reason
        self.transient = transient


# Refusals that report the moment rather than the configuration, by the
# protocol's own reply code. ``python_socks`` hands the code over as
# ``error_code``; the three ranges do not overlap.
#
# SOCKS5 (RFC 1928 §6): general failure, network / host unreachable,
# refused by the destination, TTL expired. Not "not allowed by ruleset",
# "command / address type not supported" -- those are the proxy's settings.
_SOCKS5_TRANSIENT_REPLIES = frozenset({0x01, 0x03, 0x04, 0x05, 0x06})
# SOCKS4: "rejected or failed"; the identd replies are configuration.
_SOCKS4_TRANSIENT_REPLIES = frozenset({0x5B})
# HTTP CONNECT: the proxy's upstream failed or is overloaded. 403 / 407 are
# the proxy refusing these credentials or this destination.
_HTTP_TRANSIENT_STATUSES = frozenset({502, 503, 504})

# Pauses before reopening a tunnel the proxy refused for a passing reason.
# Rotating proxies route each connect through another exit, so a failed one
# rarely fails twice; a proxy that is down stays down and costs a few
# seconds, not a stalled start. A reply that timed out is not repeated: it
# has already spent the whole connect timeout.
TUNNEL_RETRY_PAUSES_SEC = (0.5, 1.0, 2.0)


def describe_proxy_failure(exc: BaseException) -> Optional[ProxyUnavailable]:
    """The :class:`ProxyUnavailable` a ``python_socks`` failure amounts to,
    or None when ``exc`` is not a proxy failure."""
    if isinstance(exc, ProxyUnavailable):
        return exc
    if isinstance(exc, ProxyTimeoutError):
        return ProxyUnavailable(str(exc) or "Proxy connection timed out", True)
    if isinstance(exc, ProxyConnectionError):
        # The proxy server itself did not answer (refused, reset, no route).
        return ProxyUnavailable(str(exc) or "Could not connect to the proxy", True)
    if isinstance(exc, ProxyError):
        code = getattr(exc, "error_code", None)
        if isinstance(code, int):
            transient = (code in _SOCKS5_TRANSIENT_REPLIES
                         or code in _SOCKS4_TRANSIENT_REPLIES
                         or code in _HTTP_TRANSIENT_STATUSES)
        else:
            # Without a reply code, only a proxy that hung up mid-handshake
            # is a passing failure; the rest are authentication or protocol
            # mismatches (a SOCKS5 proxy configured as HTTP, and so on).
            transient = "closed unexpectedly" in str(exc).lower()
        return ProxyUnavailable(str(exc) or "Proxy refused the connection", transient)
    return None


def open_tunnel(proxy: Proxy, dest_host: str, dest_port: int,
                timeout: float) -> socket.socket:
    """A socket connected to ``dest_host:dest_port`` through ``proxy``.

    Refusals that pass on their own are retried after the pauses of
    :data:`TUNNEL_RETRY_PAUSES_SEC`; whatever the proxy still refuses is
    raised as :class:`ProxyUnavailable`. Failures that are not the proxy's
    propagate untouched.
    """
    pauses = TUNNEL_RETRY_PAUSES_SEC
    for attempt in range(len(pauses) + 1):
        try:
            return proxy.connect(
                dest_host=dest_host, dest_port=dest_port, timeout=timeout)
        except Exception as exc:
            failure = describe_proxy_failure(exc)
            if failure is None:
                raise
            if (not failure.transient
                    or isinstance(exc, ProxyTimeoutError)
                    or attempt == len(pauses)):
                raise failure from exc
            log.info("Proxy refused the tunnel to %s:%s (%s); retrying in %.1fs",
                     dest_host, dest_port, failure.reason, pauses[attempt])
            time.sleep(pauses[attempt])
