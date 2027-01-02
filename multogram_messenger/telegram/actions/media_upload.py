"""
Media upload and sending via tgnet MTProto.

Handles file upload (parallel when session_path available),
media type building, and messages.sendMedia dispatch.

When session_path is provided, uploads use parallel connections
for maximum throughput (3-4x speedup on large files).
When only conn is provided, falls back to sequential upload.
"""

from __future__ import annotations

import logging
import mimetypes
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from concurrent.futures import ThreadPoolExecutor, as_completed

from multogram_messenger.telegram.tgnet.auth import AuthConnection
from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    SendMedia, SendMultiMedia, UploadMedia,
)
from multogram_messenger.telegram.tgnet.tl.layouts import read_object
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import (
    InputMediaUploadedPhoto, InputMediaUploadedDocument, InputReplyToMessage,
    InputSingleMedia, DocumentAttributeFilename, DocumentAttributeVideo,
    DocumentAttributeAudio, DocumentAttributeAnimated,
)
from multogram_messenger.telegram.tgnet.tl.video_message import (
    serialize_display, shape_events, shows_two_cameras,
)

from multogram_messenger.telegram.actions.errors import (
    ActionError, check_rpc_result,
)
from multogram_messenger.telegram.actions.file_transfer import (
    upload_file as parallel_upload,
)
from multogram_messenger.telegram.actions.file_transfer import (
    upload_file_single, upload_file_with_conn, WorkerConnectionPool,
)
from multogram_messenger.telegram.actions.media_cache import get_media_cache

log = logging.getLogger(__name__)


def _upload(conn: AuthConnection, file_path: str,
            file_name: str = None,
            session_path: str = None) -> bytes:
    """Upload a file, using parallel connections when possible."""
    if session_path:
        return parallel_upload(session_path, file_path, file_name=file_name,
                               home_conn=conn)
    return upload_file_single(conn, file_path, file_name=file_name)


# Cap on how many album items upload concurrently. Each item
# borrows ONE connection from the pre-opened
# :class:`WorkerConnectionPool` and uploads its chunks
# sequentially through it, so the total in-flight connection
# count is exactly ``min(album_size, ALBUM_PARALLEL_MAX)``. Six
# strikes a good balance between saturation and Telegram's
# per-auth_key connection tolerance: a 10-item album uses 6
# parallel uploads (each connection handles ~2 files), which is
# still ~5–6× faster than the old fully-sequential implementation
# without flirting with ``FLOOD_WAIT`` or connection-storm
# timeouts when the session is busy with other RPCs.
ALBUM_PARALLEL_MAX = 6


def _upload_album_items_parallel(items: list, worker_fn):
    """Run ``worker_fn`` across every album item concurrently and
    return the results in **submission order**.

    Album items must be sent in the order the caller specified —
    that's the order Telegram surfaces in the rendered post — so
    we use ``futures`` indexed by position and collect by index
    rather than ``as_completed``. Concurrency is capped at
    :data:`ALBUM_PARALLEL_MAX` so very large albums don't trip
    Telegram's per-auth_key connection limits.

    On any worker failure the exception is re-raised after the
    other in-flight workers have had a chance to finish (so we
    don't leave a half-uploaded album dangling on the server).
    """
    n = len(items)
    if n == 0:
        return []
    if n == 1:
        # Single item — skip the threadpool overhead.
        return [worker_fn(items[0])]

    parallelism = min(n, ALBUM_PARALLEL_MAX)
    log.info(
        "album upload: %d items × parallelism=%d",
        n, parallelism,
    )

    results: list = [None] * n
    first_error: list = []  # nonlocal-friendly single-slot box

    with ThreadPoolExecutor(
        max_workers=parallelism,
        thread_name_prefix="tg-album",
    ) as pool:
        future_to_idx = {
            pool.submit(worker_fn, item): idx
            for idx, item in enumerate(items)
        }
        for future in as_completed(future_to_idx):
            idx = future_to_idx[future]
            try:
                results[idx] = future.result()
            except Exception as exc:
                # Remember the first error; let pending workers
                # finish so the server-side state is consistent
                # before we raise.
                if not first_error:
                    first_error.append(exc)
                log.warning(
                    "album item %d upload failed: %s", idx, exc,
                )

    if first_error:
        raise first_error[0]
    return results


def _guess_mime(path: str) -> str:
    """Guess MIME type from file extension."""
    mime, _ = mimetypes.guess_type(path)
    return mime or "application/octet-stream"


