"""messages namespace — message and media methods."""

from __future__ import annotations

import secrets
from typing import Optional

from multogram_messenger.telegram.tgnet.tl import schema
from multogram_messenger.telegram.tgnet.tl.forms import (
    LayerBound, PlatformBound,
)
from multogram_messenger.telegram.tgnet.tl.primitives import TL


class GetDialogs:
    """messages.getDialogs#a0f4cb4f flags:# exclude_pinned:flags.0?true
    folder_id:flags.1?int offset_date:int offset_id:int
    offset_peer:InputPeer limit:int hash:long

    ``folder_id``: 0 = main, 1 = archive. ``None`` omits the field
    (server defaults to main) — matches what the official client
    sends on the first request of a session.

    Pagination: pass ``offset_date`` / ``offset_id`` / ``offset_peer_bytes``
    from the previous page's last entry to fetch the next slice. When
    omitted the server returns the head of the list. ``offset_peer_bytes``
    is a fully-serialized ``InputPeer`` blob; pass ``None`` to default
    to ``inputPeerEmpty``, which is what the Android client uses for
    the very first page.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_DIALOGS

    def __init__(self, limit: int = 100, exclude_pinned: bool = True,
                 folder_id: Optional[int] = None,
                 offset_date: int = 0, offset_id: int = 0,
                 offset_peer_bytes: Optional[bytes] = None,
                 hash_val: int = 0):
        self.limit = limit
        self.exclude_pinned = exclude_pinned
        self.folder_id = folder_id
        self.offset_date = int(offset_date or 0)
        self.offset_id = int(offset_id or 0)
        self.offset_peer_bytes = (offset_peer_bytes
                                  if offset_peer_bytes is not None
                                  else TL.int32(schema.INPUT_PEER_EMPTY))
        self.hash_val = int(hash_val or 0)

    def serialize(self) -> bytes:
        flags = 0
        if self.exclude_pinned:
            flags |= (1 << 0)
        if self.folder_id is not None:
            flags |= (1 << 1)
        body = TL.int32(self.CONSTRUCTOR) + TL.int32(flags)
        if self.folder_id is not None:
            body += TL.int32(int(self.folder_id))
        body += (TL.int32(self.offset_date)
                 + TL.int32(self.offset_id)
                 + self.offset_peer_bytes
                 + TL.int32(self.limit)
                 + TL.int64(self.hash_val))
        return body


class GetPinnedDialogs:
    """messages.getPinnedDialogs#d6b94df2 folder_id:int"""
    CONSTRUCTOR = schema.MESSAGES_GET_PINNED_DIALOGS

    def __init__(self, folder_id: int = 0):
        self.folder_id = folder_id

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.int32(self.folder_id)


class GetPeerDialogs:
    """messages.getPeerDialogs#e470bcfd peers:Vector<InputDialogPeer>
    = messages.PeerDialogs

    Used to read per-dialog state (top message id, read marks, unread
    counters, notify settings, draft) for a known set of peers. Each
    entry in ``peers`` is wrapped in ``inputDialogPeer#fcaafeb7``,
    which is just a constructor cid followed by a serialized
    ``InputPeer``.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_PEER_DIALOGS

    def __init__(self, peer_bytes_list: Optional[list] = None):
        # Each item is the ``InputPeer`` byte-blob (already containing
        # its own constructor id) — we wrap it in inputDialogPeer here
        # so callers don't have to know the wrapper's CRC.
        self.peer_bytes_list = list(peer_bytes_list or [])

    def serialize(self) -> bytes:
        items = [
            TL.int32(schema.INPUT_DIALOG_PEER) + peer_bytes
            for peer_bytes in self.peer_bytes_list
        ]
        return TL.int32(self.CONSTRUCTOR) + TL.vector(items)


class GetDialogFilters:
    """messages.getDialogFilters#efd48c89"""
    CONSTRUCTOR = schema.MESSAGES_GET_DIALOG_FILTERS

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR)


