"""auth namespace — authentication methods."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import LayerBound
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.types import CodeSettings


class SendCode(LayerBound):
    """auth.sendCode#a677244f phone_number:string api_id:int
    api_hash:string settings:CodeSettings = auth.SentCode"""
    CONSTRUCTOR = schema.AUTH_SEND_CODE

    def __init__(self, phone_number: str, api_id: int, api_hash: str,
                 settings: CodeSettings):
        self.phone_number = phone_number
        self.api_id = api_id
        self.api_hash = api_hash
        self.settings = settings

    def serialize(self, layer: int) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.string(self.phone_number)
                + TL.int32(self.api_id)
                + TL.string(self.api_hash)
                + self.settings.serialize(layer))


class SignIn:
    """auth.signIn#8d52a951 flags:# phone_number:string
    phone_code_hash:string phone_code:flags.0?string
    email_verification:flags.1?EmailVerification"""
    CONSTRUCTOR = schema.AUTH_SIGN_IN

    def __init__(self, phone_number: str, phone_code_hash: str,
                 phone_code: str = None):
        self.phone_number = phone_number
        self.phone_code_hash = phone_code_hash
        self.phone_code = phone_code

    def serialize(self) -> bytes:
        flags = 0
        if self.phone_code is not None: flags |= 1
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + TL.string(self.phone_number)
               + TL.string(self.phone_code_hash))
        if flags & 1:
            buf += TL.string(self.phone_code)
        return buf


class CheckPassword:
    """auth.checkPassword#d18b4d16 password:InputCheckPasswordSRP"""
    CONSTRUCTOR = schema.AUTH_CHECK_PASSWORD

    def __init__(self, srp_data: bytes):
        self.srp_data = srp_data

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + self.srp_data


class ExportAuthorization:
    """auth.exportAuthorization#e5bfffcd dc_id:int = auth.ExportedAuthorization

    Asks the home DC for a one-shot authorisation token that
    ``importAuthorization`` redeems on the target DC. Used to migrate
    a session's credentials when a media file lives on a foreign DC.
    """
    CONSTRUCTOR = schema.AUTH_EXPORT_AUTHORIZATION

    def __init__(self, dc_id: int):
        self.dc_id = dc_id

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.int32(self.dc_id)


class ImportAuthorization:
    """auth.importAuthorization#a57a7dad id:long bytes:bytes = auth.Authorization

    Redeemed on the target DC against the freshly-handshaked
    connection; the response is an ``auth.Authorization`` object
    that the caller can then ignore — the side-effect is that the
    connection becomes authorised for that DC.
    """
    CONSTRUCTOR = schema.AUTH_IMPORT_AUTHORIZATION

    def __init__(self, user_id: int, token: bytes):
        self.user_id = user_id
        self.token = token

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int64(self.user_id)
                + TL.string(self.token))