def build_photo_media(conn: AuthConnection, photo_path: str,
                      session_path: str = None, spoiler: bool = False) -> bytes:
    """Upload a photo and return InputMediaUploadedPhoto bytes."""
    cache = get_media_cache()
    cached_path, w, h = cache.get_photo(photo_path)

    file_bytes = _upload(conn, str(cached_path),
                         file_name=Path(photo_path).stem + ".jpg",
                         session_path=session_path)

    return InputMediaUploadedPhoto(
        file_bytes=file_bytes, spoiler=spoiler).serialize(conn.layer)


def build_video_media(conn: AuthConnection, video_path: str,
                      session_path: str = None) -> bytes:
    """Upload a video and return InputMediaUploadedDocument bytes."""
    cache = get_media_cache()
    cached_path, duration, w, h = cache.get_video(video_path)

    file_bytes = _upload(conn, str(cached_path),
                         file_name=Path(video_path).stem + ".mp4",
                         session_path=session_path)

    attrs = [
        DocumentAttributeVideo(
            duration=duration, w=w, h=h,
            supports_streaming=True,
        ).serialize(conn.layer),
        DocumentAttributeFilename(
            file_name=Path(video_path).name,
        ).serialize(),
    ]

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type="video/mp4",
        attributes=attrs,
    ).serialize()


def build_gif_media(conn: AuthConnection, gif_path: str,
                    session_path: str = None) -> bytes:
    """Upload an animated GIF and return InputMediaUploadedDocument
    bytes, tagged so the recipient client renders it as an
    autoplaying GIF (Telegram's "GIF" bubble) rather than a regular
    video or generic file.

    The cache transcodes ``.gif`` sources to silent MP4 / H.264 the
    same way the official clients do — sending the original GIF
    bytes makes the recipient see a "download file" attachment.
    """
    cache = get_media_cache()
    cached_path, duration, w, h = cache.get_gif(gif_path)

    file_bytes = _upload(conn, str(cached_path),
                         file_name=Path(gif_path).stem + ".mp4",
                         session_path=session_path)

    attrs = [
        DocumentAttributeAnimated().serialize(),
        DocumentAttributeVideo(
            duration=duration, w=w, h=h,
            supports_streaming=True,
        ).serialize(conn.layer),
        DocumentAttributeFilename(
            file_name=Path(gif_path).stem + ".mp4",
        ).serialize(),
    ]

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type="video/mp4",
        attributes=attrs,
    ).serialize()


def build_audio_media(conn: AuthConnection, audio_path: str,
                      session_path: str = None,
                      title: str = None,
                      performer: str = None) -> bytes:
    """Upload a music / audio file as a *regular* audio track.

    The result is an ``InputMediaUploadedDocument`` carrying
    ``documentAttributeAudio`` *without* the ``voice`` flag — so the
    recipient client renders a music-track row (waveform + title /
    performer) rather than the round circular voice-bubble. Use
    :func:`build_voice_media` when the intent is a voice message.
    """
    cache = get_media_cache()
    cached_path, duration = cache.get_audio(audio_path)

    # Use the **cached** filename's stem with the **cached** file's
    # actual extension. The cache may have transcoded a .ogg source
    # to .mp3 to avoid Telegram's voice-message auto-classifier;
    # uploading it as "life_its_good.ogg" with mime audio/ogg would
    # contradict the real MP3 bytes inside and trip ``MEDIA_EMPTY``
    # on sendMultiMedia. Keep the original stem so the recipient
    # still sees a meaningful track name.
    src_stem = Path(audio_path).stem
    upload_name = src_stem + cached_path.suffix

    file_bytes = _upload(conn, str(cached_path),
                         file_name=upload_name,
                         session_path=session_path)

    mime = _guess_mime(str(cached_path))
    if not mime.startswith("audio/"):
        # Fall back to a sensible default — Telegram needs a proper
        # audio/* MIME so its player decodes the stream.
        mime = "audio/mpeg"

    attrs = [
        DocumentAttributeAudio(
            duration=int(duration or 0),
            voice=False,
            title=title,
            performer=performer,
        ).serialize(),
        DocumentAttributeFilename(
            file_name=upload_name,
        ).serialize(),
    ]

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type=mime,
        attributes=attrs,
    ).serialize()