class SendMessage(LayerBound):
    """messages.sendMessage (see :data:`schema.MESSAGES_SEND_MESSAGE`)

    ``peer_bytes`` is the ``InputPeer`` to write to; without one the message
    goes to Saved Messages. ``reply_to_bytes`` is an ``InputReplyTo``
    serialized for the same layer.
    """
    FORMS = schema.MESSAGES_SEND_MESSAGE

    def __init__(self, message: str, peer_bytes: bytes = None,
                 reply_to_bytes: bytes = None, random_id: int = 0,
                 entities_bytes: bytes = None, silent: bool = False):
        self.message = message
        self.peer_bytes = (TL.int32(schema.INPUT_PEER_SELF)
                           if peer_bytes is None else peer_bytes)
        self.reply_to_bytes = reply_to_bytes
        self.entities_bytes = entities_bytes
        self.silent = silent
        self.random_id = random_id or int.from_bytes(
            secrets.token_bytes(8), "little")

    def serialize(self, layer: int) -> bytes:
        constructor = self.FORMS.at(layer)
        flags = 0
        if self.reply_to_bytes is not None:
            flags |= 1
        if self.entities_bytes is not None:
            flags |= 8  # flags.3 = entities
        if self.silent:
            flags |= (1 << 5)
        buf = (TL.int32(constructor)
               + TL.int32(flags)
               + self.peer_bytes)
        if flags & 1:
            buf += self.reply_to_bytes
        buf += TL.string(self.message)
        buf += TL.int64(self.random_id)
        if self.entities_bytes is not None:
            buf += self.entities_bytes
        return buf


class GetMessages(PlatformBound):
    """messages.getMessages#63c66506 id:Vector<InputMessage> = messages.Messages

    Fetches the listed messages from the **calling user's** dialogs
    (private chats and basic groups). Channel/supergroup messages need
    ``channels.getMessages`` instead — that variant requires an
    InputChannel and rejects raw user/chat IDs.

    ``input_type`` selects the ``InputMessage`` constructor:

    * ``schema.INPUT_MESSAGE_ID`` (default) — direct fetch by the
      target's own id.
    * ``schema.INPUT_MESSAGE_REPLY_TO`` — fetch the parent of a
      message via the reply link, where the supplied id is the
      *child* message's id. It works even when direct fetch is
      rejected by Telegram's per-message access gate.

    Telegram Android before layer 239 names the messages by id alone
    (``messages.getMessages#4222fa74 id:Vector<int>``, see
    ``schema.MESSAGES_GET_MESSAGES``): a direct fetch on such a
    connection goes out in that form, and only a fetch the ids cannot
    express (the parent of a reply) in the form of the layer.
    """
    FORMS = schema.MESSAGES_GET_MESSAGES

    def __init__(self, msg_ids: list, input_type: int = None):
        self.msg_ids = list(msg_ids)
        self.input_type = (input_type
                           if input_type is not None
                           else schema.INPUT_MESSAGE_ID)

    def serialize(self, layer: int, platform: str) -> bytes:
        return message_ids_request(self.FORMS, layer, platform,
                                   self.input_type, self.msg_ids)


def message_ids_request(forms, layer: int, platform: str, input_type: int,
                        msg_ids: list, head: bytes = b"") -> bytes:
    """A ``getMessages`` request of ``forms`` -- ``messages.`` or
    ``channels.`` -- with ``head`` (the channel) before the ids.

    The form that names messages by id alone is written only for a direct
    fetch; the ``InputMessage`` form wraps every id in ``input_type``.
    """
    by_id = forms.at(layer, platform)
    if input_type == schema.INPUT_MESSAGE_ID and by_id != forms.at(layer):
        return (TL.int32(by_id) + head
                + TL.vector([TL.int32(int(mid)) for mid in msg_ids]))
    items = [TL.int32(input_type) + TL.int32(int(mid)) for mid in msg_ids]
    return TL.int32(forms.at(layer)) + head + TL.vector(items)


