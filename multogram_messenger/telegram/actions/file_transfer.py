"""
Parallel file upload and download via multiple MTProto connections.

Telegram allows multiple simultaneous TCP connections per auth_key.
This module exploits that by opening N worker connections from the
same session file, distributing file parts across them, and
uploading/downloading in parallel for maximum throughput.

Architecture:
  - Each worker gets its own AuthConnection (TCP socket + MTProto session)
  - All workers share the same auth_key (loaded from session file)
  - Parts are distributed via a thread-safe queue
  - Failed parts are retried on other workers
  - Worker connections are closed after the transfer completes

Performance:
  - 1 worker:  ~2-3 MB/s (baseline, sequential)
  - 4 workers: ~8-12 MB/s (typical speedup 3-4x)
  - Automatic worker count based on file size
"""

from __future__ import annotations

import logging
import secrets
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed, wait
from queue import Queue, Empty
from typing import List, Optional, Tuple

from multogram_messenger import paths
from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.upload import (
    SaveFilePart, SaveBigFilePart,
)
from multogram_messenger.telegram.tgnet.tl.types import InputFile, InputFileBig

log = logging.getLogger(__name__)

# Upload part size: 512 KB (matches Telegram Android client)
PART_SIZE = 512 * 1024

# Files >= 10 MB use saveBigFilePart
BIG_FILE_THRESHOLD = 10 * 1024 * 1024

# Maximum parallel worker connections per file. Telegram tolerates
# ~8–16 concurrent connections per auth_key in practice; we cap at
# six per file so multi-file uploads (e.g. albums) don't push the
# aggregate connection count past the safe threshold when several
# files are uploaded in parallel.
MAX_WORKERS = 6

# Maximum retries per part before giving up
MAX_PART_RETRIES = 3


def _compute_worker_count(file_size: int, total_parts: int) -> int:
    """Determine optimal worker count based on file size.

    Small files (≤ 2 parts) skip parallelism — TCP / MTProto
    handshake overhead would dominate. Past that we ramp up
    aggressively: the chunk size is 512 KB so a 5 MB photo already
    has 10 parts, and 4–5 workers eat that backlog in two
    round-trips. The previous 1/2/3 ramp from old MAX_WORKERS=4
    was overly conservative once dedicated per-thread MTProto
    connections meant we no longer fought the main conn lock.
    """
    if total_parts <= 2:
        return 1
    if file_size < 2 * 1024 * 1024:       # < 2 MB
        return min(2, total_parts)
    if file_size < 8 * 1024 * 1024:       # < 8 MB
        return min(4, total_parts)
    if file_size < 32 * 1024 * 1024:      # < 32 MB
        return min(MAX_WORKERS, total_parts)
    return MAX_WORKERS


def _create_worker_connection(session_path: str,
                              home_conn: Optional[AuthConnection] = None
                              ) -> AuthConnection:
    """Open a worker connection on the session's authorization.

    Each connection reuses the same auth_key but opens its own TCP socket
    and MTProto session. Opened from the session's live connection
    (``home_conn``) it also takes its device profile and its proxy, so
    Telegram sees the parts arrive from the client and the address the
    session speaks from -- an authorization reached from two addresses at
    once is revoked (AUTH_KEY_DUPLICATED). Without ``home_conn`` there is
    nothing to take them from, and the upload is refused.
    """
    if home_conn is None:
        raise ValueError('An upload needs the connection of an open session')
    return home_conn.open_parallel()


class _UploadWorker:
    """Worker that uploads file parts on its own connection."""

    __slots__ = ("conn", "session_path", "home_conn", "file_id", "is_big",
                 "total_parts", "_connected")

    def __init__(self, session_path: str, file_id: int,
                 is_big: bool, total_parts: int,
                 home_conn: Optional[AuthConnection] = None):
        self.session_path = session_path
        self.home_conn = home_conn
        self.file_id = file_id
        self.is_big = is_big
        self.total_parts = total_parts
        self.conn: Optional[AuthConnection] = None
        self._connected = False

    def _ensure_connected(self) -> None:
        if not self._connected:
            self.conn = _create_worker_connection(self.session_path,
                                                  self.home_conn)
            self._connected = True

    def upload_part(self, part_num: int, data: bytes) -> bool:
        """Upload a single part. Returns True on success."""
        self._ensure_connected()

        if self.is_big:
            req = SaveBigFilePart(
                file_id=self.file_id,
                file_part=part_num,
                file_total_parts=self.total_parts,
                data=data,
            )
        else:
            req = SaveFilePart(
                file_id=self.file_id,
                file_part=part_num,
                data=data,
            )

        result = self.conn.send(req.serialize())
        if "error_code" in result:
            log.warning("Upload part %d failed: %s %s",
                        part_num, result["error_code"],
                        result.get("error_message", ""))
            return False
        return True

    def close(self) -> None:
        if self.conn:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None
            self._connected = False


