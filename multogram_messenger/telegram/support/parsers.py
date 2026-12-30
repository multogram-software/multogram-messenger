"""Reading the parameters of a request: flags, numbers, lists, dates."""

from __future__ import annotations

from typing import Any, Dict, List, Optional


def parse_bool(value: Any, default: bool = False) -> bool:
    """Permissive bool parser used by message-action handlers.

    Accepts booleans, ints, and the typical truthy/falsy strings the
    frontend sends (``"true"``/``"false"``, ``"1"``/``"0"``,
    ``"yes"``/``"no"``, ``"on"``/``"off"``). Falls back to ``default``
    for anything unrecognised so a typo never silently flips the
    action's behaviour.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        v = value.strip().lower()
        if v in ('true', '1', 'yes', 'on'):
            return True
        if v in ('false', '0', 'no', 'off', ''):
            return False
    return default


def parse_int_list(value: Any) -> Optional[List[int]]:
    """Parse a comma-separated string / list / single int into a
    ``list[int]``. Returns ``None`` when the input is empty so the
    caller can distinguish "no value" from "empty list".
    """
    if value is None or value == '':
        return None
    if isinstance(value, int):
        return [value]
    if isinstance(value, str):
        parts = [p.strip() for p in value.split(',') if p.strip()]
        try:
            return [int(p) for p in parts] or None
        except ValueError:
            return None
    if isinstance(value, (list, tuple)):
        try:
            out = [int(v) for v in value]
        except (TypeError, ValueError):
            return None
        return out or None
    return None


def parse_selection(value: Any) -> Optional[List[str]]:
    """Parse a multi-choice control into the list of tokens it selected.

    The frontend hands a multi-select over as one comma-separated string
    (or, from the interface snapshot, as a list). Every consumer wants the
    same thing: the tokens, trimmed, without the empties. Returns ``None``
    for empty input so a caller can tell "nothing selected, apply the
    default" from "an explicit empty selection".
    """
    if value is None or value == '':
        return None
    if isinstance(value, str):
        parts = [p.strip() for p in value.split(',') if p.strip()]
        return parts or None
    if isinstance(value, (list, tuple)):
        parts = [str(v).strip() for v in value if str(v).strip()]
        return parts or None
    text = str(value).strip()
    return [text] if text else None


def parse_keywords(value: Any) -> Optional[List[str]]:
    """Parse the keyword selector into the ``list[str]`` the actions declare.

    The frontend exposes one comma-separated text field, while the message
    lookup (:func:`actions.reply_message._find_message`) iterates the value
    and requires every entry to appear in the message text. Handed the raw
    string it iterates CHARACTERS, so an unrelated message that merely uses
    the same letters scores as a full match and the wrong post gets
    commented on. Splitting here keeps the action layer honest to its
    declared signature. Returns ``None`` for empty input so callers can
    tell "no keyword filter" from "a filter that matched nothing".
    """
    return parse_selection(value)


def parse_message_id(params: Dict[str, Any]) -> int:
    """Read the single target message id from a params dict.

    The action layer uses the short ``msg_id`` name, while the frontend
    labels the field ``message_id``. Accept either (``msg_id`` wins when
    both are present) so a comment / reply / reaction that only carries
    ``message_id`` still resolves its target post. Returns ``0`` when no
    id is supplied or the value is not a valid integer — matching the
    ``int(... or 0)`` "absent message id" convention the handlers use.
    """
    raw = params.get('msg_id')
    if raw is None or raw == '':
        raw = params.get('message_id')
    try:
        return int(raw or 0)
    except (TypeError, ValueError):
        return 0


def parse_post_date(params: Dict[str, Any]) -> Any:
    """Read the ``date`` criterion of a message lookup from a params dict.

    Kept as the lookup takes it (actions.reply_message.post_date_window): a
    Unix timestamp as an int, or the text of a calendar day (``YYYY-MM-DD``,
    what a date field holds). ``int()`` of the day refused it, so a lookup by
    a picked date failed before it read a message. Returns ``0`` when no date
    is given.
    """
    raw = params.get('date')
    if raw is None or raw == '' or raw == 0 or isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        return int(raw)
    text = str(raw).strip()
    if not text:
        return 0
    return int(text) if text.lstrip('-').isdigit() else text


class SupportParsersMixin:
    """Instance-level surface for the parsing helpers.

    Shared by every request handler (``self._parse_bool``,
    ``self._parse_int_list``, ...).
    """

    @staticmethod
    def _parse_bool(value: Any, default: bool = False) -> bool:
        return parse_bool(value, default=default)

    @staticmethod
    def _parse_int_list(value: Any) -> Optional[List[int]]:
        return parse_int_list(value)

    @staticmethod
    def _parse_message_id(params: Dict[str, Any]) -> int:
        return parse_message_id(params)

    @staticmethod
    def _parse_keywords(value: Any) -> Optional[List[str]]:
        return parse_keywords(value)

    @staticmethod
    def _parse_post_date(params: Dict[str, Any]) -> Any:
        return parse_post_date(params)

    @staticmethod
    def _parse_selection(value: Any) -> Optional[List[str]]:
        return parse_selection(value)