class GetHistory:
    """messages.getHistory#4423e6c5

    When ``peer_bytes`` is omitted, defaults to Saved Messages.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_HISTORY

    def __init__(self, limit: int = 10, peer_bytes: bytes = None,
                 offset_id: int = 0, offset_date: int = 0,
                 add_offset: int = 0, max_id: int = 0, min_id: int = 0):
        self.limit = limit
        self.peer_bytes = peer_bytes
        self.offset_id = offset_id
        self.offset_date = offset_date
        self.add_offset = add_offset
        self.max_id = max_id
        self.min_id = min_id

    def serialize(self) -> bytes:
        peer = self.peer_bytes or TL.int32(schema.INPUT_PEER_SELF)
        return (TL.int32(self.CONSTRUCTOR)
                + peer
                + TL.int32(self.offset_id)
                + TL.int32(self.offset_date)
                + TL.int32(self.add_offset)
                + TL.int32(self.limit)
                + TL.int32(self.max_id)
                + TL.int32(self.min_id)
                + TL.int64(0))              # hash


class ReadHistory:
    """messages.readHistory#0e306d3a peer:InputPeer max_id:int
    = messages.AffectedMessages"""
    CONSTRUCTOR = schema.MESSAGES_READ_HISTORY

    def __init__(self, peer_bytes: bytes, max_id: int = 0):
        self.peer_bytes = peer_bytes
        self.max_id = max_id

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.peer_bytes
                + TL.int32(self.max_id))


class ImportChatInvite(PlatformBound):
    """messages.importChatInvite hash:string

    Joins through an invite link. Answers ``Updates`` up to layer 225 and
    ``messages.ChatInviteJoinResult`` from 227 (see
    :func:`tgnet.tl.parsers.join_result_updates`) -- whichever form was
    written: Telegram Android keeps writing the first one up to layer 239.
    """
    FORMS = schema.MESSAGES_IMPORT_CHAT_INVITE

    def __init__(self, invite_hash: str):
        self.invite_hash = invite_hash

    def serialize(self, layer: int, platform: str) -> bytes:
        return (TL.int32(self.FORMS.at(layer, platform))
                + TL.string(self.invite_hash))


class UploadMedia(PlatformBound):
    """messages.uploadMedia#14967978 flags:#
    business_connection_id:flags.0?string peer:InputPeer media:InputMedia
    = MessageMedia

    Registers an uploaded file as media of ``peer`` without sending it.
    Telegram Android before layer 239 writes the form without business
    connections, #519bc2b1 peer:InputPeer media:InputMedia (see
    ``schema.MESSAGES_UPLOAD_MEDIA``).
    """
    FORMS = schema.MESSAGES_UPLOAD_MEDIA

    def __init__(self, peer_bytes: bytes, media_bytes: bytes):
        self.peer_bytes = peer_bytes
        self.media_bytes = media_bytes

    def serialize(self, layer: int, platform: str) -> bytes:
        cid = self.FORMS.at(layer, platform)
        flags = (b"" if cid == schema.MESSAGES_UPLOAD_MEDIA_PLAIN
                 else TL.int32(0))
        return TL.int32(cid) + flags + self.peer_bytes + self.media_bytes


class SendReaction:
    """messages.sendReaction#d30d78d4 flags:# big:flags.1?true
    add_to_recent:flags.2?true peer:InputPeer msg_id:int
    reaction:flags.0?Vector<Reaction>"""
    CONSTRUCTOR = schema.MESSAGES_SEND_REACTION

    def __init__(self, peer_bytes: bytes, msg_id: int,
                 reaction_bytes_list: list = None,
                 big: bool = False, add_to_recent: bool = True):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id
        self.reaction_bytes_list = reaction_bytes_list
        self.big = big
        self.add_to_recent = add_to_recent

    def serialize(self) -> bytes:
        flags = 0
        if self.reaction_bytes_list is not None:
            flags |= 1
        if self.big:
            flags |= 2
        if self.add_to_recent:
            flags |= 4
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.peer_bytes
               + TL.int32(self.msg_id))
        if flags & 1:
            buf += TL.vector(self.reaction_bytes_list)
        return buf


class GetDiscussionMessage:
    """messages.getDiscussionMessage#446972fd peer:InputPeer msg_id:int
    = messages.DiscussionMessage"""
    CONSTRUCTOR = schema.MESSAGES_GET_DISCUSSION_MESSAGE

    def __init__(self, peer_bytes: bytes, msg_id: int):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.peer_bytes
                + TL.int32(self.msg_id))


class GetReplies:
    """messages.getReplies#22ddd30c peer:InputPeer msg_id:int offset_id:int
    offset_date:int add_offset:int limit:int max_id:int min_id:int
    hash:long = messages.Messages

    Returns one page of the reply thread rooted at ``msg_id``. For a
    broadcast post ``peer`` is the channel itself: the server follows the
    post to its copy in the linked discussion group and answers with the
    comments posted there. Pagination anchors mirror ``getHistory``.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_REPLIES

    def __init__(self, peer_bytes: bytes, msg_id: int, limit: int = 50,
                 offset_id: int = 0, offset_date: int = 0,
                 add_offset: int = 0, max_id: int = 0, min_id: int = 0):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id
        self.limit = limit
        self.offset_id = offset_id
        self.offset_date = offset_date
        self.add_offset = add_offset
        self.max_id = max_id
        self.min_id = min_id

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.peer_bytes
                + TL.int32(self.msg_id)
                + TL.int32(self.offset_id)
                + TL.int32(self.offset_date)
                + TL.int32(self.add_offset)
                + TL.int32(self.limit)
                + TL.int32(self.max_id)
                + TL.int32(self.min_id)
                + TL.int64(0))              # hash


