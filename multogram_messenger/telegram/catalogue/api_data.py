"""API-data parsing and validation.

``api_data`` is the catalogue field that carries the device-profile
parameters the MTProto stack needs to start a session safely
(``app_id``, ``app_hash``, ``device_model``, ``system_version``,
``app_version``, ...). The web client may supply it in three shapes:

1. **A path to a JSON file.** Relative paths resolve against the
   messenger's sessions folder. The file is read every time the
   session is started so external tools can update it without touching
   the catalogue row.
2. **An inline JSON object.** Stored verbatim as a string starting
   with ``{`` so the SQLite column round-trips the user's exact bytes.
3. **A native Python dict.** Used by callers building the payload
   programmatically; serialised to a canonical JSON string before
   storage.

The catalogue persists whatever form the user supplied (a path stays a
path, inline JSON stays JSON) so updates remain idempotent.
:class:`ApiData` is the canonical view: it knows how to resolve any
stored value into a dict and how to translate that dict into the
parameter shape ``_handle_start_session`` expects.

Descriptors arrive in whichever dialect produced them — an exporter that
writes ``device`` / ``sdk`` describes the same account as one that writes
``device_model`` / ``system_version``. Resolution runs every field
through :data:`PROFILE_FIELD_ALIASES`, the table the profile builder
itself uses, so the catalogue accepts exactly the descriptors the
MTProto layer downstream can already read.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from multogram_messenger.identity.fields import (
    COUNTRY_KEYS, LAYER_KEYS, LOCALE_KEYS, PROFILE_FIELD_ALIASES,
    TIMEZONE_NAME_KEYS, TIMEZONE_OFFSET_KEYS,
)


# Required fields without which the MTProto handshake cannot run
# safely. A session file was created under one device fingerprint and
# has to be resumed under the same one, so these stay mandatory even
# though the profile builder would happily default them. The validator
# surfaces missing keys as ``INVALID_PARAM`` before a session ever opens
# a TCP socket — but only after alias resolution, so a descriptor is
# refused for genuinely lacking a value, never for spelling it
# differently.
REQUIRED_API_FIELDS = ('app_id', 'device_model', 'system_version',
                       'app_version')


# Optional fields we hand through to ``_handle_start_session`` when
# present in the API data. Unknown keys are ignored — the upstream
# profile builder validates names again. The clock, the locale, the
# account's country and the protocol layer are handed through in every
# spelling the profile builder reads them in (a zone name, an offset, a
# locale tag, an alpha-2 country, a stated layer), so a Desktop
# session's ``lang_pack`` and a country-only clock reach the builder.
OPTIONAL_API_FIELDS = (
    'app_hash', 'system_lang_pack', 'system_lang_code',
    'lang_pack', 'lang_code',
    'installer_id', 'package_id',
    'cer_fingerprint', 'cert_sha256', 'reg_id',
) + (TIMEZONE_NAME_KEYS + TIMEZONE_OFFSET_KEYS + LOCALE_KEYS + LAYER_KEYS
     + COUNTRY_KEYS)


# Profile fields the dynamic-fetch step is allowed to overwrite in the
# catalogue row. Everything else (proxy, notes, metadata) is left
# untouched so a refresh never trashes user-set values.
PROFILE_CACHE_FIELDS = (
    'phone', 'username', 'first_name', 'last_name',
    'user_id', 'is_premium', 'avatar',
)


# Accepted source keys for each cached display field, in the same shape
# and spirit as :data:`PROFILE_FIELD_ALIASES`. The device fields decide
# whether a session can connect at all, so their dialects were handled
# long ago; these only decide what the account picker shows before the
# first dynamic refresh, which is why a descriptor written in camelCase
# used to land in the catalogue with every name column empty.
CACHE_FIELD_ALIASES = {
    'phone':      ('phone', 'phone_number', 'phoneNumber'),
    'username':   ('username', 'user_name', 'userName'),
    'first_name': ('first_name', 'firstName'),
    'last_name':  ('last_name', 'lastName'),
    'avatar':     ('avatar', 'photo', 'profile_photo'),
    'user_id':    ('user_id', 'userId', 'id'),
    'is_premium': ('is_premium', 'isPremium', 'premium'),
}


# Spellings of a proxy's parts that ``ProxyConfig`` does not read itself:
# exporters name them after the library they were written for.
_PROXY_FIELD_ALIASES = {
    'type': ('type', 'protocol', 'scheme', 'proxy_type'),
    'host': ('host', 'hostname', 'addr', 'address', 'ip', 'server'),
    'username': ('username', 'user', 'login'),
    'password': ('password', 'pass'),
}

# The parts in the order PySocks and Telethon list them; a proxy stored as
# a list may end early, and some leave ``rdns`` out.
_PROXY_PARTS = ('type', 'host', 'port', 'rdns', 'username', 'password')

# The numbers exporters store the types as: PySocks's, and 0 for http.
_PROXY_TYPE_NUMBERS = {'0': 'http', '1': 'socks4', '2': 'socks5', '3': 'http'}

# What a catalogue entry can be given: the types the account form offers.
_PROXY_TYPES = {'socks5': 'socks5', 'socks5h': 'socks5',
                'http': 'http', 'https': 'http'}


@dataclass
class ApiData:
    """Resolved view of the ``api_data`` column.

    ``raw`` holds whatever the user supplied (path string or JSON
    string) so the catalogue can persist it verbatim. ``data`` is the
    parsed dict — always populated after :meth:`resolve` succeeds.
    """

    raw: str
    kind: str  # 'path' | 'inline'
    data: Dict[str, Any] = field(default_factory=dict)
    resolved_path: Optional[str] = None

    @classmethod
    def parse(cls, value: Any) -> 'ApiData':
        """Detect the input shape and return a normalised
        :class:`ApiData`. Does **not** read from disk — call
        :meth:`resolve` for that.

        Raises :class:`ValueError` when the value is empty, the wrong
        type, or syntactically broken JSON.
        """
        if value is None:
            raise ValueError('api_data is required')

        if isinstance(value, dict):
            # Native dict → store as canonical JSON string.
            return cls(
                raw=json.dumps(value, ensure_ascii=False),
                kind='inline',
                data=dict(value),
            )

        if not isinstance(value, str):
            raise ValueError('api_data must be a string or JSON object')

        trimmed = value.strip()
        if not trimmed:
            raise ValueError('api_data must not be empty')

        # Heuristic: a JSON object always begins with '{'. Anything
        # else is treated as a filesystem path. Arrays / bare scalars
        # are rejected — the schema requires an object body.
        if trimmed[0] == '{':
            try:
                parsed = json.loads(trimmed)
            except json.JSONDecodeError as exc:
                raise ValueError(
                    f'api_data is not valid JSON: {exc.msg} '
                    f'(line {exc.lineno}, col {exc.colno})'
                ) from exc
            if not isinstance(parsed, dict):
                raise ValueError('api_data JSON body must be an object')
            return cls(
                raw=json.dumps(parsed, ensure_ascii=False),
                kind='inline',
                data=parsed,
            )

        if trimmed[0] == '[':
            raise ValueError(
                'api_data must be an object, not an array'
            )

        # Filesystem path — store the user-supplied value verbatim so
        # relative paths keep working if the data folder is moved. The
        # canonical absolute form is recomputed at ``resolve`` time.
        return cls(raw=trimmed, kind='path')

    def resolve(self) -> Dict[str, Any]:
        """Materialise ``data`` and return it.

        For ``kind='inline'`` this is a no-op (the dict is already on
        the instance). For ``kind='path'`` the JSON file is read every
        call so external tools can update it without invalidating the
        catalogue row. Raises :class:`ValueError` on I/O / parse
        errors.
        """
        if self.kind == 'inline':
            return self.data

        from multogram_messenger import paths

        path = Path(self.raw)
        if not path.is_absolute():
            path = paths.SESSIONS_DIR / self.raw
        try:
            resolved = path.expanduser().resolve()
        except Exception:
            resolved = path.expanduser()
        self.resolved_path = str(resolved)

        if not resolved.exists():
            raise ValueError(
                f'api_data file not found: {resolved}'
            )
        if not resolved.is_file():
            raise ValueError(
                f'api_data path is not a file: {resolved}'
            )

        try:
            text = resolved.read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError) as exc:
            raise ValueError(
                f'Cannot read api_data file: {exc}'
            ) from exc

        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f'api_data file is not valid JSON: {exc.msg} '
                f'(line {exc.lineno}, col {exc.colno})'
            ) from exc

        if not isinstance(parsed, dict):
            raise ValueError(
                'api_data file must contain a JSON object'
            )
        self.data = parsed
        return parsed

    def normalize(self) -> None:
        """Fill canonical field names from the dialect the descriptor
        actually uses.

        A value already stored under its canonical name always wins;
        otherwise the first non-empty alias from
        :data:`PROFILE_FIELD_ALIASES` is copied onto the canonical key.
        The alias keys are left in place so ``raw`` keeps round-tripping
        the user's exact bytes.

        Idempotent — running it twice changes nothing, which matters
        because ``kind='path'`` descriptors are re-read from disk on
        every :meth:`resolve`.
        """
        for canonical, aliases in PROFILE_FIELD_ALIASES.items():
            if _has_value(self.data.get(canonical)):
                continue
            value = _first_value(self.data, aliases)
            if value is not None:
                self.data[canonical] = value

    def validate(self) -> None:
        """Raise :class:`ValueError` when the resolved data is missing
        any required field. ``resolve`` must have been called first.

        Runs :meth:`normalize` first so the check is about which values
        the descriptor carries, not about which names it uses for them.
        """
        if not self.data:
            self.resolve()

        self.normalize()

        missing = [
            field for field in REQUIRED_API_FIELDS
            if not _has_value(self.data.get(field))
        ]
        if missing:
            raise ValueError(
                f'api_data is missing required field(s): '
                f'{", ".join(missing)}'
            )

        # Coerce app_id to int up front so the start path doesn't have
        # to repeat the work; everything else stays in the user's
        # original type.
        try:
            self.data['app_id'] = int(self.data['app_id'])
        except (TypeError, ValueError) as exc:
            raise ValueError(
                f'api_data.app_id must be an integer: {exc}'
            ) from exc

    def to_start_params(self) -> Dict[str, Any]:
        """Translate the resolved data into the parameter shape
        :meth:`_handle_start_session` expects.

        The optional ``twoFA`` field is dropped — it has no
        meaning during the initial connect.
        """
        if not self.data:
            self.resolve()
        self.validate()

        params: Dict[str, Any] = {}
        for key in REQUIRED_API_FIELDS:
            params[key] = self.data[key]
        for key in OPTIONAL_API_FIELDS:
            if key in self.data and _has_value(self.data[key]):
                params[key] = self.data[key]

        # Expose the source for diagnostics. Not consumed downstream.
        if self.kind == 'path' and self.resolved_path:
            params['_api_data_source'] = self.resolved_path
        else:
            params['_api_data_source'] = 'inline'
        return params

    def derived_profile_fields(self) -> Dict[str, Any]:
        """Return the subset of resolved ``api_data`` that maps onto
        the cached display fields.

        Used on insert to seed the catalogue row with whatever the
        user already knows about the account so the picker is useful
        before the first dynamic refresh runs. Every field is resolved
        through :data:`CACHE_FIELD_ALIASES`, so a descriptor naming them
        in another dialect seeds the row just as well.
        """
        if not self.data:
            try:
                self.resolve()
            except ValueError:
                return {}
        out: Dict[str, Any] = {}
        for key in ('phone', 'username', 'first_name',
                    'last_name', 'avatar'):
            value = _first_value(self.data, CACHE_FIELD_ALIASES[key])
            if value is not None:
                out[key] = value

        user_id = _first_value(self.data, CACHE_FIELD_ALIASES['user_id'])
        if user_id is not None:
            try:
                out['user_id'] = int(user_id)
            except (TypeError, ValueError):
                pass

        is_premium = _first_value(self.data, CACHE_FIELD_ALIASES['is_premium'])
        if isinstance(is_premium, bool):
            out['is_premium'] = is_premium
        return out

    def proxy(self) -> Optional[Dict[str, Any]]:
        """The proxy the descriptor carries, or ``None`` when it names none:
        its ``url``, credentials included, and ``needs_login`` -- the
        descriptor says the proxy asks for a login but does not give it,
        as one written from :meth:`ProxyConfig.summary` does.

        Only a suggestion for the account form: a session connects through
        the proxy of its catalogue entry, never through this one. Raises
        :class:`ValueError` when a proxy is named but cannot be used; the
        message holds no part of it.
        """
        from multogram_messenger.telegram.tgnet.proxy import ProxyConfig

        value = (self.data.get('proxy') or self.data.get('proxy_url')
                 or {part: self.data.get(f'proxy_{part}')
                     for part in _PROXY_PARTS})
        if isinstance(value, (list, tuple)):
            value = list(value)
            if len(value) > 3 and not isinstance(value[3], bool):
                value.insert(3, None)
            value = dict(zip(_PROXY_PARTS, value))
        asks_login = False
        if isinstance(value, dict):
            asks_login = value.get('auth') is True
            value = _proxy_from_dict(value)
        try:
            config = ProxyConfig.from_params({
                'proxy': value,
                'proxy_enabled': self.data.get('proxy_enabled'),
            })
        except (TypeError, ValueError):
            raise ValueError('the proxy cannot be read') from None
        if config is None:
            return None
        if config.type not in _PROXY_TYPES:
            raise ValueError('the proxy type is not supported')
        config.type = _PROXY_TYPES[config.type]
        return {'url': config.to_url(),
                'needs_login': asks_login and not config.username}


def parse_api_data(value: Any) -> ApiData:
    """Module-level convenience that mirrors :meth:`ApiData.parse`."""
    return ApiData.parse(value)


def parse_self_info(self_info: Dict[str, Any]) -> Dict[str, Any]:
    """Extract the cached profile fields from a ``get_self_info``
    response.

    The MTProto parser returns ``{"ok": True, "user": {...}, "full":
    {...}}`` where ``user`` carries ``id``, ``first_name``,
    ``last_name``, ``username``, ``phone`` and the account flags, and
    ``full`` what the UserFull adds. The fields the catalogue caches are
    surfaced, plus live details for the client to show and never stored:
    ``profile_photo`` (the descriptor of the current photo), ``about``,
    ``birthday``, ``personal_channel``, ``is_verified``, and — when the
    action reports them — the session's ``dc_id`` and ``device``.
    """
    user = (self_info.get('user') if isinstance(self_info, dict) else None)
    if not isinstance(user, dict):
        return {}

    out: Dict[str, Any] = {}
    if _has_value(user.get('id')):
        try:
            out['user_id'] = int(user['id'])
        except (TypeError, ValueError):
            pass
    for key in ('first_name', 'last_name', 'username', 'phone'):
        value = user.get(key)
        if _has_value(value):
            out[key] = value
    # The User parser names the flag ``premium``; ``is_premium`` is the
    # catalogue's name for it.
    is_premium = user.get('is_premium', user.get('premium'))
    if isinstance(is_premium, bool):
        out['is_premium'] = is_premium
    if isinstance(user.get('verified'), bool):
        out['is_verified'] = user['verified']

    full = self_info.get('full') or {}
    if full.get('about') is not None:
        out['about'] = full['about']
    for key in ('birthday', 'personal_channel'):
        if full.get(key):
            out[key] = full[key]
    if self_info.get('dc_id'):
        out['dc_id'] = self_info['dc_id']
    if isinstance(self_info.get('device'), dict):
        out['device'] = self_info['device']

    # The account's current Telegram photo, as an ``avatar`` descriptor
    # the client hands to ``download_media``. Live data only: it is not
    # one of the PROFILE_CACHE_FIELDS (the catalogue's own ``avatar`` is
    # a stored string), so it never reaches the catalogue row.
    from multogram_messenger.telegram.actions._peer_lookup import build_avatar
    profile_photo = build_avatar('user', user.get('id'),
                                 user.get('access_hash'),
                                 user.get('profile_photo'))
    if profile_photo:
        out['profile_photo'] = profile_photo
    return out


def _proxy_from_dict(value: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """A proxy block under the names ``ProxyConfig`` reads. A block without
    a host is an empty form, whatever type it was left on."""
    out = {name: _first_value(value, aliases)
           for name, aliases in _PROXY_FIELD_ALIASES.items()}
    if out['host'] is None:
        return None
    kind = str('socks5' if out['type'] is None else out['type']).strip().lower()
    out['type'] = _PROXY_TYPE_NUMBERS.get(kind, kind)
    out['port'] = value.get('port')
    if value.get('auth') is False:
        out['username'] = out['password'] = None
    return out


def _first_value(data: Dict[str, Any], aliases: Tuple[str, ...]) -> Any:
    """First non-empty value among ``aliases``, or ``None``.

    The one place either alias table is consulted, so a canonical name
    always wins over the dialect spellings listed after it.
    """
    for key in aliases:
        value = data.get(key)
        if _has_value(value):
            return value
    return None


def _has_value(value: Any) -> bool:
    """True when ``value`` carries non-empty content."""
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    return True
