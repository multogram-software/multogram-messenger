"""
tgnet.session_reader
====================

Multi-format Telegram session file reader.

Supports the following session formats:
  - Internal (JSON): Custom JSON format of its own
  - Telethon (SQLite): Binary SQLite database (.session)
  - Pyrogram (SQLite): Binary SQLite database (.session)
  - TG Snake (JSON): JSON format used by tgsnake library

Each format stores auth credentials differently but ultimately provides:
  - dc_id: Datacenter ID (1-5)
  - auth_key: 256-byte authorization key
  - auth_key_id: 8-byte key identifier (SHA1(auth_key)[-8:])
  - server_salt: 64-bit integer (optional, defaults to 0)
  - time_diff: Server-client time difference (optional, defaults to 0)
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from urllib.parse import quote

import logging

log = logging.getLogger(__name__)


def connect_readonly(path) -> sqlite3.Connection:
    """Open the SQLite file at ``path`` read-only.

    A read-only open goes through an SQLite URI, and a path written into a URI
    as it is stops being that path: ``#`` starts a fragment, ``?`` the query,
    ``%`` an escape. A session in ``Sessions #2`` was opened as ``Sessions ``
    -- a file that did not exist, created empty because the cut-off
    ``?mode=ro`` went with it -- and read as a session with no tables. The path
    is quoted; a UNC path keeps its server inside the path (an empty URI
    authority), which is how SQLite reads one. The path is made absolute as a
    string, without touching the file system (a UNC server is never asked).
    """
    posix = os.path.abspath(os.fspath(path)).replace("\\", "/")
    if posix.startswith("//"):
        posix = "//" + posix
    return sqlite3.connect("file:" + quote(posix, safe="/:") + "?mode=ro", uri=True)


class SessionFormat(Enum):
    INTERNAL = "internal"
    TELETHON = "telethon"
    PYROGRAM = "pyrogram"
    TGSNAKE = "tgsnake"


@dataclass
class SessionData:
    """Normalized session data extracted from any supported format."""
    dc_id: int
    auth_key: bytes          # 256 bytes
    auth_key_id: bytes       # 8 bytes (SHA1(auth_key)[-8:])
    server_salt: int = 0
    time_diff: int = 0
    format: SessionFormat = SessionFormat.INTERNAL

    def __post_init__(self):
        if len(self.auth_key) != 256:
            raise ValueError(
                f"auth_key must be 256 bytes, got {len(self.auth_key)}")
        # Compute auth_key_id if not provided or incorrect
        expected_id = hashlib.sha1(self.auth_key).digest()[-8:]
        if not self.auth_key_id or self.auth_key_id != expected_id:
            self.auth_key_id = expected_id


def detect_format(path: str) -> SessionFormat:
    """Detect the session file format by inspecting its contents.

    Detection strategy:
      1. Read first 16 bytes to check for SQLite magic header
      2. If SQLite, inspect tables to distinguish Telethon from Pyrogram
      3. If not SQLite, try to parse as JSON (internal or tgsnake)
    """
    file_path = Path(path)
    if not file_path.exists():
        raise FileNotFoundError(f"Session file not found: {path}")

    # Read header bytes to detect binary format
    with open(path, 'rb') as f:
        header = f.read(16)

    # SQLite files start with "SQLite format 3\x00"
    if header[:15] == b'SQLite format 3':
        return _detect_sqlite_format(path)

    # Try JSON parsing
    try:
        with open(path, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict):
            return _detect_json_format(data)
    except (json.JSONDecodeError, UnicodeDecodeError):
        pass

    raise ValueError(
        f"Unrecognized session file format: {path}. "
        f"Supported formats: Telethon (.session SQLite), "
        f"Pyrogram (.session SQLite), TG Snake (JSON), "
        f"Internal (JSON with auth_key field)")


def _detect_sqlite_format(path: str) -> SessionFormat:
    """Distinguish between Telethon and Pyrogram SQLite sessions."""
    try:
        conn = connect_readonly(path)
        cursor = conn.cursor()
        cursor.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")
        tables = {row[0] for row in cursor.fetchall()}
        conn.close()

        # Pyrogram has 'sessions' table with 'api_id' column
        # Telethon has 'sessions' table with 'server_address' column
        if 'sessions' in tables:
            conn = connect_readonly(path)
            cursor = conn.cursor()
            cursor.execute("PRAGMA table_info(sessions)")
            columns = {row[1] for row in cursor.fetchall()}
            conn.close()

            if 'api_id' in columns:
                return SessionFormat.PYROGRAM
            if 'server_address' in columns:
                return SessionFormat.TELETHON

        # Fallback: if has 'sessions' table, assume Telethon
        if 'sessions' in tables:
            return SessionFormat.TELETHON

    except sqlite3.Error as e:
        raise ValueError(f"Failed to read SQLite session: {e}")

    raise ValueError(
        f"SQLite session file has unrecognized schema: {path}")


def _detect_json_format(data: dict) -> SessionFormat:
    """Distinguish between internal JSON and TG Snake JSON formats."""
    # Internal format has 'auth_key' as hex string + 'dc_id'
    if 'auth_key' in data and 'dc_id' in data:
        # Check if it's hex-encoded (internal) vs base64/other
        auth_key_val = data['auth_key']
        if isinstance(auth_key_val, str) and len(auth_key_val) == 512:
            # 256 bytes as hex = 512 chars
            return SessionFormat.INTERNAL

    # TG Snake format: authKey (base64 or hex), dcId
    if 'authKey' in data or 'auth_key' in data:
        if 'dcId' in data or 'dc_id' in data:
            # Distinguish by field naming convention
            if 'dcId' in data or 'authKey' in data:
                return SessionFormat.TGSNAKE
            return SessionFormat.INTERNAL

    # Fallback: if has auth_key field, treat as internal
    if 'auth_key' in data:
        return SessionFormat.INTERNAL

    raise ValueError(
        "JSON session file missing required fields (auth_key/authKey + dc_id/dcId)")


def read_session(path: str) -> SessionData:
    """Read a session file and return normalized session data.

    Automatically detects the format and parses accordingly.
    """
    fmt = detect_format(path)
    log.info("Detected session format: %s for file: %s", fmt.value, path)

    if fmt == SessionFormat.INTERNAL:
        return _read_internal(path)
    elif fmt == SessionFormat.TELETHON:
        return _read_telethon(path)
    elif fmt == SessionFormat.PYROGRAM:
        return _read_pyrogram(path)
    elif fmt == SessionFormat.TGSNAKE:
        return _read_tgsnake(path)
    else:
        raise ValueError(f"Unsupported session format: {fmt}")


def _read_internal(path: str) -> SessionData:
    """Read internal JSON session format."""
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)

    auth_key = bytes.fromhex(data['auth_key'])
    auth_key_id = bytes.fromhex(data['auth_key_id']) if 'auth_key_id' in data else b''
    dc_id = int(data.get('dc_id', 2))
    server_salt = int(data.get('server_salt', 0))
    time_diff = int(data.get('time_diff', 0))

    return SessionData(
        dc_id=dc_id,
        auth_key=auth_key,
        auth_key_id=auth_key_id,
        server_salt=server_salt,
        time_diff=time_diff,
        format=SessionFormat.INTERNAL,
    )


def _read_telethon(path: str) -> SessionData:
    """Read Telethon SQLite session format.

    Telethon schema (v1):
      CREATE TABLE sessions (
        dc_id INTEGER PRIMARY KEY,
        server_address TEXT,
        port INTEGER,
        auth_key BLOB
      );

    The auth_key is stored as a raw 256-byte BLOB.
    """
    conn = connect_readonly(path)
    try:
        cursor = conn.cursor()

        # Telethon stores the "current" session in the sessions table
        # with dc_id as the primary key. The active DC is the one with auth_key
        cursor.execute(
            "SELECT dc_id, auth_key FROM sessions "
            "WHERE auth_key IS NOT NULL "
            "ORDER BY dc_id LIMIT 1"
        )
        row = cursor.fetchone()
        if not row:
            raise ValueError("No valid session found in Telethon database")

        dc_id = int(row[0])
        auth_key_blob = row[1]

        # auth_key can be stored as bytes directly
        if isinstance(auth_key_blob, bytes):
            auth_key = auth_key_blob
        elif isinstance(auth_key_blob, str):
            # Some versions store as hex string
            auth_key = bytes.fromhex(auth_key_blob)
        else:
            raise ValueError(
                f"Unexpected auth_key type in Telethon session: "
                f"{type(auth_key_blob)}")

        if len(auth_key) != 256:
            raise ValueError(
                f"Invalid auth_key length in Telethon session: "
                f"{len(auth_key)} (expected 256)")

    finally:
        conn.close()

    return SessionData(
        dc_id=dc_id,
        auth_key=auth_key,
        auth_key_id=b'',  # Will be computed in __post_init__
        server_salt=0,
        time_diff=0,
        format=SessionFormat.TELETHON,
    )


def _read_pyrogram(path: str) -> SessionData:
    """Read Pyrogram SQLite session format.

    Pyrogram schema:
      CREATE TABLE sessions (
        dc_id INTEGER,
        api_id INTEGER,
        test_mode INTEGER,
        auth_key BLOB,
        date INTEGER,
        user_id INTEGER,
        is_bot INTEGER
      );

    The auth_key is stored as a raw 256-byte BLOB.
    """
    conn = connect_readonly(path)
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT dc_id, auth_key FROM sessions "
            "WHERE auth_key IS NOT NULL LIMIT 1"
        )
        row = cursor.fetchone()
        if not row:
            raise ValueError("No valid session found in Pyrogram database")

        dc_id = int(row[0])
        auth_key_blob = row[1]

        if isinstance(auth_key_blob, bytes):
            auth_key = auth_key_blob
        elif isinstance(auth_key_blob, str):
            # Pyrogram may store as base64 in some versions
            import base64
            try:
                auth_key = base64.b64decode(auth_key_blob)
            except Exception:
                auth_key = bytes.fromhex(auth_key_blob)
        else:
            raise ValueError(
                f"Unexpected auth_key type in Pyrogram session: "
                f"{type(auth_key_blob)}")

        if len(auth_key) != 256:
            raise ValueError(
                f"Invalid auth_key length in Pyrogram session: "
                f"{len(auth_key)} (expected 256)")

    finally:
        conn.close()

    return SessionData(
        dc_id=dc_id,
        auth_key=auth_key,
        auth_key_id=b'',
        server_salt=0,
        time_diff=0,
        format=SessionFormat.PYROGRAM,
    )


def _read_tgsnake(path: str) -> SessionData:
    """Read TG Snake JSON session format.

    TG Snake uses camelCase field names:
      {
        "dcId": 2,
        "authKey": "<hex or base64 encoded 256-byte key>",
        "port": 443,
        ...
      }
    """
    with open(path, 'r', encoding='utf-8') as f:
        data = json.load(f)

    dc_id = int(data.get('dcId', data.get('dc_id', 2)))

    # authKey can be hex or base64
    raw_key = data.get('authKey', data.get('auth_key', ''))
    if not raw_key:
        raise ValueError("TG Snake session missing authKey field")

    auth_key = _decode_key_string(raw_key)

    if len(auth_key) != 256:
        raise ValueError(
            f"Invalid auth_key length in TG Snake session: "
            f"{len(auth_key)} (expected 256)")

    server_salt = int(data.get('serverSalt', data.get('server_salt', 0)))

    return SessionData(
        dc_id=dc_id,
        auth_key=auth_key,
        auth_key_id=b'',
        server_salt=server_salt,
        time_diff=0,
        format=SessionFormat.TGSNAKE,
    )


def _decode_key_string(value: str) -> bytes:
    """Decode an auth key from hex or base64 string."""
    import base64

    value = value.strip()

    # Try hex first (512 chars = 256 bytes)
    if len(value) == 512:
        try:
            return bytes.fromhex(value)
        except ValueError:
            pass

    # Try base64 (344 chars base64 = 256 bytes)
    try:
        decoded = base64.b64decode(value)
        if len(decoded) == 256:
            return decoded
    except Exception:
        pass

    # Try hex regardless of length
    try:
        decoded = bytes.fromhex(value)
        if len(decoded) == 256:
            return decoded
    except ValueError:
        pass

    raise ValueError(
        f"Cannot decode auth_key: not valid hex (512 chars) or base64 (344 chars)")


def write_telethon_session(path: str, session_data: SessionData) -> None:
    """Write a session file in Telethon-compatible SQLite format.

    Creates a binary .session file identical to what Telethon produces,
    ensuring compatibility with Telethon-based tools.
    """
    from multogram_messenger.telegram.tgnet.datacenter import Datacenter

    dc_ip = Datacenter.PRESET_IPS.get(session_data.dc_id, "149.154.167.50")
    dc_port = 443

    conn = sqlite3.connect(path)
    try:
        cursor = conn.cursor()

        # Create Telethon v1 schema
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                dc_id INTEGER PRIMARY KEY,
                server_address TEXT,
                port INTEGER,
                auth_key BLOB
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS entities (
                id INTEGER PRIMARY KEY,
                hash INTEGER NOT NULL,
                username TEXT,
                phone INTEGER,
                name TEXT,
                date INTEGER
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sent_files (
                md5_digest BLOB,
                file_size INTEGER,
                type INTEGER,
                id INTEGER,
                hash INTEGER,
                PRIMARY KEY (md5_digest, file_size, type)
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS update_state (
                id INTEGER PRIMARY KEY,
                pts INTEGER,
                qts INTEGER,
                date INTEGER,
                seq INTEGER
            )
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS version (
                version INTEGER PRIMARY KEY
            )
        """)

        # Insert/replace session data
        cursor.execute(
            "INSERT OR REPLACE INTO sessions (dc_id, server_address, port, auth_key) "
            "VALUES (?, ?, ?, ?)",
            (session_data.dc_id, dc_ip, dc_port, session_data.auth_key)
        )

        # Set version (Telethon session version 7)
        cursor.execute(
            "INSERT OR REPLACE INTO version (version) VALUES (?)", (7,))

        conn.commit()
    finally:
        conn.close()

    log.info("Telethon-compatible session saved: %s", path)
