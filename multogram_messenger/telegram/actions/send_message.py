"""
Send a text or media message to any Telegram peer.

Supports two modes:
  - "text": plain text message via messages.sendMessage
  - "advanced": media message (photos, videos, voice, etc.) via messages.sendMedia

Usage::

    from actions.send_message import send_message

    # Text only
    send_message(conn, "@username", "Hello!", resolver=resolver)

    # With media
    send_message(conn, "@username", "Check this photo!", resolver=resolver,
                 content={"photos": ["C:/photo.jpg"]})
"""

from __future__ import annotations

import logging
from typing import Any, Dict

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendMessage,
)
from multogram_messenger.telegram.tgnet.tl.message_parser import sent_message

from multogram_messenger.telegram.actions.errors import check_rpc_result
from multogram_messenger.telegram.actions.html_parser import (
    contains_html, parse_html_to_entities,
)
from multogram_messenger.telegram.actions.peer import PeerResolver

log = logging.getLogger(__name__)


def send_message(conn: AuthConnection, target: str, text: str = "",
                 resolver: PeerResolver = None,
                 content: Dict[str, Any] = None,
                 mode: str = "text",
                 html: bool = False,
                 session_path: str = None,
                 disable_inline: bool = False) -> Dict[str, Any]:
    """Send a text or media message to the specified target.

    When ``text`` matches the ``@BotName <query>`` pattern (e.g.
    ``@PostBot a1b2c3d4``) the call is auto-routed through the
    inline-bot flow: ``messages.getInlineBotResults`` followed by
    ``messages.sendInlineBotResult`` against ``target``. Pass
    ``disable_inline=True`` to send such text literally instead.

    Args:
        conn: Authenticated MTProto connection.
        target: Peer identifier (@username, t.me/... link, or numeric ID).
        text: Message text or caption.
        resolver: Shared PeerResolver instance.
        content: Media content dict with keys: photos, videos, files, voice, video_notes.
        mode: "text" for plain text, "advanced" for media.
        html: Whether text contains HTML formatting (reserved for future use).
        session_path: Path to .session file for parallel upload.
        disable_inline: Skip the auto-inline-bot routing for ``@bot ...``
                        text. Useful when you really want to send the
                        literal string as a message body.

    Returns:
        {"success": True, "target": ..., "msg_id": ..., "date": ..., ...}
    """
    from multogram_messenger.telegram.actions.media_upload import (
        has_media_content, send_content, send_multi_media_message,
        resolve_message_content,
    )
    from multogram_messenger.telegram.actions.inline_query import (
        parse_inline_query, send_inline_bot_result,
    )

    resolver = resolver or PeerResolver(conn)
    peer = resolver.resolve(target)
    peer_bytes = peer.to_input_peer()

    # Inline-bot auto-detection. Only triggers in plain-text mode (the
    # advanced/media path uses content + caption, where leading "@" in
    # the caption is just part of the caption).
    if mode == "text" and not disable_inline and not content:
        inline = parse_inline_query(text)
        if inline:
            log.info(
                "Detected inline query in send_message: @%s %r -> %s",
                inline["bot"], inline["query"], target)
            return send_inline_bot_result(
                conn=conn,
                target_peer=peer,
                bot_username=inline["bot"],
                query=inline["query"],
                resolver=resolver,
            )

    # Resolve the actual message text and media content. Media
    # auto-detection runs regardless of ``mode`` — a frontend that
    # passes ``content: { photos: [...] }`` should be honoured even
    # when ``mode`` is left at its default ``"text"`` value. This
    # also lets media-only sends arrive with an empty caption
    # without tripping the "text cannot be empty" guard below.
    message_text, media_content = resolve_message_content(content, text)

    # Determine if we need to send media
    use_media = (media_content is not None and has_media_content(media_content))

    if use_media:
        log.info("Sending media message to %s (id=%d)", peer.peer_type, peer.id)

        # Parse HTML entities for caption
        entities_bytes = None
        if html and contains_html(message_text):
            message_text, entities_bytes = parse_html_to_entities(message_text)

        # Count total media items to decide single vs album
        media_items = _collect_media_items(media_content)

        if len(media_items) > 1:
            # Album mode: multiple media via sendMultiMedia
            result = send_multi_media_message(
                conn=conn,
                peer_bytes=peer_bytes,
                media_items=media_items,
                caption=message_text,
                entities_bytes=entities_bytes,
                session_path=session_path,
            )
        else:
            # Single media via sendMedia
            result = send_content(
                conn=conn,
                peer_bytes=peer_bytes,
                content=media_content,
                text=message_text,
                session_path=session_path,
                entities_bytes=entities_bytes,
            )

        raw = result.get("raw", b"") if isinstance(result, dict) else b""
        msg_id, date = sent_message(raw)

        return {
            "success": True,
            "msg_id": msg_id,
            "date": date,
            "target": peer.to_dict(),
        }
    else:
        # Text-only message
        if not message_text:
            raise ValueError("Message text cannot be empty")

        # Parse HTML entities if html=True
        entities_bytes = None
        if html and contains_html(message_text):
            message_text, entities_bytes = parse_html_to_entities(message_text)

        log.info("Sending message to %s (id=%d)", peer.peer_type, peer.id)

        req = SendMessage(
            message=message_text,
            peer_bytes=peer_bytes,
            entities_bytes=entities_bytes,
        )
        result = conn.send(req)
        raw = check_rpc_result(result, "messages.sendMessage")

        msg_id, date = sent_message(raw)

        return {
            "success": True,
            "msg_id": msg_id,
            "date": date,
            "target": peer.to_dict(),
        }


def _collect_media_items(content: dict) -> list:
    """Collect all media items from content dict into a flat list.

    Each item is a dict with keys: file, type, spoiler. Recognises
    every alias documented in :data:`MEDIA_KEY_ALIASES` so the
    album path accepts the same inputs as the single-media path
    (a frontend that says ``voices`` / ``audio`` / ``video_note``
    is not silently dropped).
    """
    from multogram_messenger.telegram.actions.media_upload import (
        _get_file_path, _get_spoiler, _collect_canonical_media,
    )

    canon = _collect_canonical_media(content)

    # canonical_key → album-item ``type`` value used by phase 1.
    _TYPE_FOR_CANON = {
        "photos":      "photo",
        "videos":      "video",
        "gifs":        "gif",
        "voice":       "voice",
        "audio":       "audio",
        "video_notes": "video_note",
        "files":       "file",
    }

    items: list = []
    for canon_key, telegram_type in _TYPE_FOR_CANON.items():
        for raw in canon.get(canon_key, []):
            path = _get_file_path(raw)
            if not path:
                continue
            entry: dict = {
                "file": path,
                "type": telegram_type,
                "spoiler": _get_spoiler(raw),
            }
            # Pass through optional metadata for audio tracks — the
            # phase-1 builder will fold these into
            # ``documentAttributeAudio``.
            if telegram_type == "audio" and isinstance(raw, dict):
                if raw.get("title"):
                    entry["title"] = raw["title"]
                if raw.get("performer"):
                    entry["performer"] = raw["performer"]
            # How a video message is shown: its shape, its cameras.
            if telegram_type == "video_note" and isinstance(raw, dict):
                for field in ("shape", "display_events"):
                    if raw.get(field) is not None:
                        entry[field] = raw[field]
            items.append(entry)
    return items