class GetAvailableReactions:
    """messages.getAvailableReactions#18dea0ac hash:int
    = messages.AvailableReactions

    Returns the **global** list of reactions the account is allowed
    to send — the catalog the official Telegram client builds the
    reaction picker around. The per-peer allow-list lives separately
    on ``channelFull.available_reactions`` /
    ``chatFull.available_reactions``; for 1-on-1 private chats there
    is no per-peer setting at all, so this global list **is** the
    answer (subject to the Premium gate on custom-emoji entries).

    Pass ``hash=0`` for an unconditional fetch. A non-zero hash lets
    the server reply with ``messages.availableReactionsNotModified``
    when nothing has changed since the snapshot the hash was
    computed from.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_AVAILABLE_REACTIONS

    def __init__(self, hash_val: int = 0):
        self.hash_val = int(hash_val or 0)

    def serialize(self) -> bytes:
        return TL.int32(self.CONSTRUCTOR) + TL.int32(self.hash_val)


class EditMessage(LayerBound):
    """messages.editMessage flags:# no_webpage:flags.1?true
    invert_media:flags.16?true peer:InputPeer id:int
    message:flags.11?string ... (see :data:`schema.MESSAGES_EDIT_MESSAGE`)"""
    FORMS = schema.MESSAGES_EDIT_MESSAGE

    def __init__(self, peer_bytes: bytes, msg_id: int,
                 message: str = None, no_webpage: bool = False,
                 entities_bytes: bytes = None):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id
        self.message = message
        self.no_webpage = no_webpage
        self.entities_bytes = entities_bytes

    def serialize(self, layer: int) -> bytes:
        flags = 0
        if self.no_webpage:
            flags |= 2
        if self.message is not None:
            flags |= (1 << 11)
        if self.entities_bytes is not None:
            flags |= 8  # flags.3 = entities
        buf = (TL.int32(self.FORMS.at(layer))
               + TL.int32(flags)
               + self.peer_bytes
               + TL.int32(self.msg_id))
        if flags & (1 << 11):
            buf += TL.string(self.message)
        if self.entities_bytes is not None:
            buf += self.entities_bytes
        return buf


class ForwardMessages:
    """messages.forwardMessages#13704a7c flags:# silent:flags.5?true
    background:flags.6?true drop_author:flags.11?true
    drop_media_captions:flags.12?true noforwards:flags.14?true
    from_peer:InputPeer id:Vector<int> random_id:Vector<long>
    to_peer:InputPeer ..."""
    CONSTRUCTOR = schema.MESSAGES_FORWARD_MESSAGES

    def __init__(self, from_peer_bytes: bytes, to_peer_bytes: bytes,
                 msg_ids: list, silent: bool = False,
                 drop_author: bool = False,
                 drop_media_captions: bool = False):
        self.from_peer_bytes = from_peer_bytes
        self.to_peer_bytes = to_peer_bytes
        self.msg_ids = msg_ids
        self.silent = silent
        self.drop_author = drop_author
        self.drop_media_captions = drop_media_captions

    def serialize(self) -> bytes:
        flags = 0
        if self.silent:
            flags |= (1 << 5)
        if self.drop_author:
            flags |= (1 << 11)
        if self.drop_media_captions:
            flags |= (1 << 12)
        random_ids = [int.from_bytes(secrets.token_bytes(8), "little")
                      for _ in self.msg_ids]
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.from_peer_bytes
               + TL.vector([TL.int32(mid) for mid in self.msg_ids])
               + TL.vector([TL.int64(rid) for rid in random_ids])
               + self.to_peer_bytes)
        return buf


class DeleteMessages:
    """messages.deleteMessages#e58e95d2 flags:# revoke:flags.0?true
    id:Vector<int> = messages.AffectedMessages"""
    CONSTRUCTOR = schema.MESSAGES_DELETE_MESSAGES

    def __init__(self, msg_ids: list, revoke: bool = True):
        self.msg_ids = msg_ids
        self.revoke = revoke

    def serialize(self) -> bytes:
        flags = 1 if self.revoke else 0
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + TL.vector([TL.int32(mid) for mid in self.msg_ids]))


class GetMessagesViews:
    """messages.getMessagesViews#5784d3e1 peer:InputPeer
    id:Vector<int> increment:Bool = messages.MessageViews"""
    CONSTRUCTOR = schema.MESSAGES_GET_MESSAGES_VIEWS

    def __init__(self, peer_bytes: bytes, msg_ids: list,
                 increment: bool = True):
        self.peer_bytes = peer_bytes
        self.msg_ids = msg_ids
        self.increment = increment

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.peer_bytes
                + TL.vector([TL.int32(mid) for mid in self.msg_ids])
                + TL.bool(self.increment))


class GetBotCallbackAnswer:
    """messages.getBotCallbackAnswer#9342ca07 flags:# game:flags.1?true
    peer:InputPeer msg_id:int data:flags.0?bytes
    password:flags.2?InputCheckPasswordSRP = messages.BotCallbackAnswer

    ``game`` presses a game button (no data); ``password_bytes`` is a
    serialized ``InputCheckPasswordSRP`` for a button that asks for the
    account's cloud password."""
    CONSTRUCTOR = schema.MESSAGES_GET_BOT_CALLBACK_ANSWER

    def __init__(self, peer_bytes: bytes, msg_id: int,
                 data: bytes = None, game: bool = False,
                 password_bytes: bytes = None):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id
        self.data = data
        self.game = game
        self.password_bytes = password_bytes

    def serialize(self) -> bytes:
        flags = 0
        if self.data is not None:
            flags |= 1
        if self.game:
            flags |= 2
        if self.password_bytes is not None:
            flags |= 4
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.peer_bytes
               + TL.int32(self.msg_id))
        if flags & 1:
            buf += TL.string(self.data)
        if flags & 4:
            buf += self.password_bytes
        return buf


