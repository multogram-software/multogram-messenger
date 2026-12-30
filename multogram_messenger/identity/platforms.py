"""What differs between client applications on the wire.

``initConnection`` carries, besides the fields a profile states, a ``params``
object each application fills in its own way, and each application names itself
with a ``lang_pack``. A session created by one application has to keep
introducing itself as that application, so the platform is read from the
session's data and decides the shape of ``params``.

An application registered at https://my.telegram.org is :data:`GENERIC`: it has
no language pack and sends its clock only. That is also what anything
unrecognised is. A session is never dressed up as an official application its
file does not name.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, FrozenSet, List, Optional

from multogram_messenger.telegram.tgnet.tl.types import (
    JsonNumber, JsonObjectValue, JsonString,
)


@dataclass(frozen=True)
class ClientPlatform:
    """One client application, as the server sees it.

    Attributes:
        name: Platform name.
        lang_pack: ``initConnection.lang_pack`` the application sends.
        api_ids: Public ``api_id`` values of its builds. They only tell which
            application a session file came from when the file names no
            language pack; a connection always uses the file's own ``api_id``.
        framing: Transport framing (see ``telegram.tgnet.transport``).
        default_package: Package name reported when the file states none.
        web_app_platform: Platform name given to a bot's web page.
    """

    name: str
    lang_pack: str = ""
    api_ids: FrozenSet[int] = field(default_factory=frozenset)
    framing: str = "abridged"
    default_package: str = ""
    web_app_platform: str = "unknown"

    def init_params(self, profile) -> List[JsonObjectValue]:
        """The values of ``initConnection.params`` for ``profile``."""
        return [JsonObjectValue("tz_offset", JsonNumber(int(profile.timezone_offset)))]


@dataclass(frozen=True)
class AndroidPlatform(ClientPlatform):

    def init_params(self, profile) -> List[JsonObjectValue]:
        values = []
        if profile.reg_id:
            values.append(JsonObjectValue("device_token", JsonString(profile.reg_id)))
        if profile.cer_fingerprint:
            values.append(JsonObjectValue("data", JsonString(profile.cer_fingerprint)))
        values.extend([
            JsonObjectValue("installer", JsonString(profile.installer_id)),
            JsonObjectValue("package_id", JsonString(profile.package_id)),
            JsonObjectValue("tz_offset", JsonNumber(int(profile.timezone_offset))),
        ])
        if profile.performance_class != -1:
            values.append(JsonObjectValue(
                "perf_cat", JsonNumber(profile.performance_class + 1)))
        return values


@dataclass(frozen=True)
class DesktopPlatform(ClientPlatform):

    def init_params(self, profile) -> List[JsonObjectValue]:
        return [JsonObjectValue(
            "tz_offset", JsonNumber(quarter_hour(profile.timezone_offset)))]


@dataclass(frozen=True)
class ApplePlatform(ClientPlatform):

    def init_params(self, profile) -> List[JsonObjectValue]:
        values = []
        if profile.package_id:
            values.append(JsonObjectValue("bundleId", JsonString(profile.package_id)))
        values.append(JsonObjectValue(
            "tz_offset", JsonNumber(int(profile.timezone_offset))))
        return values


def quarter_hour(offset: int) -> int:
    """``offset`` seconds rounded to 15 minutes, half away from zero."""
    sign = -1 if offset < 0 else 1
    return int(math.floor(abs(int(offset)) / 900.0 + 0.5)) * 900 * sign


GENERIC = ClientPlatform(name="generic")

ANDROID = AndroidPlatform(
    name="android", lang_pack="android", api_ids=frozenset({4, 6}),
    default_package="org.telegram.messenger", web_app_platform="android")

DESKTOP = DesktopPlatform(
    name="desktop", lang_pack="tdesktop", api_ids=frozenset({2040, 17349}),
    web_app_platform="tdesktop")

IOS = ApplePlatform(
    name="ios", lang_pack="ios", api_ids=frozenset({8, 10840}),
    default_package="ph.telegra.Telegraph", web_app_platform="ios")

MACOS = ApplePlatform(
    name="macos", lang_pack="macos", api_ids=frozenset({2834}),
    web_app_platform="macos")

PLATFORMS: Dict[str, ClientPlatform] = {
    p.name: p for p in (GENERIC, ANDROID, DESKTOP, IOS, MACOS)
}


def platform_of(lang_pack: Optional[str] = None,
                api_id: Optional[int] = None) -> ClientPlatform:
    """The application a session's data describes.

    The language pack decides, for it names the application; the ``api_id`` is
    looked at only when the pack says nothing known.
    """
    pack = str(lang_pack or "").strip().lower()
    if pack:
        for platform in PLATFORMS.values():
            if platform.lang_pack == pack:
                return platform
    for platform in PLATFORMS.values():
        if api_id in platform.api_ids:
            return platform
    return GENERIC


def by_name(name: Optional[str]) -> ClientPlatform:
    return PLATFORMS.get(str(name or "").strip().lower(), GENERIC)
