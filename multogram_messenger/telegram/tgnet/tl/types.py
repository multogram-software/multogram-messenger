"""
tgnet.tl.types
==============

TL type definitions — constructors that represent data structures
(not RPC methods).  Mirrors Telethon's ``tl/types.py`` pattern.

Each class has:
  - ``CONSTRUCTOR``: from ``schema.py``
  - ``serialize()``: produce wire bytes
"""

from __future__ import annotations

import struct
from typing import List

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import LayerBound
from multogram_messenger.telegram.tgnet.tl.primitives import TL, VECTOR_MAGIC


# ===================================================================
# JSON value types  (used in initConnection params)
# ===================================================================
class JsonNumber:
    """jsonNumber#2be0dfa4 value:double"""
    CONSTRUCTOR = schema.JSON_NUMBER

    def __init__(self, value: float):
        self.value = float(value)

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + struct.pack("<d", self.value)


class JsonString:
    """jsonString#b71e767a value:string"""
    CONSTRUCTOR = schema.JSON_STRING

    def __init__(self, value: str):
        self.value = value

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.value)


class JsonObjectValue:
    """jsonObjectValue#c0de1bd9 key:string value:JSONValue"""
    CONSTRUCTOR = schema.JSON_OBJECT_VALUE

    def __init__(self, key: str, value):
        self.key, self.value = key, value

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.string(self.key)
                + self.value.serialize())


class JsonObject:
    """jsonObject#99c1d49d value:Vector<JSONObjectValue>"""
    CONSTRUCTOR = schema.JSON_OBJECT

    def __init__(self, values: List[JsonObjectValue]):
        self.values = values

    def serialize(self) -> bytes:
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(VECTOR_MAGIC)
               + TL.int32(len(self.values)))
        for v in self.values:
            buf += v.serialize()
        return buf


# ===================================================================
# CodeSettings  (used by auth.sendCode)
# ===================================================================
class CodeSettings(LayerBound):
    """codeSettings flags:#
    allow_flashcall:flags.0?true  current_number:flags.1?true
    allow_app_hash:flags.4?true   allow_missed_call:flags.5?true
    logout_tokens:flags.6?Vector<bytes>
    allow_firebase:flags.7?true   token:flags.8?string
    app_sandbox:flags.8?Bool      unknown_number:flags.9?true
    sim_status:flags.10?InputSimStatus (see :data:`schema.CODE_SETTINGS`)

    ``sim_status`` is what a phone states about the SIM card in it; the
    client has no card to state anything about and leaves it out.
    """
    FORMS = schema.CODE_SETTINGS

    def __init__(self, *, allow_flashcall=False, current_number=False,
                 allow_app_hash=False, allow_missed_call=False,
                 allow_firebase=False, unknown_number=False,
                 logout_tokens=None, token=None, app_sandbox=False):
        self.allow_flashcall = allow_flashcall
        self.current_number = current_number
        self.allow_app_hash = allow_app_hash
        self.allow_missed_call = allow_missed_call
        self.allow_firebase = allow_firebase
        self.unknown_number = unknown_number
        self.logout_tokens = logout_tokens
        self.token = token
        self.app_sandbox = app_sandbox

    @property
    def flags(self) -> int:
        """The flags word the settings are written with."""
        flags = 0
        if self.allow_flashcall:   flags |= 1
        if self.current_number:    flags |= 2
        if self.allow_app_hash:    flags |= 16
        if self.allow_missed_call: flags |= 32
        if self.logout_tokens is not None: flags |= 64
        if self.allow_firebase:    flags |= 128
        if self.token is not None: flags |= 256
        if self.unknown_number:    flags |= 512
        return flags

    def serialize(self, layer: int) -> bytes:
        flags = self.flags
        buf = TL.int32(self.FORMS.at(layer)) + TL.int32(flags)
        if flags & 64:
            buf += TL.vector([TL.string(t) for t in self.logout_tokens])
        if flags & 256:
            buf += TL.string(self.token) + TL.bool(self.app_sandbox)
        return buf


