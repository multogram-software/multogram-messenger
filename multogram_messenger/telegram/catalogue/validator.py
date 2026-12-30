"""Validation helpers for the web client's session catalogue.

The validator answers three questions cheaply, without paying for a
full MTProto connect:

1. **File-level**: does ``session_file`` exist, look like a Telegram
   ``.session`` blob (or a tdata folder / .tdata file), and have a
   non-empty body?
2. **API-data**: is ``api_data`` either a readable JSON file path or a
   syntactically valid inline JSON object, and does it carry the
   required fields (``app_id``, ``device_model``, ``system_version``,
   ``app_version``)?
3. **Metadata-level**: are the optional cached display fields
   (``phone``, ``username``, ...) shaped correctly?

A heavyweight authorisation check would require a real
``initConnection``, so it lives on the ``start_session`` path instead.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

from multogram_messenger.telegram.catalogue.api_data import (
    ApiData, parse_api_data,
)


# Smallest tdesktop ``.session`` blob ever produced is ~256 bytes; if a
# file is shorter than this it cannot be a real session.
_MIN_SESSION_BYTES = 200


@dataclass
class ValidationReport:
    """Structured result returned by :class:`SessionValidator`."""

    ok: bool
    session_file: str
    format: Optional[str] = None  # 'session' | 'tdata' | 'unknown'
    size_bytes: int = 0
    exists: bool = False
    api_data_kind: Optional[str] = None  # 'path' | 'inline'
    api_data_path: Optional[str] = None  # only when kind == 'path'
    api_data_fields: List[str] = field(default_factory=list)
    # The proxy the descriptor carries, for the account form to offer.
    proxy: Optional[Dict[str, Any]] = None
    proxy_unreadable: bool = False  # one is named, but it cannot be used
    errors: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            'ok': self.ok,
            'session_file': self.session_file,
            'format': self.format,
            'size_bytes': self.size_bytes,
            'exists': self.exists,
            'api_data_kind': self.api_data_kind,
            'api_data_path': self.api_data_path,
            'api_data_fields': list(self.api_data_fields),
            'proxy': self.proxy,
            'proxy_unreadable': self.proxy_unreadable,
            'errors': list(self.errors),
            'warnings': list(self.warnings),
        }


class SessionValidator:
    """Cheap, filesystem-only session validation."""

    @classmethod
    async def validate(
        cls, payload: Dict[str, Any],
    ) -> ValidationReport:
        """Validate the ``session_file``, ``api_data``, and optional
        metadata in a payload. Runs the filesystem probes on a worker
        thread so slow disks cannot stall the event loop.
        """
        session_file = (payload.get('session_file') or '').strip()
        if not session_file:
            return ValidationReport(
                ok=False,
                session_file='',
                errors=['session_file is required'],
            )

        # The same reading of the path as the start uses, so both agree on
        # what "this file" means.
        from multogram_messenger import paths

        path = Path(session_file)
        if not path.is_absolute():
            path = paths.SESSIONS_DIR / session_file
        try:
            resolved = path.expanduser().resolve()
        except Exception:
            resolved = path

        report = await asyncio.to_thread(cls._probe_filesystem, resolved)
        await cls._validate_api_data(payload, report)
        cls._validate_metadata(payload, report)
        return report

    @staticmethod
    def _probe_filesystem(path: Path) -> ValidationReport:
        report = ValidationReport(ok=True, session_file=str(path))
        if not path.exists():
            report.ok = False
            report.exists = False
            report.errors.append(f'Session file not found: {path}')
            return report

        report.exists = True

        if path.is_dir():
            report.ok = False
            report.errors.append(f'This is a folder, not a session file: {path}')
            return report

        # Plain ``.session`` file path.
        try:
            stat = path.stat()
        except OSError as exc:
            report.ok = False
            report.errors.append(f'Cannot stat file: {exc}')
            return report

        report.size_bytes = stat.st_size
        if stat.st_size == 0:
            report.ok = False
            report.errors.append('Session file is empty')
            return report
        if stat.st_size < _MIN_SESSION_BYTES:
            report.warnings.append(
                f'Session file is suspiciously small '
                f'({stat.st_size} bytes)'
            )

        suffix = path.suffix.lower()
        if suffix == '.session':
            report.format = 'session'
        else:
            report.format = 'unknown'
            report.warnings.append(
                f'Unrecognised file extension: {suffix or "(none)"}'
            )
        return report

    @staticmethod
    async def _validate_api_data(
        payload: Dict[str, Any], report: ValidationReport,
    ) -> None:
        """Validate the ``api_data`` payload field. Failures are
        appended to ``report.errors`` and flip ``report.ok`` so the
        caller surfaces them alongside the filesystem probe.

        When ``api_data`` is absent the validator reports a single
        ``api_data is required`` error — this column is mandatory for
        a safe session start (see schema docstring)."""
        if 'api_data' not in payload or payload['api_data'] is None:
            report.ok = False
            report.errors.append('api_data is required')
            return

        try:
            api_data: ApiData = parse_api_data(payload['api_data'])
        except ValueError as exc:
            report.ok = False
            report.errors.append(str(exc))
            return
        report.api_data_kind = api_data.kind

        # File reads happen on a worker thread so a slow disk never
        # stalls the asyncio loop.
        try:
            await asyncio.to_thread(api_data.resolve)
        except ValueError as exc:
            report.ok = False
            report.errors.append(str(exc))
            return
        if api_data.kind == 'path':
            report.api_data_path = api_data.resolved_path

        try:
            report.proxy = api_data.proxy()
        except ValueError:
            report.proxy_unreadable = True

        try:
            api_data.validate()
        except ValueError as exc:
            report.ok = False
            report.errors.append(str(exc))
            return
        report.api_data_fields = sorted(api_data.data.keys())

    @staticmethod
    def _validate_metadata(
        payload: Dict[str, Any], report: ValidationReport,
    ) -> None:
        """Sanity-check the optional cached display fields. Failures
        are appended to ``report.errors`` so the caller can surface
        them alongside the filesystem probe."""

        def _check_str(key: str, max_len: int) -> None:
            value = payload.get(key)
            if value is None:
                return
            if not isinstance(value, str):
                report.ok = False
                report.errors.append(f'{key} must be a string')
                return
            if len(value) > max_len:
                report.ok = False
                report.errors.append(
                    f'{key} exceeds {max_len} characters'
                )

        _check_str('proxy_url', 1024)
        _check_str('phone', 64)
        _check_str('username', 64)
        _check_str('first_name', 128)
        _check_str('last_name', 128)
