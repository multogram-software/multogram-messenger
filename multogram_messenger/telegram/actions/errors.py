"""
Error codes and RPC error handling for actions.

Maps Telegram RPC errors to structured error info. Used by all action
modules for consistent error processing.

Usage::

    from actions.errors import ActionError, check_rpc_result

    result = conn.send(req.serialize())
    check_rpc_result(result, "messages.sendMessage")
"""

from __future__ import annotations

import re
from typing import Any, Dict


class ActionError(Exception):
    """Raised when a Telegram RPC call fails."""

    def __init__(self, code: int, message: str, method: str = ""):
        self.code = code
        self.message = message
        self.method = method
        super().__init__(f"{method}: {code} {message}" if method
                         else f"{code} {message}")

    @property
    def flood_wait(self) -> int:
        """Seconds to wait if this is a FLOOD_WAIT error, else 0."""
        m = re.search(r"FLOOD_WAIT_(\d+)", self.message)
        return int(m.group(1)) if m else 0


# ===================================================================
# Common RPC error patterns
# ===================================================================


def check_rpc_result(result: Dict[str, Any], method: str = "") -> bytes:
    """Check an RPC result dict and raise ``ActionError`` on failure.

    Args:
        result: Dict from ``AuthConnection.send()`` — either
                ``{"raw": bytes}`` or ``{"error_code": ..., "error_message": ...}``.
        method: TL method name for error context.

    Returns:
        Raw response bytes on success.

    Raises:
        ActionError: On RPC error.
    """
    if "error_code" in result:
        raise ActionError(
            code=result["error_code"],
            message=result["error_message"],
            method=method,
        )
    return result.get("raw", b"")