class StartBot:
    """messages.startBot#e6df7378 bot:InputUser peer:InputPeer
    random_id:long start_param:string = Updates"""
    CONSTRUCTOR = schema.MESSAGES_START_BOT

    def __init__(self, bot_bytes: bytes, peer_bytes: bytes,
                 start_param: str = "", random_id: int = 0):
        self.bot_bytes = bot_bytes
        self.peer_bytes = peer_bytes
        self.start_param = start_param
        self.random_id = random_id or int.from_bytes(
            secrets.token_bytes(8), "little")

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + self.bot_bytes
                + self.peer_bytes
                + TL.int64(self.random_id)
                + TL.string(self.start_param))


class SendBotRequestedPeer(LayerBound):
    """messages.sendBotRequestedPeer flags:# peer:InputPeer
    msg_id:flags.0?int webapp_req_id:flags.1?string button_id:int
    requested_peers:Vector<InputPeer> = Updates -- the peers picked for a
    ``request_peer`` keyboard button. Without the flags word up to layer 223
    (see :data:`schema.MESSAGES_SEND_BOT_REQUESTED_PEER`)."""
    FORMS = schema.MESSAGES_SEND_BOT_REQUESTED_PEER

    def __init__(self, peer_bytes: bytes, msg_id: int, button_id: int,
                 requested_peers: list):
        self.peer_bytes = peer_bytes
        self.msg_id = int(msg_id)
        self.button_id = int(button_id)
        self.requested_peers = list(requested_peers)

    def serialize(self, layer: int) -> bytes:
        constructor = self.FORMS.at(layer)
        head = TL.int32(constructor)
        if constructor != schema.MESSAGES_SEND_BOT_REQUESTED_PEER_L177:
            head += TL.int32(1)          # flags: msg_id
        return (head
                + self.peer_bytes
                + TL.int32(self.msg_id)
                + TL.int32(self.button_id)
                + TL.vector(self.requested_peers))


