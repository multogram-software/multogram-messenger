"""users namespace."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class GetFullUser:
    """users.getFullUser#b60f5918 id:InputUser"""
    CONSTRUCTOR = schema.USERS_GET_FULL_USER

    def __init__(self, input_user_bytes: bytes = None):
        self.input_user_bytes = input_user_bytes or TL.int32(
            schema.INPUT_USER_SELF)

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + self.input_user_bytes


class GetUsers:
    """users.getUsers#0d91a548 id:Vector<InputUser> = Vector<User>"""
    CONSTRUCTOR = schema.USERS_GET_USERS

    def __init__(self, input_user_bytes_list: list = None):
        self.input_user_bytes_list = input_user_bytes_list or [
            TL.int32(schema.INPUT_USER_SELF)]

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.vector(self.input_user_bytes_list))


class GetRequirementsToContact:
    """users.getRequirementsToContact#d89a83a3 id:Vector<InputUser>
    = Vector<RequirementToContact>

    What the account needs to write to each user, in the order asked:
    nothing, Telegram Premium, or Stars per message.
    """
    CONSTRUCTOR = schema.USERS_GET_REQUIREMENTS_TO_CONTACT

    def __init__(self, input_user_bytes_list: list):
        self.input_user_bytes_list = list(input_user_bytes_list)

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.vector(self.input_user_bytes_list))