def upload_file(session_path: str, file_path: str,
                file_name: str = None,
                progress_callback=None,
                home_conn: Optional[AuthConnection] = None) -> bytes:
    """Upload a file to Telegram using parallel connections.

    Opens multiple MTProto connections from the same session file
    and uploads parts concurrently for maximum throughput.

    Args:
        session_path: Path to the .session file.
        file_path: Local path to the file to upload.
        file_name: Override filename sent to Telegram.
        progress_callback: Optional callback(uploaded_parts, total_parts).
        home_conn: The running session's connection; the workers open from
                   it (see :func:`_create_worker_connection`).

    Returns:
        Serialized InputFile or InputFileBig TL bytes.

    Raises:
        FileNotFoundError: File does not exist.
        ValueError: Empty file.
        RuntimeError: Upload failed after retries.
    """
    path = paths.sendable(file_path)
    if not path.exists():
        raise FileNotFoundError(f"File not found: {file_path}")

    file_size = path.stat().st_size
    if file_size == 0:
        raise ValueError("Cannot upload empty file")

    name = file_name or path.name
    file_id = int.from_bytes(secrets.token_bytes(8), "little")
    total_parts = (file_size + PART_SIZE - 1) // PART_SIZE
    is_big = file_size >= BIG_FILE_THRESHOLD
    worker_count = _compute_worker_count(file_size, total_parts)

    log.info("Uploading %s (%d bytes, %d parts, workers=%d, big=%s)",
             name, file_size, total_parts, worker_count, is_big)

    # Pre-read all parts into memory for parallel distribution.
    # For very large files (>100MB) this could use significant memory,
    # but Telegram's 4GB file limit with 512KB parts = max 8192 parts
    # = max ~4GB in memory. For practical use cases this is acceptable.
    parts: List[Tuple[int, bytes]] = []
    with open(path, "rb") as f:
        for part_num in range(total_parts):
            chunk = f.read(PART_SIZE)
            if not chunk:
                break
            parts.append((part_num, chunk))

    if worker_count == 1:
        # Sequential upload on single connection (small files)
        return _upload_sequential(session_path, parts, file_id,
                                  is_big, total_parts, name,
                                  progress_callback, home_conn)
    else:
        return _upload_parallel(session_path, parts, file_id,
                                is_big, total_parts, name,
                                worker_count, progress_callback, home_conn)


def _upload_sequential(session_path: str, parts: List[Tuple[int, bytes]],
                       file_id: int, is_big: bool, total_parts: int,
                       name: str, progress_callback,
                       home_conn: Optional[AuthConnection] = None) -> bytes:
    """Upload all parts sequentially on a single connection."""
    worker = _UploadWorker(session_path, file_id, is_big, total_parts,
                           home_conn)
    try:
        for part_num, data in parts:
            success = False
            for attempt in range(MAX_PART_RETRIES):
                if worker.upload_part(part_num, data):
                    success = True
                    break
                # Reconnect on failure
                worker.close()
                log.warning("Retrying part %d (attempt %d/%d)",
                            part_num, attempt + 2, MAX_PART_RETRIES)
            if not success:
                raise RuntimeError(
                    f"Upload part {part_num} failed after {MAX_PART_RETRIES} retries")
            if progress_callback:
                progress_callback(part_num + 1, total_parts)
    finally:
        worker.close()

    return _build_input_file(file_id, total_parts, name, is_big)