class SendMedia(LayerBound):
    """messages.sendMedia flags:# silent:flags.5?true
    background:flags.6?true clear_draft:flags.7?true noforwards:flags.14?true
    update_stickersets_order:flags.15?true invert_media:flags.16?true
    peer:InputPeer reply_to:flags.0?InputReplyTo media:InputMedia
    message:string random_id:long reply_markup:flags.2?ReplyMarkup
    entities:flags.3?Vector<MessageEntity> schedule_date:flags.10?int
    send_as:flags.13?InputPeer ... (see :data:`schema.MESSAGES_SEND_MEDIA`)"""
    FORMS = schema.MESSAGES_SEND_MEDIA

    def __init__(self, peer_bytes: bytes, media_bytes: bytes,
                 message: str = "", reply_to_bytes: bytes = None,
                 random_id: int = 0, silent: bool = False,
                 entities_bytes: list = None,
                 invert_media: bool = False):
        self.peer_bytes = peer_bytes
        self.media_bytes = media_bytes
        self.message = message
        self.reply_to_bytes = reply_to_bytes
        self.random_id = random_id or int.from_bytes(
            secrets.token_bytes(8), "little")
        self.silent = silent
        self.entities_bytes = entities_bytes
        self.invert_media = invert_media

    def serialize(self, layer: int) -> bytes:
        flags = 0
        if self.reply_to_bytes is not None:
            flags |= 1
        if self.entities_bytes is not None:
            flags |= 8
        if self.silent:
            flags |= (1 << 5)
        if self.invert_media:
            flags |= (1 << 16)
        buf = (TL.int32(self.FORMS.at(layer))
               + TL.int32(flags)
               + self.peer_bytes)
        if self.reply_to_bytes is not None:
            buf += self.reply_to_bytes
        buf += self.media_bytes
        buf += TL.string(self.message)
        buf += TL.int64(self.random_id)
        if self.entities_bytes is not None:
            buf += self.entities_bytes
        return buf


class SendMultiMedia:
    """messages.sendMultiMedia#1bf89d74 flags:# silent:flags.5?true
    background:flags.6?true clear_draft:flags.7?true noforwards:flags.14?true
    update_stickersets_order:flags.15?true invert_media:flags.16?true
    peer:InputPeer reply_to:flags.0?InputReplyTo
    multi_media:Vector<InputSingleMedia> schedule_date:flags.10?int
    send_as:flags.13?InputPeer quick_reply_shortcut:flags.17?InputQuickReplyShortcut"""
    CONSTRUCTOR = schema.MESSAGES_SEND_MULTI_MEDIA

    def __init__(self, peer_bytes: bytes, multi_media: list,
                 reply_to_bytes: bytes = None, silent: bool = False,
                 invert_media: bool = False):
        """
        Args:
            peer_bytes: Serialized InputPeer.
            multi_media: List of serialized InputSingleMedia bytes.
            reply_to_bytes: Optional serialized InputReplyTo.
            silent: Send without notification.
            invert_media: Show media below text (caption above).
        """
        self.peer_bytes = peer_bytes
        self.multi_media = multi_media
        self.reply_to_bytes = reply_to_bytes
        self.silent = silent
        self.invert_media = invert_media

    def serialize(self) -> bytes:
        flags = 0
        if self.reply_to_bytes is not None:
            flags |= 1
        if self.silent:
            flags |= (1 << 5)
        if self.invert_media:
            flags |= (1 << 16)
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.peer_bytes)
        if self.reply_to_bytes is not None:
            buf += self.reply_to_bytes
        buf += TL.vector(self.multi_media)
        return buf


class GetInlineBotResults:
    """messages.getInlineBotResults#514e999d
    flags:# bot:InputUser peer:InputPeer
    geo_point:flags.0?InputGeoPoint
    query:string offset:string = messages.BotResults

    Issues an inline query to a bot (e.g. ``@PostBot a1b2c3d4``).
    The reply contains a list of ``BotInlineResult`` items the user can
    pick to send via ``sendInlineBotResult``.
    """
    CONSTRUCTOR = schema.MESSAGES_GET_INLINE_BOT_RESULTS

    def __init__(self, bot_bytes: bytes, peer_bytes: bytes,
                 query: str = "", offset: str = ""):
        self.bot_bytes = bot_bytes
        self.peer_bytes = peer_bytes
        self.query = query
        self.offset = offset

    def serialize(self) -> bytes:
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(0)              # flags (no geo_point)
                + self.bot_bytes
                + self.peer_bytes
                + TL.string(self.query)
                + TL.string(self.offset))


