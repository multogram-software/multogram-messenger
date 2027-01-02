"""The ids of the TL objects and requests the messenger works with.

* read -- the server answers in the layer the connection stated. An object is
  walked field by field and by name with ``layouts.py``, which knows every form
  of every spoken layer; an id is kept here only where the code compares it.
* written -- a request goes out in the form of the stated layer. One that
  changed inside the spoken range is a ``LayerForms`` table, and its builder
  takes the layer; one that did not is a plain id.
"""

from __future__ import annotations

from multogram_messenger.telegram.tgnet.tl.forms import ANDROID, LayerForms


# ===================================================================
# MTProto transport layer
# ===================================================================
MSG_CONTAINER       = 0x73F1F8DC
RPC_RESULT          = 0xF35C6D01
RPC_ERROR           = 0x2144CA19
GZIP_PACKED         = 0x3072CFA1

# ===================================================================
# MTProto service messages
# ===================================================================
BAD_SERVER_SALT     = 0xEDAB447B
BAD_MSG_NOTIFICATION = 0xA7EFF811
NEW_SESSION_CREATED = 0x9EC20908
MSGS_ACK            = 0x62D6B459

# ===================================================================
# Primitives
# ===================================================================
VECTOR              = 0x1CB5C415

# ===================================================================
# JSON types — JSONValue is a recursive boxed type the appConfig
# response leans on heavily.
# ===================================================================
JSON_NULL           = 0x3F6D7B68
JSON_BOOL           = 0xC7345E6A
JSON_NUMBER         = 0x2BE0DFA4
JSON_STRING         = 0xB71E767A
JSON_ARRAY          = 0xF7444763
JSON_OBJECT_VALUE   = 0xC0DE1BD9
JSON_OBJECT         = 0x99C1D49D

# ===================================================================
# help.AppConfig response (Telegram client-side feature gates +
# per-feature numeric caps including reactions_uniq_max).
# ===================================================================
HELP_APP_CONFIG               = 0xDD18782E
HELP_APP_CONFIG_NOT_MODIFIED  = 0x7CDE641D

# ===================================================================
# Connection wrappers
# ===================================================================
INVOKE_WITH_LAYER       = 0xDA9B0D0D
INIT_CONNECTION          = 0xC1CD5EA9

# ===================================================================
# auth
# ===================================================================
AUTH_SEND_CODE      = 0xA677244F
AUTH_SIGN_IN        = 0x8D52A951
AUTH_SENT_CODE      = 0x5E002502
# auth.sentCodeSuccess#2390fe44 authorization:auth.Authorization
# Arrives when no code is needed -- the login already succeeded (for instance
# after an email was verified).
AUTH_SENT_CODE_SUCCESS = 0x2390FE44
# auth.sentCodePaymentRequired -- the code will only be delivered after a
# Premium purchase in Google Play. Fields in read order: store_product,
# phone_code_hash, support_email_address, support_email_subject,
# premium_days:int, currency, amount:long. The constructor depends on the
# layer: 0xE0955A3C on layer 224, 0xF8827EBF on 229.
# One wrong digit costs the whole parse: the response falls through as
# "unrecognised constructor" and the paid gate looks like an email failure.
AUTH_SENT_CODE_PAYMENT_REQUIRED     = 0xE0955A3C
AUTH_SENT_CODE_PAYMENT_REQUIRED_229 = 0xF8827EBF
AUTH_CHECK_PASSWORD  = 0xD18B4D16
# codeSettings flags:# allow_flashcall:flags.0?true ...
#     logout_tokens:flags.6?Vector<bytes> token:flags.8?string
#     app_sandbox:flags.8?Bool = CodeSettings -- 239 appended
#     sim_status:flags.10?InputSimStatus, what a phone knows of its SIM card.
#     The client has none to report, so it leaves the field out -- as
#     Telegram Android does for every number whose prefix the server did not
#     name; for the others auth.sendCode answers SIM_STATUS_REQUIRED.
CODE_SETTINGS = LayerForms("codeSettings", {
    177: 0xAD253D78,
    239: 0xF1313709,
})

# ===================================================================
# account
# ===================================================================
ACCOUNT_GET_PASSWORD                    = 0x548A30F5
ACCOUNT_UPDATE_STATUS                   = 0x6628562C
ACCOUNT_UPDATE_PROFILE                  = 0x78515775
ACCOUNT_UPDATE_USERNAME                 = 0x3E0BDD7C
ACCOUNT_CHECK_USERNAME                  = 0x2714D86C
# account.updatePersonalChannel#d94305e0 channel:InputChannel = Bool
ACCOUNT_UPDATE_PERSONAL_CHANNEL         = 0xD94305E0
ACCOUNT_SET_PRIVACY                     = 0xC9F81CE8
ACCOUNT_GET_PRIVACY                     = 0xDADBC950

# ===================================================================
# help
# ===================================================================
HELP_GET_APP_CONFIG             = 0x61E3F854