def build_voice_media(conn: AuthConnection, voice_path: str,
                      session_path: str = None,
                      waveform: bytes = None) -> bytes:
    """Upload a voice message and return InputMediaUploadedDocument bytes.

    Always emits the ``waveform`` field of ``documentAttributeAudio``
    so the recipient client renders the wave bars next to the voice
    bubble. Without this Telegram renders a flat / silent UI, which
    is what the user saw on mp3 → Opus conversions.

    ``waveform`` marks a ready recording (see ``MediaCache.get_voice``).
    """
    cache = get_media_cache()
    cached_path, duration, waveform = cache.get_voice(voice_path, waveform)

    file_bytes = _upload(conn, str(cached_path),
                         file_name="voice.ogg",
                         session_path=session_path)

    attrs = [
        DocumentAttributeAudio(
            duration=duration, voice=True,
            waveform=waveform if waveform else None,
        ).serialize(),
        DocumentAttributeFilename(
            file_name="voice.ogg",
        ).serialize(),
    ]

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type="audio/ogg",
        attributes=attrs,
    ).serialize()


def _prepare_video_note(item: Any, layer: int) -> Tuple[Path, bytes]:
    """The file of a video message and its ``documentAttributeVideo``.

    ``item`` is the path, or a dict with ``file`` and either ``shape`` -- the
    outline of a message made from any video -- or ``display_events``, which
    mark a ready recording (see ``MediaCache.get_video_note``) and say how it
    is shown (:mod:`tgnet.tl.video_message`).

    A client of an older layer has no shapes: the message goes out round.
    """
    details = item if isinstance(item, dict) else {}
    events = details.get("display_events")
    recorded = events is not None
    if not recorded:
        events = shape_events(details.get("shape"))
    elif (shows_two_cameras(events)
          and layer < schema.VIDEO_MESSAGE_DISPLAY_LAYER):
        raise ValueError("A video message of two cameras needs layer "
                         f"{schema.VIDEO_MESSAGE_DISPLAY_LAYER}, "
                         f"this account speaks {layer}")
    display = serialize_display(events)

    path, duration, width, height = get_media_cache().get_video_note(
        _get_file_path(item), recorded=recorded)
    return path, DocumentAttributeVideo(
        duration=duration, w=width, h=height,
        round_message=True,
        supports_streaming=True,
        display_metadata=display,
    ).serialize(layer)


def build_video_note_media(conn: AuthConnection, item: Any,
                           session_path: str = None) -> bytes:
    """Upload a video note and return InputMediaUploadedDocument bytes."""
    path, attribute = _prepare_video_note(item, conn.layer)
    file_bytes = _upload(conn, str(path),
                         file_name="video_note.mp4",
                         session_path=session_path)

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type="video/mp4",
        attributes=[attribute],
    ).serialize()


def build_file_media(conn: AuthConnection, file_path: str,
                     session_path: str = None) -> bytes:
    """Upload a generic file and return InputMediaUploadedDocument bytes."""
    cache = get_media_cache()
    source = cache.get_file(file_path)

    file_bytes = _upload(conn, str(source), session_path=session_path)
    mime = _guess_mime(str(source))

    attrs = [
        DocumentAttributeFilename(
            file_name=source.name,
        ).serialize(),
    ]

    return InputMediaUploadedDocument(
        file_bytes=file_bytes,
        mime_type=mime,
        attributes=attrs,
        force_file=True,
    ).serialize()


def send_media_message(
    conn: AuthConnection,
    peer_bytes: bytes,
    text: str = "",
    media_bytes: bytes = None,
    reply_to_msg_id: int = None,
    entities_bytes: bytes = None,
) -> Dict[str, Any]:
    """Send a media message using messages.sendMedia."""
    reply_to_bytes = None
    if reply_to_msg_id:
        reply_to_bytes = InputReplyToMessage(
            reply_to_msg_id=reply_to_msg_id,
        ).serialize(conn.layer)

    req = SendMedia(
        peer_bytes=peer_bytes,
        media_bytes=media_bytes,
        message=text,
        reply_to_bytes=reply_to_bytes,
        entities_bytes=entities_bytes,
    )
    result = conn.send(req)
    check_rpc_result(result, "messages.sendMedia")
    return result