class SendInlineBotResult:
    """messages.sendInlineBotResult#c0cf7646
    flags:# silent:flags.5?true background:flags.6?true
    clear_draft:flags.7?true hide_via:flags.11?true
    peer:InputPeer reply_to:flags.0?InputReplyTo
    random_id:long query_id:long id:string
    schedule_date:flags.10?int send_as:flags.13?InputPeer = Updates

    Sends a previously-fetched inline bot result to ``peer``.
    """
    CONSTRUCTOR = schema.MESSAGES_SEND_INLINE_BOT_RESULT

    def __init__(self, peer_bytes: bytes, query_id: int, result_id: str,
                 reply_to_bytes: bytes = None, random_id: int = 0,
                 silent: bool = False, hide_via: bool = False,
                 clear_draft: bool = False):
        self.peer_bytes = peer_bytes
        self.query_id = int(query_id)
        self.result_id = str(result_id)
        self.reply_to_bytes = reply_to_bytes
        self.random_id = random_id or int.from_bytes(
            secrets.token_bytes(8), "little")
        self.silent = silent
        self.hide_via = hide_via
        self.clear_draft = clear_draft

    def serialize(self) -> bytes:
        flags = 0
        if self.reply_to_bytes is not None:
            flags |= 1
        if self.silent:
            flags |= (1 << 5)
        if self.clear_draft:
            flags |= (1 << 7)
        if self.hide_via:
            flags |= (1 << 11)
        buf = (TL.int32(self.CONSTRUCTOR)
               + TL.int32(flags)
               + self.peer_bytes)
        if flags & 1:
            buf += self.reply_to_bytes
        buf += (TL.int64(self.random_id)
                + TL.int64(self.query_id)
                + TL.string(self.result_id))
        return buf


class SetTyping:
    """messages.setTyping#58943ee2 flags:# peer:InputPeer
    top_msg_id:flags.0?int action:SendMessageAction = Bool"""
    CONSTRUCTOR = schema.MESSAGES_SET_TYPING

    def __init__(self, peer_bytes: bytes,
                 action_constructor: int = schema.SEND_MESSAGE_TYPING_ACTION):
        self.peer_bytes = peer_bytes
        self.action_constructor = action_constructor

    def serialize(self) -> bytes:
        flags = 0
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.peer_bytes
                + TL.int32(self.action_constructor))


class Search:
    """messages.search#29ee847a flags:# peer:InputPeer q:string
    from_id:flags.0?InputPeer saved_peer_id:flags.2?InputPeer
    saved_reaction:flags.3?Vector<Reaction> top_msg_id:flags.1?int
    filter:MessagesFilter min_date:int max_date:int offset_id:int
    add_offset:int limit:int max_id:int min_id:int hash:long
    = messages.Messages

    Search messages **inside one peer** by substring (``q``) and/or
    media filter. Mirrors what the Telegram client does when the user
    opens a chat and types in the search field.
    """
    CONSTRUCTOR = schema.MESSAGES_SEARCH

    def __init__(self, peer_bytes: bytes, query: str = "",
                 filter_constructor: int = schema.INPUT_MESSAGES_FILTER_EMPTY,
                 limit: int = 20, offset_id: int = 0,
                 add_offset: int = 0, min_date: int = 0,
                 max_date: int = 0, max_id: int = 0, min_id: int = 0):
        self.peer_bytes = peer_bytes
        self.query = query
        self.filter_constructor = filter_constructor
        self.limit = limit
        self.offset_id = offset_id
        self.add_offset = add_offset
        self.min_date = min_date
        self.max_date = max_date
        self.max_id = max_id
        self.min_id = min_id

    def serialize(self) -> bytes:
        # All optional fields (from_id / saved_* / top_msg_id) are
        # omitted — the common per-chat search does not need them.
        flags = 0
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.peer_bytes
                + TL.string(self.query)
                + TL.int32(self.filter_constructor)
                + TL.int32(self.min_date)
                + TL.int32(self.max_date)
                + TL.int32(self.offset_id)
                + TL.int32(self.add_offset)
                + TL.int32(self.limit)
                + TL.int32(self.max_id)
                + TL.int32(self.min_id)
                + TL.int64(0))   # hash


