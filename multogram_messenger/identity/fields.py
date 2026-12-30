"""The spellings session data comes in.

The ``.json`` files kept beside sessions are written by many tools, and the
same value has a different name in each: ``device`` / ``deviceModel`` /
``model``, ``sdk`` / ``system_version``, ``api_id`` / ``app_id``. Every field is
read through these tables, the first non-empty name wins.
"""

from __future__ import annotations

from datetime import datetime
from importlib import resources
from typing import Any, Dict, Optional, Tuple
from zoneinfo import ZoneInfo

PROFILE_FIELD_ALIASES = {
    'app_id':           ('app_id', 'api_id', 'appId', 'apiId'),
    'app_hash':         ('app_hash', 'api_hash', 'appHash', 'apiHash'),
    'device_model':     ('device_model', 'device', 'deviceModel', 'model'),
    'system_version':   ('system_version', 'sdk', 'systemVersion', 'system',
                         'os', 'os_version'),
    'app_version':      ('app_version', 'appVersion', 'version'),
    'system_lang_code': ('system_lang_code', 'system_lang_pack',
                         'systemLangCode', 'systemLangPack'),
    'lang_pack':        ('lang_pack', 'langPack'),
    'lang_code':        ('lang_code', 'langCode'),
}

#: A zone name wins over a stored offset: the offset it gives is the one in
#: force now, daylight saving included.
TIMEZONE_NAME_KEYS = ('device_timezone', 'timezone', 'timeZone', 'tz')
TIMEZONE_OFFSET_KEYS = ('timezone_offset', 'tz_offset', 'timezoneOffset')

#: The account's country (ISO 3166-1 alpha-2): its clock when no other is given.
COUNTRY_KEYS = ('alpha_2', 'country', 'country_code', 'cc', 'countryCode')

#: One locale tag ("es-CO") in place of ``lang_code`` + ``system_lang_code``.
LOCALE_KEYS = ('locale',)

LAYER_KEYS = ('layer', 'tl_layer', 'tlLayer')


def first_value(data: Dict[str, Any], keys: Tuple[str, ...]) -> Any:
    for key in keys:
        value = data.get(key)
        if value is not None and value != '':
            return value
    return None


def pick(data: Dict[str, Any], field: str) -> str:
    value = first_value(data, PROFILE_FIELD_ALIASES[field])
    return '' if value is None else str(value).strip()


def locale_codes(data: Dict[str, Any]) -> Optional[Tuple[str, str]]:
    """``(lang_code, system_lang_code)`` read from a locale tag, or None."""
    value = first_value(data, LOCALE_KEYS)
    if not isinstance(value, str):
        return None
    tag = value.strip().replace('_', '-').lower()
    language = tag.split('-', 1)[0]
    if language.isalpha() and 2 <= len(language) <= 3:
        return language, tag
    return None


def stated_layer(data: Dict[str, Any]) -> Optional[int]:
    """The layer the data states. Whether it can be spoken: ``layers.table``."""
    try:
        return int(first_value(data, LAYER_KEYS)) or None
    except (TypeError, ValueError):
        return None


def timezone_offset_of(data: Dict[str, Any]) -> Optional[int]:
    """Seconds east of UTC of the clock the data states, or None."""
    for key in TIMEZONE_NAME_KEYS:
        offset = _zone_offset(data.get(key))
        if offset is not None:
            return offset
    value = first_value(data, TIMEZONE_OFFSET_KEYS)
    try:
        if value is not None and not isinstance(value, bool):
            return int(value)
    except (TypeError, ValueError):
        pass
    return _zone_offset(_country_zone(first_value(data, COUNTRY_KEYS)))


def _zone_offset(name: Any) -> Optional[int]:
    if not isinstance(name, str) or not name.strip():
        return None
    try:
        now = datetime.now(ZoneInfo(name.strip()))
    except Exception:                               # not a zone this system knows
        return None
    return int(now.utcoffset().total_seconds())


def _country_zone(code: Any) -> Optional[str]:
    """The first zone the time zone database lists for a country."""
    if not isinstance(code, str) or len(code.strip()) != 2:
        return None
    try:
        table = resources.files('tzdata').joinpath('zoneinfo', 'zone.tab')
        lines = table.read_text(encoding='utf-8').splitlines()
    except (ModuleNotFoundError, OSError):
        return None
    prefix = code.strip().upper() + '\t'
    return next((l.split('\t')[2] for l in lines if l.startswith(prefix)), None)
