"""
tgnet.updates_listener
======================

Long-lived MTProto receiver that subscribes a Telegram session to
spontaneous server-side ``Updates`` push frames.

Design
------

The Telegram MTProto protocol delivers state changes (new messages,
edits, deletes, typing, last-seen, read history, ...) to authorised
clients without polling. Once a client has called any RPC on a TCP
connection — ``updates.getState`` is the canonical "ping me when
things change" trigger — the server starts pushing ``Updates`` frames
on that connection whenever events occur.

The action handlers in :mod:`actions` are synchronous request/response
callers that hold the per-session lock for the duration of one RPC.
Reading from the same socket in parallel would race the request side
of the lock and corrupt the MTProto framing. Instead, the listener
opens a **separate** authorised MTProto connection that reuses the
session's ``auth_key`` (no DH handshake, no re-login) via
:meth:`AuthConnection.from_auth_key`. The listener owns this
connection exclusively; it never serialises an RPC onto it.

Lifecycle
---------

* :meth:`start` spawns a daemon thread that:

  1. opens an authorised connection on the same DC as the parent
     session (or the proxy it was started with);
  2. issues ``initConnection(updates.getState)`` so the server
     considers the session "online" and begins pushing updates;
  3. enters a blocking ``recv`` loop that decrypts frames, feeds
     them to :func:`actions.updates_parser.parse_frame`, and emits
     a parsed event back to the asyncio loop via the supplied
     thread-safe ``dispatch`` callback;
  4. on transport error reconnects with a bounded back-off.

* :meth:`stop` flips the run flag, force-closes the transport, and
  joins the worker thread.

* The listener is **idempotent** — calling :meth:`start` on an
  already-started instance is a no-op and :meth:`stop` is safe to
  call from any thread / state.

Resource cost
-------------

One TCP socket and one daemon thread per *subscribed* session. The
listener is reference-counted by the module, so a session that has
no active subscribers does not pay this cost.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import deque
from typing import Any, Callable, Dict, Optional, Tuple

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.session_reader import read_session
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.account import (
    UpdateStatus,
)
from multogram_messenger.telegram.tgnet.tl.functions.updates import (
    GetDifference, GetState,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TLReader

# Connection errors borrowed from auth.py — kept in sync intentionally.
_CONNECTION_ERRORS = (
    ConnectionError, ConnectionResetError, ConnectionAbortedError,
    BrokenPipeError, OSError, TimeoutError,
)

log = logging.getLogger(__name__)


# Type alias for the dispatch callback the module supplies.
# Signature: dispatch(event_dict, raw_frame_bytes) -> None.
DispatchFn = Callable[[Dict[str, Any], bytes], None]


class UpdatesListener:
    """Per-session updates receiver.

    One instance owns one MTProto connection and one daemon thread.
    Created and torn down by :class:`TelegramModule` based on
    subscription reference counts.
    """

    # Recv timeout — kept long enough that an idle connection is not
    # constantly hopping in and out of recv, but short enough that a
    # silent network drop is detected within a minute.
    _RECV_TIMEOUT: float = 60.0

    # Cadence at which the listener pings the server with a fresh
    # ``updates.getState`` to keep the session warm. Telegram closes
    # idle update sockets after ~5 minutes; 90 s leaves ample margin.
    _KEEPALIVE_INTERVAL: float = 90.0

    # Cadence at which the listener polls ``updates.getDifference``
    # to backstop the spontaneous push channel. Telegram routes a
    # given push to whichever MTProto session it considers most
    # active for that auth_key — when an action handler runs on a
    # parallel connection, pushes can land there instead of on the
    # listener. The diff poll guarantees the listener still sees
    # every event with at most ``_DIFF_POLL_INTERVAL`` seconds of
    # latency, regardless of where the live push went.
    _DIFF_POLL_INTERVAL: float = 5.0

    # Bounded reconnection back-off (seconds). Doubles on each failure
    # up to ``_RECONNECT_MAX`` so a network outage doesn't hammer the
    # server.
    _RECONNECT_INITIAL: float = 2.0
    _RECONNECT_MAX: float = 60.0

    # Hard cap on the number of consecutive reconnect failures before
    # the listener gives up and reports "stopped" to the dispatcher.
    _RECONNECT_GIVEUP: int = 20

    def __init__(
        self,
        *,
        session_id: str,
        session_file: str,
        profile: Any,
        proxy_config: Any,
        dispatch: DispatchFn,
        loop: asyncio.AbstractEventLoop,
    ):
        self.session_id = session_id
        self.session_file = session_file
        self.profile = profile
        self.proxy_config = proxy_config
        self._dispatch = dispatch
        self._loop = loop

        self._thread: Optional[threading.Thread] = None
        self._conn: Optional[AuthConnection] = None
        self._conn_lock = threading.Lock()

        self._stop_event = threading.Event()
        self._started = False

        self.created_at: float = time.time()
        self.connected_at: Optional[float] = None
        self.last_event_at: Optional[float] = None
        self.last_error: Optional[str] = None
        self.events_received: int = 0
        self.reconnects: int = 0
        self.state: str = "pending"   # pending | running | reconnecting | stopped

        # Polling baseline. Anchored on the *first* successful
        # ``updates.getState`` and then advanced exclusively by
        # :meth:`_poll_difference`. The baseline is **never** reset on
        # reconnect — if it were, every brief network blip would
        # fast-forward past whatever the server had buffered for us
        # during the outage and silently lose every message in that
        # gap. Keeping the old ``pts`` lets ``updates.getDifference``
        # fill in the missed window when the connection comes back.
        self._diff_pts: int = 0
        self._diff_qts: int = 0
        self._diff_date: int = 0
        self._baseline_anchored: bool = False

        # Bounded LRU of recently-dispatched event signatures so a
        # diff-poll response that races a live push for the same event
        # does not reach the frontend twice. Sized for the steady
        # state — the diff cadence is 5 s and the per-listener event
        # rate is at most a handful per second on a busy account, so a
        # few hundred entries cover the realistic dup window with
        # plenty of margin.
        self._dedup_max: int = 512
        self._dedup_order: deque = deque()
        self._dedup_set: set = set()

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def start(self) -> None:
        """Spawn the listener thread. Idempotent."""
        if self._started:
            return
        self._started = True
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._run,
            name=f"telegram-updates-{self.session_id[:8]}",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        """Stop the listener. Idempotent and safe to call from any thread."""
        if not self._started:
            return
        self._stop_event.set()
        self.state = "stopped"

        # Force-close the transport so a thread blocked in recv wakes
        # up and exits its loop instead of waiting on the recv timeout.
        with self._conn_lock:
            conn = self._conn
            self._conn = None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=5.0)
        self._thread = None
        self._started = False

    # ------------------------------------------------------------------
    # Public snapshot
    # ------------------------------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        return {
            "session_id": self.session_id,
            "state": self.state,
            "created_at": int(self.created_at * 1000),
            "connected_at": (int(self.connected_at * 1000)
                             if self.connected_at else None),
            "last_event_at": (int(self.last_event_at * 1000)
                              if self.last_event_at else None),
            "events_received": self.events_received,
            "reconnects": self.reconnects,
            "last_error": self.last_error,
        }

    # ------------------------------------------------------------------
    # Worker loop
    # ------------------------------------------------------------------

    def _run(self) -> None:
        """Main listener loop. Owns the MTProto connection and recv loop."""
        backoff = self._RECONNECT_INITIAL
        consecutive_failures = 0

        while not self._stop_event.is_set():
            try:
                self.state = "running" if consecutive_failures == 0 else "reconnecting"
                self._connect_and_subscribe()
                self.connected_at = time.time()
                consecutive_failures = 0
                backoff = self._RECONNECT_INITIAL
                self._recv_loop()
            except Exception as exc:
                self.last_error = f"{type(exc).__name__}: {exc}"
                log.warning(
                    "[updates-listener %s] %s",
                    self.session_id[:8], self.last_error,
                )

            # Tear down the connection before retrying so the next
            # connect starts from a clean slate.
            self._close_conn()

            if self._stop_event.is_set():
                break

            consecutive_failures += 1
            self.reconnects += 1
            if consecutive_failures >= self._RECONNECT_GIVEUP:
                log.error(
                    "[updates-listener %s] giving up after %d failures",
                    self.session_id[:8], consecutive_failures,
                )
                self.state = "stopped"
                break

            # Bounded back-off, interruptible by stop().
            self._stop_event.wait(timeout=backoff)
            backoff = min(backoff * 2, self._RECONNECT_MAX)

        self.state = "stopped"
        log.info(
            "[updates-listener %s] worker exited (events=%d, reconnects=%d)",
            self.session_id[:8], self.events_received, self.reconnects,
        )

    def _connect_and_subscribe(self) -> None:
        """Open the authorised connection and send the trigger RPC.

        Uses :meth:`AuthConnection.from_auth_key` so we reuse the parent
        session's ``auth_key`` without going through DH again. The
        first RPC (``updates.getState``) is wrapped in
        ``initConnection`` automatically by ``AuthConnection.send``.
        """
        # Pull the persisted auth credentials directly from the session
        # file. This guarantees the listener uses the same credentials
        # the parent session was started with — independent of any
        # in-memory mutation that might have happened on the foreground
        # connection.
        session_data = read_session(self.session_file)

        # The stream goes through the session's proxy or not at all: a
        # direct connection would expose the local address and put the
        # authorization on a second one while the session speaks from the
        # proxy -- Telegram revokes it for that (AUTH_KEY_DUPLICATED). A
        # proxy that cannot be built fails this attempt; the worker's
        # reconnect loop tries again.
        proxy_instance = (self.proxy_config.build()
                          if self.proxy_config is not None else None)

        conn = AuthConnection.from_auth_key(
            dc_id=session_data.dc_id,
            auth_key=session_data.auth_key,
            auth_key_id=session_data.auth_key_id,
            server_salt=session_data.server_salt,
            time_diff=session_data.time_diff,
            profile=self.profile,
            proxy=proxy_instance,
        )

        with self._conn_lock:
            if self._stop_event.is_set():
                # Race: stop() arrived during connect. Drop the conn
                # and bail.
                try:
                    conn.close()
                except Exception:
                    pass
                raise RuntimeError("stop requested during connect")
            self._conn = conn

        # Trigger the server to start streaming updates. Two RPCs are
        # required, in order, mirroring what the official Android
        # client does after sign-in:
        #
        # 1. ``updates.getState`` — anchors the session at a known
        #    pts/qts/date/seq tuple and is the canonical "first call"
        #    after ``initConnection``. The State is returned to the
        #    frontend so it has a starting point for diff catch-up.
        #
        # 2. ``account.updateStatus(offline=False)`` — marks **this**
        #    session as online so the server starts pushing
        #    spontaneous ``Updates`` frames to it. Without this the
        #    socket stays open but receives nothing beyond the
        #    keepalive's own ``rpc_result``, which is exactly the
        #    "only ``updates_state`` arrives" symptom users see.
        result = conn.send(GetState().serialize())
        state_summary = _summarise_state(result)
        self._safe_dispatch({
            "type": "telegram_updates_state",
            "session_id": self.session_id,
            "data": state_summary,
        }, b"")

        # Anchor the diff-poll baseline only on the first successful
        # connect. On reconnect the existing baseline is preserved so
        # ``updates.getDifference`` recovers every event the server
        # buffered during the outage instead of skipping forward to
        # the current ``pts`` and losing the gap.
        if not self._baseline_anchored:
            self._diff_pts = int(state_summary.get("pts") or 0)
            self._diff_qts = int(state_summary.get("qts") or 0)
            self._diff_date = int(state_summary.get("date") or 0)
            self._baseline_anchored = True
            log.info(
                "[updates-listener %s] baseline anchored "
                "(pts=%d, qts=%d, date=%d)",
                self.session_id[:8],
                self._diff_pts, self._diff_qts, self._diff_date,
            )
        else:
            log.info(
                "[updates-listener %s] reconnect; preserving baseline "
                "(pts=%d, qts=%d, date=%d) — server pts is now %s",
                self.session_id[:8],
                self._diff_pts, self._diff_qts, self._diff_date,
                state_summary.get("pts"),
            )

        try:
            conn.send(UpdateStatus(offline=False).serialize())
        except _CONNECTION_ERRORS:
            raise
        except Exception as exc:
            # Online status is best-effort — a failure here just
            # means we may receive fewer pushes, not that the
            # listener can't function.
            log.debug(
                "[updates-listener %s] account.updateStatus ignored: %s",
                self.session_id[:8], exc,
            )

        log.info(
            "[updates-listener %s] subscribed (dc=%s)",
            self.session_id[:8], session_data.dc_id,
        )

    def _recv_loop(self) -> None:
        """Read frames from the listener connection until stop or error.

        Drives three independent cadences from the same loop:

        * Push frames — ``conn.session.recv`` with a short transport
          timeout so other cadences fire while the socket is idle.
        * Diff poll  — ``updates.getDifference`` every
          ``_DIFF_POLL_INTERVAL`` seconds; covers the case where
          Telegram routes a push to a different session sharing the
          auth_key (e.g. the action-handler connection).
        * Keepalive  — ``updates.getState`` plus
          ``account.updateStatus(offline=False)`` every
          ``_KEEPALIVE_INTERVAL`` seconds so the server keeps the
          session marked online and does not retire the long-lived
          socket as idle.
        """
        last_keepalive = time.time()
        last_diff_poll = time.time()
        # Use a recv timeout that is shorter than the diff cadence so
        # a quiet socket doesn't starve the poll.
        recv_timeout = min(self._RECV_TIMEOUT, self._DIFF_POLL_INTERVAL)

        while not self._stop_event.is_set():
            conn = self._conn
            if conn is None or conn.transport is None or conn.session is None:
                raise ConnectionError("listener connection unavailable")

            try:
                conn.transport.settimeout(recv_timeout)
            except Exception:
                # Not fatal — settimeout errors usually mean the socket
                # is already gone. The recv() that follows will raise
                # the underlying connection error.
                pass

            try:
                body = conn.session.recv()
            except _CONNECTION_ERRORS as exc:
                msg = str(exc)
                if "timed out" in msg.lower() or "WSAETIMEDOUT" in msg:
                    body = b""
                else:
                    raise
            except Exception:
                raise

            now = time.time()

            if body:
                self._handle_frame(body)

            # Diff poll — runs even when push is firing (a non-empty
            # diff is a no-op once the listener already saw the
            # update; ``updates.differenceEmpty`` keeps the cost
            # minimal).
            if now - last_diff_poll >= self._DIFF_POLL_INTERVAL:
                last_diff_poll = now
                try:
                    self._poll_difference(conn)
                except _CONNECTION_ERRORS:
                    raise
                except Exception as exc:
                    log.debug(
                        "[updates-listener %s] diff poll ignored: %s",
                        self.session_id[:8], exc,
                    )

            # Keepalive — issue a fresh ``updates.getState`` and a
            # refresh of the online status every ``_KEEPALIVE_INTERVAL``
            # seconds. The official client refreshes status every
            # ~5 minutes; we use a tighter cadence so the server keeps
            # routing pushes to us even after a brief network blip.
            if now - last_keepalive >= self._KEEPALIVE_INTERVAL:
                last_keepalive = now
                try:
                    conn.send(GetState().serialize())
                    conn.send(UpdateStatus(offline=False).serialize())
                except _CONNECTION_ERRORS:
                    raise
                except Exception as exc:
                    log.debug(
                        "[updates-listener %s] keepalive ignored: %s",
                        self.session_id[:8], exc,
                    )

    def _poll_difference(self, conn: AuthConnection) -> None:
        """Fetch missed updates via ``updates.getDifference``.

        Telegram routes spontaneous push frames to whichever MTProto
        session it considers most active for the auth_key. When an
        action handler is doing RPC work on a sibling connection,
        pushes can land there instead of on the listener; without a
        polling backstop the frontend would never see those events.

        On a non-empty diff the parsed updates are dispatched through
        the same fan-out path as live pushes, and the
        ``pts/qts/date`` baseline is advanced so the next poll only
        fetches the new delta.
        """
        if not self._diff_pts and not self._diff_date:
            return  # baseline not yet anchored

        req = GetDifference(
            pts=self._diff_pts,
            date=self._diff_date,
            qts=self._diff_qts,
        )
        try:
            result = conn.send(req)
        except _CONNECTION_ERRORS:
            raise
        except Exception as exc:
            log.debug(
                "[updates-listener %s] getDifference RPC failed: %s",
                self.session_id[:8], exc,
            )
            return

        raw = result.get("raw") if isinstance(result, dict) else None
        if not isinstance(raw, (bytes, bytearray)) or len(raw) < 4:
            return

        from multogram_messenger.telegram.actions.updates_parser import (
            parse_difference,
        )
        difference = parse_difference(bytes(raw))
        if difference is None:
            return

        # What the live push path delivered already is not sent again.
        dispatched: list = []
        for update in difference["updates"]:
            key = self._dedup_signature(update)
            if key and self._is_recently_dispatched(key):
                continue
            dispatched.append(update)
            if key:
                self._record_dispatched(key)

        if dispatched:
            # One envelope per answer carries every recovered update, so
            # the broadcast layer's enrichment and cache seeding run once
            # per network round-trip rather than once per event.
            self._safe_dispatch({
                "type": "telegram_update",
                "session_id": self.session_id,
                "container": "updates.difference",
                "updates": dispatched,
                "incomplete": difference["incomplete"],
            }, raw)
            self.last_event_at = time.time()
            self.events_received += len(dispatched)

        # Go on from where this answer ends. An empty difference moves the
        # date only; one that is too long names the ``pts`` to start over
        # from, and the next poll picks up the rest.
        state = difference["state"]
        self._diff_pts = state.get("pts") or self._diff_pts
        self._diff_qts = state.get("qts") or self._diff_qts
        self._diff_date = state.get("date") or self._diff_date

    # ------------------------------------------------------------------
    # Push / diff dedup
    # ------------------------------------------------------------------

    @staticmethod
    def _dedup_signature(entry: Dict[str, Any]) -> Optional[Tuple]:
        """Stable signature for a parsed update. Used to skip a
        diff-poll event that has already been broadcast via the live
        push channel (and vice versa). Returns ``None`` for updates
        we don't dedup — typing / status frames are cheap enough that
        a duplicate dispatch is harmless and a stale signature would
        suppress fresh state changes.
        """
        if not isinstance(entry, dict):
            return None
        ut = entry.get("update_type") or ""
        d = entry.get("data") or {}
        if not isinstance(d, dict):
            return None
        if ut in ("updateNewMessage", "updateNewChannelMessage",
                  "updateEditMessage", "updateEditChannelMessage"):
            # Different parsers surface the message id under different
            # keys — full-form messages from the diff use ``id`` while
            # the synthesised ``updateShortMessage`` /
            # ``updateShortChatMessage`` containers use ``message_id``.
            # Likewise the peer of a 1-1 message is ``peer_id`` for
            # full messages but ``user_id`` for the short variant. We
            # normalise both so push and diff deliveries of the same
            # message collapse to one broadcast.
            mid = d.get("id") or d.get("message_id")
            if not isinstance(mid, int):
                return None
            peer = (d.get("peer_id") or d.get("user_id")
                    or d.get("chat_id") or d.get("channel_id") or 0)
            edit = d.get("edit_date") or 0
            return (ut, peer, mid, edit)
        if ut in ("updateDeleteMessages", "updateDeleteChannelMessages"):
            ids = tuple(d.get("message_ids") or ())
            if not ids:
                return None
            scope = d.get("channel_id") or 0
            return (ut, scope, ids, d.get("pts") or 0)
        if ut in ("updateReadHistoryInbox", "updateReadHistoryOutbox"):
            return (ut, d.get("peer_id") or 0,
                    d.get("max_id") or 0, d.get("pts") or 0)
        if ut in ("updateReadChannelInbox", "updateReadChannelOutbox"):
            return (ut, d.get("channel_id") or 0,
                    d.get("max_id") or 0, d.get("pts") or 0)
        if ut == "updatePinnedMessages":
            return (ut, d.get("peer_id") or 0,
                    tuple(d.get("message_ids") or ()), d.get("pts") or 0)
        if ut == "updatePinnedChannelMessages":
            return (ut, d.get("channel_id") or 0,
                    tuple(d.get("message_ids") or ()), d.get("pts") or 0)
        if d.get("pts") and ut != "updateChannelTooLong":
            # Any other event of a message box: ``pts`` numbers the events of
            # one box -- a channel's own, or the one of all other chats.
            return (ut, d.get("channel_id") or 0, d["pts"])
        return None

    def _is_recently_dispatched(self, key: Tuple) -> bool:
        return key in self._dedup_set

    def _record_dispatched(self, key: Tuple) -> None:
        if key in self._dedup_set:
            return
        if len(self._dedup_order) >= self._dedup_max:
            old = self._dedup_order.popleft()
            self._dedup_set.discard(old)
        self._dedup_order.append(key)
        self._dedup_set.add(key)

    def _handle_frame(self, body: bytes) -> None:
        """Walk one decrypted frame and dispatch every Updates payload
        found inside.

        Server-pushed updates routinely arrive wrapped in:

        * ``msg_container#73f1f8dc`` — multiple messages batched into
          one envelope, common when the server is catching us up
          after we marked ourselves online.
        * ``gzip_packed#3072cfa1`` — compressed payload around any
          inner type. Both wrappers can nest inside each other.

        We recurse through both wrappers and dispatch each Updates
        constructor encountered. Service messages
        (``rpc_result``/``msgs_ack``/``new_session_created``/...) are
        ignored at every level so the listener never accidentally
        echoes its own keepalive back to the frontend.
        """
        self._walk_frame(body)

    def _walk_frame(self, body: bytes) -> None:
        from multogram_messenger.telegram.actions.updates_parser import (
            parse_frame, is_updates_frame,
        )
        import gzip as _gzip

        if not body or len(body) < 4:
            return

        cid = int.from_bytes(body[:4], "little", signed=False)

        # Container — recurse into each inner message body.
        if cid == schema.MSG_CONTAINER:
            try:
                r = TLReader(body)
                r.uint32()        # constructor
                count = r.uint32()
                for _ in range(count):
                    r.int64()     # msg_id
                    r.int32()     # seqno
                    inner_len = r.uint32()
                    inner = r._read(inner_len)
                    self._walk_frame(inner)
            except Exception as exc:
                log.debug(
                    "[updates-listener %s] msg_container walk failed: %s",
                    self.session_id[:8], exc,
                )
            return

        # gzip_packed — decompress and recurse on the inner payload.
        if cid == schema.GZIP_PACKED:
            try:
                r = TLReader(body)
                r.uint32()        # constructor
                inner = _gzip.decompress(r.string())
                self._walk_frame(inner)
            except Exception as exc:
                log.debug(
                    "[updates-listener %s] gzip_packed walk failed: %s",
                    self.session_id[:8], exc,
                )
            return

        # Service messages we never need to surface.
        if cid in (
            schema.RPC_RESULT, schema.RPC_ERROR, schema.MSGS_ACK,
            schema.NEW_SESSION_CREATED, schema.BAD_MSG_NOTIFICATION,
            schema.BAD_SERVER_SALT,
        ):
            return

        if not is_updates_frame(body):
            # Unknown top-level constructor. Surface the hex so the
            # frontend can still capture it; this should be rare.
            self._safe_dispatch({
                "type": "telegram_update",
                "session_id": self.session_id,
                "container": f"0x{cid:08X}",
                "data": {"unknown": True},
            }, body)
            return

        parsed = parse_frame(body)
        if not parsed:
            return

        self.last_event_at = time.time()
        self.events_received += 1

        # Record per-event signatures so the diff-poll backstop can
        # filter out the same event arriving 0–5 s later as part of
        # an ``updates.getDifference`` response.
        for upd in parsed.get("updates") or []:
            key = self._dedup_signature(upd)
            if key:
                self._record_dispatched(key)

        self._safe_dispatch({
            "type": "telegram_update",
            "session_id": self.session_id,
            "container": parsed.get("container"),
            "date": parsed.get("date"),
            "incomplete": parsed.get("incomplete", False),
            "updates": parsed.get("updates", []),
            **({
                "raw_remaining_hex": parsed["raw_remaining_hex"],
            } if parsed.get("raw_remaining_hex") else {}),
        }, body)

    def _safe_dispatch(self, payload: Dict[str, Any], raw: bytes) -> None:
        try:
            self._dispatch(payload, raw)
        except Exception as exc:
            log.error(
                "[updates-listener %s] dispatch failed: %s",
                self.session_id[:8], exc, exc_info=True,
            )

    def _close_conn(self) -> None:
        with self._conn_lock:
            conn = self._conn
            self._conn = None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


# ----------------------------------------------------------------------
# updates.State summary helper
# ----------------------------------------------------------------------

def _summarise_state(result: Dict[str, Any]) -> Dict[str, Any]:
    """Best-effort summary of an ``updates.State`` rpc result.

    The parser only needs ``pts / qts / date / seq / unread_count`` — a
    fixed-layout structure that has been stable across many layers.
    Returns an empty dict on parse failure rather than failing the
    listener startup.
    """
    if not isinstance(result, dict):
        return {}
    raw = result.get("raw")
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < 4:
        return {}

    try:
        cid = int.from_bytes(raw[:4], "little", signed=False)
        if cid != schema.UPDATES_STATE:
            return {"constructor": f"0x{cid:08X}"}
        # updates.state#a56c2a3e pts:int qts:int date:int seq:int
        # unread_count:int
        return {
            "constructor": "updates.state",
            "pts":           int.from_bytes(raw[4:8],   "little", signed=True),
            "qts":           int.from_bytes(raw[8:12],  "little", signed=True),
            "date":          int.from_bytes(raw[12:16], "little", signed=True),
            "seq":           int.from_bytes(raw[16:20], "little", signed=True),
            "unread_count":  int.from_bytes(raw[20:24], "little", signed=True),
        }
    except Exception:
        return {}