# ===================================================================
# messages
# ===================================================================
MESSAGES_GET_DIALOGS                = 0xA0F4CB4F
MESSAGES_GET_PINNED_DIALOGS         = 0xD6B94DF2
MESSAGES_GET_PEER_DIALOGS           = 0xE470BCFD
INPUT_DIALOG_PEER                   = 0xFCAAFEB7
MESSAGES_GET_AVAILABLE_REACTIONS    = 0x18DEA0AC
# messages.getCustomEmojiDocuments#d9ab0f54
#     document_id:Vector<long> = Vector<Document>;
MESSAGES_GET_CUSTOM_EMOJI_DOCUMENTS = 0xD9AB0F54
MESSAGES_GET_DIALOG_FILTERS         = 0xEFD48C89
# messages.sendMessage flags:# no_webpage:flags.1?true silent:flags.5?true
#     ... peer:InputPeer reply_to:flags.0?InputReplyTo message:string
#     random_id:long reply_markup:flags.2?ReplyMarkup
#     entities:flags.3?Vector<MessageEntity> ... = Updates
# The forms differ by fields under flags appended over the layers
# (schedule_repeat_period at 218, rich_message at 227).
MESSAGES_SEND_MESSAGE = LayerForms("messages.sendMessage", {
    218: 0x545CD15A,
    227: 0xFEF48F62,
})
MESSAGES_GET_HISTORY                = 0x4423E6C5
MESSAGES_READ_HISTORY               = 0x0E306D3A
MESSAGES_SEND_REACTION              = 0xD30D78D4
# messages.setChatAvailableReactions flags:# peer:InputPeer
#   available_reactions:ChatReactions reactions_limit:flags.0?int
#   paid_enabled:flags.1?Bool = Updates
MESSAGES_SET_CHAT_AVAILABLE_REACTIONS = 0x864B2581
MESSAGES_GET_DISCUSSION_MESSAGE     = 0x446972FD
# messages.getReplies#22ddd30c peer:InputPeer msg_id:int offset_id:int
#     offset_date:int add_offset:int limit:int max_id:int min_id:int
#     hash:long = messages.Messages
MESSAGES_GET_REPLIES                = 0x22DDD30C
# messages.editMessage flags:# no_webpage:flags.1?true invert_media:flags.16?true
#     peer:InputPeer id:int message:flags.11?string media:flags.14?InputMedia
#     reply_markup:flags.2?ReplyMarkup entities:flags.3?Vector<MessageEntity>
#     ... = Updates -- schedule_repeat_period at 218, rich_message at 227,
#     and at 239 transcription_timestamps:flags.25? right after the message.
MESSAGES_EDIT_MESSAGE = LayerForms("messages.editMessage", {
    218: 0x51E842E1,
    227: 0xB106E66C,
    239: 0x56A3CBBD,
})
# messages.forwardMessages flags:# ... from_peer:InputPeer id:Vector<int>
#     random_id:Vector<long> to_peer:InputPeer top_msg_id:flags.9?int ...
#     = Updates -- the form of every spoken layer (221+).
MESSAGES_FORWARD_MESSAGES           = 0x13704A7C
# messages.getMessages#63c66506 id:Vector<InputMessage> = messages.Messages.
# Telegram Android before layer 239 writes the form that names the messages
# by id alone, messages.getMessages#4222fa74 id:Vector<int> -- an
# InputMessage other than a plain id (the parent of a reply) needs the
# layer's form, which no Android build of those layers sends.
MESSAGES_GET_MESSAGES_BY_INPUT      = 0x63C66506
MESSAGES_GET_MESSAGES_BY_ID         = 0x4222FA74
MESSAGES_GET_MESSAGES = LayerForms("messages.getMessages", {
    177: MESSAGES_GET_MESSAGES_BY_INPUT,
}, platforms={ANDROID: {
    177: MESSAGES_GET_MESSAGES_BY_ID,
    239: MESSAGES_GET_MESSAGES_BY_INPUT,
}})
MESSAGES_DELETE_MESSAGES            = 0xE58E95D2
MESSAGES_DELETE_HISTORY             = 0xB08F922A
MESSAGES_GET_MESSAGES_VIEWS         = 0x5784D3E1
MESSAGES_GET_BOT_CALLBACK_ANSWER    = 0x9342CA07
MESSAGES_START_BOT                  = 0xE6DF7378
MESSAGES_SET_TYPING                 = 0x58943EE2
MESSAGES_SEARCH                     = 0x29EE847A
# messages.searchGlobal flags:# folder_id:flags.0?int q:string
#     filter:MessagesFilter min_date:int max_date:int offset_rate:int
#     offset_peer:InputPeer offset_id:int limit:int = messages.Messages
# 228 added broadcasts_only / groups_only / users_only and
# community:flags.4?InputChannel, all under flags.
MESSAGES_SEARCH_GLOBAL = LayerForms("messages.searchGlobal", {
    177: 0x4BC6589A,
    228: 0x6126A43C,
})
MESSAGES_UPDATE_PINNED_MESSAGE      = 0xD2AAF7EC
# messages.unpinAllMessages#062dd747 flags:# peer:InputPeer
#     top_msg_id:flags.0?int saved_peer_id:flags.1?InputPeer
#     = messages.AffectedHistory
MESSAGES_UNPIN_ALL_MESSAGES         = 0x062DD747
MESSAGES_GET_INLINE_BOT_RESULTS     = 0x514E999D
# messages.sendInlineBotResult#c0cf7646 flags:# ... peer:InputPeer
#     reply_to:flags.0?InputReplyTo random_id:long query_id:long id:string
#     ... allow_paid_stars:flags.21?long = Updates
MESSAGES_SEND_INLINE_BOT_RESULT     = 0xC0CF7646
MESSAGES_GET_AVAILABLE_REACTIONS    = 0x18DEA0AC