def _upload_parallel(session_path: str, parts: List[Tuple[int, bytes]],
                     file_id: int, is_big: bool, total_parts: int,
                     name: str, worker_count: int,
                     progress_callback,
                     home_conn: Optional[AuthConnection] = None) -> bytes:
    """Upload parts in parallel across multiple connections."""
    uploaded_count = 0
    uploaded_lock = threading.Lock()
    failed_parts: List[Tuple[int, bytes]] = []
    failed_lock = threading.Lock()

    def worker_task(worker_id: int,
                    assigned: List[Tuple[int, bytes]]) -> bool:
        """Worker thread: upload assigned parts on its own connection."""
        nonlocal uploaded_count
        worker = _UploadWorker(session_path, file_id, is_big, total_parts,
                               home_conn)
        try:
            for part_num, data in assigned:
                success = False
                for attempt in range(MAX_PART_RETRIES):
                    try:
                        if worker.upload_part(part_num, data):
                            success = True
                            break
                    except Exception as e:
                        log.warning("Worker %d part %d error: %s",
                                    worker_id, part_num, e)
                    # Reconnect on failure
                    worker.close()

                if success:
                    with uploaded_lock:
                        uploaded_count += 1
                        if progress_callback:
                            progress_callback(uploaded_count, total_parts)
                else:
                    with failed_lock:
                        failed_parts.append((part_num, data))
                    log.error("Worker %d: part %d failed after retries",
                              worker_id, part_num)
            return True
        except Exception as e:
            log.error("Worker %d crashed: %s", worker_id, e)
            return False
        finally:
            worker.close()

    # Distribute parts across workers (round-robin)
    buckets: List[List[Tuple[int, bytes]]] = [[] for _ in range(worker_count)]
    for i, part in enumerate(parts):
        buckets[i % worker_count].append(part)

    # Launch workers
    with ThreadPoolExecutor(max_workers=worker_count,
                            thread_name_prefix="tg-upload") as pool:
        futures = []
        for wid, bucket in enumerate(buckets):
            if bucket:
                futures.append(pool.submit(worker_task, wid, bucket))

        # Wait for all workers to finish
        for future in as_completed(futures):
            try:
                future.result()
            except Exception as e:
                log.error("Worker future error: %s", e)

    # Retry any failed parts on a fresh connection
    if failed_parts:
        log.warning("Retrying %d failed parts sequentially", len(failed_parts))
        retry_worker = _UploadWorker(session_path, file_id, is_big,
                                     total_parts, home_conn)
        try:
            for part_num, data in failed_parts:
                if not retry_worker.upload_part(part_num, data):
                    raise RuntimeError(
                        f"Upload part {part_num} failed on retry")
                with uploaded_lock:
                    uploaded_count += 1
                    if progress_callback:
                        progress_callback(uploaded_count, total_parts)
        finally:
            retry_worker.close()

    if uploaded_count != total_parts:
        raise RuntimeError(
            f"Upload incomplete: {uploaded_count}/{total_parts} parts uploaded")

    log.info("Parallel upload complete: file_id=%d, parts=%d, workers=%d",
             file_id, total_parts, worker_count)
    return _build_input_file(file_id, total_parts, name, is_big)


def _build_input_file(file_id: int, total_parts: int,
                      name: str, is_big: bool) -> bytes:
    """Build serialized InputFile/InputFileBig from upload result."""
    if is_big:
        return InputFileBig(
            file_id=file_id, parts=total_parts, name=name,
        ).serialize()
    return InputFile(
        file_id=file_id, parts=total_parts, name=name,
    ).serialize()


# ===================================================================
# Connection-pool support — album uploads check out a connection
# from a small pool at the start of the album and reuse it across
# every file. Eliminates the per-file ``AuthConnection.from_session``
# handshake cost and prevents the burst of simultaneous TCP /
# transport handshakes that triggers ``timed out`` failures when the
# session is otherwise busy (e.g. media downloads in flight).
# ===================================================================

from contextlib import contextmanager