# ===================================================================
# InputReplyTo  (used by messages.sendMessage reply_to field)
# ===================================================================
class InputReplyToMessage(LayerBound):
    """inputReplyToMessage flags:# reply_to_msg_id:int
    top_msg_id:flags.0?int reply_to_peer_id:flags.1?InputPeer ...
    (see :data:`schema.INPUT_REPLY_TO_MESSAGE`)"""
    FORMS = schema.INPUT_REPLY_TO_MESSAGE

    def __init__(self, reply_to_msg_id: int, top_msg_id: int = None,
                 reply_to_peer_bytes: bytes = None):
        self.reply_to_msg_id = reply_to_msg_id
        self.top_msg_id = top_msg_id
        self.reply_to_peer_bytes = reply_to_peer_bytes

    def serialize(self, layer: int) -> bytes:
        flags = 0
        if self.top_msg_id is not None:
            flags |= 1
        if self.reply_to_peer_bytes is not None:
            flags |= 2
        buf = (TL.int32(self.FORMS.at(layer))
               + TL.int32(flags)
               + TL.int32(self.reply_to_msg_id))
        if flags & 1:
            buf += TL.int32(self.top_msg_id)
        if flags & 2:
            buf += self.reply_to_peer_bytes
        return buf


# ===================================================================
# Reaction types (used by messages.sendReaction)
# ===================================================================
class ReactionEmoji:
    """reactionEmoji#1b2286b8 emoticon:string"""
    CONSTRUCTOR = schema.REACTION_EMOJI

    def __init__(self, emoticon: str):
        self.emoticon = emoticon

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.emoticon)


class ReactionCustomEmoji:
    """reactionCustomEmoji#8935fc73 document_id:long"""
    CONSTRUCTOR = schema.REACTION_CUSTOM_EMOJI

    def __init__(self, document_id: int):
        self.document_id = document_id

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.int64(self.document_id)


# ===================================================================
# Input peer builders
# ===================================================================


class EmailVerificationCode:
    """emailVerificationCode#922e55a9 code:string"""
    CONSTRUCTOR = schema.EMAIL_VERIFICATION_CODE

    def __init__(self, code: str):
        self.code = code

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.code)


# ===================================================================
# Input file types (used by upload)
# ===================================================================
class InputFile:
    """inputFile#f52ff27f id:long parts:int name:string md5_checksum:string"""
    CONSTRUCTOR = schema.INPUT_FILE

    def __init__(self, file_id: int, parts: int, name: str,
                 md5_checksum: str = ""):
        self.file_id = file_id
        self.parts = parts
        self.name = name
        self.md5_checksum = md5_checksum

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.file_id)
                + TL.int32(self.parts)
                + TL.string(self.name)
                + TL.string(self.md5_checksum))


class InputFileBig:
    """inputFileBig#fa4f0bb5 id:long parts:int name:string"""
    CONSTRUCTOR = schema.INPUT_FILE_BIG

    def __init__(self, file_id: int, parts: int, name: str):
        self.file_id = file_id
        self.parts = parts
        self.name = name

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.file_id)
                + TL.int32(self.parts)
                + TL.string(self.name))


# ===================================================================
# Input media types (used by messages.sendMedia)
# ===================================================================
class InputMediaUploadedPhoto(LayerBound):
    """inputMediaUploadedPhoto flags:# spoiler:flags.2?true
    file:InputFile stickers:flags.0?Vector<InputDocument>
    ttl_seconds:flags.1?int (see :data:`schema.INPUT_MEDIA_UPLOADED_PHOTO`)"""
    FORMS = schema.INPUT_MEDIA_UPLOADED_PHOTO

    def __init__(self, file_bytes: bytes, spoiler: bool = False,
                 ttl_seconds: int = None):
        self.file_bytes = file_bytes
        self.spoiler = spoiler
        self.ttl_seconds = ttl_seconds

    def serialize(self, layer: int) -> bytes:
        flags = 0
        if self.spoiler:
            flags |= 4
        if self.ttl_seconds is not None:
            flags |= 2
        buf = (TL.int32(self.FORMS.at(layer))
               + TL.int32(flags)
               + self.file_bytes)
        if self.ttl_seconds is not None:
            buf += TL.int32(self.ttl_seconds)
        return buf