# ===================================================================
# contacts
# ===================================================================
# contacts.resolveUsername#725afbbc flags:# username:string
#     referer:flags.0?string = contacts.ResolvedPeer -- since 195; the
#     pre-flags form (0xF93CCBA3) belongs to no spoken layer.
CONTACTS_RESOLVE_USERNAME   = 0x725AFBBC
# contacts.resolvePhone#8af94344 phone:string = contacts.ResolvedPeer -- a lookup
#     by number that adds no contact (the privacy of being found by number applies).
CONTACTS_RESOLVE_PHONE      = 0x8AF94344
# contacts.addContact#d9ba2e54 flags:# add_phone_privacy_exception:flags.0?true
#     id:InputUser first_name:string last_name:string phone:string
#     note:flags.1?TextWithEntities = Updates
CONTACTS_ADD_CONTACT        = 0xD9BA2E54
# contacts.block flags:# my_stories_from:flags.0?true id:InputPeer = Bool --
# 239 put until_date:flags.1?int before the peer.
CONTACTS_BLOCK = LayerForms("contacts.block", {
    177: 0x2E2E8734,
    239: 0x74CF44FE,
})
CONTACTS_UNBLOCK            = 0xB550D328
# contacts.search q:string limit:int = contacts.Found; 226 put a flags word
# (broadcasts:flags.0?true bots:flags.1?true) in front of q.
CONTACTS_SEARCH_L177        = 0x11F812D8
CONTACTS_SEARCH_L226        = 0x05F58D0F
CONTACTS_SEARCH = LayerForms("contacts.search", {
    177: CONTACTS_SEARCH_L177,
    226: CONTACTS_SEARCH_L226,
})
CONTACTS_GET_TOP_PEERS      = 0x973478B6


# ===================================================================
# updates
# ===================================================================
UPDATES_GET_STATE           = 0xEDD4882A
# updates.getDifference#19c2f763 flags:# pts:int pts_limit:flags.1?int
#     pts_total_limit:flags.0?int date:int qts:int qts_limit:flags.2?int.
# Telegram Android before layer 239 writes the form without pts_limit and
# qts_limit, updates.getDifference#25939651 flags:# pts:int
#     pts_total_limit:flags.0?int date:int qts:int.
UPDATES_GET_DIFFERENCE_LIMITS = 0x19C2F763
UPDATES_GET_DIFFERENCE_TOTAL  = 0x25939651
UPDATES_GET_DIFFERENCE = LayerForms("updates.getDifference", {
    177: UPDATES_GET_DIFFERENCE_LIMITS,
}, platforms={ANDROID: {
    177: UPDATES_GET_DIFFERENCE_TOTAL,
    239: UPDATES_GET_DIFFERENCE_LIMITS,
}})


# ----- updates.State / updates.Difference ---------------------------
UPDATES_STATE                   = 0xA56C2A3E   # updates.state

# ===================================================================
# users
# ===================================================================
USERS_GET_FULL_USER     = 0xB60F5918
USERS_GET_USERS         = 0x0D91A548
# users.getRequirementsToContact#d89a83a3 id:Vector<InputUser>
#     = Vector<RequirementToContact> -- what the account needs to write to
#     each user: nothing, Telegram Premium, or Stars per message. The same
#     ids in every layer the messenger speaks.
USERS_GET_REQUIREMENTS_TO_CONTACT     = 0xD89A83A3

# ===================================================================
# payments -- the account's Stars and the gifts on its profile
# ===================================================================
# The requests have one form in every layer the messenger speaks:
#   payments.getStarsStatus#4ea9b3bf flags:# ton:flags.0?true peer:InputPeer
#       = payments.StarsStatus
#   payments.getSavedStarGifts#a319e569 flags:# exclude_unsaved:flags.0?true
#       exclude_saved:flags.1?true exclude_unlimited:flags.2?true
#       exclude_unique:flags.4?true sort_by_value:flags.5?true
#       exclude_upgradable:flags.7?true exclude_unupgradable:flags.8?true
#       peer_color_available:flags.9?true exclude_hosted:flags.10?true
#       peer:InputPeer collection_id:flags.6?int offset:string limit:int
#       = payments.SavedStarGifts


# ===================================================================
# langpack
# ===================================================================
# langpack.getLanguages#42c6978f lang_pack:string = Vector<LangPackLanguage>
# langpack.getLangPack#f2f2330a lang_pack:string lang_code:string
# Telegram Android before layer 239 names no pack -- the one of its
# initConnection is meant -- and writes langpack.getLanguages#800fd57d and
# langpack.getLangPack#9ab5c58e lang_code:string.