class WorkerConnectionPool:
    """Bounded pool of MTProto worker connections sharing one session.

    Opens up to ``size`` connections lazily on first ``borrow`` call,
    one at a time, so a multi-file album upload pays the handshake
    cost once and then reuses the same sockets across every chunk.
    Each connection has its own MTProto session (independent ``msg_id``
    counters, isolated frame stream) so concurrent threads using
    different borrowed connections never race on the same socket.
    """

    def __init__(self, session_path: str, size: int,
                 home_conn: Optional[AuthConnection] = None) -> None:
        self.session_path = session_path
        # The session's live connection: every pool connection opens from
        # it (see _create_worker_connection).
        self.home_conn = home_conn
        self.size = max(1, int(size))
        self._available: "Queue[AuthConnection]" = Queue()
        self._all: List[AuthConnection] = []
        self._open_lock = threading.Lock()
        self._opened = False

    # Bounded handshake concurrency. Opening all N connections in
    # parallel storms the network and starves the slowest opens
    # (the original failure mode in the field report). Opening
    # them strictly serial is safe but ties up wall-clock time —
    # one stuck connection blocks every later open. Two or three
    # in-flight handshakes is the sweet spot: latency is hidden,
    # the network never sees more than that many simultaneous TCP
    # syns, and a stuck open only delays one wave at a time.
    _OPEN_PARALLELISM: int = 3

    # Hard ceiling on how long we wait for the initial open wave.
    # In normal conditions every handshake completes in < 200 ms;
    # when a TCP SYN is dropped a single ``from_session`` call can
    # spin for the full 20 s socket timeout before failing. Capping
    # the wait at 2 s means a flaky 5th connection costs 2 s
    # instead of 20 s, and the album proceeds with whatever
    # connections did come up. Slow successful opens that finish
    # *after* the deadline are picked up by the background thread
    # below and added to the pool, so the parallelism ramps up
    # rather than being permanently lost.
    _OPEN_DEADLINE_S: float = 2.0

    def _open_all(self) -> None:
        """Pre-open the configured number of connections.

        Handshakes run with bounded parallelism so the network
        never sees a burst of simultaneous TCP / transport
        connects (the failure mode that triggered ``timed out`` on
        a session busy with concurrent downloads), but slow opens
        don't serialise either. Best-effort: when some opens fail
        or stall past :data:`_OPEN_DEADLINE_S` we proceed with
        whatever did connect — the pool's :meth:`borrow` already
        gates upload threads behind the available count, so a
        half-sized pool just means fewer files run truly in
        parallel rather than aborting the whole album.

        Stragglers that finish after the deadline are still added
        to the pool by a fire-and-forget watcher thread, so a
        single slow-handshake connection doesn't shrink the pool
        permanently — by the time the second file picks up its
        worker, the late-arriving connection is already in the
        available queue.
        """
        with self._open_lock:
            if self._opened:
                return
            parallelism = min(self._OPEN_PARALLELISM, self.size)
            executor = ThreadPoolExecutor(
                max_workers=parallelism,
                thread_name_prefix="tg-pool-open",
            )
            futures = [
                executor.submit(
                    _create_worker_connection, self.session_path,
                    self.home_conn,
                )
                for _ in range(self.size)
            ]
            try:
                done, not_done = wait(
                    futures, timeout=self._OPEN_DEADLINE_S,
                )
                for f in done:
                    try:
                        conn = f.result()
                    except Exception as exc:
                        log.warning(
                            "WorkerConnectionPool: open failed: %s",
                            exc,
                        )
                        continue
                    self._all.append(conn)
                    self._available.put(conn)

                # Catch the stragglers in a background watcher so
                # their slow handshakes still contribute to the
                # pool once they eventually finish, without
                # blocking the caller. ``shutdown(wait=False)``
                # below detaches the executor; the watcher is the
                # last reference holding it alive.
                if not_done:
                    def _watch():
                        for f in as_completed(not_done):
                            try:
                                conn = f.result()
                            except Exception:
                                continue
                            self._all.append(conn)
                            self._available.put(conn)
                    threading.Thread(
                        target=_watch, daemon=True,
                        name="tg-pool-watch",
                    ).start()
            finally:
                # Detach the executor — don't block on the slow
                # tasks. Tasks already submitted continue running;
                # we just stop the caller from waiting on them.
                executor.shutdown(wait=False)

            if not self._all:
                # Couldn't open ANY connection within the deadline.
                # Fall back to one synchronous open — if even that
                # fails we surface the exception to the caller
                # rather than silently returning an empty pool.
                self._all.append(
                    _create_worker_connection(self.session_path,
                                              self.home_conn),
                )
                self._available.put(self._all[0])
            self._opened = True
            log.info(
                "WorkerConnectionPool: opened %d/%d worker "
                "connection(s) (others arrive lazily)",
                len(self._all), self.size,
            )

    @contextmanager
    def borrow(self):
        """Borrow a connection for the duration of a ``with`` block.

        Blocks (with a generous timeout) when every connection is in
        use — the contract: the caller is expected to finish quickly
        and return the connection. Returns the connection to the
        available pool on exit, even when the borrower raised.
        """
        if not self._opened:
            self._open_all()
        conn = self._available.get(timeout=120.0)
        try:
            yield conn
        finally:
            self._available.put(conn)

    def close_all(self) -> None:
        """Close every connection in the pool. Idempotent."""
        for conn in self._all:
            try:
                conn.close()
            except Exception:
                pass
        self._all.clear()
        # Drain the queue so a stale borrower can't accidentally use
        # a closed connection.
        while not self._available.empty():
            try:
                self._available.get_nowait()
            except Empty:
                break


