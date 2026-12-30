"""
Check whether a public username (``@handle``) is available.

Two scopes — same boolean contract, different wire calls:

* :func:`check_user_username` wraps ``account.checkUsername``
  (`#2714d86c`). Used by the official client to validate a handle
  the user wants to set on **their own account** before issuing the
  ``account.updateUsername`` call.

* :func:`check_channel_username` wraps ``channels.checkUsername``
  (`#10e6bd2c`). Validates a handle for a specific channel /
  supergroup (when ``target`` is supplied) or for a not-yet-created
  channel (``target`` omitted — the call goes out with
  ``inputChannelEmpty``, matching the wizard step that runs before
  the channel has been spawned).

Both methods return the same shape::

    {
        "success":   True,
        "username":  "<probed_handle>",
        "scope":     "user" | "channel",
        "available": bool,           # True when the server said boolTrue
        "target":    {...} | None,   # only for channel scope
    }

Telegram-side validation errors (``USERNAME_INVALID``,
``USERNAME_OCCUPIED``, ``USERNAME_PURCHASE_AVAILABLE``,
``USERNAME_NOT_MODIFIED``, ``CHANNELS_ADMIN_PUBLIC_TOO_MUCH``, ...)
are surfaced as :class:`ActionError`; the caller's WebSocket
handler maps them to a structured error envelope.
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.account import (
    CheckUsername as AccountCheckUsername,
)

from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


def _normalise_username(value: str) -> str:
    """Strip leading ``@`` and surrounding whitespace.

    The server rejects values that include the leading sigil
    (``USERNAME_INVALID``), so doing it here keeps the wire frame
    aligned with what the official client sends.
    """
    if value is None:
        return ""
    text = str(value).strip()
    return text.lstrip("@")


def _is_bool_true(raw: bytes) -> bool:
    """Decode the boxed Bool response. Anything that isn't
    ``boolTrue`` is treated as ``False`` (matches the official
    client's "available" test).
    """
    if not raw or len(raw) < 4:
        return False
    cid = int.from_bytes(raw[:4], "little", signed=False)
    return cid == 0x997275B5  # boolTrue


def check_user_username(conn: AuthConnection, username: str) -> Dict[str, Any]:
    """Probe ``username`` against ``account.checkUsername``.

    Used to validate a handle the *calling account* wants to claim.
    The wire call doesn't take a peer — the username space is
    global for users.

    Args:
        conn: Authenticated MTProto connection.
        username: Candidate handle. The leading ``@`` is stripped if
            present.

    Returns:
        See module docstring.
    """
    handle = _normalise_username(username)
    if not handle:
        return {
            "success":    False,
            "username":   "",
            "scope":      "user",
            "available":  False,
            "error":      "username is required",
            "error_code": "MISSING_USERNAME",
        }

    log.info("Checking user username availability: %r", handle)
    req = AccountCheckUsername(handle)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "account.checkUsername")

    return {
        "success":   True,
        "username":  handle,
        "scope":     "user",
        "available": _is_bool_true(raw),
        "target":    None,
    }
