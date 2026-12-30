"""Opens and closes the sessions of catalogue entries for a browser tab.

A session lives as long as a tab uses it and is released when the tab's
socket goes away.

Device-profile parameters are taken exclusively from the catalogue
row's ``api_data`` column (see ``api_data.py``).
Optional caller-supplied overrides only cover the proxy descriptor so
the same record can be reused with different egress without persisting
the change.

After a session starts the lifecycle also performs a one-shot dynamic
profile fetch (``users.getFullUser`` against ``inputUserSelf``) and
writes the resulting display fields back into the catalogue row so the
picker can render the account name, phone, and avatar without waiting
on a follow-up RPC.
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

from multogram_messenger.telegram.catalogue.api_data import (
    ApiData, parse_api_data, parse_self_info,
)


# How long the optional profile refresh on session start is allowed to
# take before the start responds without it.
#
# The refresh is the first MTProto round-trip a fresh session makes, so
# it is also the first thing to meet an unreachable datacentre — and an
# unreachable one does not raise, it stalls while the transport retries.
# Left unbounded it holds back the ``web_start_session`` response until
# the client gives up on the request, turning a session that started
# perfectly well into a failed login. The budget is generous next to a
# healthy round-trip (well under a second) and small next to the
# client's own request timeout, so the account still opens and the
# display fields simply arrive on the next explicit refresh.
PROFILE_REFRESH_TIMEOUT: float = 10.0


class WebClientLifecycleMixin:
    """Web-client-specific session start / stop / cleanup."""

    async def web_start_session(
        self,
        client_id: Optional[str],
        db_record: Dict[str, Any],
        proxy_override: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Spin up an MTProto session for the given DB record on behalf
        of ``client_id``.

        The session is bound to the calling client, so it is released
        when the client's socket closes. Returns the result dict produced by
        ``_handle_start_session`` augmented with the web-session id.

        Raises :class:`ValueError` when ``api_data`` cannot be parsed or
        is missing required fields — the caller maps that to a
        ``INVALID_API_DATA`` error.
        """
        params = self._build_start_params(db_record, proxy_override)

        # Run on a worker thread — the start path performs blocking
        # MTProto traffic. The start records ``client_id`` as one of the
        # session's holders.
        return await asyncio.to_thread(
            self._handle_start_session, params, client_id,
        )

    async def web_stop_session(
        self,
        client_id: Optional[str],
        session_id: str,
    ) -> Dict[str, Any]:
        """Tear down a session previously started for the web client."""
        # Releases this client's hold; another tab still using the
        # session keeps it (see ``_handle_destroy_session``).
        result = await asyncio.to_thread(
            self._handle_destroy_session,
            {'session_id': session_id},
            client_id,
        )

        if result.get('ok'):
            # Drop the client/session binding so the same session id is
            # not re-claimed on the next disconnect.
            self._untrack_client_session(
                client_id, result.get('session_id') or session_id,
            )
        return result

    async def web_fetch_account_profile(
        self, session_id: str,
    ) -> Dict[str, Any]:
        """Issue ``users.getFullUser(inputUserSelf)`` against the live
        session and return the parsed display fields.

        The MTProto call runs through ``_dispatch_sync`` so it
        respects the session lock, the configured thread pool, and
        any in-flight cancellation hooks. Returns the same shape
        :func:`api_data.parse_self_info` produces: the catalogue fields
        ``{user_id, first_name, last_name, username, phone, is_premium}``
        plus the live details shown and never stored (``profile_photo``,
        ``about``, ``birthday``, ``personal_channel``, ``is_verified``,
        ``dc_id``, ``device``).

        Errors propagate as :class:`Exception` — the caller is expected
        to swallow them when this runs as the optional auto-refresh
        on start.
        """
        result = await self._dispatch_sync(
            'get_account_info',
            {'session_id': session_id},
        )
        if not (result.get('ok') or result.get('success')):
            raise RuntimeError(
                result.get('error') or 'get_account_info failed'
            )
        return parse_self_info(result)

    # ------------------------------------------------------------------
    # Parameter builders
    # ------------------------------------------------------------------

    def _build_start_params(
        self,
        db_record: Dict[str, Any],
        proxy_override: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        """Translate a SQLite record into the params accepted by
        :meth:`_handle_start_session`.

        Device-profile fields come exclusively from ``api_data`` (the
        catalogue's single source of truth for what the MTProto
        handshake should advertise). The proxy override (if any) wins
        over the stored ``proxy_url`` so the frontend can reuse the
        same record with a different proxy without persisting it.
        """
        api_data: ApiData = parse_api_data(db_record.get('api_data') or '{}')
        api_data.resolve()
        params: Dict[str, Any] = api_data.to_start_params()

        params['session_file'] = db_record['session_file']

        if proxy_override:
            # Frontend supplied a proxy descriptor inline — pass it
            # straight through so ``ProxyConfig.from_params`` handles
            # the unified format.
            for k, v in proxy_override.items():
                if v is None:
                    continue
                params[k] = v
        elif db_record.get('proxy_url'):
            params['proxy_url'] = db_record['proxy_url']

        return params
