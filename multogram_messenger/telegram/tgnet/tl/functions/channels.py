"""channels namespace — channel-specific methods."""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import (
    LayerBound, PlatformBound,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL
from multogram_messenger.telegram.tgnet.tl.functions.messages import (
    message_ids_request,
)


class ReadHistory:
    """channels.readHistory#cc104937 channel:InputChannel max_id:int
    = Bool"""
    CONSTRUCTOR = schema.CHANNELS_READ_HISTORY

    def __init__(self, channel_bytes: bytes, max_id: int = 0):
        self.channel_bytes = channel_bytes
        self.max_id = max_id

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.channel_bytes
                + TL.int32(self.max_id))


class JoinChannel(LayerBound):
    """channels.joinChannel channel:InputChannel

    Answers ``Updates`` up to layer 225 and ``messages.ChatInviteJoinResult``
    from 227 (see :func:`tgnet.tl.parsers.join_result_updates`). From 235
    the request opens with a flags word (``for_news:flags.0?true``), which
    a join from the channel itself leaves empty.
    """
    FORMS = schema.CHANNELS_JOIN_CHANNEL

    def __init__(self, channel_bytes: bytes):
        self.channel_bytes = channel_bytes

    def serialize(self, layer: int) -> bytes:
        cid = self.FORMS.at(layer)
        flags = (TL.int32(0) if cid == schema.CHANNELS_JOIN_CHANNEL_FLAGGED
                 else b"")
        return TL.int32(cid) + flags + self.channel_bytes


class LeaveChannel:
    """channels.leaveChannel#f836aa95 channel:InputChannel = Updates"""
    CONSTRUCTOR = schema.CHANNELS_LEAVE_CHANNEL

    def __init__(self, channel_bytes: bytes):
        self.channel_bytes = channel_bytes

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + self.channel_bytes


class CreateChannel:
    """channels.createChannel#91006707 flags:# broadcast:flags.0?true
    megagroup:flags.1?true title:string about:string ..."""
    CONSTRUCTOR = schema.CHANNELS_CREATE_CHANNEL

    def __init__(self, title: str, about: str = "",
                 broadcast: bool = True, megagroup: bool = False):
        self.title = title
        self.about = about
        self.broadcast = broadcast
        self.megagroup = megagroup

    def serialize(self) -> bytes:
        flags = 0
        if self.broadcast:
            flags |= 1
        if self.megagroup:
            flags |= 2
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + TL.string(self.title)
                + TL.string(self.about))


class EditTitle:
    """channels.editTitle#566decd0 channel:InputChannel title:string
    = Updates"""
    CONSTRUCTOR = schema.CHANNELS_EDIT_TITLE

    def __init__(self, channel_bytes: bytes, title: str):
        self.channel_bytes = channel_bytes
        self.title = title

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.channel_bytes
                + TL.string(self.title))


class DeleteChannel:
    """channels.deleteChannel#c0111fe3 channel:InputChannel = Updates"""
    CONSTRUCTOR = schema.CHANNELS_DELETE_CHANNEL

    def __init__(self, channel_bytes: bytes):
        self.channel_bytes = channel_bytes

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + self.channel_bytes


class DeleteMessages:
    """channels.deleteMessages#84c1fd4e channel:InputChannel
    id:Vector<int> = messages.AffectedMessages

    Channel/supergroup variant of ``messages.deleteMessages`` — required
    for any message inside a channel because the regular call rejects
    channel ids with ``MESSAGE_ID_INVALID``.
    """
    CONSTRUCTOR = schema.CHANNELS_DELETE_MESSAGES

    def __init__(self, channel_bytes: bytes, msg_ids: list):
        self.channel_bytes = channel_bytes
        self.msg_ids = msg_ids

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.channel_bytes
                + TL.vector([TL.int32(mid) for mid in self.msg_ids]))


class GetMessages(PlatformBound):
    """channels.getMessages#ad8c9a23 channel:InputChannel
    id:Vector<InputMessage> = messages.Messages

    Channel/supergroup variant of ``messages.getMessages``. Used to
    fetch arbitrary messages by ID — chiefly for reply-preview
    enrichment, where the parent message of a reply has to be looked
    up after parsing the main history slice.

    The ``input_type`` parameter selects which ``InputMessage``
    constructor to use for each id in the request:

    * ``schema.INPUT_MESSAGE_ID`` (default) — direct fetch by the
      target message's own id. Hits Telegram's per-message access
      gate; can fail with ``CHANNEL_INVALID`` for forum-topic posts
      or pre-join history even when the channel itself is reachable.

    * ``schema.INPUT_MESSAGE_REPLY_TO`` — fetch the parent of a
      message via the reply link, where the supplied id is the
      *child* message's id. The server proves access through the
      child (which the caller has already received) and returns its
      parent. This is the path the official Telegram client uses for
      reply previews, and it succeeds where direct fetch fails.

    Telegram Android before layer 239 names the messages by id alone
    (#93d7b347 channel:InputChannel id:Vector<int>, see
    ``schema.CHANNELS_GET_MESSAGES``) -- a direct fetch on such a
    connection goes out in that form.
    """
    FORMS = schema.CHANNELS_GET_MESSAGES

    def __init__(self, channel_bytes: bytes, msg_ids: list,
                 input_type: int = None):
        self.channel_bytes = channel_bytes
        self.msg_ids = list(msg_ids)
        self.input_type = (input_type
                           if input_type is not None
                           else schema.INPUT_MESSAGE_ID)

    def serialize(self, layer: int, platform: str) -> bytes:
        return message_ids_request(self.FORMS, layer, platform,
                                   self.input_type, self.msg_ids,
                                   head=self.channel_bytes)


class GetParticipants:
    """channels.getParticipants#77ced9d0 channel:InputChannel
    filter:ChannelParticipantsFilter offset:int limit:int hash:long"""
    CONSTRUCTOR = schema.CHANNELS_GET_PARTICIPANTS

    def __init__(self, channel_bytes: bytes, limit: int = 200,
                 offset: int = 0,
                 filter_constructor: int = None):
        self.channel_bytes = channel_bytes
        self.limit = limit
        self.offset = offset
        self.filter_constructor = (filter_constructor
                                   or schema.CHANNEL_PARTICIPANTS_RECENT)

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.channel_bytes
                + TL.int32(self.filter_constructor)
                + TL.int32(self.offset)
                + TL.int32(self.limit)
                + TL.int64(0))


class GetAdminedPublicChannels:
    """channels.getAdminedPublicChannels#f8b036af flags:#
    by_location:flags.0?true check_limit:flags.1?true
    for_personal:flags.2?true = messages.Chats

    Returns the public channels / supergroups the account administers.
    """
    CONSTRUCTOR = schema.CHANNELS_GET_ADMINED_PUBLIC_CHANNELS

    def __init__(self, by_location: bool = False,
                 check_limit: bool = False, for_personal: bool = False):
        self.by_location = by_location
        self.check_limit = check_limit
        self.for_personal = for_personal

    def serialize(self) -> bytes:
        flags = 0
        if self.by_location:
            flags |= (1 << 0)
        if self.check_limit:
            flags |= (1 << 1)
        if self.for_personal:
            flags |= (1 << 2)
        return TL.int32(self.CONSTRUCTOR) + TL.int32(flags)
