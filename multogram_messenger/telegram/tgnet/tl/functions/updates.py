"""updates namespace."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import PlatformBound
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class GetState:
    """updates.getState#edd4882a"""
    CONSTRUCTOR = schema.UPDATES_GET_STATE

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR)


class GetDifference(PlatformBound):
    """updates.getDifference#19c2f763 flags:# pts:int
       pts_limit:flags.1?int pts_total_limit:flags.0?int
       date:int qts:int qts_limit:flags.2?int = updates.Difference

    Fetches the diff between a known ``pts/date/qts`` baseline and
    the server's current state. The Android client uses this to
    catch up after a network gap, and the updates listener
    uses it as a polling fallback in case Telegram routes
    a spontaneous push to a different session sharing the auth_key.

    Telegram Android before layer 239 writes the form without
    ``pts_limit`` and ``qts_limit`` (#25939651, see
    ``schema.UPDATES_GET_DIFFERENCE``); the two limits are left out of
    that form.
    """
    FORMS = schema.UPDATES_GET_DIFFERENCE

    def __init__(self, *, pts: int, date: int, qts: int = 0,
                 pts_limit: int = 0, pts_total_limit: int = 0,
                 qts_limit: int = 0):
        self.pts = int(pts)
        self.date = int(date)
        self.qts = int(qts)
        self.pts_limit = int(pts_limit)
        self.pts_total_limit = int(pts_total_limit)
        self.qts_limit = int(qts_limit)

    def serialize(self, layer: int, platform: str) -> bytes:
        cid = self.FORMS.at(layer, platform)
        limits = cid == schema.UPDATES_GET_DIFFERENCE_LIMITS
        pts_limit = self.pts_limit if limits else 0
        qts_limit = self.qts_limit if limits else 0
        flags = 0
        if self.pts_total_limit:
            flags |= 1 << 0
        if pts_limit:
            flags |= 1 << 1
        if qts_limit:
            flags |= 1 << 2

        body = TL.int32(cid) + TL.int32(flags) + TL.int32(self.pts)
        if pts_limit:
            body += TL.int32(pts_limit)
        if self.pts_total_limit:
            body += TL.int32(self.pts_total_limit)
        body += TL.int32(self.date) + TL.int32(self.qts)
        if qts_limit:
            body += TL.int32(qts_limit)
        return body
