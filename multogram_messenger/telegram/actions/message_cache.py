"""
actions.message_cache
=====================

Bounded per-session cache of recently-seen Telegram messages.

Reply enrichment for live updates relies on ``channels.getMessages`` /
``messages.getMessages`` to fetch the parent of a reply. That round-trip
can fail for several legitimate reasons:

* the channel arrives in MIN form on the push frame (no ``access_hash``)
  and the resolver cache has not been seeded for this peer yet;
* the action connection is busy with another RPC and the bounded
  enrichment timeout fires before the lock is released;
* the parent was elided by the server or the per-id retry cap was hit.

The cache here removes the round-trip entirely for the most common
case — parents that have already passed through this listener as a
prior push or diff event. Every message dispatched by
:meth:`TelegramModule._broadcast_update` is captured (peer-id, msg-id,
text, peer / from descriptors, media, entities, ...). When a later
update carries a ``reply_to_msg_id`` that points at a cached parent,
the broadcast layer builds the reply preview directly from the cache
and skips the RPC.

Design notes
------------

* **Per-session.** A cache is bound to its ``TelegramSession`` so the
  entries die with the session — no cross-account leakage.
* **Bounded.** Insertion-ordered with a hard cap; oldest entries
  evicted when the cap is reached. Memory is therefore O(cap) and
  bounded regardless of dialog volume.
* **Thread-safe.** Both writes (broadcast worker) and reads (media
  executor) hit the cache; a single ``threading.Lock`` protects the
  underlying ``OrderedDict``.
* **Lossless on miss.** A cache miss simply falls through to the
  existing RPC fetch path, so the cache is purely additive — never
  changes the contract for any existing caller.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any, Dict, Optional, Tuple


class MessageCache:
    """Insertion-ordered bounded cache of message dicts.

    Keyed by ``(peer_id, msg_id)``. Values are the same message dicts
    the broadcast layer dispatches, so a cache hit can be used directly
    by :func:`actions.parse_data._build_reply_preview`.
    """

    # Hard cap on cached entries. Sized to comfortably hold an active
    # multi-channel session's recent traffic without unbounded growth:
    # 2000 messages at ~2 KB each ≈ 4 MB per session.
    DEFAULT_CAPACITY: int = 2000

    def __init__(self, capacity: int = DEFAULT_CAPACITY):
        self._capacity = max(1, int(capacity))
        self._entries: "OrderedDict[Tuple[int, int], Dict[str, Any]]" = OrderedDict()
        self._lock = threading.Lock()

    def store(self, message: Dict[str, Any]) -> None:
        """Add a parsed message to the cache.

        ``message`` must carry ``peer_id`` and ``id``; messages without
        both are silently dropped (nothing to key on). When the cache
        is full the oldest entry is evicted to make room.
        """
        if not isinstance(message, dict):
            return
        peer_id = message.get("peer_id")
        msg_id = message.get("id")
        if not isinstance(peer_id, int) or not isinstance(msg_id, int):
            return
        if peer_id == 0 or msg_id <= 0:
            return

        key = (peer_id, msg_id)
        with self._lock:
            if key in self._entries:
                # Refresh recency without duplicating the entry; the
                # newer copy may carry late-arriving fields (entities,
                # reply previews, ...).
                self._entries.move_to_end(key)
                self._entries[key] = message
                return
            self._entries[key] = message
            while len(self._entries) > self._capacity:
                self._entries.popitem(last=False)

    def get(self, peer_id: int, msg_id: int) -> Optional[Dict[str, Any]]:
        """Look up a parent by ``(peer_id, msg_id)``.

        Returns ``None`` when the key is not cached. A hit refreshes
        the entry's recency so frequently-referenced parents survive
        eviction.
        """
        if not isinstance(peer_id, int) or not isinstance(msg_id, int):
            return None
        key = (peer_id, msg_id)
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None:
                self._entries.move_to_end(key)
            return entry

    def clear(self) -> None:
        """Drop every cached entry. Called on session destroy."""
        with self._lock:
            self._entries.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)
