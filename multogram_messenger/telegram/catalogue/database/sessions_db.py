"""SQLite DAO for the Telegram web client's session catalogue.

The database is opened lazily on first use and shared across the
process. Writes are serialised behind an ``asyncio.Lock`` so concurrent
``web_create_session`` / ``web_update_session`` requests cannot corrupt
state, while reads run lock-free against short-lived connections
(SQLite's WAL mode handles reader/writer coexistence).

Every method returns plain dicts or :class:`SessionRecord` instances so
the WebSocket handlers can serialise them straight into responses.
"""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from multogram_messenger.telegram.catalogue.api_data import (
    PROFILE_CACHE_FIELDS, parse_api_data,
)
from multogram_messenger.telegram.catalogue.database.schema import (
    LEGACY_TABLE_NAME, MIGRATIONS, SCHEMA_INDEX_SQL, SCHEMA_SQL, TABLE_NAME,
)

# Convenience re-export so callers can do ``from .sessions_db import
# SessionRecord`` without reaching into the dataclass module.
__all__ = [
    'SessionsDatabase',
    'SessionRecord',
]


# Column reconciliation table. Whenever a column is appended to the
# schema, add its name + ALTER-TABLE body here. The initialiser walks
# ``PRAGMA table_info`` on every open and adds any column that is
# present in this table but missing from the on-disk schema, so a
# database created against an older revision keeps working without a
# user-visible migration step.
#
# Each entry is the part that follows ``ALTER TABLE <table> ADD COLUMN
# <name>`` — SQLite enforces some restrictions here (no PRIMARY KEY,
# no UNIQUE, NOT NULL only with a literal DEFAULT). The placeholder
# ``{}`` default for ``api_data`` deliberately fails the runtime
# validator, surfacing INVALID_API_DATA to the frontend on start so
# the user knows the row needs to be refreshed.
#
# Legacy fields (``app_id`` / ``app_hash`` / ``device_model`` /
# ``system_version`` / ``app_version`` / ``system_lang_code`` /
# ``lang_code`` / ``lang_pack``) are intentionally absent — they were
# folded into ``api_data`` and the legacy-table migration drops them.
_ADDABLE_COLUMNS: Dict[str, str] = {
    'api_data':          "TEXT NOT NULL DEFAULT '{}'",
    'phone':             'TEXT',
    'username':          'TEXT',
    'first_name':        'TEXT',
    'last_name':         'TEXT',
    'user_id':           'INTEGER',
    'is_premium':        'INTEGER',
    'avatar':            'TEXT',
    'proxy_url':         'TEXT',
    'notes':             'TEXT',
    'metadata_json':     'TEXT',
    'last_used_at':      'INTEGER',
    'profile_synced_at': 'INTEGER',
}


# Columns persisted in the ``sessions`` table. Keep in sync with
# :data:`schema.SCHEMA_SQL`; the loader uses this list both for INSERTs
# and for row-to-record translation.
SESSION_COLUMNS = (
    'id', 'name', 'session_file', 'api_data',
    'phone', 'username', 'first_name', 'last_name',
    'user_id', 'is_premium', 'avatar',
    'proxy_url', 'notes', 'metadata_json',
    'created_at', 'updated_at', 'last_used_at', 'profile_synced_at',
)


@dataclass
class SessionRecord:
    """Single row from the ``sessions`` table.

    ``metadata`` is the parsed JSON form of ``metadata_json`` and
    ``api_data`` carries the user-supplied path/JSON blob verbatim. The
    handlers expose both fields under their public names in API
    responses so callers never have to decode the raw columns.
    """

    id: str
    name: str
    session_file: str
    api_data: str
    created_at: int
    updated_at: int
    phone: Optional[str] = None
    username: Optional[str] = None
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    user_id: Optional[int] = None
    is_premium: Optional[bool] = None
    avatar: Optional[str] = None
    proxy_url: Optional[str] = None
    notes: Optional[str] = None
    last_used_at: Optional[int] = None
    profile_synced_at: Optional[int] = None
    metadata: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        """Serialise to a JSON-safe dict for API responses."""
        out = asdict(self)
        out['api_data_kind'] = self.api_data_kind()
        return out

    def api_data_kind(self) -> str:
        """Cheap detector — ``'inline'`` when the column starts with
        ``{`` (raw JSON), ``'path'`` otherwise. Used by the API
        response so the frontend can render the value correctly
        (textarea vs file picker) without re-parsing it."""
        if not self.api_data:
            return 'inline'
        return 'inline' if self.api_data.lstrip()[:1] == '{' else 'path'