def send_multi_media_message(
    conn: AuthConnection,
    peer_bytes: bytes,
    media_items: list,
    caption: str = "",
    entities_bytes: bytes = None,
    session_path: str = None,
    reply_to_msg_id: int = None,
) -> Dict[str, Any]:
    """Send multiple media items as an album via messages.sendMultiMedia.

    Mimics Android client behavior:
      1. Upload each file via messages.uploadMedia (parallel)
      2. Extract InputMediaPhoto/InputMediaDocument from responses
      3. Send messages.sendMultiMedia with the references

    Args:
        conn: Authenticated MTProto connection.
        peer_bytes: Serialized InputPeer.
        media_items: List of dicts with keys: file, type, spoiler.
        caption: Text caption (attached to first item).
        entities_bytes: Serialized entities for the caption.
        session_path: Session path for parallel upload.
        reply_to_msg_id: Message the album answers, when it is a reply.

    Returns:
        Raw RPC result dict.
    """
    from multogram_messenger.telegram.tgnet.tl.primitives import (
        TLReader, VECTOR_MAGIC,
    )
    from multogram_messenger.telegram.tgnet.tl import schema

    if not media_items:
        raise ValueError("No media items to send")

    # Album upload runs in TWO phases, both parallel where it is
    # safe to be:
    #
    # **Phase 1** — heavy I/O — runs in parallel across every album
    # item, each thread borrowing one MTProto worker connection
    # from a pre-opened :class:`WorkerConnectionPool`. The pool
    # opens its connections **once, serially** at album start and
    # reuses them across every file — so a 10-photo album pays the
    # handshake cost N times (= pool size, capped at the album
    # length) instead of 10 times, and never kicks off the
    # simultaneous handshake burst that caused ``timed out`` when
    # the session is busy with other RPCs (downloads, push polling,
    # …).
    #
    # **Phase 2** — ``messages.uploadMedia`` per item, registering
    # the uploaded bytes as a server-side Photo/Document. The RPC
    # is metadata-only (~50–300 ms each) and can run on any
    # connection that shares the same auth_key, so we reuse the
    # phase-1 worker pool to dispatch all N calls **concurrently**,
    # each on its own borrowed connection. Sharing the main
    # ``conn`` across threads is unsafe (``AuthConnection.send``
    # has no socket-level lock — that's the ``transport frame
    # error`` we used to see), but every pool connection has an
    # independent MTProto session and never sees more than one
    # in-flight RPC at a time. Net effect for an 8-photo album:
    # phase 2 collapses from ~8 × 50 ms = 400 ms sequential to a
    # single-RPC ceiling of ~100 ms.
    #
    # **Phase 3** — the final ``messages.sendMultiMedia`` — runs
    # back on the caller's ``conn`` so the response surfaces via
    # the same connection the dispatcher reads from.

    # Decide on the pool size. We never need more than the album
    # length, and we cap at ``ALBUM_PARALLEL_MAX`` so very large
    # albums don't exceed Telegram's per-auth_key connection
    # tolerance. The pool is only built when ``session_path`` is
    # available; without one, parallel_upload manages its own
    # connections.
    upload_pool: Optional[WorkerConnectionPool] = None
    if session_path:
        pool_size = min(len(media_items), ALBUM_PARALLEL_MAX)
        upload_pool = WorkerConnectionPool(session_path, pool_size,
                                           home_conn=conn)

    def _phase1_upload_bytes(item):
        """Heavy phase: cache + chunk-upload.

        Each call borrows one worker connection from
        ``upload_pool`` for the duration of its file upload —
        chunks for the same file ship sequentially through that
        connection, parallelism comes from sibling album items
        each holding a different borrowed connection. The shared
        ``conn`` is never touched here.

        Returns ``(item, uploaded_media_bytes)`` so phase 2 can
        pick up the spoiler / type flags without re-deriving
        them.
        """
        path = item["file"]
        media_type = item.get("type", "photo")
        spoiler = item.get("spoiler", False)

        def _push(file_path: str, file_name: str) -> bytes:
            """Upload via the pool when available; fall back to the
            legacy fresh-connections-per-file path when no
            session_path was supplied."""
            if upload_pool is not None:
                with upload_pool.borrow() as worker_conn:
                    return upload_file_with_conn(
                        worker_conn, file_path, file_name=file_name,
                    )
            return _upload(conn, file_path, file_name=file_name,
                           session_path=session_path)

        if media_type == "photo":
            cache = get_media_cache()
            cached_path, w, h = cache.get_photo(path)
            file_bytes = _push(str(cached_path),
                               Path(path).stem + ".jpg")
            uploaded_media = InputMediaUploadedPhoto(
                file_bytes=file_bytes, spoiler=spoiler).serialize(conn.layer)
        elif media_type == "video":
            cache = get_media_cache()
            cached_path, duration, w, h = cache.get_video(path)
            file_bytes = _push(str(cached_path),
                               Path(path).stem + ".mp4")
            attrs = [
                DocumentAttributeVideo(
                    duration=duration, w=w, h=h,
                    supports_streaming=True).serialize(conn.layer),
                DocumentAttributeFilename(
                    file_name=Path(path).name).serialize(),
            ]
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type="video/mp4",
                attributes=attrs, spoiler=spoiler).serialize()
        elif media_type == "gif":
            cache = get_media_cache()
            cached_path, duration, w, h = cache.get_gif(path)
            file_bytes = _push(str(cached_path),
                               Path(path).stem + ".mp4")
            attrs = [
                DocumentAttributeAnimated().serialize(),
                DocumentAttributeVideo(
                    duration=duration, w=w, h=h,
                    supports_streaming=True).serialize(conn.layer),
                DocumentAttributeFilename(
                    file_name=Path(path).stem + ".mp4").serialize(),
            ]
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type="video/mp4",
                attributes=attrs).serialize()
        elif media_type == "voice":
            # Voice message in an album — Telegram renders these as
            # individual rows, but the upload path is identical to a
            # single voice send (Opus OGG + audio attr with the
            # voice bit set + waveform so the wave UI shows up).
            cache = get_media_cache()
            cached_path, duration, waveform = cache.get_voice(path)
            file_bytes = _push(str(cached_path), "voice.ogg")
            attrs = [
                DocumentAttributeAudio(
                    duration=duration, voice=True,
                    waveform=waveform if waveform else None,
                ).serialize(),
                DocumentAttributeFilename(
                    file_name="voice.ogg").serialize(),
            ]
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type="audio/ogg",
                attributes=attrs).serialize()
        elif media_type == "audio":
            cache = get_media_cache()
            cached_path, duration = cache.get_audio(path)
            # The cache may have transcoded .ogg → .mp3 to dodge the
            # voice-message auto-classifier; upload under the cached
            # extension so MIME / filename / content all agree.
            upload_name = Path(path).stem + cached_path.suffix
            file_bytes = _push(str(cached_path), upload_name)
            mime = _guess_mime(str(cached_path))
            if not mime.startswith("audio/"):
                mime = "audio/mpeg"
            attrs = [
                DocumentAttributeAudio(
                    duration=int(duration or 0),
                    voice=False,
                    title=item.get("title"),
                    performer=item.get("performer"),
                ).serialize(),
                DocumentAttributeFilename(
                    file_name=upload_name).serialize(),
            ]
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type=mime,
                attributes=attrs).serialize()
        elif media_type == "video_note":
            cached_path, attribute = _prepare_video_note(item, conn.layer)
            file_bytes = _push(str(cached_path), "video_note.mp4")
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type="video/mp4",
                attributes=[attribute]).serialize()
        else:
            file_bytes = _push(path, Path(path).name)
            attrs = [DocumentAttributeFilename(
                file_name=Path(path).name).serialize()]
            uploaded_media = InputMediaUploadedDocument(
                file_bytes=file_bytes, mime_type=_guess_mime(path),
                attributes=attrs).serialize()

        return item, uploaded_media

    def _phase2_register_media(item_and_uploaded):
        """Light phase: register the uploaded body server-side via
        ``messages.uploadMedia`` and return the resulting
        ``InputMediaPhoto`` / ``InputMediaDocument`` blob.

        Runs on a borrowed pool connection (when a pool is
        available) so N items dispatch concurrently without ever
        touching the caller's shared ``conn``.
        """
        item, uploaded_media = item_and_uploaded
        spoiler = item.get("spoiler", False)
        # messages.uploadMedia, in the form of the connection that sends it
        # (Telegram Android writes the one before business connections).
        upload_req = UploadMedia(peer_bytes, uploaded_media)
        if upload_pool is not None:
            with upload_pool.borrow() as worker_conn:
                result = worker_conn.send(upload_req)
        else:
            result = conn.send(upload_req)
        raw = check_rpc_result(result, "messages.uploadMedia")
        # The pool's connections are opened from ``conn`` and speak its
        # layer.
        return _extract_input_media(raw, conn.layer, spoiler)

    try:
        # Phase 1 in parallel — album order preserved.
        phase1_results = _upload_album_items_parallel(
            media_items, _phase1_upload_bytes,
        )

        # Phase 2 in parallel on the same pool — every call holds
        # its own connection for the duration of the RPC. Album
        # order is preserved by the helper.
        input_media_list = _upload_album_items_parallel(
            phase1_results, _phase2_register_media,
        )
    finally:
        # Tear down the pool whether the album succeeded or failed.
        # The connections are short-lived per-album resources; the
        # main ``conn`` (used by phase 3 below) is owned by the
        # caller and outlives this function.
        if upload_pool is not None:
            upload_pool.close_all()

    # Step 2: Build InputSingleMedia vector
    # Caption + entities go on the LAST item — Telegram displays the
    # caption below all album items, attached to the last element.
    last_idx = len(input_media_list) - 1
    single_media_items = []
    for i, media_bytes in enumerate(input_media_list):
        if i == last_idx and caption:
            item = InputSingleMedia(
                media_bytes=media_bytes,
                message=caption,
                entities_bytes=entities_bytes,
            )
        else:
            item = InputSingleMedia(
                media_bytes=media_bytes,
                message="",
            )
        single_media_items.append(item.serialize())

    # Step 3: Send album
    reply_to_bytes = None
    if reply_to_msg_id:
        reply_to_bytes = InputReplyToMessage(
            reply_to_msg_id=reply_to_msg_id,
        ).serialize(conn.layer)
    req = SendMultiMedia(
        peer_bytes=peer_bytes,
        multi_media=single_media_items,
        reply_to_bytes=reply_to_bytes,
    )
    result = conn.send(req.serialize())
    check_rpc_result(result, "messages.sendMultiMedia")
    return result