# ===================================================================
# Input types
# ===================================================================
INPUT_PEER_EMPTY        = 0x7F3B18EA
INPUT_PEER_SELF         = 0x7DA07EC9
INPUT_PEER_USER         = 0xDDE8A54C
INPUT_PEER_CHAT         = 0x35A95CB9
INPUT_PEER_CHANNEL      = 0x27BCBBFC

INPUT_USER_SELF         = 0xF7C1B13F
INPUT_USER              = 0xF21158C6
INPUT_CHANNEL           = 0xF35AEC28
# inputChannelEmpty#ee8c1e86 — placeholder used by check_username
# probes that aren't yet bound to a channel (e.g. the "create
# channel" wizard checking a candidate handle before any channel
# has been spawned).
INPUT_CHANNEL_EMPTY     = 0xEE8C1E86


# ===================================================================
# Objects the client reads
# ===================================================================
# An answer comes in the schema of the layer the session states. Its objects
# are read by the published schema of that layer (:mod:`.published`,
# :mod:`.layouts`), field by field and by name; a constructor id is needed
# here only where it is compared or written.


# ===================================================================
# Reply markup (bot keyboards)
# ===================================================================
# Layer 229 rebuilt keyboards. A button became one constructor whose
# behaviour is a ``type`` object -- ButtonType on reply keyboards,
# InlineButtonType on inline ones -- instead of one constructor per
# behaviour; inline keyboards got rows of their own; replyInlineMarkup
# gained a flags word. Layer 224 forms are kept for sessions on 224.


# ===================================================================
# Bots -- callback answers, web apps, the bot profile
# ===================================================================
# Every form below is the same in every spoken layer unless a family
# says otherwise.

# messages.botCallbackAnswer flags:# alert:flags.1?true has_url:flags.3?true
#     native_ui:flags.4?true message:flags.0?string url:flags.2?string
#     cache_time:int -- what a callback button press is answered with.
MESSAGES_BOT_CALLBACK_ANSWER = 0x36585EA4

# messages.sendBotRequestedPeer flags:# peer:InputPeer msg_id:flags.0?int
#     webapp_req_id:flags.1?string button_id:int
#     requested_peers:Vector<InputPeer> = Updates -- up to 223 without the
#     flags word: peer:InputPeer msg_id:int button_id:int requested_peers.
MESSAGES_SEND_BOT_REQUESTED_PEER_L177 = 0x91B2D060
MESSAGES_SEND_BOT_REQUESTED_PEER_L224 = 0x6C5CF2A7
MESSAGES_SEND_BOT_REQUESTED_PEER = LayerForms("messages.sendBotRequestedPeer", {
    177: MESSAGES_SEND_BOT_REQUESTED_PEER_L177,
    224: MESSAGES_SEND_BOT_REQUESTED_PEER_L224,
})


# Input media a reply-keyboard request button answers with.
# inputMediaContact phone_number:string first_name:string last_name:string vcard:string
INPUT_MEDIA_CONTACT               = 0xF8AB7DFB
# inputMediaGeoPoint geo_point:InputGeoPoint
INPUT_MEDIA_GEO_POINT             = 0xF9C44144
# inputGeoPoint flags:# lat:double long:double accuracy_radius:flags.0?int
INPUT_GEO_POINT                   = 0x48222FAF

# ===================================================================
# channels
# ===================================================================
CHANNELS_READ_HISTORY       = 0xCC104937
# channels.joinChannel channel:InputChannel -- answers Updates up to 225 and
# messages.ChatInviteJoinResult from 226. 235 put a flags word in front,
# channels.joinChannel#416cb50c flags:# for_news:flags.0?true
# channel:InputChannel, and Telegram Android 13.4 writes it too.
CHANNELS_JOIN_CHANNEL_FLAGGED = 0x416CB50C
CHANNELS_JOIN_CHANNEL = LayerForms("channels.joinChannel", {
    177: 0x24B524C5,
    226: 0x7F6A1E22,
    235: CHANNELS_JOIN_CHANNEL_FLAGGED,
})
CHANNELS_LEAVE_CHANNEL      = 0xF836AA95
CHANNELS_CREATE_CHANNEL     = 0x91006707
CHANNELS_EDIT_TITLE         = 0x566DECD0
CHANNELS_DELETE_CHANNEL     = 0xC0111FE3
CHANNELS_DELETE_MESSAGES    = 0x84C1FD4E
# channels.getMessages#ad8c9a23 channel:InputChannel id:Vector<InputMessage>;
# Telegram Android before layer 239 writes #93d7b347 channel:InputChannel
# id:Vector<int>, as it does messages.getMessages.
CHANNELS_GET_MESSAGES_BY_INPUT = 0xAD8C9A23
CHANNELS_GET_MESSAGES_BY_ID    = 0x93D7B347
CHANNELS_GET_MESSAGES = LayerForms("channels.getMessages", {
    177: CHANNELS_GET_MESSAGES_BY_INPUT,
}, platforms={ANDROID: {
    177: CHANNELS_GET_MESSAGES_BY_ID,
    239: CHANNELS_GET_MESSAGES_BY_INPUT,
}})
CHANNELS_GET_PARTICIPANTS   = 0x77CED9D0
CHANNELS_GET_FULL_CHANNEL   = 0x08736A09
CHANNELS_UPDATE_USERNAME    = 0x3514B3DE
CHANNELS_EDIT_PHOTO         = 0xF12E57C9
# channels.getAdminedPublicChannels#f8b036af flags:#
#     by_location:flags.0?true check_limit:flags.1?true
#     for_personal:flags.2?true = messages.Chats
CHANNELS_GET_ADMINED_PUBLIC_CHANNELS = 0xF8B036AF


