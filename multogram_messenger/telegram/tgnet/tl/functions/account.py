"""account namespace — account management methods."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import (
    TL, BOOL_TRUE_CID, BOOL_FALSE_CID,
)


def _bool(v: bool) -> bytes:
    return TL.int32(BOOL_TRUE_CID if v else BOOL_FALSE_CID)


class GetPassword:
    """account.getPassword#548a30f5 = account.Password"""
    CONSTRUCTOR = schema.ACCOUNT_GET_PASSWORD

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR)


class UpdateStatus:
    """account.updateStatus#6628562c offline:Bool"""
    CONSTRUCTOR = schema.ACCOUNT_UPDATE_STATUS

    def __init__(self, offline: bool = False):
        self.offline = offline

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + _bool(self.offline)


class UpdateProfile:
    """account.updateProfile#78515775 flags:#
    first_name:flags.0?string last_name:flags.1?string
    about:flags.2?string = User"""
    CONSTRUCTOR = schema.ACCOUNT_UPDATE_PROFILE

    def __init__(self, first_name: str = None, last_name: str = None,
                 about: str = None):
        self.first_name = first_name
        self.last_name = last_name
        self.about = about

    def serialize(self) -> bytes:
        flags = 0
        if self.first_name is not None:
            flags |= 1
        if self.last_name is not None:
            flags |= 2
        if self.about is not None:
            flags |= 4
        buf = TL.int32(self.CONSTRUCTOR) + TL.int32(flags)
        if flags & 1:
            buf += TL.string(self.first_name)
        if flags & 2:
            buf += TL.string(self.last_name)
        if flags & 4:
            buf += TL.string(self.about)
        return buf


class UpdateUsername:
    """account.updateUsername#3e0bdd7c username:string = User"""
    CONSTRUCTOR = schema.ACCOUNT_UPDATE_USERNAME

    def __init__(self, username: str):
        self.username = username

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.username)


class UpdatePersonalChannel:
    """account.updatePersonalChannel#d94305e0 channel:InputChannel = Bool

    Shows a channel on the account's profile page (its personal channel),
    or removes it with ``inputChannelEmpty`` (``channel_bytes=None``). Only a
    public broadcast channel the account may present is accepted -- the ones
    ``channels.getAdminedPublicChannels`` lists with ``for_personal``;
    anything else answers ``PUBLIC_BROADCAST_EXPECTED``.
    """
    CONSTRUCTOR = schema.ACCOUNT_UPDATE_PERSONAL_CHANNEL

    def __init__(self, channel_bytes: bytes = None):
        self.channel_bytes = channel_bytes

    def serialize(self) -> bytes:
        channel = (self.channel_bytes if self.channel_bytes
                   else TL.int32(schema.INPUT_CHANNEL_EMPTY))
        return TL.int32(self.CONSTRUCTOR) + channel


class CheckUsername:
    """account.checkUsername#2714d86c username:string = Bool

    Validates a candidate username against the rules the official
    Telegram client applies before letting the user set it on their
    own account (length, allowed characters, occupied / banned).
    The server returns ``boolTrue`` when the username can be claimed
    and ``boolFalse`` when it is already taken. Format / policy
    violations come back as RPC errors (``USERNAME_INVALID``,
    ``USERNAME_OCCUPIED``, ``USERNAME_PURCHASE_AVAILABLE``,
    ``USERNAME_NOT_MODIFIED``, ...) — surfaced verbatim by the
    caller.
    """
    CONSTRUCTOR = schema.ACCOUNT_CHECK_USERNAME

    def __init__(self, username: str):
        self.username = username

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.string(self.username)


class SetPrivacy:
    """account.setPrivacy#c9f81ce8 key:InputPrivacyKey
    rules:Vector<InputPrivacyRule> = account.PrivacyRules"""
    CONSTRUCTOR = schema.ACCOUNT_SET_PRIVACY

    def __init__(self, key_constructor: int, rule_constructors: list):
        self.key_constructor = key_constructor
        self.rule_constructors = rule_constructors

    def serialize(self) -> bytes:
        rules = [TL.int32(rc) for rc in self.rule_constructors]
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(self.key_constructor)
                + TL.vector(rules))


class GetPrivacy:
    """account.getPrivacy#dadbc950 key:InputPrivacyKey
    = account.PrivacyRules"""
    CONSTRUCTOR = schema.ACCOUNT_GET_PRIVACY

    def __init__(self, key_constructor: int):
        self.key_constructor = key_constructor

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(self.key_constructor))
