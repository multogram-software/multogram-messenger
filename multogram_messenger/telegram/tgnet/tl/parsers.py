"""
tgnet.tl.parsers
================

Response parsers for TL objects received from the server.

Consolidates all parsing logic:
  - ``parse_tl_config``: help.getConfig response
  - ``find_config_in_response``: walk MTProto frames to find config
  - ``find_rpc_result``: extract rpc_result from decrypted frames
  - ``parse_auth_sent_code``: auth.sentCode response
  - ``parse_resolved_peer``: contacts.resolvedPeer response
"""

from __future__ import annotations

import gzip
from typing import Any, Dict, Optional

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.entity_parser import read_entities
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.message_parser import describe_peer
from multogram_messenger.telegram.tgnet.tl.primitives import TLReader


# ===================================================================
# RPC result extractor (used by ConnectionsManager + AuthConnection)
# ===================================================================
def find_rpc_result(
    body: bytes,
    expected_req_msg_id: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """Walk a decrypted MTProto frame and extract the first matching
    ``rpc_result``.

    When ``expected_req_msg_id`` is supplied, only an ``rpc_result``
    whose ``req_msg_id`` matches is returned; mismatched results are
    skipped so a stale response from a previous, abandoned request
    does not get accepted as the answer to the current one. This
    is the canonical guard against MTProto response cross-talk —
    e.g. a ``boolTrue`` left over from a ``channels.readHistory``
    being mistaken for the result of a subsequent
    ``channels.getMessages``.

    When ``expected_req_msg_id`` is ``None`` the legacy behaviour is
    preserved (return the first rpc_result found) so callers that
    don't yet plumb the msg_id through keep working.

    Returns ``{"raw": bytes}`` on success,
    ``{"error_code": ..., "error_message": ...}`` on rpc_error, or
    ``None`` if no matching rpc_result is found in this frame.
    """
    r = TLReader(body)
    cid = r.uint32()

    if cid == schema.MSG_CONTAINER:
        n = r.uint32()
        for _ in range(n):
            r.int64(); r.int32()            # msg_id, seq_no
            inner = r._read(r.uint32())
            found = find_rpc_result(inner, expected_req_msg_id)
            if found is not None:
                return found
        return None

    if cid == schema.RPC_RESULT:
        req_msg_id = r.int64()
        if (expected_req_msg_id is not None
                and req_msg_id != expected_req_msg_id):
            # Stale response from an earlier request that the caller
            # already abandoned — drop it on the floor so the recv
            # loop keeps reading until it finds the matching one.
            return {"__stale_req_msg_id__": req_msg_id}
        remaining = r.buf[r.pos:]
        ir = TLReader(remaining)
        inner_cid = ir.uint32()
        if inner_cid == schema.GZIP_PACKED:
            return {"raw": gzip.decompress(ir.string())}
        if inner_cid == schema.RPC_ERROR:
            return {
                "error_code":    ir.int32(),
                "error_message": ir.string().decode("utf-8", "replace"),
            }
        return {"raw": remaining}

    return None


# ===================================================================
# auth.sentCode parser
# ===================================================================
_SIMPLE_TYPES = {
    schema.SENT_CODE_TYPE_SMS,
    schema.SENT_CODE_TYPE_APP,
    schema.SENT_CODE_TYPE_CALL,
}


def _skip_sent_code_type(r: TLReader, cid: int) -> None:
    """Advance past type-specific fields of auth_SentCodeType."""
    if cid in _SIMPLE_TYPES:
        r.int32()
        return
    if cid == schema.SENT_CODE_TYPE_FLASH_CALL:
        r.string()
        return
    if cid == schema.SENT_CODE_TYPE_MISSED_CALL:
        r.string(); r.int32()
        return
    if cid == schema.SENT_CODE_TYPE_FRAGMENT_SMS:
        r.string(); r.int32()
        return
    if cid == schema.SENT_CODE_TYPE_FIREBASE_SMS:
        ff = r.int32()
        if ff & 1:  r.string()
        if ff & 4:  r.int64(); r.string()
        if ff & 2:  r.string(); r.int32()
        r.int32()
        return
    if cid in (schema.SENT_CODE_TYPE_SMS_WORD,
               schema.SENT_CODE_TYPE_SMS_PHRASE):
        ff = r.int32()
        if ff & 1: r.string()
        return
    if cid == schema.SENT_CODE_TYPE_EMAIL_SETUP:
        r.int32()
        return
    if cid == schema.SENT_CODE_TYPE_EMAIL_CODE:
        ff = r.int32()
        r.string(); r.int32()
        if ff & 8:  r.int32()
        if ff & 16: r.int32()
        return


def parse_auth_sent_code(raw: bytes) -> Dict[str, Any]:
    """Parse ``auth.sentCode#5e002502`` from raw TL bytes."""
    r = TLReader(raw)
    cid = r.uint32()
    if cid == schema.AUTH_SENT_CODE_SUCCESS:
        # No code will be needed: an auth.Authorization is already inside.
        return {
            "constructor": f"{cid:#010x}",
            "type": "sentCodeSuccess",
            "phone_code_hash": None,
            "authorization_raw": raw[r.pos:],
        }
    if cid in (schema.AUTH_SENT_CODE_PAYMENT_REQUIRED,
               schema.AUTH_SENT_CODE_PAYMENT_REQUIRED_229):
        # The code will only be delivered after a Premium purchase.
        out: Dict[str, Any] = {
            "constructor": f"{cid:#010x}",
            "type": "sentCodePaymentRequired",
        }
        try:
            out["store_product"] = r.string().decode("utf-8", "replace")
            out["phone_code_hash"] = r.string().decode("utf-8", "replace")
            out["support_email_address"] = r.string().decode("utf-8", "replace")
            out["support_email_subject"] = r.string().decode("utf-8", "replace")
            out["premium_days"] = r.int32()
            out["currency"] = r.string().decode("utf-8", "replace")
            out["amount"] = r.int64()
        except Exception as e:
            out.setdefault("phone_code_hash", None)
            out["parse_error"] = f"payment_required: {e}"
        return out

    if cid != schema.AUTH_SENT_CODE:
        return {"constructor": f"{cid:#010x}", "phone_code_hash": None}

    flags = r.int32()
    type_cid = r.uint32()       # constructor ID — must be unsigned
    try:
        _skip_sent_code_type(r, type_cid)
    except Exception:
        return {"constructor": f"{cid:#010x}", "flags": flags,
                "type_constructor": type_cid, "phone_code_hash": None,
                "parse_error": "failed to skip sent_code_type fields"}

    phone_code_hash = r.string().decode("utf-8")
    result: Dict[str, Any] = {
        "constructor": f"{cid:#010x}",
        "flags": flags,
        "type_constructor": type_cid,
        "phone_code_hash": phone_code_hash,
    }
    try:
        if flags & 2:
            result["next_type"] = r.uint32()
        if flags & 4:
            result["timeout"] = r.int32()
    except Exception:
        pass
    return result


# ===================================================================
# Generic response descriptor (for debug display)
# ===================================================================
# Known constructor names for display


def parse_auth_result(raw: bytes) -> Dict[str, Any]:
    """Parse the response to auth.signIn / auth.signUp.

    Possible responses:
      - auth.authorization#2ea2c05e — login success (contains User)
      - auth.authorization#33fb7bb8 — login success (v2)
      - auth.authorizationSignUpRequired#44747e9a — need to call auth.signUp
    """
    if not raw or len(raw) < 4:
        return {"type": "unknown"}
    cid = int.from_bytes(raw[:4], "little", signed=False)

    if cid == schema.AUTH_SIGN_UP_REQUIRED:
        r = TLReader(raw)
        r.uint32()              # constructor
        flags = r.int32()
        return {
            "type": "signUpRequired",
            "has_tos": bool(flags & 1),
        }

    if cid in (schema.AUTH_AUTHORIZATION, schema.AUTH_AUTHORIZATION_V2):
        r = TLReader(raw)
        r.uint32()              # constructor
        flags = r.int32()
        result = {
            "type": "authorization",
            "setup_password_required": bool(flags & 2),
        }
        if flags & 2:
            result["otherwise_relogin_days"] = r.int32()
        if flags & 1:
            result["tmp_sessions"] = r.int32()
        return result

    return {"type": "unknown", "constructor": f"0x{cid:08X}"}


# ===================================================================
# contacts.resolvedPeer parser
# ===================================================================
def parse_resolved_peer(raw: bytes) -> Dict[str, Any]:
    """Parse a ``contacts.resolvedPeer``.

    Returns ``{"type": "user" | "chat" | "channel", "id", "access_hash",
    "entity"}`` -- ``entity`` is the user or the chat itself, as
    :mod:`tgnet.tl.entity_parser` describes it, and ``None`` when the answer
    does not carry it -- or ``{"error": ...}`` for another answer.
    """
    answer = read_object(raw)
    if answer is None or answer.name != "contacts.resolvedPeer":
        return {"error": f"unexpected constructor 0x{raw[:4][::-1].hex()}"}
    peer = describe_peer(answer.get("peer"))
    if peer is None:
        return {"error": "the answer names no peer"}
    entities = read_entities(raw)
    listed = {"user": entities.users, "channel": entities.channels,
              "chat": entities.chats}[peer["type"]]
    entity = listed.get(peer["id"])
    return {**peer, "access_hash": (entity or {}).get("access_hash") or 0,
            "entity": entity}


# ===================================================================
# Join results
# ===================================================================
def join_result_updates(raw: bytes) -> Dict[str, Any]:
    """What ``channels.joinChannel`` / ``messages.importChatInvite`` answered.

    Up to layer 225 both answer the ``Updates`` of the join. From 226 on they
    answer ``messages.ChatInviteJoinResult``: ``messages.chatInviteJoinResultOk``
    with those updates, or ``messages.chatInviteJoinResultWebView`` with the
    bot and the ``query_id`` its app is opened under.

    Returns ``{"updates": bytes}`` -- the Updates of a completed join, the
    whole answer on the earlier layers -- or ``{"web_view": {"bot_id",
    "query_id"}}`` when a bot's web app stands before the join.
    """
    if not raw or len(raw) < 4:
        return {"updates": raw or b""}
    answer = read_object(raw)
    if answer is None:
        return {"updates": raw}
    if answer.name == "messages.chatInviteJoinResultOk":
        return {"updates": raw[4:]}
    if answer.name == "messages.chatInviteJoinResultWebView":
        # Layer 227 put the id into the web view's own object.
        web_view = answer.get("webview") or answer
        return {"web_view": {"bot_id": answer.get("bot_id"),
                             "query_id": web_view.get("query_id")}}
    return {"updates": raw}
