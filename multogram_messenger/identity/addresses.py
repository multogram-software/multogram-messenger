"""One spelling of a proxy address.

Proxy sellers hand addresses out in whatever shape they please; everything
that connects through a proxy wants a URL with a scheme.
"""

from __future__ import annotations

DEFAULT_PROXY_TYPE = "socks5"


def normalize_url(value: str, default_type: str = DEFAULT_PROXY_TYPE) -> str:
    """``<type>://[user:pass@]host:port`` from any accepted spelling:

    ============================== ========================================
    Given                          Read as
    ============================== ========================================
    ``socks5://user:pass@host:80`` unchanged
    ``user:pass@host:8080``        scheme ``default_type``
    ``host:8080``                  no credentials, scheme ``default_type``
    ``host:8080:user:pass``        host-port-user-password order
    ============================== ========================================

    SOCKS5 is assumed because it also resolves host names at the exit node.
    Raises :class:`ValueError` for anything else.
    """
    raw = (value or "").strip()
    if not raw or "://" in raw:
        return raw
    if "@" in raw:
        # The last at-sign: a password may contain one.
        credentials, _, endpoint = raw.rpartition("@")
        return f"{default_type}://{credentials}@{endpoint}"
    parts = raw.split(":")
    if len(parts) == 2:
        return f"{default_type}://{raw}"
    if len(parts) == 4:
        host, port, user, password = parts
        return f"{default_type}://{user}:{password}@{host}:{port}"
    # The value itself stays out of the message: it may hold a password.
    raise ValueError("unrecognised proxy address; expected "
                     "[scheme://][user:pass@]host:port or host:port:user:pass")
