"""
The profile a bot shows in its chat — ``botInfo`` inside ``userFull``.

``users.getFullUser`` of a bot carries ``bot_info:flags.3?BotInfo``: the
"What can this bot do?" description (with an optional picture or clip),
the command list the composer suggests after ``/``, the menu button next
to the input and the privacy policy link.

Usage::

    from actions.bot_info import read_bot_info

    info = read_bot_info(raw_user_full, bot_id)
    # {"description": ..., "commands": [...], "menu_button": {...}, ...}
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional

from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, find_object
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_document, describe_photo,
)


def read_bot_info(raw: bytes, bot_id: int) -> Optional[Dict[str, Any]]:
    """Read the ``botInfo`` of bot ``bot_id`` out of a ``users.userFull``.

    Returns ``None`` when the response carries none (not a bot, or a bot
    profile the server left out), otherwise::

        {
          "description": str,                 # "" when the bot has none
          "description_media": {...} | None,  # photo / document descriptor
          "commands": [{"command", "description"}],
          "menu_button": {"type": "commands"}
                       | {"type": "web_app", "text", "url"}
                       | {"type": "default"},
          "privacy_policy_url": str | None,
          "has_preview_medias": bool,
        }

    ``description_media`` has the shape ``parse_messages`` gives media, so
    ``download_media`` takes it as is.
    """
    # The bot's id is optional: a userFull leaves it out (the profile
    # already names the bot), while chat profiles list one botInfo per
    # member bot with its id -- an id that is there must be this bot's.
    info = find_object(
        raw or b"", 0, "BotInfo",
        lambda found: found.get("user_id", int(bot_id)) == int(bot_id))
    if info is None:
        return None
    if not info.complete:
        # A picture that cannot be read still leaves the commands and the
        # menu button behind it.
        info.recover()
    return {
        "description": info.get("description", ""),
        "description_media": (
            describe_document(_whole(info, "description_document"))
            or describe_photo(_whole(info, "description_photo"))),
        "commands": describe_bot_commands(info.items("commands")),
        "menu_button": describe_bot_menu_button(info.get("menu_button")),
        "privacy_policy_url": info.get("privacy_policy_url"),
        "has_preview_medias": info.flag("has_preview_medias"),
    }


def _whole(info: TLObject, field: str) -> Optional[TLObject]:
    """The object ``field`` when all of it was read: a picture is of use
    only with its sizes."""
    return info.get(field) if field in info else None


def describe_bot_commands(commands: Iterable[TLObject]
                          ) -> List[Dict[str, str]]:
    """``BotCommand`` objects as ``{"command", "description"}``."""
    return [{"command": command.get("command"),
             "description": command.get("description")}
            for command in commands]


def describe_bot_menu_button(button: Optional[TLObject]) -> Dict[str, Any]:
    """A ``BotMenuButton``: ``commands``, ``web_app`` with its ``text`` and
    ``url``, or ``default``."""
    if button is None or button.name == "botMenuButtonDefault":
        return {"type": "default"}
    if button.name == "botMenuButtonCommands":
        return {"type": "commands"}
    return {"type": "web_app", "text": button.get("text"),
            "url": button.get("url")}