def input_media_reference(kind: str, media_id: int, access_hash: int,
                          file_reference: bytes, layer: int,
                          spoiler: bool = False) -> bytes:
    """Build the InputMedia that points at a photo or document Telegram
    already stores -- ``kind`` is ``"photo"`` or ``"document"``.

    Sending media this way references the existing file on the server:
    nothing is downloaded or uploaded again. The form of InputMediaPhoto
    follows ``layer``, the layer of the connection the message goes out
    on.
    """
    if kind == "photo":
        # InputPhoto#3bb3b94a id:long access_hash:long file_reference:bytes
        input_photo = (TL.int32(0x3BB3B94A)
                       + TL.int64(int(media_id))
                       + TL.int64(int(access_hash))
                       + TL.string(file_reference))
        # InputMediaPhoto: flags:# spoiler:flags.1?true id:InputPhoto
        # (live_photo / video under flags.2 from layer 224 -- unset)
        im_flags = 2 if spoiler else 0  # flags.1 = spoiler
        return (TL.int32(schema.INPUT_MEDIA_PHOTO.at(layer))
                + TL.int32(im_flags)
                + input_photo)
    if kind == "document":
        # InputDocument#1abfb575 id:long access_hash:long
        # file_reference:bytes
        input_doc = (TL.int32(0x1ABFB575)
                     + TL.int64(int(media_id))
                     + TL.int64(int(access_hash))
                     + TL.string(file_reference))
        # InputMediaDocument#a8763ab5: flags:# spoiler:flags.2?true
        # id:InputDocument (video_cover / video_timestamp under
        # flags.3/4 -- unset)
        im_flags = 4 if spoiler else 0  # flags.2 = spoiler
        return (TL.int32(schema.INPUT_MEDIA_DOCUMENT)
                + TL.int32(im_flags)
                + input_doc)
    raise ValueError(f"No InputMedia reference for media kind {kind!r}")