# ===================================================================
# Search filters (InputMessagesFilter*)
# ===================================================================
INPUT_MESSAGES_FILTER_EMPTY        = 0x57E2F66C
INPUT_MESSAGES_FILTER_PHOTOS       = 0x9609A51C
INPUT_MESSAGES_FILTER_VIDEO        = 0x9FC00E65
INPUT_MESSAGES_FILTER_PHOTO_VIDEO  = 0x56E9F0E4
INPUT_MESSAGES_FILTER_DOCUMENT     = 0x9EDDF188
INPUT_MESSAGES_FILTER_URL          = 0x7EF0DD87
INPUT_MESSAGES_FILTER_GIF          = 0xFFC86587
INPUT_MESSAGES_FILTER_VOICE        = 0x50F5C392
INPUT_MESSAGES_FILTER_MUSIC        = 0x3751B49E
INPUT_MESSAGES_FILTER_CHAT_PHOTOS  = 0x3A20ECB8
INPUT_MESSAGES_FILTER_PHONE_CALLS  = 0x80C99768
INPUT_MESSAGES_FILTER_ROUND_VOICE  = 0x7A7C17A4
INPUT_MESSAGES_FILTER_ROUND_VIDEO  = 0xB549DA53
INPUT_MESSAGES_FILTER_MY_MENTIONS  = 0xC1F8E69A
INPUT_MESSAGES_FILTER_GEO          = 0xE7026D0D
INPUT_MESSAGES_FILTER_CONTACTS     = 0xE062DB83
INPUT_MESSAGES_FILTER_PINNED       = 0x1BB00451

# ===================================================================
# Reply
# ===================================================================
# inputReplyToMessage flags:# reply_to_msg_id:int top_msg_id:flags.0?int
#     reply_to_peer_id:flags.1?InputPeer quote_text:flags.2?string
#     quote_entities:flags.3?Vector<MessageEntity> quote_offset:flags.4?int
#     ... = InputReplyTo -- todo_item_id at 211, poll_option at 224,
#     quote_rich at 232, all under flags.
INPUT_REPLY_TO_MESSAGE = LayerForms("inputReplyToMessage", {
    211: 0x869FBE10,
    224: 0x3BD4B7C2,
    232: 0x75C1AD70,
})

# ===================================================================
# InputMessage variants
# ===================================================================
INPUT_MESSAGE_ID                = 0xA676A322  # inputMessageID id:int
INPUT_MESSAGE_REPLY_TO          = 0xBAD88395  # inputMessageReplyTo id:int

# ===================================================================
# Reaction types
# ===================================================================
REACTION_EMOJI          = 0x1B2286B8
REACTION_CUSTOM_EMOJI   = 0x8935FC73

# Which reactions a chat allows (messages.setChatAvailableReactions).
CHAT_REACTIONS_NONE     = 0xEAFC32BC  # chatReactionsNone
CHAT_REACTIONS_ALL      = 0x52928BCA  # chatReactionsAll flags:# allow_custom:flags.0?true
CHAT_REACTIONS_SOME     = 0x661D4037  # chatReactionsSome reactions:Vector<Reaction>


# ===================================================================
# Message replies (comments / thread counters)
# ===================================================================
# messageReplies#83d60fc2 flags:# comments:flags.0?true replies:int
#     replies_pts:int recent_repliers:flags.1?Vector<Peer>
#     channel_id:flags.0?long max_id:flags.2?int read_max_id:flags.3?int
#
# Rides on a Message under flag bit 23. ``comments`` marks a broadcast
# post whose replies live in the linked discussion group named by
# ``channel_id``; without it the block counts an in-chat reply thread.


# ===================================================================
# Privacy key input types
# ===================================================================
INPUT_PRIVACY_KEY_STATUS_TIMESTAMP  = 0x4F96CB18
INPUT_PRIVACY_KEY_PHONE_NUMBER      = 0x0352DAFA
INPUT_PRIVACY_KEY_PROFILE_PHOTO     = 0x5719BACC
INPUT_PRIVACY_KEY_ABOUT             = 0x3823CC40
INPUT_PRIVACY_KEY_FORWARDS          = 0xA4DD4C08
INPUT_PRIVACY_KEY_PHONE_CALL        = 0xFABADC5F
INPUT_PRIVACY_KEY_CHAT_INVITE       = 0xBDFB0426
INPUT_PRIVACY_KEY_VOICE_MESSAGES    = 0xAEE69D68
INPUT_PRIVACY_KEY_BIRTHDAY          = 0xD65A11CC
INPUT_PRIVACY_KEY_PHONE_P2P         = 0xDB9E70D2
INPUT_PRIVACY_KEY_ADDED_BY_PHONE    = 0xD1219BDD
INPUT_PRIVACY_KEY_STAR_GIFTS_AUTO_SAVE = 0xE1732341
INPUT_PRIVACY_KEY_SAVED_MUSIC       = 0x4DBE9226

