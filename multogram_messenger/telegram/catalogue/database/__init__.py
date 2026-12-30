"""SQLite-backed persistence for the Telegram web client.

The web client persists its known sessions (display name, session file
path, optional device profile / proxy / phone) in a local SQLite
database so the frontend can manage them across restarts without
reading the filesystem directly.

Public entry points are :class:`SessionsDatabase` (CRUD + validation
hooks) and the dataclass :class:`SessionRecord`.
"""