def _extract_input_media(raw: bytes, layer: int,
                         spoiler: bool = False) -> bytes:
    """Extract InputMediaPhoto or InputMediaDocument from a MessageMedia response.

    messages.uploadMedia returns messageMediaPhoto or messageMediaDocument.
    We extract the photo/document id + access_hash + file_reference and
    build the corresponding InputMediaPhoto/InputMediaDocument, in the form
    of ``layer`` -- the layer of the connection the album goes out on.
    """
    media = read_object(raw)
    for kind in ("photo", "document"):
        if media is None or media.name != f"messageMedia{kind.capitalize()}":
            continue
        file = media.get(kind)
        if file is None or "file_reference" not in file:
            raise ValueError(f"uploadMedia returned empty {kind}")
        return input_media_reference(kind, file.get("id"),
                                     file.get("access_hash"),
                                     file.get("file_reference"),
                                     layer, spoiler)
    raise ValueError("Unexpected uploadMedia response: "
                     f"0x{int.from_bytes(raw[:4], 'little'):08X}")


# Frontends regularly use both singular and plural forms for the
# media keys (``voice`` / ``voices``, ``audio`` / ``audios``,
# ``photo`` / ``photos``, ``video_note`` / ``video_notes`` …). We
# accept every variant by normalising them through this map. Anything
# not listed here is ignored by the media pipeline.
MEDIA_KEY_ALIASES: Dict[str, str] = {
    "photos":      "photos",
    "photo":       "photos",
    "videos":      "videos",
    "video":       "videos",
    "gifs":        "gifs",
    "gif":         "gifs",
    "files":       "files",
    "file":        "files",
    "documents":   "files",
    "document":    "files",
    "docs":        "files",
    "doc":         "files",
    "voice":       "voice",
    "voices":      "voice",
    "audio":       "audio",
    "audios":      "audio",
    "video_notes": "video_notes",
    "video_note":  "video_notes",
}


# Sentinel: the content string is not structured data and should be
# treated as plain message text.
_CONTENT_NOT_STRUCTURED = object()


