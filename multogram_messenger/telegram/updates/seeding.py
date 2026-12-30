"""Warms the peer cache of a session when live updates start."""

from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional


class UpdatesSeedingMixin:
    """The dialog scan behind reply previews."""

    # Number of dialog pages walked by ``_seed_resolver_for_updates``.
    # Each page is one ``messages.getDialogs`` round-trip with
    # ``limit=100`` so the seed covers the user's ~300 most recent
    # dialogs end-to-end — enough to include even moderately quiet
    # megagroups. The resolver's own ``_resolve_id`` continues to
    # paginate up to ``MAX_DIALOG_PAGES`` (30) on individual misses,
    # so accounts with very long dialog lists are still recoverable
    # at per-event cost.
    _SEED_DIALOG_PAGES: int = 3
    _SEED_DIALOG_LIMIT: int = 100

    # ------------------------------------------------------------------
    # Updates subscription
    # ------------------------------------------------------------------

    async def _seed_resolver_for_updates(self, sess) -> None:
        """Background dialog scan that pre-populates the session's
        resolver cache so live-update reply enrichment can resolve
        channel ``access_hash`` values without waiting on a per-event
        round-trip.

        Walks up to ``_SEED_DIALOG_PAGES`` pages of
        ``messages.getDialogs`` so the cache covers the user's ~300
        most recent dialogs — the channels most likely to send pushes
        in the near term. The previous "skip when 50 channels are
        already cached" heuristic was removed because it could happily
        skip seeding *the specific* channel a push needs (50 unrelated
        channels in the cache do nothing for a 51st channel that
        arrives in MIN form on the wire). Idempotent on already-cached
        peers: ``PeerResolver.remember`` only writes new entries.

        Failures are swallowed (best-effort — the enrichment falls
        back to the per-frame chats lookup, the resolver's per-id
        dialog scan, and finally the ``available: false`` stub).
        """
        if sess is None or sess.resolver is None:
            return

        from multogram_messenger.telegram.actions.get_dialogs import (
            get_dialogs,
        )

        def _scan() -> int:
            """Walk up to ``_SEED_DIALOG_PAGES`` pages and return the
            number of channels with ``access_hash`` cached on success.
            """
            offset_date = 0
            offset_id = 0
            offset_peer: Optional[Dict[str, Any]] = None
            for page in range(self._SEED_DIALOG_PAGES):
                try:
                    with sess.lock:
                        result = get_dialogs(
                            sess.conn,
                            limit=self._SEED_DIALOG_LIMIT,
                            resolver=sess.resolver,
                            backfill_missing=False,
                            offset_date=offset_date,
                            offset_id=offset_id,
                            offset_peer=offset_peer,
                        )
                except Exception as exc:
                    self.logger.warning(
                        "[telegram] resolver seed scan failed on page "
                        f"{page + 1} for session {sess.session_id}: "
                        f"{exc}"
                    )
                    return 0
                if not result.get("has_more"):
                    break
                next_offset = result.get("next_offset") or {}
                offset_date = int(next_offset.get("offset_date") or 0)
                offset_id = int(next_offset.get("offset_id") or 0)
                offset_peer = next_offset.get("offset_peer")
                if not offset_id and not offset_date:
                    break
            return sum(
                1 for v in sess.resolver._cache.values()
                if v.peer_type == 'channel' and v.access_hash
            )

        try:
            channels_cached = await asyncio.to_thread(_scan)
            self.logger.info(
                f"[telegram] resolver seeded for session "
                f"{sess.session_id}: "
                f"{len(sess.resolver._cache)} peers cached "
                f"({channels_cached} channels with access_hash)"
            )
        except Exception as exc:
            self.logger.warning(
                f"[telegram] resolver seed dispatch failed for "
                f"session {sess.session_id}: {exc}"
            )
