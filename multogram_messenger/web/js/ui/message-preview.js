/**
 * Messenger - Message Preview
 *
 * Resolves the one-line summary a message shows outside the chat:
 * the dialog-list row, the reply banner, the reply bubble, search
 * results, the forward sheet. Every surface used to derive it on its
 * own, and each covered a different subset of the wire shapes — a
 * message with no plain text (media without a caption, a service
 * event, a poll, a location) simply fell through to "No text".
 *
 * The wire carries the same message in several shapes depending on
 * the path it arrived through, so the resolver reads all of them:
 *
 *   - `text` / `message` / `caption`             — plain body
 *   - `media_type`                               — dialog-row preview block
 *   - `media[]` (`{ type, attributes }`)         — `parse_messages` / updates
 *   - `content[]` (`{ media_type, ... }`)        — client-normalised media
 *   - `action` / `action_type` / `type:'service'`— service events
 *   - `poll` / `contact` / `geo` / `web_page`    — non-file attachments
 *
 * Output is a descriptor rather than a string so callers decide how
 * to compose it: the dialog row runs icon + label through the emoji
 * pipeline in one pass, the reply banner shows the label alone.
 *
 * Usage:
 *   const { icon, label, text } = MessagePreview.describe(message);
 *   MessagePreview.toText(message)   → 'Photo' / '📷 Photo' with icon
 *   MessagePreview.extract(message)  → the fields the preview is drawn from
 */
