"""TelegramSession — wraps an ``AuthConnection`` with metadata.

A session pairs a live MTProto connection with its source ``.session``
file, the optional proxy descriptor, a per-session message cache, and a
lock for session-scoped one-time work. There is one per authorization,
shared by every browser tab that uses it.
"""

from __future__ import annotations

import threading
import time
from typing import Optional


class TelegramSession:
    """Wraps an ``AuthConnection`` with metadata."""

    __slots__ = (
        'session_id', 'conn', 'resolver', 'session_file',
        'created_at', 'last_activity', 'active',
        'lock', 'proxy_config', 'message_cache', 'peer_descriptors',
        'available_reactions', 'app_config', 'auth_key_id',
    )

    def __init__(self, session_id: str, conn, resolver,
                 session_file: str, proxy_config=None, auth_key_id: Optional[str] = None):
        self.session_id = session_id
        self.conn = conn
        self.resolver = resolver
        self.session_file = session_file
        # The authorization the session speaks with (hex of the auth key
        # id) -- what Telegram identifies the client by, so what the pool
        # keys sessions on: a copy of the file is the same client.
        self.auth_key_id = auth_key_id
        self.created_at = time.time()
        self.last_activity = time.time()
        self.active = True
        # Guards one-time, session-scoped work (the lazy reactions-catalog
        # and app-config fetches, a DC migration) so concurrent users of the
        # session do it once. MTProto I/O itself is serialised by the
        # connection, request by request (tgnet.auth), not by this lock.
        # Reentrant: such work may run inside an action that already took it.
        self.lock = threading.RLock()
        # Proxy used for the underlying TCP connection (None = direct).
        # Kept on the session so it can be reported and compared on
        # reuse.
        self.proxy_config = proxy_config
        # Bounded cache of recently-seen messages keyed by (peer_id,
        # msg_id). The broadcast layer populates this from every
        # update*Message event and consults it before paying for a
        # ``channels.getMessages`` round-trip when enriching replies.
        from multogram_messenger.telegram.actions.message_cache import (
            MessageCache,
        )
        self.message_cache = MessageCache()
        # Descriptor cache keyed by entity id. Stores the
        # ``{id, type, name, username, access_hash}`` shape produced
        # by ``actions._peer_lookup.build_peer_lookup`` so the
        # broadcast layer can attach ``peer`` / ``from`` on push
        # envelopes that ship without embedded users/chats vectors
        # (``updateShortMessage`` / ``updateShortChatMessage``). The
        # plain ``resolver._cache`` is intentionally not used for
        # this — it stores ``ResolvedPeer`` (type / id / access_hash
        # only) and would force the broadcast to fall back to RPC
        # for every display name.
        self.peer_descriptors: dict = {}
        # Global reaction catalog (the ``messages.getAvailableReactions``
        # response). Populated on web-session start and refreshed
        # lazily; ``get_entity_info`` reads from here for the user-
        # scope ``available_reactions`` field because the wire side
        # has no per-peer setting for 1-on-1 private chats. ``None``
        # means "never fetched"; an empty list means "fetched but
        # nothing is available" (e.g. the account is throttled).
        self.available_reactions: Optional[dict] = None
        # Cached ``help.getAppConfig`` snapshot — Telegram's
        # client-side feature gates and numeric defaults. Used to
        # resolve the ``reactions_uniq_max`` fallback when a peer
        # hasn't configured a custom ``reactions_limit``. Primed on
        # session start; lazily fetched the first time anything needs it. ``None`` means "never
        # fetched".
        self.app_config: Optional[dict] = None

    def touch(self) -> None:
        """Update last activity timestamp."""
        self.last_activity = time.time()

    def close(self) -> None:
        """Close the underlying MTProto connection."""
        if self.active and self.conn:
            try:
                self.conn.close()
            except Exception:
                pass
            self.active = False
        # Drop cached messages so the entries don't outlive the session
        # their access_hashes belong to.
        try:
            self.message_cache.clear()
        except Exception:
            pass