class InputSingleMedia:
    """inputSingleMedia#1cc6e91f flags:# media:InputMedia random_id:long
    message:string entities:flags.0?Vector<MessageEntity>"""
    CONSTRUCTOR = schema.INPUT_SINGLE_MEDIA

    def __init__(self, media_bytes: bytes, message: str = "",
                 random_id: int = 0, entities_bytes: bytes = None):
        self.media_bytes = media_bytes
        self.message = message
        self.random_id = random_id or int.from_bytes(
            __import__("secrets").token_bytes(8), "little")
        self.entities_bytes = entities_bytes

    def serialize(self) -> bytes:
        flags = 0
        if self.entities_bytes is not None:
            flags |= 1
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.media_bytes
               + TL.int64(self.random_id)
               + TL.string(self.message))
        if self.entities_bytes is not None:
            buf += self.entities_bytes
        return buf


class InputMediaUploadedDocument:
    """inputMediaUploadedDocument#037c9330 flags:# nosound_video:flags.3?true
    force_file:flags.4?true spoiler:flags.5?true
    file:InputFile thumb:flags.2?InputFile mime_type:string
    attributes:Vector<DocumentAttribute> stickers:flags.0?Vector<InputDocument>
    video_cover:flags.6?InputPhoto video_timestamp:flags.7?int
    ttl_seconds:flags.1?int"""
    CONSTRUCTOR = schema.INPUT_MEDIA_UPLOADED_DOCUMENT

    def __init__(self, file_bytes: bytes, mime_type: str,
                 attributes: List[bytes], thumb_bytes: bytes = None,
                 nosound_video: bool = False, force_file: bool = False,
                 spoiler: bool = False, ttl_seconds: int = None):
        self.file_bytes = file_bytes
        self.mime_type = mime_type
        self.attributes = attributes
        self.thumb_bytes = thumb_bytes
        self.nosound_video = nosound_video
        self.force_file = force_file
        self.spoiler = spoiler
        self.ttl_seconds = ttl_seconds

    def serialize(self) -> bytes:
        flags = 0
        if self.ttl_seconds is not None:
            flags |= 2
        if self.thumb_bytes is not None:
            flags |= 4
        if self.nosound_video:
            flags |= 8
        if self.force_file:
            flags |= 16
        if self.spoiler:
            flags |= 32
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.file_bytes)
        if self.thumb_bytes is not None:
            buf += self.thumb_bytes
        buf += TL.string(self.mime_type)
        buf += TL.vector(self.attributes)
        if self.ttl_seconds is not None:
            buf += TL.int32(self.ttl_seconds)
        return buf


# ===================================================================
# Document attribute types
# ===================================================================
class DocumentAttributeFilename:
    """documentAttributeFilename#15590068 file_name:string"""
    CONSTRUCTOR = schema.DOCUMENT_ATTRIBUTE_FILENAME

    def __init__(self, file_name: str):
        self.file_name = file_name

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.file_name)


class DocumentAttributeVideo(LayerBound):
    """documentAttributeVideo flags:# round_message:flags.0?true
    supports_streaming:flags.1?true nosound:flags.3?true
    duration:double w:int h:int preload_prefix_size:flags.2?int
    video_start_ts:flags.4?double video_codec:flags.5?string
    display_metadata:flags.6?VideoMessageDisplayMetadata
    (see :data:`schema.DOCUMENT_ATTRIBUTE_VIDEO`)

    ``display_metadata`` is the serialized object (:mod:`.video_message`);
    a layer without the field sends the video without it."""
    FORMS = schema.DOCUMENT_ATTRIBUTE_VIDEO

    def __init__(self, duration: float, w: int, h: int,
                 round_message: bool = False,
                 supports_streaming: bool = True,
                 nosound: bool = False,
                 preload_prefix_size: int = None,
                 display_metadata: bytes = None):
        self.duration = duration
        self.w = w
        self.h = h
        self.round_message = round_message
        self.supports_streaming = supports_streaming
        self.nosound = nosound
        self.preload_prefix_size = preload_prefix_size
        self.display_metadata = display_metadata

    def serialize(self, layer: int) -> bytes:
        display = (self.display_metadata
                   if layer >= schema.VIDEO_MESSAGE_DISPLAY_LAYER else None)
        flags = 0
        if self.round_message:
            flags |= 1
        if self.supports_streaming:
            flags |= 2
        if self.preload_prefix_size is not None:
            flags |= 4
        if self.nosound:
            flags |= 8
        if display:
            flags |= 64
        buf = (TL.int32(self.FORMS.at(layer))
               + TL.int32(flags)
               + struct.pack("<d", self.duration)
               + TL.int32(self.w)
               + TL.int32(self.h))
        if self.preload_prefix_size is not None:
            buf += TL.int32(self.preload_prefix_size)
        if display:
            buf += display
        return buf


