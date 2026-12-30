"""
tgnet.tl.functions
==================

TL function (method) builders organized by Telegram API namespace.
Mirrors Telethon's ``tl/functions/`` structure.

Connection-layer wrappers (invokeWithLayer, initConnection) live here at the top level since they don't
belong to a specific API namespace.

Usage::

    from tgnet.tl.functions import InvokeWithLayer, InitConnection
    from tgnet.tl.functions.auth import SendCode, SignIn
"""

from __future__ import annotations

from typing import Optional

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import JsonObject


# ===================================================================
# invokeWithLayer#da9b0d0d layer:int query:!X = X
# ===================================================================
class InvokeWithLayer:
    """invokeWithLayer#da9b0d0d {X:Type} layer:int query:!X = X"""
    CONSTRUCTOR = schema.INVOKE_WITH_LAYER

    def __init__(self, layer: int, query):
        self.layer, self.query = layer, query

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(self.layer)
                + self.query.serialize())


# ===================================================================
# initConnection#c1cd5ea9  (wraps the first request on a new session)
# ===================================================================
class InitConnection:
    """initConnection#c1cd5ea9 flags:# api_id:int device_model:string
    system_version:string app_version:string system_lang_code:string
    lang_pack:string lang_code:string proxy:flags.0?InputClientProxy
    params:flags.1?JSONValue query:!X = X"""
    CONSTRUCTOR = schema.INIT_CONNECTION

    def __init__(self, *, api_id, device_model, system_version, app_version,
                 system_lang_code, lang_pack, lang_code,
                 params: Optional[JsonObject], query,
                 proxy=None):
        self.api_id = api_id
        self.device_model = device_model
        self.system_version = system_version
        self.app_version = app_version
        self.system_lang_code = system_lang_code
        self.lang_pack = lang_pack
        self.lang_code = lang_code
        self.params = params
        self.proxy = proxy
        self.query = query

    def serialize(self) -> bytes:
        flags = 0
        if self.proxy  is not None: flags |= 1 << 0
        if self.params is not None: flags |= 1 << 1
        buf = (
            TL.int32(self.CONSTRUCTOR) + TL.int32(flags)
            + TL.int32(self.api_id)
            + TL.string(self.device_model)
            + TL.string(self.system_version)
            + TL.string(self.app_version)
            + TL.string(self.system_lang_code)
            + TL.string(self.lang_pack)
            + TL.string(self.lang_code)
        )
        if self.proxy  is not None: buf += self.proxy.serialize()
        if self.params is not None: buf += self.params.serialize()
        buf += self.query.serialize()
        return buf