def upload_file_with_conn(conn: AuthConnection, file_path: str,
                         file_name: str = None) -> bytes:
    """Upload a file sequentially on a borrowed pool connection.

    Used by the album upload path: the album holds a
    :class:`WorkerConnectionPool` and hands out a connection to each
    file-level thread for the duration of its upload. Chunks for a
    given file ship sequentially through that single connection;
    parallelism comes from **multiple files** sharing the pool, not
    from multiple chunks per file. For typical photo albums (small
    files, 1–2 chunks each) this is the right trade-off — the per-
    file connection handshake was the dominant cost.

    Same external contract as :func:`upload_file_single`: returns a
    serialised ``InputFile`` / ``InputFileBig`` blob ready for
    ``messages.uploadMedia``.
    """
    path = paths.sendable(file_path)
    if not path.exists():
        raise FileNotFoundError(f"File not found: {file_path}")
    file_size = path.stat().st_size
    if file_size == 0:
        raise ValueError("Cannot upload empty file")

    name = file_name or path.name
    file_id = int.from_bytes(secrets.token_bytes(8), "little")
    total_parts = (file_size + PART_SIZE - 1) // PART_SIZE
    is_big = file_size >= BIG_FILE_THRESHOLD

    log.info(
        "Uploading %s (%d bytes, %d parts, pool-backed, big=%s)",
        name, file_size, total_parts, is_big,
    )

    with open(path, "rb") as f:
        for part_num in range(total_parts):
            chunk = f.read(PART_SIZE)
            if not chunk:
                break
            if is_big:
                req = SaveBigFilePart(
                    file_id=file_id,
                    file_part=part_num,
                    file_total_parts=total_parts,
                    data=chunk,
                )
            else:
                req = SaveFilePart(
                    file_id=file_id,
                    file_part=part_num,
                    data=chunk,
                )
            result = conn.send(req.serialize())
            if "error_code" in result:
                raise RuntimeError(
                    f"Upload part {part_num} failed: "
                    f"{result['error_code']} {result['error_message']}"
                )

    return _build_input_file(file_id, total_parts, name, is_big)


def upload_file_single(conn: AuthConnection, file_path: str,
                       file_name: str = None) -> bytes:
    """Upload a file sequentially on an existing connection.

    Fallback for when session_path is not available.
    Uses the main AuthConnection directly.
    """
    path = paths.sendable(file_path)
    if not path.exists():
        raise FileNotFoundError(f"File not found: {file_path}")

    file_size = path.stat().st_size
    if file_size == 0:
        raise ValueError("Cannot upload empty file")

    name = file_name or path.name
    file_id = int.from_bytes(secrets.token_bytes(8), "little")
    total_parts = (file_size + PART_SIZE - 1) // PART_SIZE
    is_big = file_size >= BIG_FILE_THRESHOLD

    log.info("Uploading %s (sequential, %d bytes, %d parts)",
             name, file_size, total_parts)

    with open(path, "rb") as f:
        for part_num in range(total_parts):
            chunk = f.read(PART_SIZE)
            if not chunk:
                break

            if is_big:
                req = SaveBigFilePart(
                    file_id=file_id,
                    file_part=part_num,
                    file_total_parts=total_parts,
                    data=chunk,
                )
            else:
                req = SaveFilePart(
                    file_id=file_id,
                    file_part=part_num,
                    data=chunk,
                )

            result = conn.send(req.serialize())
            if "error_code" in result:
                raise RuntimeError(
                    f"Upload part {part_num} failed: "
                    f"{result['error_code']} {result['error_message']}")

    return _build_input_file(file_id, total_parts, name, is_big)