class DocumentAttributeAudio:
    """documentAttributeAudio#9852f9c6 flags:# voice:flags.10?true
    duration:int title:flags.0?string performer:flags.1?string
    waveform:flags.2?bytes"""
    CONSTRUCTOR = schema.DOCUMENT_ATTRIBUTE_AUDIO

    def __init__(self, duration: int, voice: bool = False,
                 title: str = None, performer: str = None,
                 waveform: bytes = None):
        self.duration = duration
        self.voice = voice
        self.title = title
        self.performer = performer
        self.waveform = waveform

    def serialize(self) -> bytes:
        flags = 0
        if self.title is not None:
            flags |= 1
        if self.performer is not None:
            flags |= 2
        if self.waveform is not None:
            flags |= 4
        if self.voice:
            flags |= (1 << 10)
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + TL.int32(self.duration))
        if self.title is not None:
            buf += TL.string(self.title)
        if self.performer is not None:
            buf += TL.string(self.performer)
        if self.waveform is not None:
            buf += TL.string(self.waveform)
        return buf


class DocumentAttributeAnimated:
    """documentAttributeAnimated#11b58939 — marker for animated GIFs.

    Carries no fields. Combined with ``documentAttributeVideo`` and
    ``documentAttributeFilename`` on a ``inputMediaUploadedDocument``
    so the recipient client renders the document as an autoplaying
    GIF rather than a regular video / file.
    """
    CONSTRUCTOR = schema.DOCUMENT_ATTRIBUTE_ANIMATED

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR)


# ===================================================================
# Input file location types (used by upload.getFile)
# ===================================================================
class InputPhotoFileLocation:
    """inputPhotoFileLocation#40bea4d5 id:long access_hash:long
    file_reference:bytes thumb_size:string"""
    CONSTRUCTOR = schema.INPUT_PHOTO_FILE_LOCATION

    def __init__(self, photo_id: int, access_hash: int,
                 file_reference: bytes, thumb_size: str = ""):
        self.photo_id = photo_id
        self.access_hash = access_hash
        self.file_reference = file_reference
        self.thumb_size = thumb_size

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.photo_id)
                + TL.int64(self.access_hash)
                + TL.string(self.file_reference)
                + TL.string(self.thumb_size))


class InputDocumentFileLocation:
    """inputDocumentFileLocation#bad07584 id:long access_hash:long
    file_reference:bytes thumb_size:string"""
    CONSTRUCTOR = schema.INPUT_DOCUMENT_FILE_LOCATION

    def __init__(self, document_id: int, access_hash: int,
                 file_reference: bytes, thumb_size: str = ""):
        self.document_id = document_id
        self.access_hash = access_hash
        self.file_reference = file_reference
        self.thumb_size = thumb_size

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.document_id)
                + TL.int64(self.access_hash)
                + TL.string(self.file_reference)
                + TL.string(self.thumb_size))


class InputPeerPhotoFileLocation:
    """inputPeerPhotoFileLocation#37257e99 flags:# big:flags.0?true
    peer:InputPeer photo_id:long

    The current profile photo of a user, chat or channel. Unlike a
    message photo it needs no file reference: the peer and the photo id
    name it. ``big`` selects the 640 px variant, otherwise the 160 px one
    is served.
    """
    CONSTRUCTOR = schema.INPUT_PEER_PHOTO_FILE_LOCATION

    def __init__(self, peer_bytes: bytes, photo_id: int, big: bool = False):
        self.peer_bytes = peer_bytes
        self.photo_id = photo_id
        self.big = big

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(1 if self.big else 0)
                + self.peer_bytes
                + TL.int64(self.photo_id))
