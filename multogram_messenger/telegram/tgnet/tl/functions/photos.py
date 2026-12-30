"""photos namespace — the account's profile photos."""

from __future__ import annotations

from typing import List

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class GetUserPhotos:
    """photos.getUserPhotos#91cd32a8 user_id:InputUser offset:int
    max_id:long limit:int = photos.Photos

    Asked for the calling account itself (``inputUserSelf``), newest first:
    the first photo of the answer is the one the profile shows.
    """
    CONSTRUCTOR = schema.PHOTOS_GET_USER_PHOTOS

    def __init__(self, offset: int = 0, max_id: int = 0, limit: int = 100):
        self.offset = offset
        self.max_id = max_id
        self.limit = limit

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(schema.INPUT_USER_SELF)
                + TL.int32(self.offset)
                + TL.int64(self.max_id)
                + TL.int32(self.limit))


class DeletePhotos:
    """photos.deletePhotos#87cf7f2f id:Vector<InputPhoto> = Vector<long>

    ``photos`` are ``(id, access_hash, file_reference)`` triples, each sent as
    ``inputPhoto#3bb3b94a``.
    """
    CONSTRUCTOR = schema.PHOTOS_DELETE_PHOTOS

    def __init__(self, photos: List[tuple]):
        self.photos = photos

    def serialize(self) -> bytes:
        items = [TL.int32(schema.INPUT_PHOTO)
                 + TL.int64(photo_id)
                 + TL.int64(access_hash)
                 + TL.string(file_reference)
                 for photo_id, access_hash, file_reference in self.photos]
        return TL.int32(self.CONSTRUCTOR) + TL.vector(items)