# ===================================================================
# Privacy value input types
# ===================================================================
INPUT_PRIVACY_VALUE_ALLOW_ALL       = 0x184B35CE
INPUT_PRIVACY_VALUE_ALLOW_CONTACTS  = 0x0D09E07B
INPUT_PRIVACY_VALUE_DISALLOW_ALL    = 0xD66B66C9

# ===================================================================
# Channel participant filters
# ===================================================================
CHANNEL_PARTICIPANTS_RECENT         = 0xDE3F3C79

# ===================================================================
# Typing actions
# ===================================================================
SEND_MESSAGE_TYPING_ACTION          = 0x16BF744E

# ===================================================================
# upload
# ===================================================================
UPLOAD_SAVE_FILE_PART               = 0xB304A621
UPLOAD_SAVE_BIG_FILE_PART           = 0xDE7B673D
UPLOAD_GET_FILE                     = 0xBE5335BE

# ===================================================================
# upload.File response constructors
# ===================================================================
UPLOAD_FILE                         = 0x096A18D5   # upload.file
UPLOAD_FILE_CDN_REDIRECT            = 0xF18CDA44   # upload.fileCdnRedirect


# ===================================================================
# Input file location types (used by upload.getFile).
# Layer 168+ — the older inputPhotoFileLocation#40bea4d5 constructor
# is rejected by the server with INPUT_CONSTRUCTOR_INVALID.
# ===================================================================
INPUT_PHOTO_FILE_LOCATION           = 0x40181FFE
INPUT_DOCUMENT_FILE_LOCATION        = 0xBAD07584
INPUT_PEER_PHOTO_FILE_LOCATION      = 0x37257E99

# ===================================================================
# auth — cross-DC authorisation transfer
# ===================================================================
AUTH_EXPORT_AUTHORIZATION           = 0xE5BFFFCD
AUTH_IMPORT_AUTHORIZATION           = 0xA57A7DAD
AUTH_EXPORTED_AUTHORIZATION         = 0xB434E2B8

# ===================================================================
# Input file types
# ===================================================================
INPUT_FILE                          = 0xF52FF27F
INPUT_FILE_BIG                      = 0xFA4F0BB5

# ===================================================================
# Input media types
# ===================================================================
# inputMediaUploadedPhoto flags:# spoiler:flags.2?true file:InputFile
#     stickers:flags.0?Vector<InputDocument> ttl_seconds:flags.1?int
#     = InputMedia -- 224 added live_photo / video under flags.3.
INPUT_MEDIA_UPLOADED_PHOTO = LayerForms("inputMediaUploadedPhoto", {
    177: 0x1E287D04,
    224: 0x7D8375DA,
})
# inputMediaUploadedDocument#037c9330 flags:# nosound_video:flags.3?true
#     force_file:flags.4?true spoiler:flags.5?true file:InputFile
#     thumb:flags.2?InputFile mime_type:string
#     attributes:Vector<DocumentAttribute>
#     stickers:flags.0?Vector<InputDocument> video_cover:flags.6?InputPhoto
#     video_timestamp:flags.7?int ttl_seconds:flags.1?int = InputMedia
INPUT_MEDIA_UPLOADED_DOCUMENT       = 0x037C9330
# inputMediaPhoto flags:# spoiler:flags.1?true id:InputPhoto
#     ttl_seconds:flags.0?int = InputMedia -- 224 added live_photo / video
#     under flags.2.
INPUT_MEDIA_PHOTO = LayerForms("inputMediaPhoto", {
    177: 0xB3BA0635,
    224: 0xE3AF4434,
})
# inputMediaDocument#a8763ab5 flags:# spoiler:flags.2?true id:InputDocument
#     video_cover:flags.3?InputPhoto video_timestamp:flags.4?int
#     ttl_seconds:flags.0?int query:flags.1?string = InputMedia
INPUT_MEDIA_DOCUMENT                = 0xA8763AB5

# ===================================================================
# Document attribute types
# ===================================================================
DOCUMENT_ATTRIBUTE_FILENAME         = 0x15590068
# documentAttributeVideo#43c57c48 flags:# round_message:flags.0?true
#     supports_streaming:flags.1?true nosound:flags.3?true duration:double
#     w:int h:int preload_prefix_size:flags.2?int
#     video_start_ts:flags.4?double video_codec:flags.5?string -- 239
#     appended display_metadata:flags.6?VideoMessageDisplayMetadata, how a
#     video message is shown: its shape and its two cameras (below).
DOCUMENT_ATTRIBUTE_VIDEO = LayerForms("documentAttributeVideo", {
    177: 0x43C57C48,
    239: 0x34B22519,
})
DOCUMENT_ATTRIBUTE_AUDIO            = 0x9852F9C6
DOCUMENT_ATTRIBUTE_ANIMATED         = 0x11B58939

