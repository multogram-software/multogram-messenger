"""The introduction of one session: ``.json`` in, ``initConnection`` out."""

from __future__ import annotations

import platform as host
import time
from dataclasses import dataclass
from typing import Any, Dict

from multogram_messenger import APP_NAME, __version__

from . import platforms
from .constants import LAYER
from .fields import locale_codes, pick, timezone_offset_of

#: What a session cannot be opened without, and what to say when it is missing.
REQUIRED = {
    'app_id': 'api_id of the application the session was created with',
    'device_model': 'device name',
    'system_version': 'system version',
    'app_version': 'application version',
}

_LIMITS = {'device_model': 256, 'system_version': 256, 'app_version': 256,
           'lang_code': 16, 'system_lang_code': 16, 'lang_pack': 32}


class IncompleteProfile(ValueError):
    """The session's data lacks something only its owner can supply."""


@dataclass
class ClientProfile:
    api_id: int
    device_model: str
    system_version: str
    app_version: str
    lang_code: str = 'en'
    system_lang_code: str = 'en'
    lang_pack: str = ''
    layer: int = LAYER
    timezone_offset: int = 0
    platform: str = 'generic'
    # Sent by some applications only (see identity.platforms).
    reg_id: str = ''
    cer_fingerprint: str = ''
    installer_id: str = ''
    package_id: str = ''
    performance_class: int = 0


def profile_from_data(data: Dict[str, Any]) -> ClientProfile:
    """The profile a session's ``.json`` describes, all but its layer: that one
    follows from the version (see ``layers``).

    Raises:
        IncompleteProfile: A required value is missing. Telegram ties a session
            to the client it was created with; opening it as another one is how
            accounts get logged out, so nothing is filled in here.
    """
    values = {name: pick(data, name) for name in REQUIRED}
    missing = [name for name, value in values.items() if not value]
    if missing:
        listed = '; '.join(f'"{name}" ({REQUIRED[name]})' for name in missing)
        raise IncompleteProfile(
            f'The .json of this session has no {listed}. Add it and try again: '
            f'the messenger does not make these values up.')
    try:
        api_id = int(values['app_id'])
    except ValueError:
        raise IncompleteProfile(
            f'"app_id" must be a number, got {values["app_id"]!r}') from None

    lang_pack = pick(data, 'lang_pack')
    platform = platforms.platform_of(lang_pack, api_id)
    locale = locale_codes(data)
    system_lang = pick(data, 'system_lang_code') or (locale[1] if locale else '')
    lang = pick(data, 'lang_code') or (locale[0] if locale else '')
    if not lang and system_lang:
        # "es-co" speaking "en" would contradict itself.
        derived = locale_codes({'locale': system_lang})
        lang = derived[0] if derived else ''
    offset = timezone_offset_of(data)

    profile = ClientProfile(
        api_id=api_id,
        device_model=values['device_model'],
        system_version=values['system_version'],
        app_version=values['app_version'],
        lang_code=lang or 'en',
        system_lang_code=system_lang or lang or 'en',
        lang_pack=lang_pack or platform.lang_pack,
        timezone_offset=local_offset() if offset is None else offset,
        platform=platform.name,
        reg_id=str(data.get('reg_id') or ''),
        cer_fingerprint=str(data.get('cer_fingerprint') or data.get('cert_sha256') or ''),
        installer_id=str(data.get('installer_id') or ''),
        package_id=str(data.get('package_id') or platform.default_package),
    )
    for name, limit in _LIMITS.items():
        if len(getattr(profile, name)) > limit:
            raise ValueError(f'{name} exceeds {limit} characters')
    return profile


def own_profile(api_id: int, lang_code: str = 'en', layer: int = LAYER) -> ClientProfile:
    """The profile of an account signed in here: this application, on this
    computer, under the user's own ``api_id``."""
    system = host.system() or 'Unknown'
    names = {'Darwin': 'macOS'}
    return ClientProfile(
        api_id=int(api_id),
        device_model=APP_NAME,
        system_version=f'{names.get(system, system)} {host.release()}'.strip()[:256],
        app_version=__version__,
        lang_code=lang_code,
        system_lang_code=lang_code,
        layer=layer,
        timezone_offset=local_offset(),
    )


def local_offset() -> int:
    return int(time.localtime().tm_gmtoff)
