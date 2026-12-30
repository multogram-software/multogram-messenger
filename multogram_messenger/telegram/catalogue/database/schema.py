"""SQLite schema for the web client's sessions store.

The database is intentionally small: it only records session metadata
the frontend needs to render a session picker and the parameters
required to start the underlying MTProto session. The actual
``.session`` file (with the auth_key blob) is referenced by absolute
path and is never copied into the database.

The single canonical source for device-profile parameters is the
``api_data`` column — see ``api_data.py`` for the
parsing / resolution rules. Profile-derived fields like ``phone`` /
``username`` / ``first_name`` / ``last_name`` are cached display values
that the web layer refreshes after every successful session start.

Schema is versioned via ``PRAGMA user_version``. Every migration step
is a plain SQL statement appended to :data:`MIGRATIONS`; the database
loader applies missing steps in order on open.
"""

from __future__ import annotations


# Current and legacy table names. The legacy name is migrated to the
# current one in :meth:`SessionsDatabase._migrate_legacy_table`.
TABLE_NAME = 'sessions'
LEGACY_TABLE_NAME = 'web_sessions'


# Baseline table creation. Splits off the indexes (see
# :data:`SCHEMA_INDEX_SQL`) so the column reconciler in the DAO can run
# between them — indexes that reference newly-added columns would
# otherwise fail on databases created against an older schema revision.
SCHEMA_SQL = f"""
CREATE TABLE IF NOT EXISTS {TABLE_NAME} (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    session_file      TEXT NOT NULL,

    -- API data — required for safe session start. Stored verbatim as
    -- a TEXT blob; one of:
    --   * a path to a JSON file (relative paths resolve against the
    --     messenger's sessions folder)
    --   * an inline JSON object (string starting with '{{')
    -- Parsed on every read via ``ApiData.resolve``.
    api_data          TEXT NOT NULL,

    -- Cached display fields. Populated by the dynamic profile fetch
    -- that runs after the session starts; the web client may also seed
    -- them manually for the picker. None of these are required for the
    -- session to start.
    phone             TEXT,
    username          TEXT,
    first_name        TEXT,
    last_name         TEXT,
    user_id           INTEGER,
    is_premium        INTEGER,
    avatar            TEXT,

    proxy_url         TEXT,
    notes             TEXT,
    metadata_json     TEXT,

    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    last_used_at      INTEGER,
    profile_synced_at INTEGER
);
"""


# Indexes — created after the column reconciler has run so columns
# added retroactively are guaranteed to exist by the time CREATE INDEX
# references them. All entries use IF NOT EXISTS so the script stays
# idempotent.
SCHEMA_INDEX_SQL = f"""
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_file
    ON {TABLE_NAME}(session_file);

CREATE INDEX IF NOT EXISTS idx_sessions_name
    ON {TABLE_NAME}(name);

CREATE INDEX IF NOT EXISTS idx_sessions_created
    ON {TABLE_NAME}(created_at);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
    ON {TABLE_NAME}(user_id);
"""


# Ordered list of post-baseline migrations. Each entry is applied once
# when ``PRAGMA user_version`` is below its 1-based index. Append-only.
# The legacy ``web_sessions`` rename is handled out-of-band by
# :meth:`SessionsDatabase._migrate_legacy_table` because it has to run
# before any CREATE TABLE / CREATE INDEX statement references the
# renamed table.
MIGRATIONS: list[str] = []