def _load_content_string(text: str) -> Any:
    """Parse a content string into a dict/list, trying JSON then a
    Python literal.

    A caller may hand an object over as ``str(dict)`` — a Python ``repr`` with
    single quotes and ``True``/``False``/``None`` tokens, which
    ``json.loads`` rejects. ``ast.literal_eval`` parses that form
    safely (it evaluates only literals, never code).

    Returns the parsed object on success, or ``_CONTENT_NOT_STRUCTURED``
    when the string is not structured data (so the caller treats it as
    plain text). Scalars like ``"42"`` parse as JSON but are reported as
    not-structured, matching the historical behaviour where only dict
    payloads drove media handling.
    """
    import json

    try:
        loaded = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        loaded = _CONTENT_NOT_STRUCTURED

    if isinstance(loaded, (dict, list)):
        return loaded

    # JSON gave a scalar (or failed). Try a Python literal, but only
    # when the text looks like a dict/list so a bare word/number still
    # falls through to plain-text handling.
    stripped = text.strip()
    if stripped[:1] in ("{", "["):
        import ast
        try:
            obj = ast.literal_eval(stripped)
        except (ValueError, SyntaxError, TypeError, MemoryError, RecursionError):
            return _CONTENT_NOT_STRUCTURED
        if isinstance(obj, (dict, list)):
            return obj

    return _CONTENT_NOT_STRUCTURED


def resolve_message_content(content: Any, default_text: str = "") -> tuple:
    """Normalize a message ``content`` payload into ``(text, media)``.

    ``content`` may arrive as:
      - a dict (already structured);
      - a JSON string;
      - a Python-literal string (a ``repr`` of a dict — see
        :func:`_load_content_string`).

    Two dict shapes are accepted, with the same precedence everywhere:
      1. **Flat** — media keys (``photos``/``videos``/...) sit at the
         top level; the caption comes from ``default_text``.
      2. **Wrapped** — a ``{message, content}`` envelope where the
         caption is ``message.text`` and the media list is ``content``.

    A string that is neither valid JSON nor a Python-literal dict/list
    is treated as plain message text. Returns
    ``(message_text, media_content_or_None)``.
    """
    message_text = default_text
    media_content = None

    if not content:
        return message_text, media_content

    parsed = content
    if isinstance(parsed, str):
        loaded = _load_content_string(parsed)
        if loaded is _CONTENT_NOT_STRUCTURED:
            return parsed, None
        parsed = loaded

    if isinstance(parsed, dict):
        # Flat shape (top-level media keys) wins over the wrapped
        # envelope, so a payload mixing ``photos`` and ``message``
        # still resolves to the flat shape with the caption taken
        # from ``default_text``.
        if any(k in MEDIA_KEY_ALIASES for k in parsed):
            media_content = parsed
        else:
            msg_data = parsed.get("message", {})
            if isinstance(msg_data, dict) and msg_data.get("text"):
                message_text = msg_data["text"]
            content_data = parsed.get("content")
            if isinstance(content_data, dict):
                media_content = content_data

    return message_text, media_content


def _collect_canonical_media(content: Any) -> Dict[str, list]:
    """Walk ``content`` and return a dict keyed by the *canonical*
    media name, with every alias folded together. Non-dict input
    and empty lists are dropped. The output preserves caller order
    within each canonical bucket so the priority resolution below
    behaves deterministically.
    """
    out: Dict[str, list] = {}
    if not isinstance(content, dict):
        return out
    for raw_key, items in content.items():
        canonical = MEDIA_KEY_ALIASES.get(raw_key)
        if not canonical:
            continue
        if not isinstance(items, list) or not items:
            continue
        out.setdefault(canonical, []).extend(items)
    return out