# ===================================================================
# The display metadata of a video message -- since 239
# ===================================================================
# The first layer whose documentAttributeVideo carries it.
VIDEO_MESSAGE_DISPLAY_LAYER         = 239
# videoMessageDisplayMetadata#d42e08eb events:Vector<VideoMessageTrackEvent>
VIDEO_MESSAGE_DISPLAY_METADATA      = 0xD42E08EB
# videoMessageTrackEvent#bf7291fb flags:# instant:flags.0?true pts:long
#     data:VideoMessageTrackEventData
VIDEO_MESSAGE_TRACK_EVENT           = 0xBF7291FB
# videoMessageTrackEventDataTrackMap#eca706e7 flags:#
#     primary:VideoMessageMappedTrack
#     secondary:flags.0?VideoMessageMappedTrack
VIDEO_MESSAGE_EVENT_TRACK_MAP       = 0xECA706E7
# videoMessageTrackEventDataLayout#5617ad8a flags:# swapped:flags.0?true
#     pip:flags.1?true
VIDEO_MESSAGE_EVENT_LAYOUT          = 0x5617AD8A
# videoMessageTrackEventDataShape#1792bf72 shape:VideoMessageShape
VIDEO_MESSAGE_EVENT_SHAPE           = 0x1792BF72
# videoMessageTrackEventDataPipMove#d0f23e7c x:int y:int
VIDEO_MESSAGE_EVENT_PIP_MOVE        = 0xD0F23E7C
# videoMessageTrackEventDataPipCorner#2423aeb9 flags:# left:flags.0?true
#     bottom:flags.1?true
VIDEO_MESSAGE_EVENT_PIP_CORNER      = 0x2423AEB9
# videoMessageMappedTrack#c5f46c2a rect:Rect
VIDEO_MESSAGE_MAPPED_TRACK          = 0xC5F46C2A
# rect#2dc04837 x:int y:int w:int h:int
RECT                                = 0x2DC04837
VIDEO_MESSAGE_SHAPE_CIRCLE          = 0xEB155C78
VIDEO_MESSAGE_SHAPE_HEART           = 0xDB716A17
VIDEO_MESSAGE_SHAPE_HEXAGON         = 0x3F7EAC83
VIDEO_MESSAGE_SHAPE_SQUIRCLE        = 0xE7D6141A

# ===================================================================
# messages.sendMedia
# ===================================================================
# messages.sendMedia#0330e77f flags:# ... peer:InputPeer
#     reply_to:flags.0?InputReplyTo media:InputMedia message:string
#     random_id:long reply_markup:flags.2?ReplyMarkup
#     entities:flags.3?Vector<MessageEntity> ... = Updates -- since 218; 239
#     put transcription_timestamps:flags.26? right after the message.
MESSAGES_SEND_MEDIA = LayerForms("messages.sendMedia", {
    218: 0x0330E77F,
    239: 0x57AF76CA,
})
# messages.sendMultiMedia#1bf89d74 flags:# ... peer:InputPeer
#     reply_to:flags.0?InputReplyTo multi_media:Vector<InputSingleMedia>
#     ... = Updates -- since 200.
MESSAGES_SEND_MULTI_MEDIA           = 0x1BF89D74
# messages.uploadMedia#14967978 flags:#
#     business_connection_id:flags.0?string peer:InputPeer media:InputMedia
#     = MessageMedia. Telegram Android before layer 239 writes the form
#     without business connections, messages.uploadMedia#519bc2b1
#     peer:InputPeer media:InputMedia.
MESSAGES_UPLOAD_MEDIA_FLAGGED       = 0x14967978
MESSAGES_UPLOAD_MEDIA_PLAIN         = 0x519BC2B1
MESSAGES_UPLOAD_MEDIA = LayerForms("messages.uploadMedia", {
    177: MESSAGES_UPLOAD_MEDIA_FLAGGED,
}, platforms={ANDROID: {
    177: MESSAGES_UPLOAD_MEDIA_PLAIN,
    239: MESSAGES_UPLOAD_MEDIA_FLAGGED,
}})
# messages.importChatInvite hash:string -- answers Updates up to 225 and
# messages.ChatInviteJoinResult from 226. Telegram Android kept writing the
# first form up to layer 239, and is answered in the stated layer.
MESSAGES_IMPORT_CHAT_INVITE = LayerForms("messages.importChatInvite", {
    177: 0x6C50051C,
    226: 0xDE91436E,
}, platforms={ANDROID: {
    177: 0x6C50051C,
    239: 0xDE91436E,
}})
MESSAGES_CHECK_CHAT_INVITE          = 0x3EADB1BB
MESSAGES_GET_FULL_CHAT              = 0xAEB00B34
INPUT_SINGLE_MEDIA                  = 0x1CC6E91F
# photos.uploadProfilePhoto#0388a3b5 flags:# fallback:flags.3?true
#     bot:flags.5?InputUser file:flags.0?InputFile video:flags.1?InputFile
#     video_start_ts:flags.2?double video_emoji_markup:flags.4?VideoSize
#     = photos.Photo
PHOTOS_UPLOAD_PROFILE_PHOTO         = 0x0388A3B5

# ===================================================================
# Email verification (new account registration)
# ===================================================================
EMAIL_VERIFICATION_CODE          = 0x922E55A9

