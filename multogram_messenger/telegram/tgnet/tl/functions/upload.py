"""upload namespace -- file upload / download methods."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class SaveFilePart:
    """upload.saveFilePart#b304a621 file_id:long file_part:int bytes:bytes = Bool"""
    CONSTRUCTOR = schema.UPLOAD_SAVE_FILE_PART

    def __init__(self, file_id: int, file_part: int, data: bytes):
        self.file_id = file_id
        self.file_part = file_part
        self.data = data

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.file_id)
                + TL.int32(self.file_part)
                + TL.string(self.data))


class SaveBigFilePart:
    """upload.saveBigFilePart#de7b673d file_id:long file_part:int
    file_total_parts:int bytes:bytes = Bool"""
    CONSTRUCTOR = schema.UPLOAD_SAVE_BIG_FILE_PART

    def __init__(self, file_id: int, file_part: int,
                 file_total_parts: int, data: bytes):
        self.file_id = file_id
        self.file_part = file_part
        self.file_total_parts = file_total_parts
        self.data = data

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.file_id)
                + TL.int32(self.file_part)
                + TL.int32(self.file_total_parts)
                + TL.string(self.data))


class GetFile:
    """upload.getFile#be5335be flags:# precise:flags.0?true
    cdn_supported:flags.1?true location:InputFileLocation offset:long
    limit:int = upload.File

    ``offset`` and ``limit`` must be aligned to 1 KB. ``limit`` must
    additionally divide 1 MB exactly when ``precise`` is unset (the
    default fast path); aligned values are 4/8/16/.../1024 KB.
    """
    CONSTRUCTOR = schema.UPLOAD_GET_FILE

    def __init__(self, location_bytes: bytes, offset: int, limit: int,
                 precise: bool = False, cdn_supported: bool = False):
        self.location_bytes = location_bytes
        self.offset = offset
        self.limit = limit
        self.precise = precise
        self.cdn_supported = cdn_supported

    def serialize(self) -> bytes:
        flags = 0
        if self.precise:
            flags |= 1
        if self.cdn_supported:
            flags |= 2
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.location_bytes
                + TL.int64(self.offset)
                + TL.int32(self.limit))
