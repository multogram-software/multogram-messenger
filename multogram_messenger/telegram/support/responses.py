"""Response envelope builders, error normalization, result sanitization.

The mixin :class:`SupportResponsesMixin` exposes the helpers as the
identical method names the rest of the module already uses
(``self._success_response`` / ``self._error_response`` /
``self._build_error_info`` / ``self._sanitize_result`` /
``self._extract_value_by_path`` / ``self._get_output_path``).
"""

from __future__ import annotations

import re
import time
from typing import Any, Dict, Optional


# Codes that say only "something failed" — they carry no cause, so a
# result wearing one is re-inspected for the RPC code hiding in its
# message text before the failure leaves the module.
GENERIC_ERROR_CODES = frozenset({
    '', 'UNKNOWN', 'ACTION_FAILED', 'EXECUTE_ERROR', 'HANDLER_ERROR',
    'TELEGRAM_ACTION_ERROR', 'START_SESSION_ERROR',
})

# Shape of a stable error code. ``parse_error_code`` echoes its input back
# when it finds nothing code-like, so the result is validated rather than
# trusted — otherwise a whole sentence could end up in the ``code`` field.
ERROR_CODE_PATTERN = re.compile(r'^[A-Z][A-Z0-9_]{2,}$')

# Fields an action result may carry that are worth forwarding alongside
# the code and the message. The frontend renders none of them directly:
# they feed its error presenter, which decides the wording. The last four
# qualify a refused comment: how long slow mode still holds, when a
# restriction ends, whether joining needs approval, and the discussion
# group to join.
ERROR_DETAIL_FIELDS = (
    'description', 'suggested_action', 'rpc_error', 'rpc_message',
    'retry_after', 'until_date', 'join_request', 'discussion',
    # SESSION_IN_USE: the process holding the authorization.
    'holder',
    # PROXY_ERROR: whether the refusal passes on its own, and which proxy
    # (type / host / port only -- never the credentials).
    'transient', 'proxy',
    # A probe that stopped part-way (client_probe): the step it stopped at,
    # which tells a connection that never opened from a build Telegram
    # refused.
    'step',
)


def describe_proxy_unavailable(exc, proxy_config=None) -> Dict[str, Any]:
    """The ``PROXY_ERROR`` failure for a proxy that refused the tunnel
    (:class:`tgnet.proxy.ProxyUnavailable`)."""
    from multogram_messenger.telegram.actions.action_errors import (
        describe_action_error,
    )

    meta = describe_action_error('PROXY_ERROR')
    result = {
        'ok': False,
        'error_code': 'PROXY_ERROR',
        # The catalogue sentence, then the proxy's own words for the refusal.
        'error': f"{meta['message']} {exc.reason}.",
        'description': meta['description'],
        'transient': bool(exc.transient),
    }
    if proxy_config is not None:
        result['proxy'] = proxy_config.summary()
    return result


class SupportResponsesMixin:
    """JSON-envelope helpers shared by every WebSocket handler."""

    def _success_response(self, request_id: str,
                          data: Dict[str, Any]) -> Dict[str, Any]:
        return {
            'request_id': request_id,
            'success': True,
            'data': data,
            'timestamp': int(time.time() * 1000),
        }

    def _error_response(self, request_id: str, error_code: str,
                        error_message: str,
                        description: str = None,
                        details: Optional[Dict[str, Any]] = None
                        ) -> Dict[str, Any]:
        """Build the failure envelope sent to a WebSocket client.

        ``details`` carries the optional extras an action may have
        resolved (``suggested_action``, ``rpc_error``, ``retry_after``);
        empty values are dropped so the envelope stays minimal.
        """
        error_obj = {'code': error_code, 'message': error_message}
        if description:
            error_obj['description'] = description
        for key, value in (details or {}).items():
            if value in (None, '', {}, []):
                continue
            error_obj.setdefault(key, value)
        return {
            'request_id': request_id,
            'success': False,
            'error': error_obj,
            'timestamp': int(time.time() * 1000),
        }

    @staticmethod
    def _resolve_error_code(error_code: str, error_message: str) -> str:
        """Return the most specific stable code available for a failure.

        A handler that could not classify a failure returns a generic
        code and lets the raw Telegram text through
        (``messages.getDialogs: 406 AUTH_KEY_DUPLICATED``). Recovering the
        RPC code from that text is what lets the page's error
        presenter react to the actual
        cause instead of matching on a message string.
        """
        from multogram_messenger.telegram.actions.error_registry import (
            parse_error_code,
        )

        if error_code and error_code not in GENERIC_ERROR_CODES:
            return error_code

        parsed = parse_error_code(error_message or '')
        # ``parse_error_code`` answers ``UNKNOWN`` for empty input and
        # echoes back anything it could not parse, so the candidate has to
        # be both code-shaped and more specific than what we already have.
        if (parsed
                and parsed not in GENERIC_ERROR_CODES
                and ERROR_CODE_PATTERN.match(parsed)):
            return parsed
        return error_code or 'ACTION_FAILED'

    def _error_response_from_result(self, request_id: str,
                                    result: Dict[str, Any],
                                    default_code: str = 'ACTION_FAILED'
                                    ) -> Dict[str, Any]:
        """Build a failure envelope from a failed action result.

        Normalises the code, fills in the catalogue description when the
        action did not supply one, and forwards the guidance fields the
        action error catalogue may have attached.
        """
        from multogram_messenger.telegram.actions.error_registry import (
            get_error_description,
        )

        result = result if isinstance(result, dict) else {}
        message = str(result.get('error') or 'Action failed')
        code = self._resolve_error_code(
            result.get('error_code') or default_code, message)

        description = result.get('description') or get_error_description(code)
        details = {field: result.get(field) for field in ERROR_DETAIL_FIELDS}

        return self._error_response(
            request_id, code, message,
            description=description,
            details=details,
        )

    @staticmethod
    def _build_error_info(exc: Exception) -> Dict[str, Any]:
        """Build a structured error dict from an exception."""
        from multogram_messenger.telegram.actions.error_registry import (
            parse_error_code, get_error_description,
        )
        from multogram_messenger.telegram.tgnet.proxy import ProxyUnavailable

        if isinstance(exc, ProxyUnavailable):
            return describe_proxy_unavailable(exc)

        raw_message = str(exc)
        error_code = parse_error_code(raw_message)
        description = get_error_description(error_code)

        result = {
            'ok': False,
            'error_code': error_code,
            'error': raw_message,
        }
        if description:
            result['description'] = description

        return result

    @staticmethod
    def _sanitize_result(result: Dict[str, Any]) -> Dict[str, Any]:
        """Convert non-JSON-serializable values (bytes) in action results."""
        if not isinstance(result, dict):
            return result

        sanitized: Dict[str, Any] = {}
        for key, value in result.items():
            if isinstance(value, bytes):
                sanitized[key] = value.hex()
            elif isinstance(value, dict):
                sanitized[key] = SupportResponsesMixin._sanitize_result(value)
            elif isinstance(value, list):
                sanitized[key] = [
                    SupportResponsesMixin._sanitize_result(v) if isinstance(v, dict)
                    else v.hex() if isinstance(v, bytes)
                    else v
                    for v in value
                ]
            else:
                sanitized[key] = value
        return sanitized