# Fields the API accepts on create / update. Cached profile fields are
# editable so the frontend can hand-edit them in the picker; the
# dynamic refresh later overwrites them automatically.
WRITABLE_FIELDS = frozenset({
    'name', 'session_file', 'api_data',
    'phone', 'username', 'first_name', 'last_name',
    'user_id', 'is_premium', 'avatar',
    'proxy_url', 'notes', 'metadata',
})


# Length caps per column. Anything larger is rejected as INVALID_PARAM
# before the SQL layer would truncate or error out.
_FIELD_LIMITS = {
    'name': 128,
    'session_file': 1024,
    'phone': 64,
    'username': 64,
    'first_name': 128,
    'last_name': 128,
    'avatar': 4096,
    'proxy_url': 1024,
    'notes': 2048,
    # api_data is intentionally lenient: an inline JSON payload with a
    # tdata-style "twoFA" string can easily push past 1 KiB. 64 KiB is
    # comfortably below SQLite's row limit and far above any realistic
    # session descriptor.
    'api_data': 65536,
}


class SessionsDatabase:
    """Async-friendly facade over a SQLite session catalogue."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)
        self.logger = logging.getLogger('multogram_messenger.catalogue')
        self._write_lock = asyncio.Lock()
        self._initialised = False

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def initialise(self) -> None:
        """Open the database, apply baseline schema and any pending
        migrations. Safe to call repeatedly — only the first call does
        real work."""
        if self._initialised:
            return
        async with self._write_lock:
            if self._initialised:
                return
            await asyncio.to_thread(self._sync_initialise)
            self._initialised = True

    def _sync_initialise(self) -> None:
        """Blocking initialisation — runs in a worker thread."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            # Four-phase bring-up:
            #   1. Migrate from the legacy ``web_sessions`` table when
            #      the on-disk database predates the rename.
            #   2. Create the canonical table if it does not yet exist.
            #   3. Reconcile columns added in later revisions — this
            #      must happen before any CREATE INDEX referencing a
            #      late-added column would otherwise fail.
            #   4. Create indexes and apply numbered migrations.
            self._migrate_legacy_table(conn)
            conn.executescript(SCHEMA_SQL)
            self._reconcile_columns(conn)
            conn.executescript(SCHEMA_INDEX_SQL)

            current = conn.execute('PRAGMA user_version').fetchone()[0]
            target = len(MIGRATIONS)
            if current < target:
                for step in range(current, target):
                    self.logger.info(
                        f'Applying sessions DB migration step {step + 1}'
                    )
                    conn.executescript(MIGRATIONS[step])
                conn.execute(f'PRAGMA user_version = {target}')
            conn.commit()
        self.logger.info(f'Sessions DB ready at {self.db_path}')

    def _migrate_legacy_table(self, conn: sqlite3.Connection) -> None:
        """One-shot migration from the pre-rename ``web_sessions`` table.

        Earlier revisions named the table ``web_sessions`` and kept the
        granular device-profile columns (``app_id`` / ``app_hash`` /
        ``device_model`` / ...) as separate columns. The current schema
        folds those into ``api_data`` and renames the table to
        ``sessions``. This step:

        1. No-ops when the legacy table is absent (fresh DB or already
           migrated).
        2. When the legacy table exists and the new one does not,
           creates the new table, copies every row across keeping only
           the columns we still care about, then drops the legacy
           table (which also removes its old indexes).
        3. When both tables exist (only possible if a prior migration
           crashed mid-flight) drops the legacy table without copying
           so we don't double-load rows.
        """
        has_legacy = conn.execute(
            "SELECT 1 FROM sqlite_master "
            "WHERE type = 'table' AND name = ?",
            (LEGACY_TABLE_NAME,),
        ).fetchone()
        if not has_legacy:
            return

        has_current = conn.execute(
            "SELECT 1 FROM sqlite_master "
            "WHERE type = 'table' AND name = ?",
            (TABLE_NAME,),
        ).fetchone()
        if has_current:
            self.logger.warning(
                f'Both {LEGACY_TABLE_NAME!r} and {TABLE_NAME!r} '
                f'exist; dropping legacy table without copying.'
            )
            conn.execute(f'DROP TABLE {LEGACY_TABLE_NAME}')
            return

        self.logger.info(
            f'Migrating {LEGACY_TABLE_NAME!r} → {TABLE_NAME!r}'
        )

        legacy_cols = {
            row[1] for row in conn.execute(
                f'PRAGMA table_info({LEGACY_TABLE_NAME})'
            )
        }

        # Create the new table first so the INSERT below has a target.
        conn.executescript(SCHEMA_SQL)

        # Build the SELECT projection. Anything we still keep is
        # copied from the legacy table; ``api_data`` falls back to a
        # placeholder when the legacy row never had one set, which
        # makes ``start_session`` raise INVALID_API_DATA later and
        # prompts the user to fix the row. Columns the legacy DB
        # doesn't know about (newly added since the rename) come out
        # NULL — the reconciler will not need to touch the new table
        # because every column was created up front in SCHEMA_SQL.
        select_exprs: List[str] = []
        for column in SESSION_COLUMNS:
            if column in legacy_cols:
                select_exprs.append(column)
            elif column == 'api_data':
                select_exprs.append("'{}'")
            else:
                select_exprs.append('NULL')

        copy_sql = (
            f'INSERT INTO {TABLE_NAME} '
            f'({", ".join(SESSION_COLUMNS)}) '
            f'SELECT {", ".join(select_exprs)} '
            f'FROM {LEGACY_TABLE_NAME}'
        )
        cursor = conn.execute(copy_sql)
        self.logger.info(
            f'Copied {cursor.rowcount} row(s) from {LEGACY_TABLE_NAME}'
        )

        # ``DROP TABLE`` removes the legacy table's indexes too.
        conn.execute(f'DROP TABLE {LEGACY_TABLE_NAME}')

    def _reconcile_columns(self, conn: sqlite3.Connection) -> None:
        """Add columns that are listed in :data:`_ADDABLE_COLUMNS` but
        absent from the live table.

        Idempotent: re-runs on every initialisation, but the
        ``PRAGMA table_info`` short-circuit makes the common case (no
        drift) a single read.
        """
        existing = {
            row[1] for row in conn.execute(
                f'PRAGMA table_info({TABLE_NAME})'
            )
        }
        if not existing:
            # ``CREATE TABLE IF NOT EXISTS`` above guarantees the table
            # is present unless the schema itself failed — in that case
            # the executescript call would have raised.
            return

        for column, definition in _ADDABLE_COLUMNS.items():
            if column in existing:
                continue
            self.logger.info(
                f'Adding missing column to {TABLE_NAME}: {column}'
            )
            conn.execute(
                f'ALTER TABLE {TABLE_NAME} ADD COLUMN {column} {definition}'
            )

    def _connect(self) -> sqlite3.Connection:
        """Open a connection with the settings used everywhere.

        WAL keeps reads non-blocking while writes hold the per-process
        ``_write_lock``; ``foreign_keys`` is enabled defensively even
        though the current schema has no FKs.
        """
        conn = sqlite3.connect(
            str(self.db_path),
            isolation_level=None,
            timeout=10.0,
        )
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA journal_mode = WAL')
        conn.execute('PRAGMA synchronous = NORMAL')
        conn.execute('PRAGMA foreign_keys = ON')
        return conn

    # ------------------------------------------------------------------
    # CRUD
    # ------------------------------------------------------------------

    async def list_sessions(self) -> List[Dict[str, Any]]:
        """Return every record ordered by most recent activity first."""
        await self.initialise()
        rows = await asyncio.to_thread(self._sync_list)
        return [self._row_to_record(r).to_dict() for r in rows]

    def _sync_list(self) -> List[sqlite3.Row]:
        with self._connect() as conn:
            cur = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} '
                'ORDER BY COALESCE(last_used_at, updated_at) DESC'
            )
            return list(cur.fetchall())

    async def get_session(self, session_db_id: str) -> Optional[Dict[str, Any]]:
        """Return a single record by primary key, or ``None``."""
        await self.initialise()
        row = await asyncio.to_thread(self._sync_get, session_db_id)
        return self._row_to_record(row).to_dict() if row else None

    def _sync_get(self, session_db_id: str) -> Optional[sqlite3.Row]:
        with self._connect() as conn:
            cur = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} WHERE id = ?',
                (session_db_id,),
            )
            return cur.fetchone()

    async def create_session(
        self, payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Insert a new record. Raises :class:`ValueError` on a duplicate
        ``session_file``; the caller maps that to a user-facing error."""
        await self.initialise()
        record = self._build_record_for_insert(payload)
        async with self._write_lock:
            await asyncio.to_thread(self._sync_insert, record)
        return record.to_dict()

    def _sync_insert(self, record: SessionRecord) -> None:
        with self._connect() as conn:
            try:
                conn.execute(
                    f'INSERT INTO {TABLE_NAME} ('
                    + ', '.join(SESSION_COLUMNS)
                    + ') VALUES ('
                    + ', '.join('?' for _ in SESSION_COLUMNS)
                    + ')',
                    self._record_to_row(record),
                )
            except sqlite3.IntegrityError as exc:
                # UNIQUE constraint on session_file fires here.
                raise ValueError(
                    f'A session with this file already exists: '
                    f'{record.session_file}'
                ) from exc

    async def update_session(
        self, session_db_id: str, patch: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """Apply a partial update. Returns the updated record, or
        ``None`` if the id does not exist."""
        await self.initialise()
        async with self._write_lock:
            updated = await asyncio.to_thread(
                self._sync_update, session_db_id, patch,
            )
        return updated.to_dict() if updated else None

    def _sync_update(
        self, session_db_id: str, patch: Dict[str, Any],
    ) -> Optional[SessionRecord]:
        with self._connect() as conn:
            cur = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} WHERE id = ?',
                (session_db_id,),
            )
            existing = cur.fetchone()
            if existing is None:
                return None

            record = self._row_to_record(existing)
            self._apply_patch(record, patch)
            record.updated_at = int(time.time() * 1000)

            try:
                conn.execute(
                    f'UPDATE {TABLE_NAME} SET '
                    + ', '.join(f'{col} = ?' for col in SESSION_COLUMNS[1:])
                    + ' WHERE id = ?',
                    (*self._record_to_row(record)[1:], session_db_id),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError(
                    f'A session with this file already exists: '
                    f'{record.session_file}'
                ) from exc
        return record

    async def delete_session(self, session_db_id: str) -> bool:
        """Delete a record by id. Returns ``True`` when a row was
        actually removed, ``False`` if the id was unknown."""
        await self.initialise()
        async with self._write_lock:
            removed = await asyncio.to_thread(
                self._sync_delete, session_db_id,
            )
        return removed

    def _sync_delete(self, session_db_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute(
                f'DELETE FROM {TABLE_NAME} WHERE id = ?',
                (session_db_id,),
            )
            return cur.rowcount > 0

    async def touch_last_used(
        self, session_db_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Update ``last_used_at`` to now. Called when a web client
        starts a session so the picker can sort by recency."""
        await self.initialise()
        async with self._write_lock:
            updated = await asyncio.to_thread(
                self._sync_touch, session_db_id,
            )
        return updated.to_dict() if updated else None

    def _sync_touch(self, session_db_id: str) -> Optional[SessionRecord]:
        now = int(time.time() * 1000)
        with self._connect() as conn:
            cur = conn.execute(
                f'UPDATE {TABLE_NAME} SET last_used_at = ? WHERE id = ?',
                (now, session_db_id),
            )
            if cur.rowcount == 0:
                return None
            row = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} WHERE id = ?',
                (session_db_id,),
            ).fetchone()
        return self._row_to_record(row) if row else None

    async def apply_profile_snapshot(
        self, session_db_id: str, profile: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """Persist a dynamic-profile snapshot fetched from Telegram.

        Only the cached display fields (``PROFILE_CACHE_FIELDS``) are
        touched; everything else is preserved. ``profile_synced_at``
        is set to now so the frontend can show a "last refreshed"
        marker."""
        if not profile:
            return None
        await self.initialise()
        async with self._write_lock:
            updated = await asyncio.to_thread(
                self._sync_apply_profile, session_db_id, profile,
            )
        return updated.to_dict() if updated else None

    def _sync_apply_profile(
        self, session_db_id: str, profile: Dict[str, Any],
    ) -> Optional[SessionRecord]:
        with self._connect() as conn:
            cur = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} WHERE id = ?',
                (session_db_id,),
            )
            existing = cur.fetchone()
            if existing is None:
                return None
            record = self._row_to_record(existing)
            for key in PROFILE_CACHE_FIELDS:
                if key not in profile:
                    continue
                value = profile[key]
                # ``None`` is a meaningful clear signal: Telegram may
                # legitimately return no phone / no username on a
                # given account.
                setattr(record, key, value)
            now = int(time.time() * 1000)
            record.profile_synced_at = now
            record.updated_at = now
            conn.execute(
                f'UPDATE {TABLE_NAME} SET '
                + ', '.join(f'{col} = ?' for col in SESSION_COLUMNS[1:])
                + ' WHERE id = ?',
                (*self._record_to_row(record)[1:], session_db_id),
            )
        return record

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _build_record_for_insert(
        self, payload: Dict[str, Any],
    ) -> SessionRecord:
        """Validate an insert payload and turn it into a SessionRecord.

        Raises :class:`ValueError` with a user-facing message when a
        required field is missing or has the wrong shape.
        """
        name = self._require_str(payload, 'name', max_len=_FIELD_LIMITS['name'])
        session_file = self._require_str(
            payload, 'session_file', max_len=_FIELD_LIMITS['session_file'],
        )
        session_file = self._normalise_path(session_file)

        if 'api_data' not in payload:
            raise ValueError('api_data is required')

        # Validate the api_data blob up front so a bad row never
        # reaches the running-session lifecycle. ``parse`` performs
        # the cheap (no-I/O) syntax check; ``resolve`` reads from disk
        # when the value is a path, and ``validate`` enforces required
        # fields.
        api_data = parse_api_data(payload['api_data'])
        api_data.resolve()
        api_data.validate()
        api_data_raw = api_data.raw
        if len(api_data_raw) > _FIELD_LIMITS['api_data']:
            raise ValueError(
                f'api_data exceeds {_FIELD_LIMITS["api_data"]} characters'
            )

        unknown = set(payload.keys()) - WRITABLE_FIELDS
        if unknown:
            raise ValueError(
                f'Unknown field(s): {", ".join(sorted(unknown))}'
            )

        metadata = payload.get('metadata') or {}
        if not isinstance(metadata, dict):
            raise ValueError('metadata must be a JSON object')

        now = int(time.time() * 1000)
        # Seed the cached profile fields from api_data where possible
        # so the picker has something to show before the first dynamic
        # refresh.
        defaults = api_data.derived_profile_fields()

        def _seed(key: str) -> Optional[Any]:
            if key in payload and payload[key] is not None:
                return payload[key]
            return defaults.get(key)

        return SessionRecord(
            id=str(uuid.uuid4()),
            name=name,
            session_file=session_file,
            api_data=api_data_raw,
            phone=self._coerce_optional_str(
                _seed('phone'), 'phone', _FIELD_LIMITS['phone']),
            username=self._coerce_optional_str(
                _seed('username'), 'username', _FIELD_LIMITS['username']),
            first_name=self._coerce_optional_str(
                _seed('first_name'), 'first_name',
                _FIELD_LIMITS['first_name']),
            last_name=self._coerce_optional_str(
                _seed('last_name'), 'last_name',
                _FIELD_LIMITS['last_name']),
            user_id=self._coerce_optional_int(
                _seed('user_id'), 'user_id'),
            is_premium=self._coerce_optional_bool(
                _seed('is_premium'), 'is_premium'),
            avatar=self._coerce_optional_str(
                _seed('avatar'), 'avatar', _FIELD_LIMITS['avatar']),
            proxy_url=self._optional_str(
                payload, 'proxy_url', max_len=_FIELD_LIMITS['proxy_url']),
            notes=self._optional_str(
                payload, 'notes', max_len=_FIELD_LIMITS['notes']),
            metadata=metadata,
            created_at=now,
            updated_at=now,
            last_used_at=None,
            profile_synced_at=None,
        )

    def _apply_patch(
        self, record: SessionRecord, patch: Dict[str, Any],
    ) -> None:
        """Merge a partial update into ``record`` in place."""
        unknown = set(patch.keys()) - WRITABLE_FIELDS
        if unknown:
            raise ValueError(
                f'Unknown field(s): {", ".join(sorted(unknown))}'
            )

        for field_name, value in patch.items():
            if field_name == 'name':
                record.name = self._require_str_value(
                    value, 'name', _FIELD_LIMITS['name'])
            elif field_name == 'session_file':
                record.session_file = self._normalise_path(
                    self._require_str_value(
                        value, 'session_file',
                        _FIELD_LIMITS['session_file'])
                )
            elif field_name == 'api_data':
                api_data = parse_api_data(value)
                api_data.resolve()
                api_data.validate()
                if len(api_data.raw) > _FIELD_LIMITS['api_data']:
                    raise ValueError(
                        f'api_data exceeds {_FIELD_LIMITS["api_data"]} '
                        f'characters'
                    )
                record.api_data = api_data.raw
            elif field_name == 'phone':
                record.phone = self._coerce_optional_str(
                    value, 'phone', _FIELD_LIMITS['phone'])
            elif field_name == 'username':
                record.username = self._coerce_optional_str(
                    value, 'username', _FIELD_LIMITS['username'])
            elif field_name == 'first_name':
                record.first_name = self._coerce_optional_str(
                    value, 'first_name', _FIELD_LIMITS['first_name'])
            elif field_name == 'last_name':
                record.last_name = self._coerce_optional_str(
                    value, 'last_name', _FIELD_LIMITS['last_name'])
            elif field_name == 'user_id':
                record.user_id = self._coerce_optional_int(value, 'user_id')
            elif field_name == 'is_premium':
                record.is_premium = self._coerce_optional_bool(
                    value, 'is_premium')
            elif field_name == 'avatar':
                record.avatar = self._coerce_optional_str(
                    value, 'avatar', _FIELD_LIMITS['avatar'])
            elif field_name == 'proxy_url':
                record.proxy_url = self._coerce_optional_str(
                    value, 'proxy_url', _FIELD_LIMITS['proxy_url'])
            elif field_name == 'notes':
                record.notes = self._coerce_optional_str(
                    value, 'notes', _FIELD_LIMITS['notes'])
            elif field_name == 'metadata':
                if value is None:
                    record.metadata = {}
                elif isinstance(value, dict):
                    record.metadata = value
                else:
                    raise ValueError('metadata must be a JSON object')

    @staticmethod
    def _normalise_path(path_str: str) -> str:
        """Normalise a session file path so the UNIQUE index works
        deterministically regardless of how the frontend formatted the
        argument. We resolve the path against the filesystem when
        possible and fall back to a plain expand/normalise otherwise so
        non-existent paths still produce a stable representation."""
        p = Path(path_str)
        try:
            return str(p.expanduser().resolve())
        except Exception:
            return str(Path(path_str).expanduser())

    @staticmethod
    def _require_str(
        payload: Dict[str, Any], key: str, *, max_len: int,
    ) -> str:
        if key not in payload:
            raise ValueError(f'{key} is required')
        return SessionsDatabase._require_str_value(
            payload[key], key, max_len,
        )

    @staticmethod
    def _require_str_value(value: Any, key: str, max_len: int) -> str:
        if not isinstance(value, str):
            raise ValueError(f'{key} must be a string')
        trimmed = value.strip()
        if not trimmed:
            raise ValueError(f'{key} must not be empty')
        if len(trimmed) > max_len:
            raise ValueError(
                f'{key} exceeds {max_len} characters'
            )
        return trimmed

    @staticmethod
    def _optional_str(
        payload: Dict[str, Any], key: str, *, max_len: int,
    ) -> Optional[str]:
        if key not in payload or payload[key] is None:
            return None
        return SessionsDatabase._coerce_optional_str(
            payload[key], key, max_len,
        )

    @staticmethod
    def _coerce_optional_str(
        value: Any, key: str, max_len: int,
    ) -> Optional[str]:
        if value is None:
            return None
        if not isinstance(value, str):
            # Allow integers / floats to be coerced (Telegram phone
            # numbers can arrive either way); reject everything else
            # so a bad object signal does not silently land in the DB.
            if isinstance(value, (int, float)):
                value = str(value)
            else:
                raise ValueError(f'{key} must be a string')
        trimmed = value.strip()
        if not trimmed:
            return None
        if len(trimmed) > max_len:
            raise ValueError(f'{key} exceeds {max_len} characters')
        return trimmed

    @staticmethod
    def _coerce_optional_int(value: Any, key: str) -> Optional[int]:
        if value is None or value == '':
            return None
        try:
            return int(value)
        except (TypeError, ValueError):
            raise ValueError(f'{key} must be an integer')

    @staticmethod
    def _coerce_optional_bool(value: Any, key: str) -> Optional[bool]:
        if value is None:
            return None
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return bool(value)
        if isinstance(value, str):
            lowered = value.strip().lower()
            if lowered in ('true', '1', 'yes', 'y'):
                return True
            if lowered in ('false', '0', 'no', 'n', ''):
                return False
        raise ValueError(f'{key} must be a boolean')

    @staticmethod
    def _row_to_record(row: sqlite3.Row) -> SessionRecord:
        metadata_raw = row['metadata_json']
        try:
            metadata = json.loads(metadata_raw) if metadata_raw else {}
        except (TypeError, ValueError):
            metadata = {}
        return SessionRecord(
            id=row['id'],
            name=row['name'],
            session_file=row['session_file'],
            api_data=row['api_data'] or '{}',
            phone=row['phone'],
            username=row['username'],
            first_name=row['first_name'],
            last_name=row['last_name'],
            user_id=row['user_id'],
            is_premium=(bool(row['is_premium'])
                        if row['is_premium'] is not None else None),
            avatar=row['avatar'],
            proxy_url=row['proxy_url'],
            notes=row['notes'],
            metadata=metadata if isinstance(metadata, dict) else {},
            created_at=row['created_at'],
            updated_at=row['updated_at'],
            last_used_at=row['last_used_at'],
            profile_synced_at=row['profile_synced_at'],
        )

    @staticmethod
    def _record_to_row(record: SessionRecord) -> tuple:
        return (
            record.id, record.name, record.session_file, record.api_data,
            record.phone, record.username, record.first_name, record.last_name,
            record.user_id,
            (None if record.is_premium is None else int(record.is_premium)),
            record.avatar,
            record.proxy_url, record.notes,
            json.dumps(record.metadata) if record.metadata else None,
            record.created_at, record.updated_at,
            record.last_used_at, record.profile_synced_at,
        )

    # ------------------------------------------------------------------
    # Bulk helpers — used by ``web_init`` to resolve a list of ids in
    # one round-trip rather than N queries.
    # ------------------------------------------------------------------

    async def get_many(
        self, session_db_ids: Iterable[str],
    ) -> List[Dict[str, Any]]:
        """Fetch several records by id. Unknown ids are silently
        skipped — the caller distinguishes "session not found" from
        "session known but inactive" itself."""
        ids = [sid for sid in session_db_ids if isinstance(sid, str) and sid]
        if not ids:
            return []
        await self.initialise()
        rows = await asyncio.to_thread(self._sync_get_many, ids)
        return [self._row_to_record(r).to_dict() for r in rows]

    def _sync_get_many(self, ids: List[str]) -> List[sqlite3.Row]:
        placeholders = ', '.join('?' for _ in ids)
        with self._connect() as conn:
            cur = conn.execute(
                f'SELECT {", ".join(SESSION_COLUMNS)} '
                f'FROM {TABLE_NAME} WHERE id IN ({placeholders})',
                ids,
            )
            return list(cur.fetchall())
