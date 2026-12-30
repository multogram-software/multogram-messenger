"""help namespace — help and configuration methods."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class GetAppConfig:
    """help.getAppConfig#61e3f854 hash:long"""
    CONSTRUCTOR = schema.HELP_GET_APP_CONFIG

    def __init__(self, hash_val: int = 0):
        self.hash_val = hash_val

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.int32(self.hash_val)
