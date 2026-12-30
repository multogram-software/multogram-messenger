"""
Fetch the **global** reaction catalog via ``messages.getAvailableReactions``.

This is the list every private 1-on-1 chat uses for its reaction
picker — there is no per-peer ``available_reactions`` setting for
user-to-user dialogs, so the server's global catalog is the source
of truth for those chats. Channels and basic groups continue to
ship their own per-peer ``ChatReactions`` on
``channels.getFullChannel`` / ``messages.getFullChat`` — those are
parsed by ``actions.entity_info``.

The result is structured the way the rest of the module exposes
``available_reactions``: a ``ChatReactions``-style envelope so a
single frontend renderer can handle every code path. For the global
catalog we always emit ``{"type": "some", "reactions": [...]}`` (or
``{"type": "all"}`` when the account has full custom-emoji access)
— the empty / disabled variants do not apply to the global list.
"""

from __future__ import annotations

from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    GetAvailableReactions,
)
from multogram_messenger.telegram.tgnet.tl.layouts import read_object

from multogram_messenger.telegram.actions.errors import check_rpc_result


def _parse_available_reactions(raw: bytes) -> Dict[str, Any]:
    """Decode the wire response of ``messages.getAvailableReactions``.

    Returns the ``ChatReactions`` envelope shape — same one
    ``entity_info`` emits for channels — so the user-scope path in
    ``get_entity_info`` can drop it straight onto its response
    without extra reshaping.

    Of a reaction only the emoji, its title and its marks are kept: the
    animations it comes with are fetched on demand by ``download_media``.
    """
    answer = read_object(raw)
    if answer is None:
        return {"type": "some", "reactions": []}

    if answer.name == "messages.availableReactionsNotModified":
        # Server says the snapshot we already have is current. The
        # caller decides whether to preserve a cached list or treat
        # this as an empty refresh; we return a marker so the
        # session-cache layer can keep the previous value.
        return {
            "type":         "some",
            "constructor":  answer.name,
            "not_modified": True,
            "reactions":    [],
        }

    if answer.name != "messages.availableReactions":
        return {
            "type":        "some",
            "constructor": f"0x{answer.id:08X}",
            "reactions":   [],
        }

    return {
        "type":        "some",
        "constructor": answer.name,
        "hash":        answer.get("hash"),
        "reactions": [{
            "reaction": reaction.get("reaction"),
            "title":    reaction.get("title"),
            "inactive": reaction.flag("inactive"),
            "premium":  reaction.flag("premium"),
        } for reaction in answer.items("reactions")],
    }


def get_available_reactions(conn: AuthConnection,
                            hash_val: int = 0) -> Dict[str, Any]:
    """Fetch and parse ``messages.getAvailableReactions``.

    Returns the ``ChatReactions``-style envelope:

    * ``{"type": "some", "reactions": [...]}`` on a fresh response.
      Each entry carries ``reaction`` (emoji), ``title``,
      ``inactive`` (server retired the reaction), ``premium``
      (Premium-only reaction).
    * ``{"type": "some", "not_modified": true, ...}`` when ``hash``
      matched the server-side state.
    """
    req = GetAvailableReactions(hash_val=hash_val)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "messages.getAvailableReactions")
    return _parse_available_reactions(raw)