class SearchGlobal(LayerBound):
    """messages.searchGlobal flags:# broadcasts_only:flags.1?true
    groups_only:flags.2?true users_only:flags.3?true
    folder_id:flags.0?int q:string filter:MessagesFilter
    min_date:int max_date:int offset_rate:int offset_peer:InputPeer
    offset_id:int limit:int = messages.Messages

    Global message search across all dialogs the account has access to.
    Mirrors the "Messages:" section that the official client shows
    under the global search bar in addition to entity matches.

    The peer-kind filters (``broadcasts_only`` / ``groups_only`` /
    ``users_only``) belong to the form of layer 228 on; the earlier form
    has no such flags, so asking for one on an earlier layer is refused
    rather than sent as bits that form does not define.
    """
    FORMS = schema.MESSAGES_SEARCH_GLOBAL
    FILTERS_SINCE = 228

    def __init__(self, query: str = "",
                 filter_constructor: int = schema.INPUT_MESSAGES_FILTER_EMPTY,
                 limit: int = 20, offset_rate: int = 0,
                 offset_peer_bytes: Optional[bytes] = None,
                 offset_id: int = 0, min_date: int = 0,
                 max_date: int = 0,
                 folder_id: Optional[int] = None,
                 broadcasts_only: bool = False,
                 groups_only: bool = False,
                 users_only: bool = False):
        self.query = query
        self.filter_constructor = filter_constructor
        self.limit = limit
        self.offset_rate = offset_rate
        # ``offset_peer`` defaults to ``inputPeerEmpty`` for the first
        # page; subsequent pages reuse the value from the response.
        self.offset_peer_bytes = (offset_peer_bytes
                                  if offset_peer_bytes is not None
                                  else TL.int32(schema.INPUT_PEER_EMPTY))
        self.offset_id = offset_id
        self.min_date = min_date
        self.max_date = max_date
        self.folder_id = folder_id
        self.broadcasts_only = broadcasts_only
        self.groups_only = groups_only
        self.users_only = users_only

    def serialize(self, layer: int) -> bytes:
        constructor = self.FORMS.at(layer)
        flags = 0
        if self.folder_id is not None:
            flags |= (1 << 0)
        kinds = (self.broadcasts_only, self.groups_only, self.users_only)
        if any(kinds) and self.FORMS.since(constructor) < self.FILTERS_SINCE:
            raise ValueError(
                f"messages.searchGlobal on layer {layer} has no peer-kind "
                f"filters (they arrived at layer {self.FILTERS_SINCE})")
        if self.broadcasts_only:
            flags |= (1 << 1)
        if self.groups_only:
            flags |= (1 << 2)
        if self.users_only:
            flags |= (1 << 3)
        body = TL.int32(constructor) + TL.int32(flags)
        if self.folder_id is not None:
            body += TL.int32(int(self.folder_id))
        body += (TL.string(self.query)
                 + TL.int32(self.filter_constructor)
                 + TL.int32(self.min_date)
                 + TL.int32(self.max_date)
                 + TL.int32(self.offset_rate)
                 + self.offset_peer_bytes
                 + TL.int32(self.offset_id)
                 + TL.int32(self.limit))
        return body


class UpdatePinnedMessage:
    """messages.updatePinnedMessage#d2aaf7ec flags:# silent:flags.0?true
    unpin:flags.1?true pm_oneside:flags.2?true peer:InputPeer
    id:int = Updates"""
    CONSTRUCTOR = schema.MESSAGES_UPDATE_PINNED_MESSAGE

    def __init__(self, peer_bytes: bytes, msg_id: int,
                 unpin: bool = False, silent: bool = True,
                 pm_oneside: bool = False):
        self.peer_bytes = peer_bytes
        self.msg_id = msg_id
        self.unpin = unpin
        self.silent = silent
        self.pm_oneside = pm_oneside

    def serialize(self) -> bytes:
        flags = 0
        if self.silent:
            flags |= (1 << 0)
        if self.unpin:
            flags |= (1 << 1)
        if self.pm_oneside:
            flags |= (1 << 2)
        return (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.peer_bytes
                + TL.int32(self.msg_id))


class UnpinAllMessages:
    """messages.unpinAllMessages#062dd747 flags:# peer:InputPeer
    top_msg_id:flags.0?int saved_peer_id:flags.1?InputPeer
    = messages.AffectedHistory"""
    CONSTRUCTOR = schema.MESSAGES_UNPIN_ALL_MESSAGES

    def __init__(self, peer_bytes: bytes,
                 top_msg_id: Optional[int] = None):
        self.peer_bytes = peer_bytes
        self.top_msg_id = top_msg_id

    def serialize(self) -> bytes:
        flags = 0
        if self.top_msg_id is not None:
            flags |= (1 << 0)
        body = (TL.int32(self.CONSTRUCTOR)
                + TL.int32(flags)
                + self.peer_bytes)
        if self.top_msg_id is not None:
            body += TL.int32(int(self.top_msg_id))
        return body