# ===================================================================
# SRP / 2FA
# ===================================================================
INPUT_CHECK_PASSWORD_SRP = 0xD27FF082
KDF_ALGO_SHA256          = 0x3A912D4A

# passwordKdfAlgoUnknown#d45ab096 -- the new_algo of a password REMOVAL: sent
# with an empty hash, it tells the server the account keeps no password.
KDF_ALGO_UNKNOWN                 = 0xD45AB096

# ===================================================================
# The account's sessions (authorizations)
# ===================================================================
# auth.resetAuthorizations#9fab0d1a = Bool -- ends every session but this one.

# ===================================================================
# Websites the account logged in to with Telegram (web authorizations)
# ===================================================================
# account.getWebAuthorizations#182e6d6f = account.WebAuthorizations

# ===================================================================
# Account self-destruction ("delete my account if away for")
# ===================================================================
# account.getAccountTTL#08fc711d = AccountDaysTTL

# ===================================================================
# Cloud password (2FA) reset
# ===================================================================
# account.resetPassword#9308ce1b = account.ResetPasswordResult -- the
# "forgot password" reset that completes after a waiting period.
# The secure-values algorithm inside account.password (new_secure_algo):
# securePasswordKdfAlgoUnknown#004a8537,
# securePasswordKdfAlgoPBKDF2HMACSHA512iter100000#bbf2dda0 salt:bytes,
# securePasswordKdfAlgoSHA512#86471d92 salt:bytes.
SECURE_KDF_ALGO_UNKNOWN          = 0x004A8537
SECURE_KDF_ALGO_PBKDF2           = 0xBBF2DDA0
SECURE_KDF_ALGO_SHA512           = 0x86471D92

# ===================================================================
# Passkeys
# ===================================================================
# account.getPasskeys#ea1f0c52 = account.Passkeys

# Every constructor of the sessions, websites, self-destruction, password
# reset and passkey sections is the same in each spoken layer --
# compared in tdesktop's api.tl at v6.4.0 ... v7.4.6.

# ===================================================================
# Profile photos
# ===================================================================
# photos.getUserPhotos#91cd32a8 user_id:InputUser offset:int max_id:long
#     limit:int = photos.Photos
PHOTOS_GET_USER_PHOTOS           = 0x91CD32A8
# photos.photos#8dca6aa5 photos:Vector<Photo> users:Vector<User>
PHOTOS_PHOTOS                    = 0x8DCA6AA5
# photos.photosSlice#15051f54 count:int photos:Vector<Photo> users:Vector<User>
PHOTOS_PHOTOS_SLICE              = 0x15051F54
# photos.deletePhotos#87cf7f2f id:Vector<InputPhoto> = Vector<long>
PHOTOS_DELETE_PHOTOS             = 0x87CF7F2F
# photo#fb197a65 flags:# has_stickers:flags.0?true id:long access_hash:long
#     file_reference:bytes date:int sizes:Vector<PhotoSize> ...
PHOTO                            = 0xFB197A65
# photoEmpty#2331b22d id:long
PHOTO_EMPTY                      = 0x2331B22D
# inputPhoto#3bb3b94a id:long access_hash:long file_reference:bytes
INPUT_PHOTO                      = 0x3BB3B94A

# ===================================================================
# auth responses
# ===================================================================
AUTH_AUTHORIZATION              = 0x2EA2C0D4   # auth.authorization (782418132)
AUTH_AUTHORIZATION_V2           = 0x33FB7BB8   # auth.authorization (872119224)
AUTH_SIGN_UP_REQUIRED           = 0x44747E9A   # auth.authorizationSignUpRequired (1148485274)

# ===================================================================
# auth.LoginToken — QR / "Link Desktop Device" login
# ===================================================================
# The official client's QR login: a new client exports a token
# (``exportLoginToken``), an already-authorised session approves it
# (``acceptLoginToken``), and the new client redeems it into its OWN
# authorisation. The new session has its own auth key — a genuine second
# authorisation, which is what keeps two clients off one key and so avoids
# AUTH_KEY_DUPLICATED. Long-stable public TL constructors (layer 229);
# look at them again if a future layer revises them.


# ===================================================================
# auth.sentCode type constructors (response parsing)
# ===================================================================
SENT_CODE_TYPE_SMS              = 0xC000BBA2
SENT_CODE_TYPE_APP              = 0x3DBB5986
SENT_CODE_TYPE_CALL             = 0x5353E5A7
SENT_CODE_TYPE_FLASH_CALL       = 0xAB03C6D9
SENT_CODE_TYPE_MISSED_CALL      = 0x82006484
SENT_CODE_TYPE_FRAGMENT_SMS     = 0xD9565C39
SENT_CODE_TYPE_FIREBASE_SMS     = 0x009FD736
SENT_CODE_TYPE_SMS_WORD         = 0xA416AC81
SENT_CODE_TYPE_SMS_PHRASE       = 0xB37794AF   # flags:# beginning:flags.0?string
SENT_CODE_TYPE_EMAIL_SETUP      = 0xA5491DEA
SENT_CODE_TYPE_EMAIL_CODE       = 0xF450F59B