def build_media_from_content(
    conn: AuthConnection,
    content: Dict[str, Any],
    session_path: str = None,
) -> Optional[bytes]:
    """Build InputMedia bytes from the frontend content dict.

    Accepts both singular and plural media keys — ``voice`` /
    ``voices``, ``audio`` / ``audios``, ``photo`` / ``photos``,
    ``video`` / ``videos``, ``file`` / ``files``, ``video_note`` /
    ``video_notes``. Items may be plain strings (path) or dicts
    carrying ``{file, spoiler, title, performer, shape, ...}``.

    Priority when multiple categories are populated (single-media
    sendMedia call): photos → videos → voice → audio → video_notes
    → files. Albums go through :func:`send_multi_media_message`
    instead and respect the user-supplied order.

    When session_path is provided, uploads run in parallel across
    multiple MTProto connections for maximum speed.
    """
    if not content:
        return None

    canon = _collect_canonical_media(content)
    if not canon:
        return None

    def _maybe(items_key: str, builder):
        for item in canon.get(items_key, []):
            path = _get_file_path(item)
            if path:
                return builder(item, path)
        return None

    out = _maybe(
        "photos",
        lambda item, p: build_photo_media(
            conn, p, session_path, spoiler=_get_spoiler(item),
        ),
    )
    if out is not None: return out

    out = _maybe(
        "videos",
        lambda item, p: build_video_media(conn, p, session_path),
    )
    if out is not None: return out

    out = _maybe(
        "gifs",
        lambda item, p: build_gif_media(conn, p, session_path),
    )
    if out is not None: return out

    out = _maybe(
        "voice",
        lambda item, p: build_voice_media(
            conn, p, session_path, waveform=_get_waveform(item),
        ),
    )
    if out is not None: return out

    out = _maybe(
        "audio",
        lambda item, p: build_audio_media(
            conn, p, session_path,
            title=item.get("title") if isinstance(item, dict) else None,
            performer=item.get("performer")
                if isinstance(item, dict) else None,
        ),
    )
    if out is not None: return out

    out = _maybe(
        "video_notes",
        lambda item, p: build_video_note_media(conn, item, session_path),
    )
    if out is not None: return out

    out = _maybe(
        "files",
        lambda item, p: build_file_media(conn, p, session_path),
    )
    return out


def send_content(
    conn: AuthConnection,
    peer_bytes: bytes,
    content: Dict[str, Any],
    text: str = "",
    session_path: str = None,
    reply_to_msg_id: int = None,
    entities_bytes: bytes = None,
) -> Dict[str, Any]:
    """Upload the one media item of ``content`` and send it.

    Shapes of video messages belong to Telegram Premium. Where the account
    is refused one for that, the message goes out round: it is the same
    message to read, and a mailing does not stop at the accounts without
    Premium.
    """
    def send(what: Dict[str, Any]) -> Dict[str, Any]:
        media_bytes = build_media_from_content(conn, what, session_path)
        if media_bytes is None:
            raise ValueError("Failed to build media from content")
        return send_media_message(
            conn=conn, peer_bytes=peer_bytes, text=text,
            media_bytes=media_bytes, reply_to_msg_id=reply_to_msg_id,
            entities_bytes=entities_bytes)

    try:
        return send(content)
    except ActionError as exc:
        plain = _without_shape(content)
        if plain is None or "PREMIUM_ACCOUNT_REQUIRED" not in exc.message:
            raise
        log.info("No shapes without Telegram Premium: sending it round")
        return send(plain)


def _without_shape(content: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """``content`` with its video message in the usual circle; ``None`` when
    it has no shaped one, or one that cannot be shown without its events."""
    notes = _collect_canonical_media(content).get("video_notes", [])
    shaped = [item for item in notes if isinstance(item, dict)
              and (item.get("shape") or item.get("display_events"))]
    if not shaped or any(shows_two_cameras(item.get("display_events"))
                         for item in shaped):
        return None
    return {"video_notes": [
        {"file": _get_file_path(item),
         **({"display_events": []} if isinstance(item, dict)
            and item.get("display_events") is not None else {})}
        for item in notes]}


def has_media_content(content) -> bool:
    """Check if content dict contains any media files.

    Items in each list can be either strings (file paths) or dicts
    with a "file" key: {"file": "path", "spoiler": true, ...}.
    Every media-key alias documented in :data:`MEDIA_KEY_ALIASES` is
    accepted, so a frontend that sends ``"audio"`` or ``"voices"``
    instead of the canonical ``"audio"`` / ``"voice"`` still gets
    routed through the media path.
    """
    if not isinstance(content, dict):
        return False
    canon = _collect_canonical_media(content)
    for items in canon.values():
        if any(_get_file_path(item) for item in items):
            return True
    return False


def _get_file_path(item) -> str:
    """Extract file path from a media item (string or dict)."""
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        return item.get("file", "")
    return ""


def _get_waveform(item) -> Optional[bytes]:
    """The waveform a recorded voice message brings along (hex of the
    63 bytes Telegram stores: 100 samples of 5 bits)."""
    if not isinstance(item, dict):
        return None
    try:
        waveform = bytes.fromhex(item.get("waveform") or "")
    except (TypeError, ValueError):
        return None
    return waveform if len(waveform) == 63 else None


def _get_spoiler(item) -> bool:
    """Extract spoiler flag from a media item."""
    if isinstance(item, dict):
        return bool(item.get("spoiler", False))
    return False
