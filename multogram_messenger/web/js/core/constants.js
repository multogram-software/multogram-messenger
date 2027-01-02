/**
 * Messenger - Core Constants
 * Application configuration, API endpoints and shared enums.
 */

const CONSTANTS = {
  APP: {
    NAME: 'Messenger',
    VERSION: '1.0.0',
    BUILD: Date.now(),
    DEBUG: true,
  },

  // WebSocket configuration.
  // The web client first opens the server socket and performs an `init`
  // handshake. The server replies with the host:port of a dedicated
  // single-client server which the client connects to for all further
  // traffic.
  WEBSOCKET: {
    // Default only: the page connects to the server it came from
    // (standalone/shell.js).
    SERVER_URL: 'ws://127.0.0.1:8710/',
    MODULE: 'telegram',
    INIT_TIMEOUT: 10000,
    REQUEST_TIMEOUT: 30000,
    DOWNLOAD_TIMEOUT: 60000,
    CONNECTION_TIMEOUT: 5000,
    RECONNECT_INTERVAL: 3000,
    MAX_RECONNECT_ATTEMPTS: 5,
    MAX_RECONNECT_DELAY: 30000,
    // Pauses before repeating a read Telegram refused with a `*_RETRY`
    // internal error (see RETRYABLE_ACTIONS); one repeat per entry.
    SERVER_RETRY_DELAYS: [800, 2000],
  },

  // Action types accepted by the dedicated Telegram server.
  // Two surfaces share the same socket:
  //   - Web API (`web_*`) — frontend management layer: init handshake,
  //     SQLite-backed session catalogue, MTProto lifecycle, updates
  //     subscriptions, cache, statistics.
  //   - Telegram API (bare verbs) — used after a session is
  //     started; sends messages, fetches dialogs, downloads media, etc.
  //    
  API_METHODS: {
    // Web — handshake
    INIT: 'web_init',
    STOP_ACTION: 'stop_action',

    // Web — session catalogue (SQLite metadata, no MTProto)
    LIST_SESSIONS: 'web_list_sessions',
    GET_SESSION: 'web_get_session',
    CREATE_SESSION: 'web_create_session',
    UPDATE_SESSION: 'web_update_session',
    DELETE_SESSION: 'web_delete_session',
    VALIDATE_SESSION: 'web_validate_session',

    // Web — running MTProto sessions
    START_SESSION: 'web_start_session',
    STOP_SESSION: 'web_stop_session',
    GET_ACTIVE_SESSIONS: 'web_get_active_sessions',
    // The proxy a running session goes through — the route of the web pages
    // opened on the account's behalf (AccountNetwork).

    // Web — live updates subscription (push channel)
    SUBSCRIBE_UPDATES: 'web_subscribe_updates',
    UNSUBSCRIBE_UPDATES: 'web_unsubscribe_updates',
    GET_UPDATES_STATUS: 'web_get_updates_status',

    // Web — statistics
    GET_STATISTICS: 'web_get_statistics',

    // Web — profile refresh (also persists to catalogue)
    GET_ACCOUNT_INFO: 'web_get_account_info',

    // Account & profile
    EDIT_PROFILE: 'edit_profile',
    CHECK_USER_USERNAME: 'check_user_username',
    CHANGE_PRIVACY: 'change_privacy',
    GET_PRIVACY_SETTINGS: 'get_privacy_settings',

    // Messaging
    SEND_MESSAGE: 'send_message',
    SEND_COMMENT: 'send_comment',
    REPLY_MESSAGE: 'reply_message',
    EDIT_MESSAGE: 'edit_message',
    DELETE_MESSAGE: 'delete_message',
    PIN_MESSAGE: 'pin_message',
    UNPIN_MESSAGE: 'unpin_message',
    SEARCH_MESSAGES: 'search_messages',
    FORWARD_MESSAGE: 'forward_message',
    SEND_REACTION: 'send_reaction',
    VIEW_MESSAGES: 'view_messages',
    READ_HISTORY: 'read_history',
    SET_TYPING: 'set_typing',
    PARSE_MESSAGES: 'parse_messages',

    // Comments (discussion threads under channel posts)
    GET_DISCUSSION: 'get_discussion',
    GET_REPLIES: 'get_replies',
    READ_DISCUSSION: 'read_discussion',
    GET_MESSAGES_VIEWS: 'get_messages_views',

    // Entities (chats, channels, groups)
    GET_ENTITY_INFO: 'get_entity_info',
    CREATE_CHANNEL: 'create_channel',
    CREATE_GROUP: 'create_group',
    RENAME_ENTITY: 'rename_entity',
    REMOVE_ENTITY: 'remove_entity',
    DELETE_CHAT: 'delete_chat',
    JOIN_TARGET: 'join_target',
    LEAVE_TARGET: 'leave_target',
    PARSE_USERS: 'parse_users',
    GET_DIALOGS: 'get_dialogs',
    GET_DIALOG_FILTERS: 'get_dialog_filters',
    GET_PEER_DIALOGS: 'get_peer_dialogs',
    GET_TOP_PEERS: 'get_top_peers',
    SEARCH_ENTITIES: 'search_entities',

    // Contacts
    ADD_CONTACT: 'add_contact',
    BLOCK_USER: 'block_user',
    UNBLOCK_USER: 'unblock_user',

    // Bots
    START_BOT: 'start_bot',
    GET_BOT_BUTTONS: 'get_bot_buttons',
    CLICK_BUTTON: 'click_button',
    GET_INLINE_RESULTS: 'get_inline_results',
    SEND_INLINE_RESULT: 'send_inline_result',
    SHARE_PHONE: 'share_phone',
    SEND_LOCATION: 'send_location',
    SEND_REQUESTED_PEERS: 'send_requested_peers',

    // Media download / cache
    DOWNLOAD_MEDIA: 'download_media',
    CANCEL_DOWNLOAD: 'cancel_download',
    SAVE_TO_DISK: 'save_to_disk',

    // Web — media cache
    GET_CACHE_INFO: 'web_get_cache_info',
    CLEAR_CACHE: 'web_clear_cache',

    // Web — speech to text on this computer: language packs, recognition
    SPEECH_STATUS: 'web_speech_status',
    SPEECH_DOWNLOAD: 'web_speech_download',
    SPEECH_PAUSE: 'web_speech_pause',
    SPEECH_REMOVE: 'web_speech_remove',
    SPEECH_RECOGNIZE: 'web_speech_recognize',
    SPEECH_STOP: 'web_speech_stop',
  },

  // Reads the socket layer repeats when Telegram refused them with a
  // `*_RETRY` internal error (`messages.getHistory: 500 MSGID_DECREASE_RETRY`).
  // Telegram refuses those before running the request and asks for it again,
  // and a read sent twice changes nothing. The server's transport repeats
  // such refusals itself; these cover one that still reaches the client.
  // Writes are never repeated here — a second send could apply them twice.
  RETRYABLE_ACTIONS: [
    'parse_messages',
    'search_messages',
    'get_dialogs',
    'get_dialog_filters',
    'get_peer_dialogs',
    'get_top_peers',
    'search_entities',
    'get_entity_info',
    'parse_users',
    'get_discussion',
    'get_replies',
    'get_messages_views',
    'get_privacy_settings',
    'check_user_username',
    'get_bot_buttons',
    'get_inline_results',
  ],

  EVENT_TYPES: {
    NEW_MESSAGE: 'new_message',
    EDIT_MESSAGE: 'edit_message',
    DELETE_MESSAGES: 'delete_messages',
    READ_MESSAGES: 'read_messages',
    ACCOUNT_UPDATE: 'account_update',
    DIALOG_UPDATE: 'dialog_update',
    TYPING: 'typing',
    USER_STATUS: 'user_status',
    CONNECTION_STATE: 'connection_state',
  },

  // Error codes raised by the Telegram server, plus the two
  // client-side transport codes (`REQUEST_TIMEOUT`, `CONNECTION_LOST`)
  // the socket layer attaches to its own rejections so consumers can
  // classify a failure by code instead of matching on message text.
  ERROR_CODES: {
    REQUEST_TIMEOUT: 'REQUEST_TIMEOUT',
    CONNECTION_LOST: 'CONNECTION_LOST',
    MISSING_TYPE: 'MISSING_TYPE',
    UNKNOWN_TYPE: 'UNKNOWN_TYPE',
    MISSING_PARAM: 'MISSING_PARAM',
    INVALID_PARAM: 'INVALID_PARAM',
    INVALID_PROFILE: 'INVALID_PROFILE',
    INVALID_PROXY: 'INVALID_PROXY',
    INVALID_API_DATA: 'INVALID_API_DATA',
    VALIDATION_FAILED: 'VALIDATION_FAILED',
    FILE_NOT_FOUND: 'FILE_NOT_FOUND',
    NO_FREE_PORT: 'NO_FREE_PORT',
    SERVER_START_FAILED: 'SERVER_START_FAILED',
    INVALID_JSON: 'INVALID_JSON',
    INVALID_MESSAGE: 'INVALID_MESSAGE',
    SESSION_START_FAILED: 'SESSION_START_FAILED',
    SESSION_IN_USE: 'SESSION_IN_USE',
    PROXY_ERROR: 'PROXY_ERROR',
    DESTROY_SESSION_ERROR: 'DESTROY_SESSION_ERROR',
    SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
    NO_SESSION: 'NO_SESSION',
    NO_CLIENT_ID: 'NO_CLIENT_ID',
    SUBSCRIBE_FAILED: 'SUBSCRIBE_FAILED',
    PROFILE_FETCH_FAILED: 'PROFILE_FETCH_FAILED',
    CACHE_INFO_ERROR: 'CACHE_INFO_ERROR',
    CLEAR_CACHE_ERROR: 'CLEAR_CACHE_ERROR',
    NO_THREAD_CONTEXT: 'NO_THREAD_CONTEXT',
    UNKNOWN_ACTION: 'UNKNOWN_ACTION',
    ACTION_FAILED: 'ACTION_FAILED',
    ACTION_CANCELLED: 'ACTION_CANCELLED',
    EXECUTE_ERROR: 'EXECUTE_ERROR',
    HANDLER_ERROR: 'HANDLER_ERROR',
    AUTH_KEY_INVALID: 'AUTH_KEY_INVALID',
    AUTH_KEY_UNREGISTERED: 'AUTH_KEY_UNREGISTERED',
    AUTH_KEY_DUPLICATED: 'AUTH_KEY_DUPLICATED',
    SESSION_REVOKED: 'SESSION_REVOKED',
    SESSION_EXPIRED: 'SESSION_EXPIRED',
    USER_DEACTIVATED: 'USER_DEACTIVATED',
    START_SESSION_ERROR: 'START_SESSION_ERROR',
    SLOWMODE_WAIT: 'SLOWMODE_WAIT',
    PHONE_NUMBER_BANNED: 'PHONE_NUMBER_BANNED',
    FLOOD_WAIT: 'FLOOD_WAIT',
    CHAT_WRITE_FORBIDDEN: 'CHAT_WRITE_FORBIDDEN',
    CHANNEL_PRIVATE: 'CHANNEL_PRIVATE',
    USER_PRIVACY_RESTRICTED: 'USER_PRIVACY_RESTRICTED',
    MESSAGE_TOO_LONG: 'MESSAGE_TOO_LONG',
    MESSAGE_NOT_MODIFIED: 'MESSAGE_NOT_MODIFIED',
    MESSAGE_EDIT_TIME_EXPIRED: 'MESSAGE_EDIT_TIME_EXPIRED',
    USERNAME_NOT_OCCUPIED: 'USERNAME_NOT_OCCUPIED',
    INVITE_HASH_EXPIRED: 'INVITE_HASH_EXPIRED',
    CHAT_ADMIN_REQUIRED: 'CHAT_ADMIN_REQUIRED',
  },

  // Codes Telegram answers when the authorization behind a session is gone —
  // terminated, expired, deleted with the account — or was never completed.
  // No other request on that session can succeed: the account is signed out.
  // The server keeps the same list (actions/error_registry.py AUTHORIZATION_ERRORS).
  AUTHORIZATION_ERRORS: [
    'AUTH_KEY_UNREGISTERED',
    'AUTH_KEY_INVALID',
    'AUTH_KEY_PERM_EMPTY',
    'AUTH_KEY_DUPLICATED',
    'SESSION_EXPIRED',
    'SESSION_REVOKED',
    'SESSION_PASSWORD_NEEDED',
    'USER_DEACTIVATED',
    'USER_DEACTIVATED_BAN',
  ],

  UI: {
    LEFT_PANEL_WIDTH: 80,
    CENTER_PANEL_WIDTH: 320,
    VIRTUAL_SCROLL_BUFFER: 5,
    MESSAGE_LOAD_LIMIT: 50,
    DIALOG_LOAD_LIMIT: 30,
    SEARCH_DEBOUNCE: 300,
    TYPING_TIMEOUT: 3000,
    DOUBLE_CLICK_THRESHOLD: 300,
    ANIMATION_DURATION: 300,
    SPLASH_MIN_DURATION: 2000,
    // When the server copy of a sent message is read back (ms after the
    // send is confirmed; each later try runs only while the bubble still
    // waits for it — see `ChatManager.reconcileSent`).
    SENT_RECONCILE_DELAYS: [0, 1500, 5000],
  },

  // Comment threads under channel posts.
  COMMENTS: {
    // Comments fetched per page of the thread.
    PAGE_LIMIT: 50,
    // How often an open thread is polled for new comments when the account
    // is not a member of the discussion group (members get live updates).
    THREAD_POLL_INTERVAL: 15000,
    // Safety-net sync of an open thread for members, in case the live
    // stream dropped an update (reconnects, listener restarts).
    THREAD_SYNC_INTERVAL: 60000,
    // Avatars of recent commenters shown on a comment button.
    RECENT_REPLIERS_LIMIT: 3,
    // Delay before the newest visible comment is reported as read.
    READ_MARK_DELAY: 600,
    // Sending waits for the discussion copy of a fresh post (up to ~8 s
    // server-side), so it gets a longer budget than an ordinary request.
    SEND_TIMEOUT: 45000,
  },

  // Bots — keyboards and commands (see BotActions / BotComposer).
  BOTS: {
    // A callback press waits for the bot itself (Telegram gives it ~15 s),
    // so it gets a longer budget than an ordinary request.
    CALLBACK_TIMEOUT: 40000,
    // Commands suggested at most while `/…` is typed.
    COMMAND_SUGGESTIONS_LIMIT: 50,
  },

  // Voice messages recorded here (see VoiceRecorder / VoiceComposer).
  VOICE: {
    // The capture code runs on the audio thread and is loaded by its URL.
    WORKLET_URL: 'js/voice/capture-processor.js',
    // Opus counts in 48 kHz; a packet is 20 ms, the sound comes by two.
    SAMPLE_RATE: 48000,
    FRAME: 960,
    BATCH: 1920,
    // What the official clients record voice messages with.
    BITRATE: 32000,
    // A shorter recording is a slip of the finger.
    MIN_SECONDS: 0.7,
    MAX_SECONDS: 3600,
    // How long a recording thrown away can be taken back.
    UNDO_DURATION: 6000,
  },

  // Video messages recorded here (see VideoRecorder / VideoBooth) and shown in
  // a chat (see VideoDisplay).
  VIDEO_MESSAGE: {
    // The picture, a square. Two cameras go into one taller frame: the small
    // picture at its top, the big one at its bottom, a gap between them.
    SIDE: 480,
    SMALL_SIDE: 224,
    GAP: 16,
    FRAME_RATE: 30,
    // Seconds between the pictures a player can start from.
    KEY_INTERVAL: 1,
    BITRATE: 1200000,
    BITRATE_TWO: 1800000,
    // The lowest rate every system's AAC encoder has.
    SOUND_BITRATE: 96000,
    // Units of a second in the file and in the events about it.
    TICKS: 90000,
    MAX_SECONDS: 60,
    // More events than this Telegram does not take.
    MAX_EVENTS: 1024,
    // Since this layer a message can have a shape and two cameras.
    EFFECTS_LAYER: 239,
  },

  // Speech to text (see Speech).
  SPEECH: {
    // The rate the recogniser takes.
    SAMPLE_RATE: 16000,
    // Longer sound is cut at a pause near the first length, never past the
    // second (the server's own limit is a minute).
    PIECE_SECONDS: 25,
    PIECE_MAX_SECONDS: 29,
    // The longest sound turned into text; decoding holds it whole in memory.
    MAX_SECONDS: 1800,
    // One piece, waiting for its turn and for the model to load included.
    PIECE_TIMEOUT: 180000,
    // How often a running download is asked about.
    POLL_INTERVAL: 700,
  },

  // Counters of channel posts (views, forwards, comments) — see PostCounters.
  POSTS: {
    // How often the counters of the posts on screen are re-read while a
    // channel is open (Telegram pushes no updates for them).
    COUNTERS_REFRESH_INTERVAL: 30000,
    // How long at least half of a post must stay on screen, in the active
    // window, before it counts as seen and its view is counted.
    VIEW_DWELL: 600,
    // How often the posts on screen are checked while a channel is open.
    VIEW_SAMPLE_INTERVAL: 500,
    // Pause that gathers the views seen meanwhile into one request.
    VIEW_FLUSH_DELAY: 1000,
    // Pauses before a failed view count is tried again; after the last
    // one the posts are given up for this session (a FLOOD_WAIT is waited
    // out instead and never counts as an attempt).
    VIEW_RETRY_DELAYS: [2000, 8000, 30000],
  },

  // Profile photos — see AvatarLoader. Only the photos on screen are
  // fetched, one small variant (160 px, a few KB) each, at a measured pace,
  // and the server keeps them on disk: a photo seen once costs nothing again.
  AVATARS: {
    // Photos fetched at the same time.
    CONCURRENCY: 2,
    // Pause between two photo requests, so scrolling a long list never
    // turns into a burst of downloads.
    REQUEST_SPACING: 150,
    // How long a photo that failed to load is left alone.
    RETRY_AFTER: 5 * 60 * 1000,
    // Margin around the viewport inside which photos start loading.
    VIEWPORT_MARGIN: '160px',
    // Loaded photos kept in memory before the oldest are released.
    MEMORY_LIMIT: 500,
  },

  // Telling Telegram how far a chat has been read — see ReadSync.
  READ: {
    // Pause that folds the messages read meanwhile into one `read_history`.
    FLUSH_DELAY: 700,
    // Pauses before a failed `read_history` is sent again (a FLOOD_WAIT is
    // waited out instead).
    RETRY_DELAYS: [2000, 5000, 15000, 30000],
  },

  MEDIA: {
    PREVIEW_SIZE: { width: 480, height: 270 },
    AVATAR_SIZE: { small: 32, medium: 48, large: 64 },
    EMOJI_SIZE: { small: 16, medium: 20, large: 32, xlarge: 48 },
    MAX_FILE_SIZE: 50 * 1024 * 1024,
    SUPPORTED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    SUPPORTED_VIDEO_TYPES: ['video/mp4', 'video/webm', 'video/ogg'],
    SUPPORTED_AUDIO_TYPES: ['audio/mp3', 'audio/wav', 'audio/ogg', 'audio/m4a'],

    // Thumb size buckets surfaced to the user in settings.
    THUMB_PREVIEW: 'preview',
    THUMB_LIST: 'small',
    THUMB_FULL: 'full',

    // In-memory client-side cap for active media entries. The
    // backend's disk LRU governs actual byte storage; this only
    // bounds how many resolved cache-key/URL mappings the client
    // keeps around for instant re-attach.
    BLOB_CACHE_LIMIT: 96,
  },

  CACHE: {
    DIALOGS_TTL: 5 * 60 * 1000,
    MESSAGES_TTL: 10 * 60 * 1000,
    AVATARS_TTL: 30 * 60 * 1000,
    CHAT_INFO_TTL: 15 * 60 * 1000,
    MAX_CACHE_SIZE: 100 * 1024 * 1024,
    CLEANUP_INTERVAL: 60 * 1000,
  },

  PERFORMANCE: {
    VIRTUAL_SCROLL_ENABLED: true,
    LAZY_LOAD_IMAGES: true,
    DEBOUNCE_SCROLL: 16,
    THROTTLE_RESIZE: 100,
    MAX_DOM_NODES: 1000,
    RECYCLE_THRESHOLD: 500,
  },

  THEMES: {
    DARK: 'dark',
    LIGHT: 'light',
    AUTO: 'auto',
  },

  LANGUAGES: {
    EN: 'en',
    RU: 'ru',
  },

  // Keys of the persisted application state (see `StateStore`). They name
  // entries of the state snapshot, not localStorage entries.
  STATE_KEYS: {
    THEME: 'theme',
    LANGUAGE: 'language',
    SETTINGS: 'settings',
    PLAYBACK: 'playback',
    ATTACHMENTS: 'attachments',
    EMOJI_PICKER: 'emojiPicker',
    CACHE_CLEARED_AT: 'cacheClearedAt',
    LAST_SESSION: 'lastSession',
    STORIES: 'stories',
    // Size and place of the bot web-app window (WebAppView).
    WEB_APP: 'webApp',
    // Message composer preferences: the markup mode (MarkupMode).
    COMPOSER: 'composer',
    // Session files of the accounts taken off the sidebar (AccountsComponent).
    HIDDEN_ACCOUNTS: 'hiddenAccounts',
    // Languages chosen for the speech of single chats (SpeechLanguage).
    SPEECH: 'speech',
    // The last shape and cameras of a video message (VideoBooth).
    VIDEO_MESSAGE: 'videoMessage',
  },

  // State persistence (see `StateStore`).
  STORAGE: {
    // Snapshot format version; a snapshot of another version is discarded.
    VERSION: 1,
    // The single localStorage entry used when running standalone.
    LOCAL_KEY: 'messenger.state',
    // Changes are coalesced and written this long after the last one.
    SAVE_DELAY: 250,
    // Entries earlier builds wrote straight into the origin storage — which
    // an embedding host shares. They are removed on start and never read.
    // `emoji-mart.*` is deliberately absent: other pages on the same origin
    // run the same picker library and own those entries too.
    LEGACY_KEYS: [
      'fm_theme',
      'fm_language',
      'fm_accounts',
      'fm_settings',
      'fm_window_state',
      'fm_drafts',
      'fm_emoji_recent',
      'fm_last_session',
      'fm_attach_prefs',
      'app_settings',
      'app_language',
      'app_cache_last_cleared',
      'playback.volume',
    ],
  },

  // Startup behaviour. The client can be launched in two modes:
  //   - 'messenger' — open straight into the chat UI for a known session.
  //   - 'launcher'  — display the lightweight account picker (basic mode).
  // The picker is also used as a fallback whenever a specific session
  // cannot be activated or the catalogue is empty.
  //
  // URL_PARAMS.ID accepts a catalogue uuid (web_list_sessions.id) — the
  // runtime `session_id` returned by web_start_session is ephemeral and
  // not suitable as a stable URL anchor.
  STARTUP: {
    DEFAULT_MODE: 'launcher',
    URL_PARAMS: { ID: 'id', MODE: 'mode' },
    // Host-driven embedding: the account to open is chosen by the host (per
    // accountsDB row), so do not auto-reopen the last-used account on launch —
    // it would load a stale account before the host's command arrives.
    REMEMBER_LAST: false,
  },

  DIALOG_TYPES: {
    USER: 'user',
    GROUP: 'group',
    CHANNEL: 'channel',
    BOT: 'bot',
    SUPERGROUP: 'supergroup',
  },

  MESSAGE_TYPES: {
    TEXT: 'text',
    PHOTO: 'photo',
    VIDEO: 'video',
    AUDIO: 'audio',
    VOICE: 'voice',
    DOCUMENT: 'document',
    STICKER: 'sticker',
    ANIMATION: 'animation',
    LOCATION: 'location',
    CONTACT: 'contact',
    POLL: 'poll',
    GAME: 'game',
    INVOICE: 'invoice',
    VENUE: 'venue',
    VIDEO_NOTE: 'video_note',
  },

  STATUS_TYPES: {
    ONLINE: 'online',
    OFFLINE: 'offline',
    RECENTLY: 'recently',
    LAST_WEEK: 'last_week',
    LAST_MONTH: 'last_month',
    LONG_TIME_AGO: 'long_time_ago',
  },

  AVATAR_COLORS: [
    '#FF6B6B',
    '#4ECDC4',
    '#45B7D1',
    '#96CEB4',
    '#FFEAA7',
    '#DDA0DD',
    '#98D8C8',
  ],

  EMOJI_CATEGORIES: {
    SMILEYS: 'smileys',
    PEOPLE: 'people',
    NATURE: 'nature',
    FOOD: 'food',
    TRAVEL: 'travel',
    ACTIVITIES: 'activities',
    OBJECTS: 'objects',
    SYMBOLS: 'symbols',
    FLAGS: 'flags',
  },

  SHORTCUTS: {
    SEND_MESSAGE: 'Enter',
    NEW_LINE: 'Shift+Enter',
    SEARCH: 'Ctrl+F',
    EMOJI_PICKER: 'Ctrl+E',
    NEXT_DIALOG: 'Ctrl+Tab',
    PREV_DIALOG: 'Ctrl+Shift+Tab',
    ESCAPE: 'Escape',
    DELETE: 'Delete',
    EDIT: 'ArrowUp',
    REPLY: 'Ctrl+R',
  },

  REGEX: {
    PHONE: /^\+[1-9]\d{1,14}$/,
    USERNAME: /^[a-zA-Z0-9_]{5,32}$/,
    EMAIL: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    URL: /(https?:\/\/[^\s"()]+)/g,
    MENTION: /@([a-zA-Z0-9_]+)/g,
    HASHTAG: /#([a-zA-Z0-9_]+)/g,
    EMOJI_SHORTCODE: /:([a-zA-Z0-9_+-]+):/g,
    MARKDOWN_BOLD: /\*\*(.*?)\*\*/g,
    MARKDOWN_ITALIC: /\*(.*?)\*/g,
    MARKDOWN_CODE: /`(.*?)`/g,
    MARKDOWN_CODE_BLOCK: /```([\s\S]*?)```/g,
    MARKDOWN_LINK: /\[([^\]]+)\]\(([^)]+)\)/g,
  },

  TIME_FORMATS: {
    TIME_SHORT: 'HH:mm',
    TIME_LONG: 'HH:mm:ss',
    DATE_SHORT: 'DD/MM/YYYY',
    DATE_LONG: 'DD MMMM YYYY',
    DATETIME: 'DD/MM/YYYY HH:mm',
    RELATIVE_THRESHOLD: 24 * 60 * 60 * 1000,
  },

  LOADING_STATES: {
    IDLE: 'idle',
    LOADING: 'loading',
    SUCCESS: 'success',
    ERROR: 'error',
  },

  CONNECTION_STATES: {
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    INITIALIZING: 'initializing',
    CONNECTED: 'connected',
    RECONNECTING: 'reconnecting',
    ERROR: 'error',
  },
};

Object.freeze(CONSTANTS);

if (typeof module !== 'undefined' && module.exports) {
  module.exports = CONSTANTS;
}
