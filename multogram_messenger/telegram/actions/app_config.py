"""
Fetch and parse the client-side ``help.getAppConfig`` blob.

Telegram ships a periodically-refreshed JSON tree alongside every
client. Most entries are feature gates (boolean / threshold values
that drive UI affordances), but a handful expose **numeric defaults**
the public TL schema doesn't otherwise advertise — including
``reactions_uniq_max``, the default cap on how many distinct
reactions can stack on a single message when the chat itself hasn't
configured a custom ``reactions_limit``.

Public surface
--------------

``get_app_config(conn)`` returns a small dict with the relevant
defaults pre-extracted, ready for the rest of the module to use:

  * ``reactions_uniq_max`` — non-Premium default cap (typically 11).
  * ``reactions_uniq_max_premium`` — Premium cap.
  * ``reactions_user_max_default`` / ``reactions_user_max_premium`` —
    per-account distinct-reaction caps (separate from the per-post
    cap above).
  * ``freeze_since_date`` / ``freeze_until_date`` / ``freeze_appeal_url``
    — present only for a frozen account: when it was frozen, when it
    is deleted unless an appeal is accepted, and where to appeal.
  * ``raw`` — the full decoded JSON tree, in case a caller needs
    fields we haven't pre-extracted.

``account_freeze(config)`` reads those three keys back as one value.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TLReader
from multogram_messenger.telegram.tgnet.tl.functions.help import GetAppConfig

from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


def get_app_config(conn: AuthConnection,
                   hash_val: int = 0) -> Dict[str, Any]:
    """Issue ``help.getAppConfig`` and return a structured dict.

    The wire response is one of:

    * ``help.appConfigNotModified`` — the supplied ``hash`` matches
      the server-side snapshot; surface ``{not_modified: true}``
      and let the caller keep its cached copy.
    * ``help.appConfig`` — full blob with the JSON tree embedded.

    On a fresh fetch the relevant numeric defaults are lifted onto
    the top-level dict so callers don't need to walk the tree:

    ``{
        'not_modified': False,
        'hash': <server-side hash>,
        'reactions_uniq_max':         11,
        'reactions_uniq_max_premium': 22,
        'reactions_user_max_default': 6,
        'reactions_user_max_premium': 11,
        'raw': { …full JSON tree… },
    }``
    """
    req = GetAppConfig(hash_val=hash_val)
    result = conn.send(req.serialize())
    raw = check_rpc_result(result, "help.getAppConfig")
    return _parse_app_config(raw)


def _parse_app_config(raw: bytes) -> Dict[str, Any]:
    """Decode the wire body of ``help.getAppConfig``.

    Returns a plain Python dict that hoists the reaction-related
    numeric defaults to the top level for fast lookup, and keeps
    the full JSON tree under ``raw`` for callers that want more.
    """
    if not raw or len(raw) < 4:
        return {"not_modified": False, "raw": {}}

    cid = int.from_bytes(raw[:4], "little", signed=False)

    if cid == schema.HELP_APP_CONFIG_NOT_MODIFIED:
        return {"not_modified": True}

    if cid != schema.HELP_APP_CONFIG:
        return {
            "not_modified": False,
            "constructor":  f"0x{cid:08X}",
            "raw":          {},
        }

    try:
        r = TLReader(raw)
        r.uint32()                          # help.appConfig cid
        body_hash = r.int32()               # hash
        tree = _read_json_value(r)          # config:JSONValue
    except Exception as exc:
        log.debug("help.appConfig decode failed: %s", exc)
        return {"not_modified": False, "raw": {}}

    flat = tree if isinstance(tree, dict) else {}

    def _as_int(value: Any) -> Optional[int]:
        if isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            return int(value)
        return None

    out: Dict[str, Any] = {
        "not_modified": False,
        "hash":         body_hash,
        "raw":          flat,
    }
    # Lift the reaction-related defaults so the rest of the module
    # doesn't need a generic tree walker for the hot path.
    for key in (
        "reactions_uniq_max",
        "reactions_uniq_max_premium",
        "reactions_user_max_default",
        "reactions_user_max_premium",
    ):
        v = _as_int(flat.get(key))
        if v is not None:
            out[key] = v
    # A frozen account is told so here, and only here: the server sends
    # these keys to that account alone (core.telegram.org/api/config).
    for key in ("freeze_since_date", "freeze_until_date"):
        v = _as_int(flat.get(key))
        if v:
            out[key] = v
    appeal_url = flat.get("freeze_appeal_url")
    if isinstance(appeal_url, str) and appeal_url:
        out["freeze_appeal_url"] = appeal_url
    return out


def account_freeze(config: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The account's freeze as ``{since, until, appeal_url}``, or None.

    ``since`` and ``until`` are unixtimes: when the account was frozen,
    and when it is deleted unless an appeal is accepted (0 when the
    server named no date). None means the configuration does not say
    the account is frozen.
    """
    if not isinstance(config, dict):
        return None
    since = config.get("freeze_since_date") or 0
    until = config.get("freeze_until_date") or 0
    if not since and not until:
        return None
    return {
        "since": int(since),
        "until": int(until),
        "appeal_url": config.get("freeze_appeal_url") or "",
    }


def _read_json_value(r: TLReader) -> Any:
    """Recursively decode a ``JSONValue`` boxed object.

    Returns plain Python primitives:

      * ``jsonNull``   → ``None``
      * ``jsonBool``   → ``True`` / ``False``
      * ``jsonNumber`` → ``float``
      * ``jsonString`` → ``str``
      * ``jsonArray``  → ``list``
      * ``jsonObject`` → ``dict``

    Unknown constructors raise ``ValueError`` so the outer try /
    except can fall back to an empty dict.
    """
    import struct as _struct

    cid = r.uint32()
    if cid == schema.JSON_NULL:
        return None
    if cid == schema.JSON_BOOL:
        bool_cid = r.uint32()
        return bool_cid == 0x997275B5  # boolTrue
    if cid == schema.JSON_NUMBER:
        return _struct.unpack("<d", r._read(8))[0]
    if cid == schema.JSON_STRING:
        return r.string().decode("utf-8", "replace")
    if cid == schema.JSON_ARRAY:
        if r.uint32() != schema.VECTOR:
            raise ValueError("expected Vector for jsonArray")
        n = r.uint32()
        if n > 0x10000:
            raise ValueError(f"jsonArray count too large: {n}")
        return [_read_json_value(r) for _ in range(n)]
    if cid == schema.JSON_OBJECT:
        if r.uint32() != schema.VECTOR:
            raise ValueError("expected Vector for jsonObject")
        n = r.uint32()
        if n > 0x10000:
            raise ValueError(f"jsonObject count too large: {n}")
        out: Dict[str, Any] = {}
        for _ in range(n):
            kv_cid = r.uint32()
            if kv_cid != schema.JSON_OBJECT_VALUE:
                raise ValueError(
                    f"expected jsonObjectValue, got 0x{kv_cid:08X}"
                )
            key = r.string().decode("utf-8", "replace")
            value = _read_json_value(r)
            out[key] = value
        return out
    raise ValueError(f"Unknown JSONValue constructor: 0x{cid:08X}")
