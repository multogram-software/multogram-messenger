"""
tgnet.fair_lock
===============

A reentrant lock granted in arrival order.

One MTProto connection carries one request at a time, so everything that
shares a session -- a long member list, a chat being opened, the updates
enrichment -- takes turns on it. ``threading.RLock`` hands
a released lock to whichever waiter the scheduler wakes first, and the thread
that released it usually wins when it asks again at once: paging through
a member list would hold the connection request after request while the
other requests time out behind it. Here every acquirer queues and
is served in order, so two consumers of one connection alternate request by
request.
"""

from __future__ import annotations

import collections
import threading


class FairRLock:
    """Reentrant, first-come-first-served mutual exclusion.

    The owning thread re-enters freely; any other thread waits for every
    acquirer that arrived before it. A thread releasing and immediately
    re-acquiring goes to the back of the queue like anyone else.
    """

    __slots__ = ("_cond", "_owner", "_depth", "_queue")

    def __init__(self) -> None:
        self._cond = threading.Condition(threading.Lock())
        self._owner = None
        self._depth = 0
        self._queue: collections.deque = collections.deque()

    def acquire(self) -> bool:
        me = threading.get_ident()
        with self._cond:
            if self._owner == me:
                self._depth += 1
                return True
            ticket = object()
            self._queue.append(ticket)
            try:
                while self._owner is not None or self._queue[0] is not ticket:
                    self._cond.wait()
            except BaseException:
                # Interrupted while queued: leave the queue so the waiters
                # behind this ticket are not stuck behind it forever.
                self._queue.remove(ticket)
                self._cond.notify_all()
                raise
            self._queue.popleft()
            self._owner = me
            self._depth = 1
            return True

    def release(self) -> None:
        with self._cond:
            if self._owner != threading.get_ident():
                raise RuntimeError("cannot release a FairRLock held by another thread")
            self._depth -= 1
            if self._depth == 0:
                self._owner = None
                self._cond.notify_all()

    def __enter__(self) -> "FairRLock":
        self.acquire()
        return self

    def __exit__(self, *exc) -> None:
        self.release()
