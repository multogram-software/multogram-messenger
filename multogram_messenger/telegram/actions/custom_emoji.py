"""Resolve ``custom_emoji`` references (int64 document ids) into the
full ``Document`` descriptors so the frontend can render the emoji
without an extra round-trip.

Telegram's ``ChatReactions``, message reactions, message entities,
and the emoji picker all surface custom emoji as bare ``document_id``
long values. To render a custom emoji a client needs:

  * ``id`` / ``access_hash`` / ``file_reference`` / ``dc_id`` —
    primary key for ``upload.getFile``.
  * ``mime_type`` — chooses the renderer:
    ``application/x-tgsticker`` for Lottie / TGS animations,
    ``video/webm`` for animated webm, ``image/webp`` for static.
  * ``thumbs`` — static preview variants for placeholders.
  * ``video_thumbs`` — video preview variants for animated emojis.
  * ``attributes`` — ``documentAttributeCustomEmoji`` carries the
    plain-emoji fallback ``alt`` glyph, ``free`` / ``text_color``
    flags, and the ``stickerset`` ref.

This module batches a list of document ids into one
``messages.getCustomEmojiDocuments`` call and returns each
descriptor in the shape a message's document has
(:func:`tgnet.tl.message_parser.describe_document`).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Iterable, List

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.layouts import TLObject, read_items
from multogram_messenger.telegram.tgnet.tl.message_parser import (
    describe_document,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL

from multogram_messenger.telegram.actions.errors import check_rpc_result

log = logging.getLogger(__name__)


# Reasonable hard cap on a single batch — Telegram itself rejects
# requests with more than 200 document ids. Stay well under the
# server limit so the call always succeeds in one round-trip.
_MAX_BATCH = 200


def fetch_custom_emoji_documents(
    conn: AuthConnection,
    document_ids: Iterable[int],
) -> Dict[int, Dict[str, Any]]:
    """Fetch a list of custom-emoji ``Document`` descriptors.

    ``document_ids`` is iterable of int64 values (or string-encoded
    int64s — they're coerced). The return value is a dict keyed by
    document id (int) so callers can drop the metadata directly onto
    each reaction without an extra zip step.

    Empty input and server errors degrade gracefully to an empty dict —
    the caller can still surface the bare ``document_id`` when this
    helper can't enrich it.
    """
    seen: List[int] = []
    seen_set: set = set()
    for raw in document_ids:
        try:
            x = int(raw)
        except (TypeError, ValueError):
            continue
        if x and x not in seen_set:
            seen.append(x)
            seen_set.add(x)
        if len(seen) >= _MAX_BATCH:
            break
    if not seen:
        return {}

    # Build messages.getCustomEmojiDocuments(document_id: Vector<long>)
    body = TL.int32(schema.MESSAGES_GET_CUSTOM_EMOJI_DOCUMENTS)
    body += TL.int32(schema.VECTOR)
    body += TL.int32(len(seen))
    for did in seen:
        body += TL.int64(did)

    try:
        result = conn.send(body)
        raw = check_rpc_result(
            result, "messages.getCustomEmojiDocuments",
        )
    except Exception as exc:
        log.debug("getCustomEmojiDocuments failed: %s", exc)
        return {}
    return {document.get("id"): _describe_emoji(document)
            for document in read_items(raw, 0, "Document")}


def _describe_emoji(document: TLObject) -> Dict[str, Any]:
    """A custom emoji's ``Document`` as the descriptor a document of a
    message has, with what its ``documentAttributeCustomEmoji`` says -- the
    plain-emoji ``alt``, ``free``, ``text_color`` -- lifted to the top."""
    described = describe_document(document)
    if described is None:
        # documentEmpty: the id came back unresolved (a deleted document).
        # A stub says it was processed but has nothing to show.
        return {"id": str(document.get("id")), "deleted": True}
    emoji = next((attribute for attribute in described["attributes"]
                  if attribute["type"] == "custom_emoji"), {})
    described["alt"] = emoji.get("alt")
    described["free"] = bool(emoji.get("free"))
    described["text_color"] = bool(emoji.get("text_color"))
    return described