const MessagePreview = (function () {
  // Glyph shown ahead of the label for non-text content. Keyed by the
  // canonical media kind the resolver settles on.
  const MEDIA_ICONS = {
    photo: '📷',
    video: '🎥',
    gif: '🎞',
    document: '📄',
    audio: '🎵',
    voice: '🎤',
    video_note: '⭕',
    sticker: '🎭',
    webpage: '🔗',
    geo: '📍',
    contact: '👤',
    poll: '📊',
    game: '🎮',
    invoice: '🧾',
    dice: '🎲',
    story: '📖',
    file: '📎',
  };

  // Canonical media kind → translation key under `media.*`. Kinds
  // absent from the map fall back to `media.<kind>` and, failing
  // that, to a title-cased form of the kind itself.
  const MEDIA_LABEL_KEYS = {
    gif: 'media.animation',
    video_note: 'media.video_note',
    geo: 'media.location',
    location: 'media.location',
    webpage: 'media.webpage',
    file: 'media.document',
    unknown: 'media.unsupported',
  };

  // Wire aliases collapsed onto the canonical kind. Telegram ships
  // the same content under several names depending on the layer and
  // on which parser produced the payload.
  const MEDIA_ALIASES = {
    animation: 'gif',
    round_video: 'video_note',
    'video-round': 'video_note',
    video_message: 'video_note',
    location: 'geo',
    venue: 'geo',
    web_page: 'webpage',
    audio_file: 'audio',
    music: 'audio',
  };

  // Service (`messageService`) actions → translation key under
  // `service.*`. Keys are the snake_case action names the backend
  // emits; `normalizeActionType` folds the constructor-name and
  // camelCase spellings onto the same vocabulary.
  const SERVICE_LABEL_KEYS = {
    chat_create: 'service.chat_created',
    channel_create: 'service.channel_created',
    chat_edit_title: 'service.title_changed',
    chat_edit_photo: 'service.photo_changed',
    chat_delete_photo: 'service.photo_removed',
    chat_add_user: 'service.user_joined',
    chat_join_user: 'service.user_joined',
    chat_joined_by_link: 'service.user_joined_by_link',
    chat_joined_by_request: 'service.user_joined_by_request',
    chat_delete_user: 'service.user_left',
    chat_migrate_to: 'service.chat_migrated',
    channel_migrate_from: 'service.chat_migrated',
    pin_message: 'service.message_pinned',
    pinned_message: 'service.message_pinned',
    history_clear: 'service.history_cleared',
    game_score: 'service.game_score',
    phone_call: 'service.phone_call',
    group_call: 'service.group_call',
    invite_to_group_call: 'service.group_call_invite',
    screenshot_taken: 'service.screenshot_taken',
    contact_sign_up: 'service.contact_joined',
    payment_sent: 'service.payment_sent',
    bot_allowed: 'service.bot_allowed',
    custom_action: 'service.action',
    set_chat_theme: 'service.theme_changed',
    set_chat_wall_paper: 'service.wallpaper_changed',
    set_messages_ttl: 'service.ttl_changed',
    topic_create: 'service.topic_created',
    topic_edit: 'service.topic_edited',
    suggest_profile_photo: 'service.photo_suggested',
    gift_premium: 'service.gift_premium',
    web_view_data_sent: 'service.web_view_data_sent',
    requested_peer: 'service.peer_shared',
    boost_apply: 'service.boost_applied',
  };

  /**
   * Fold an action identifier onto the snake_case vocabulary above.
   * Accepts `chat_add_user`, `chatAddUser`, `MessageActionChatAddUser`
   * and `messageActionChatAddUser` alike, so a backend spelling change
   * does not silently drop every service label.
   */
  function normalizeActionType(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .replace(/^message_?action_?/i, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[\s-]+/g, '_')
      .toLowerCase();
  }

  /**
   * Fold a media type onto the canonical kind, promoting documents
   * that carry a sticker / animation attribute to their dedicated
   * buckets — the same rule `ChatManager.normalizeMedia` applies for
   * the message renderer.
   */
  function normalizeMediaType(type, attributes) {
    if (!type || typeof type !== 'string') return '';
    let kind = MEDIA_ALIASES[type] || type;
    const attrs = Array.isArray(attributes) ? attributes : [];
    if (!attrs.length) return kind;

    if (kind === 'document' && attrs.some((a) => a && a.type === 'sticker')) return 'sticker';
    if (kind === 'video' && attrs.some((a) => a && a.type === 'animated')) return 'gif';
    if (kind === 'document' && attrs.some((a) => a && a.type === 'animated')) return 'gif';

    const audio = attrs.find((a) => a && a.type === 'audio');
    if (audio && audio.voice === true) return 'voice';

    const video = attrs.find((a) => a && a.type === 'video');
    if (kind === 'video' && video && video.round_message === true) return 'video_note';

    return kind;
  }

  /**
   * First media kind carried by a message, whichever shape it uses.
   * Returns an empty string when the message has no attachment.
   */
  function resolveMediaType(message) {
    if (Array.isArray(message.content) && message.content.length) {
      const first = message.content.find((item) => item && (item.media_type || item.type));
      if (first) {
        const attributes = (first.media_details && first.media_details.attributes) || first.attributes;
        const kind = normalizeMediaType(first.media_type || first.type, attributes);
        if (kind) return kind;
      }
    }

    if (Array.isArray(message.media) && message.media.length) {
      const first = message.media.find((item) => item && item.type);
      if (first) {
        const kind = normalizeMediaType(first.type, first.attributes);
        if (kind) return kind;
      }
    } else if (message.media && typeof message.media === 'object' && message.media.type) {
      const kind = normalizeMediaType(message.media.type, message.media.attributes);
      if (kind) return kind;
    }

    if (message.media_type) {
      const attributes = (message.media_details && message.media_details.attributes) || null;
      const kind = normalizeMediaType(message.media_type, attributes);
      if (kind) return kind;
    }

    // Non-file attachments arrive as their own top-level blocks rather
    // than inside `media[]`.
    if (message.poll) return 'poll';
    if (message.contact || message.phone_number) return 'contact';
    if (message.geo || message.venue || message.location) return 'geo';
    if (message.game) return 'game';
    if (message.invoice) return 'invoice';
    if (message.dice) return 'dice';
    if (message.story || message.story_id) return 'story';
    if (message.web_page || message.webpage) return 'webpage';

    return '';
  }

  /**
   * Human label for a media kind. Unknown kinds degrade to a
   * title-cased form of the kind itself rather than to a raw key, so
   * a media type the backend adds tomorrow still reads as a word.
   */
  function mediaLabel(kind) {
    const key = MEDIA_LABEL_KEYS[kind] || `media.${kind}`;
    const translated = I18n.t(key);
    if (translated && translated !== key) return translated;
    return kind.charAt(0).toUpperCase() + kind.slice(1).replace(/_/g, ' ');
  }

  /**
   * True when the message is a service (`messageService`) event —
   * a join, a pin, a title change. Those carry no body of their own;
   * their text is generated from the action.
   */
  function isServiceMessage(message) {
    return message.type === 'service'
      || message.service === true
      || !!message.action
      || !!message.action_type;
  }

  /**
   * Action identifier of a service message, across the shapes the
   * backend may use: a bare `action_type` string, an `action` string,
   * or an `action` object carrying `type` / `_` (the raw constructor).
   * `action_type` wins: next to it, `action` is the decoded payload of
   * the event (`{ title }`, `{ users }`) and names no type at all.
   */
  function resolveActionType(message) {
    const action = message.action;
    let named = '';
    if (typeof action === 'object' && action) {
      named = action.type || action.action || action._ || '';
    } else if (typeof action === 'string') {
      named = action;
    }
    return normalizeActionType(message.action_type || named);
  }

  /**
   * Name shown inside service labels that mention a participant
   * (`{name} joined the group`). Falls back to the generic member
   * wording when the payload carries no profile.
   */
  function resolveActorName(message) {
    const from = message.from || message.sender || null;
    if (from && (from.name || from.username || from.first_name)) {
      return from.name || from.first_name || `@${from.username}`;
    }
    if (message.out) return I18n.t('messages.you');
    return I18n.t('service.someone');
  }

  /**
   * Label for a service event. Unmapped actions fall back to the
   * generic "service message" wording — never to "No text", which
   * reads as a broken row rather than as an event.
   */
  function describeService(message) {
    const actionType = resolveActionType(message);
    const key = SERVICE_LABEL_KEYS[actionType];
    const params = {
      name: resolveActorName(message),
      title: (typeof message.action === 'object' && message.action && message.action.title) || '',
    };
    const label = key ? I18n.t(key, params) : I18n.t('service.event');
    return { kind: 'service', icon: '', label, text: label };
  }

  /**
   * Plain body of a message across the shapes the wire uses. Markdown
   * is stripped so the preview never leaks `**bold**` markers.
   */
  function resolveBody(message) {
    const raw = message.text != null
      ? message.text
      : message.message != null
      ? message.message
      : message.caption != null
      ? message.caption
      : '';
    const text = String(raw).trim();
    if (!text) return '';
    if (typeof MessageProcessor !== 'undefined' && MessageProcessor.generatePreview) {
      return MessageProcessor.generatePreview(text);
    }
    return text;
  }

  /**
   * Resolve the preview descriptor for a message.
   *
   * @param {Object} message - Any message-like payload (full message,
   *   dialog `last_message` block, reply preview).
   * @returns {{kind: string, icon: string, label: string, text: string}}
   *   `label` is the body or media name; `text` is the composed
   *   `icon + label` line. Both are empty when there is no message.
   */
  function describe(message) {
    const empty = { kind: 'empty', icon: '', label: '', text: '' };
    if (!message || typeof message !== 'object') return empty;

    if (isServiceMessage(message)) return describeService(message);

    const body = resolveBody(message);
    const kind = resolveMediaType(message);

    if (kind) {
      const icon = MEDIA_ICONS[kind] || MEDIA_ICONS.file;
      // A sticker's own emoji is a better preview than the word
      // "Sticker" — that is what the official clients show.
      const stickerAlt = kind === 'sticker' ? resolveStickerAlt(message) : '';
      const label = body || stickerAlt || mediaLabel(kind);
      return { kind, icon, label, text: `${icon} ${label}` };
    }

    if (body) return { kind: 'text', icon: '', label: body, text: body };

    // Nothing recognisable in the payload. Surfacing the shape here is
    // the only way to tell an unsupported message type from a preview
    // block the backend shipped empty.
    if (typeof CONSTANTS !== 'undefined' && CONSTANTS.APP && CONSTANTS.APP.DEBUG) {
      console.debug('[preview] no renderable content', Object.keys(message));
    }
    const label = I18n.t('messages.empty_message');
    return { kind: 'empty', icon: '', label, text: label };
  }

  /**
   * Emoji a sticker stands for (`documentAttributeSticker.alt`).
   */
  function resolveStickerAlt(message) {
    if (message.media_details && message.media_details.alt) return message.media_details.alt;
    if (Array.isArray(message.content) && message.content.length) {
      const details = message.content[0].media_details;
      if (details && details.alt) return details.alt;
    }
    if (Array.isArray(message.media) && message.media.length) {
      const attrs = message.media[0].attributes;
      if (Array.isArray(attrs)) {
        const sticker = attrs.find((a) => a && a.type === 'sticker');
        if (sticker && sticker.alt) return sticker.alt;
      }
    }
    return '';
  }

  /**
   * Composed one-line preview (icon + label), truncated to `maxLength`
   * when given. The truncation runs on the composed line so a long
   * caption behind a media icon is cut, not the icon.
   */
  function toText(message, maxLength) {
    const { text } = describe(message);
    if (!maxLength || text.length <= maxLength) return text;
    return `${text.substring(0, Math.max(0, maxLength - 3))}...`;
  }

  // Top-level fields `describe` reads, copied as they are by `extract`.
  const PREVIEW_FIELDS = [
    'text', 'message', 'caption', 'media_type', 'type', 'service', 'action', 'action_type', 'from', 'out',
    'poll', 'contact', 'phone_number', 'geo', 'venue', 'location', 'game', 'invoice', 'dice',
    'story', 'story_id', 'web_page', 'webpage',
  ];

  /** The part of a media descriptor its kind is told from. */
  function extractMediaDetails(details) {
    if (!details || typeof details !== 'object') return undefined;
    const kept = {};
    if (details.alt != null) kept.alt = details.alt;
    if (Array.isArray(details.attributes)) kept.attributes = details.attributes;
    return kept;
  }

  /**
   * The part of a message its preview is drawn from — body, media kind,
   * service action, attachment blocks — without the rest (ids, reactions,
   * the media payload itself). `describe` reads the result exactly as it
   * reads the message, so a surface can keep what it shows for a message
   * without holding the message — a dialog row showing a message that is
   * still being sent, whose attachments are local files.
   *
   * @param {Object} message - Any message-like payload.
   * @returns {Object} A new object; empty when there is no message.
   */
  function extract(message) {
    const preview = {};
    if (!message || typeof message !== 'object') return preview;

    PREVIEW_FIELDS.forEach((field) => {
      if (message[field] != null) preview[field] = message[field];
    });

    const details = extractMediaDetails(message.media_details);
    if (details) preview.media_details = details;

    if (Array.isArray(message.content) && message.content.length) {
      const first = message.content.find((item) => item && (item.media_type || item.type));
      if (first) {
        preview.content = [{
          media_type: first.media_type || first.type,
          media_details: extractMediaDetails(first.media_details),
          attributes: Array.isArray(first.attributes) ? first.attributes : undefined,
        }];
      }
    }

    const media = Array.isArray(message.media) ? message.media[0] : message.media;
    if (media && typeof media === 'object' && media.type) {
      preview.media = [{ type: media.type, attributes: Array.isArray(media.attributes) ? media.attributes : undefined }];
    }

    return preview;
  }

  /**
   * Icon for a media kind — exposed so surfaces that render their own
   * layout (the reply bubble draws the icon separately from the text)
   * share one glyph table.
   */
  function iconFor(mediaType) {
    const kind = normalizeMediaType(mediaType);
    return MEDIA_ICONS[kind] || MEDIA_ICONS.file;
  }

  return {
    describe,
    extract,
    toText,
    iconFor,
    mediaLabel,
    normalizeMediaType,
  };
})();

if (typeof window !== 'undefined') {
  window.MessagePreview = MessagePreview;
}
