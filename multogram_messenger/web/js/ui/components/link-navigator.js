/**
 * Link Navigator
 *
 * Opens the links the user clicks anywhere in the messenger (`Links` says
 * what a link points to):
 *
 *   - a Telegram link (`t.me/...` in any spelling, `tg://...`) is resolved
 *     through the dedicated WebSocket server and opens the chat, bot or
 *     invite it names — the user stays inside the client;
 *   - any other link (a site, mail, phone) opens in the system's default
 *     browser or mail / phone application (`openWebPage`). A text link
 *     whose visible text is not its address asks first, showing where it
 *     leads, as the official clients do (`openLink(href, text)` — a story's
 *     link sticker passes no text, so it asks too).
 *
 * Bot mini apps are not links: they run in the account's web view, on its
 * proxy (WebAppView / AccountNetwork).
 *
 * Resolution flow for Telegram links:
 *   1. Parse the link into an intent — invite, peer, or unsupported.
 *   2. Resolve the entity via `get_entity_info`.
 *   3. Open the matching dialog (creating a cache entry when the
 *      conversation is brand new) or prompt the user to join.
 *
 * All transient errors are surfaced via Toast; only the join flow
 * uses a modal Dialog because it requires explicit user consent.
 */
const LinkNavigator = (function () {
  function tr(key, fallback, params) {
    if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const value = I18n.t(key, params || {});
      if (value && value !== key) return value;
    }
    return fallback;
  }

  function init() {
    if (init.bound) return;
    init.bound = true;
    const onActivate = (event) => {
      // A plain or a middle click: either would open a window of its own.
      if (event.type === 'auxclick' && event.button !== 1) return;
      if (event.defaultPrevented) return;
      const link = event.target.closest('a[href]');
      if (!link || link.hasAttribute('download') || link.closest('[data-link-native]')) return;
      const href = Links.normalize(link.getAttribute('href'));
      if (!href) return;
      if (Links.isTelegram(href)) {
        event.preventDefault();
        event.stopPropagation();
        handle(href).catch((error) => {
          console.error('Failed to navigate link:', href, error);
          notifyFailure(error, 'notifications.link_open_failed');
        });
        return;
      }
      if (!Links.isExternal(href)) return;
      // Never a window of the shell: the system opens it.
      event.preventDefault();
      event.stopPropagation();
      openLink(href, link.textContent);
    };
    document.addEventListener('click', onActivate, true);
    document.addEventListener('auxclick', onActivate, true);
  }

  /**
   * Whether a link's visible text hides its address: a text link whose
   * words are not the URL. Such a link is opened only once the user has
   * seen where it leads.
   */
  function hidesAddress(href, text) {
    const shown = Links.normalize(String(text || '').trim());
    const strip = (value) => value.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '').toLowerCase();
    return !shown || strip(shown) !== strip(href);
  }

  async function openLink(href, text) {
    if (hidesAddress(href, text) && typeof Dialog !== 'undefined' && Dialog.confirm) {
      const confirmed = await Dialog.confirm(tr('links.open_message', href, { url: href }), {
        titleKey: 'links.open_title',
        okLabelKey: 'links.open_action',
      });
      if (!confirmed) return;
    }
    await openWebPage(href);
  }

  /**
   * Open a link that is not Telegram's — a site, mail, a phone number — in
   * the application the system has for it (the default browser for a page).
   */
  async function openWebPage(href) {
    try {
      await Links.openExternal(href);
    } catch (error) {
      notifyFailure(error, 'notifications.link_open_failed');
    }
  }

  /**
   * Convert a raw link string into an intent descriptor. Returns
   * `null` when the link is not recognised.
   */
  function parseLink(raw) {
    // One spelling for every Telegram link: `t.me/x`, `www.telegram.me/x`
    // and `x.t.me` all read as `https://t.me/x`.
    const href = Links.toTelegramUrl(raw);
    if (!href) return null;
    let url;
    try {
      url = new URL(href);
    } catch (_) {
      return null;
    }

    const proto = url.protocol.replace(':', '').toLowerCase();
    if (proto === 'tg') return parseTgScheme(url);

    const host = url.hostname.toLowerCase();
    if (host !== 't.me' && host !== 'telegram.me' && host !== 'telegram.dog') {
      return null;
    }

    const segments = url.pathname.split('/').filter(Boolean);
    if (!segments.length) return { type: 'unknown', raw: href };

    const first = segments[0];

    if (first === 'joinchat' || (first.startsWith('+') && segments.length === 1)) {
      const hash = first === 'joinchat' ? segments[1] || '' : first.slice(1);
      return { type: 'invite', hash, target: href, raw: href };
    }

    if (first === 'addstickers' || first === 'addemoji') {
      return { type: 'sticker_set', name: segments[1] || '', raw: href };
    }

    if (first === 'share') {
      return { type: 'share', text: url.searchParams.get('text') || '', raw: href };
    }

    if (first === 'proxy') {
      return { type: 'proxy', raw: href };
    }

    // Private channel deep-link: `t.me/c/<channel_id>[/<msg_id>]`. The
    // segment after `c` is a bare numeric channel id (no `-100`
    // prefix) that has no public username, so the username-based
    // resolver path used below does not apply. Hand the URL to the
    // backend's link parser via the explicit `url` indicator — it
    // resolves the peer to the correct `-100<channel_id>` form
    // without any client-side prefix munging.
    if (first === 'c' && segments[1] && /^\d+$/.test(segments[1])) {
      const intent = {
        type: 'peer',
        target: href,
        url: href,
        raw: href,
      };
      if (segments[2] && /^\d+$/.test(segments[2])) {
        intent.msg_id = parseInt(segments[2], 10);
      }
      return intent;
    }

    const username = first.startsWith('@') ? first.slice(1) : first;
    const intent = {
      type: 'peer',
      username,
      target: `@${username}`,
      raw: href,
    };

    if (segments.length > 1) {
      const second = segments[1];
      if (/^\d+$/.test(second)) {
        intent.msg_id = parseInt(second, 10);
      } else if (second === 's' && segments[2]) {
        intent.subtype = 'story';
        intent.story_id = parseInt(segments[2], 10);
      } else if (/^[A-Za-z0-9_]{3,64}$/.test(second)) {
        // `t.me/<bot>/<app>` — a bot's direct-link mini app.
        intent.app = second;
      }
    }

    applyBotParams(intent, url.searchParams);
    return intent;
  }

  /**
   * Bot parameters of a link: `start` / `startgroup` (start the bot with a
   * parameter), `startapp` (its main mini app, or the direct-link app the
   * path names) and `mode` (`compact` / `fullscreen` app launch).
   */
  function applyBotParams(intent, params) {
    if (params.has('start')) {
      intent.subtype = 'bot_start';
      intent.start_param = params.get('start');
    } else if (params.has('startgroup')) {
      intent.subtype = 'bot_startgroup';
      intent.start_param = params.get('startgroup');
    }
    if (params.has('startapp')) intent.startapp = params.get('startapp') || '';
    if (params.has('appname')) intent.app = params.get('appname');
    const mode = params.get('mode');
    if (mode === 'compact' || mode === 'fullscreen') intent.mode = mode;
  }

  function parseTgScheme(url) {
    const host = (url.hostname || url.pathname.replace(/^\/+/, '')).toLowerCase();
    const params = url.searchParams;

    if (host === 'resolve') {
      const username = params.get('domain') || '';
      const intent = {
        type: 'peer',
        username,
        target: username ? `@${username}` : null,
        raw: url.toString(),
      };
      if (params.get('post')) intent.msg_id = parseInt(params.get('post'), 10);
      applyBotParams(intent, params);
      return intent;
    }

    if (host === 'join') {
      const hash = params.get('invite') || '';
      return { type: 'invite', hash, target: `https://t.me/+${hash}`, raw: url.toString() };
    }

    if (host === 'user') {
      const id = parseInt(params.get('id'), 10);
      return { type: 'peer', user_id: id, target: id, raw: url.toString() };
    }

    return { type: 'unknown', raw: url.toString() };
  }

  async function handle(href) {
    const intent = parseLink(href);
    if (!intent) {
      if (Links.isExternal(href)) await openWebPage(href);
      return;
    }

    switch (intent.type) {
      case 'invite':
        return handleInvite(intent);
      case 'peer':
        return handlePeer(intent);
      case 'sticker_set':
      case 'share':
      case 'proxy':
      case 'unknown':
      default:
        notifyWarning(tr('notifications.unsupported_telegram_link', 'This Telegram link cannot be opened from the client'));
        return;
    }
  }

  function requireAccount() {
    if (typeof AccountsComponent === 'undefined') return null;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) {
      notifyError(tr('notifications.no_active_account', 'No active account'));
      return null;
    }
    return account;
  }

  /**
   * Confirm and accept a Telegram invite link. When the link points
   * at a chat the current account is already part of, navigate to it
   * directly without prompting.
   */
  async function handleInvite(intent) {
    const account = requireAccount();
    if (!account) return;

    const inviteTarget = intent.target || `https://t.me/+${intent.hash}`;
    let info = null;

    try {
      const response = await WebSocketManager.getEntityInfo(account.session_id, inviteTarget);
      info = normalizeEntity(response);
    } catch (error) {
      // Resolution failure is non-fatal — fall through to the join prompt.
      console.warn('get_entity_info failed for invite:', error);
    }

    if (info && info.id != null && (await openCachedDialog(info))) {
      return;
    }

    const title = (info && info.title) || tr('notifications.telegram_chat', 'Telegram chat');
    const members = info && (info.members_count || info.participants_count);
    const description = info && info.about;
    const membersLabel = members != null
      ? tr('notifications.members_count', `${members} members`, { count: members })
      : '';

    const result = await Dialog.show({
      title: tr('notifications.join_telegram_chat', 'Join Telegram chat'),
      html:
        `<div class="dialog-invite">` +
        `<div class="dialog-invite-title">${escapeHtml(title)}</div>` +
        (members != null ? `<div class="dialog-invite-meta">${escapeHtml(membersLabel)}</div>` : '') +
        (description ? `<div class="dialog-invite-description">${escapeHtml(description)}</div>` : '') +
        `<div class="dialog-invite-link">${escapeHtml(inviteTarget)}</div>` +
        `</div>`,
      buttons: [
        { id: 'cancel', label: tr('modals.cancel', 'Cancel'), variant: 'secondary', confirmed: false },
        { id: 'join', label: tr('notifications.join_action', 'Join'), variant: 'primary', confirmed: true },
      ],
    });

    if (!result.confirmed) return;

    try {
      const joinResponse = await WebSocketManager.joinTarget(account.session_id, inviteTarget);
      const chat = normalizeEntity(joinResponse);
      notifySuccess(tr('notifications.joined_chat_simple', 'Joined chat'));

      if (typeof DialogsComponent !== 'undefined' && DialogsComponent.refresh) {
        try {
          await DialogsComponent.refresh();
        } catch (_) {
          // Refresh failures should not block navigation.
        }
      }

      if (chat && chat.id != null) {
        await openCachedDialog(chat);
      }
    } catch (error) {
      console.error('join_target failed:', error);
      notifyFailure(error, 'notifications.join_chat_failed');
    }
  }

  /**
   * Resolve a `t.me/<peer>` or `tg://resolve?domain=...` link.
   */
  async function handlePeer(intent) {
    const account = requireAccount();
    if (!account) return;

    const target = intent.target;
    if (target == null) {
      notifyError(tr('notifications.cannot_resolve_link', 'Cannot resolve this link'));
      return;
    }

    let info = null;
    try {
      // `intent.url` (set for `t.me/c/<id>` style private-channel
      // links) routes through the explicit `url` indicator so the
      // backend skips its target auto-detection heuristic and uses
      // its dedicated link parser straight away.
      const response = intent.url
        ? await WebSocketManager.getEntityInfo(account.session_id, intent.url, { url: intent.url })
        : await WebSocketManager.getEntityInfo(account.session_id, target);
      info = normalizeEntity(response);
    } catch (error) {
      console.warn('get_entity_info failed for peer:', error);
      notifyFailure(error, 'notifications.cannot_resolve_link');
      return;
    }

    if (!info || info.id == null) {
      notifyError(tr('notifications.could_not_resolve_target', 'Could not resolve target'));
      return;
    }

    const isBot = info.is_bot === true || info.bot === true || (intent.username || '').toLowerCase().endsWith('bot');

    // A bot's mini app opens over the chat the link was clicked in.
    if (isBot && typeof BotActions !== 'undefined' && (intent.app || intent.startapp != null)) {
      const bot = { id: info.id, username: info.username || intent.username || '', name: info.title || '' };
      if (intent.app) {
        await BotActions.openDirectApp(bot, intent.app, intent.startapp, intent.mode);
      } else {
        await BotActions.openMainApp(bot, intent.startapp, intent.mode);
      }
      return;
    }

    const opened = await openCachedDialog(info, { msgId: intent.msg_id });

    // `?start=…` opens the bot's chat with a START button that sends the
    // parameter, as the official applications do.
    if (opened && isBot && intent.subtype === 'bot_start' && typeof BotComposer !== 'undefined') {
      const dialog = typeof ChatManager !== 'undefined' ? ChatManager.currentDialog : null;
      if (dialog) BotComposer.setPendingStart(dialog.id, intent.start_param || '');
    }
  }

  /**
   * Flatten the `get_entity_info` / `join_target` response into a
   * single object with predictable fields.
   *
   * The backend uses several shapes:
   *   - User:    `{ user: {...}, target: {type:'user', id} }`
   *   - Channel: `{ title, megagroup, ..., target: {type:'channel', id} }`
   *   - Chat:    `{ chat: {...}, target: {type:'chat', id} }`
   *   - Generic: `{ entity: {...}, target: {...} }`
   *
   * The descriptor (display fields) is therefore either the top-level
   * `result` itself, or nested under `user` / `chat` / `channel` /
   * `entity`. The peer reference (id + type) is most reliable on
   * `target` / `peer`. Returns `null` when no usable peer is found.
   */
  function normalizeEntity(response) {
    if (!response || typeof response !== 'object') return null;

    let payload = response;
    if (payload.data && typeof payload.data === 'object') payload = payload.data;
    if (payload.result && typeof payload.result === 'object') payload = payload.result;

    const nested = pickObject([payload.user, payload.chat, payload.channel, payload.entity]);
    const descriptor = nested || payload;

    const peer =
      pickObject([payload.target, payload.peer, descriptor.target, descriptor.peer]) || null;

    const id = pickFirst([
      peer && peer.id,
      peer && peer.peer_id,
      descriptor.id,
      descriptor.peer_id,
      payload.id,
      payload.peer_id,
    ]);
    if (id == null) return null;

    const rawType = pickFirst([
      peer && peer.type,
      peer && peer.peer_type,
      descriptor.type,
      descriptor.peer_type,
      payload.type,
      payload.peer_type,
    ]);

    const isBot =
      descriptor.bot === true ||
      descriptor.is_bot === true ||
      payload.bot === true ||
      payload.is_bot === true;

    const type = canonicalType(rawType, descriptor, payload, isBot);

    const firstName = descriptor.first_name || payload.first_name || '';
    const lastName = descriptor.last_name || payload.last_name || '';
    const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();

    const title =
      pickFirst([
        descriptor.title,
        payload.title,
        descriptor.name,
        payload.name,
        fullName || null,
        descriptor.username,
        payload.username,
      ]) || '';

    const username = pickFirst([
      descriptor.username,
      payload.username,
      peer && peer.username,
    ]);

    return {
      id,
      type,
      peer_type: rawType || (type === 'bot' ? 'user' : type),
      title,
      name: title,
      first_name: firstName || null,
      last_name: lastName || null,
      username: username || null,
      bot: type === 'bot' || isBot,
      megagroup: descriptor.megagroup === true || payload.megagroup === true,
      broadcast: descriptor.broadcast === true || payload.broadcast === true,
      members_count: pickFirst([
        descriptor.members_count,
        payload.members_count,
        descriptor.participants_count,
        payload.participants_count,
      ]),
      participants_count: pickFirst([
        descriptor.participants_count,
        payload.participants_count,
      ]),
      about: descriptor.about || payload.about || descriptor.description || payload.description || '',
      verified: descriptor.verified === true || payload.verified === true,
      premium: descriptor.premium === true || payload.premium === true,
      scam: descriptor.scam === true || payload.scam === true,
      fake: descriptor.fake === true || payload.fake === true,
      restricted: descriptor.restricted === true || payload.restricted === true,
      self: descriptor.self === true || payload.self === true,
      is_participant: pickParticipantState(descriptor, payload),
      access_hash: pickFirst([descriptor.access_hash, payload.access_hash]),
    };
  }

  function pickObject(values) {
    for (const value of values) {
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
    return null;
  }

  function pickFirst(values) {
    for (const value of values) {
      if (value != null) return value;
    }
    return null;
  }

  function pickParticipantState(...sources) {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      if (src.is_participant === true || src.member === true || src.left === false) return true;
      if (src.is_participant === false || src.member === false || src.left === true) return false;
    }
    return undefined;
  }

  function canonicalType(rawType, descriptor, payload, isBot) {
    const ctx = { ...(payload || {}), ...(descriptor || {}) };
    if (rawType === 'user') return isBot || ctx.bot === true || ctx.is_bot === true ? 'bot' : 'user';
    if (rawType === 'bot') return 'bot';
    if (rawType === 'channel') return ctx.megagroup === true ? 'supergroup' : 'channel';
    if (rawType === 'supergroup') return 'supergroup';
    if (rawType === 'group' || rawType === 'chat') return 'group';
    return rawType || (isBot ? 'bot' : 'user');
  }

  /**
   * Look up the entity in the dialogs cache (by id, alternative id
   * encodings, or username) and open it. When no cached dialog
   * exists, synthesise a minimal one so ChatManager can still render
   * the conversation — joining is handled by the existing join
   * prompt inside the chat view.
   *
   * Returns `true` when a dialog was activated, `false` otherwise.
   */
  async function openCachedDialog(info, options = {}) {
    if (typeof DialogsComponent === 'undefined') return false;
    if (!info || info.id == null) return false;

    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return false;

    let dialog = findInCache(account.session_id, info);
    if (!dialog) {
      try {
        await DialogsComponent.refresh();
      } catch (_) {
        // ignore refresh errors — fall through to synthesis.
      }
      dialog = findInCache(account.session_id, info);
    }

    if (!dialog) {
      dialog = synthesiseDialog(account.session_id, info);
    }

    if (!dialog) return false;

    DialogsComponent.setCurrentDialog(dialog.id);

    if (options.msgId) {
      scrollToMessage(options.msgId);
    }

    return true;
  }

  function findInCache(sessionId, info) {
    if (typeof DialogsComponent.getDialogCache !== 'function') return null;
    const cache = DialogsComponent.getDialogCache(sessionId);
    if (!cache || cache.size === 0) return null;

    const candidates = idCandidates(info);
    for (const candidate of candidates) {
      if (cache.has(candidate)) return cache.get(candidate);
    }

    if (info.username) {
      const target = String(info.username).toLowerCase();
      for (const dialog of cache.values()) {
        if (dialog && dialog.username && String(dialog.username).toLowerCase() === target) {
          return dialog;
        }
      }
    }

    return null;
  }

  /**
   * Telegram peer ids appear in three flavours depending on the
   * source: raw (channel id `12345`), legacy negative (`-12345` for
   * basic groups) and bot-API style (`-100<channel_id>`). Try each
   * encoding so we still match a cached dialog when the backend
   * normalises ids differently between `get_dialogs` and
   * `get_entity_info`.
   */
  function idCandidates(info) {
    const out = new Set();
    const raw = Number(info.id);
    if (Number.isFinite(raw)) {
      out.add(raw);
      out.add(-raw);
      const channelLike = info.type === 'channel' || info.type === 'supergroup';
      if (channelLike && raw > 0) {
        out.add(Number(`-100${raw}`));
      }
      if (raw < 0 && String(raw).startsWith('-100')) {
        out.add(Number(String(raw).slice(4)));
      }
    }
    return [...out];
  }

  /**
   * Build a dialog-shape object from the entity descriptor and store
   * it in the cache, so the rest of the UI (chat header, messages,
   * join prompt) can consume it through the usual code path.
   */
  function synthesiseDialog(sessionId, info) {
    if (typeof DialogsComponent.getDialogCache !== 'function') return null;
    const cache = DialogsComponent.getDialogCache(sessionId);
    if (!cache) return null;

    const dialog = {
      id: info.id,
      peer_id: info.id,
      type: info.type,
      peer_type: info.peer_type || (info.type === 'bot' ? 'user' : info.type),
      title: info.title || info.name || info.username || 'Chat',
      name: info.title || info.name || info.username || 'Chat',
      username: info.username || null,
      bot: info.bot === true,
      megagroup: info.megagroup === true,
      broadcast: info.broadcast === true,
      members_count: info.members_count,
      participants_count: info.participants_count,
      about: info.about,
      access_hash: info.access_hash,
      unread_count: 0,
      calculated_unread_count: 0,
      date: 0,
      last_message: null,
      is_participant: info.is_participant,
    };

    cache.set(dialog.id, dialog);
    return dialog;
  }

  /**
   * Best-effort scroll to a specific message after the chat has
   * loaded. The message-id selector is checked a few times because
   * messages render asynchronously after `setCurrentDialog`.
   */
  function scrollToMessage(msgId) {
    const numericId = Number(msgId);
    if (!Number.isFinite(numericId) || numericId <= 0) return;

    let attempts = 0;
    const maxAttempts = 12;
    const interval = 250;

    const tick = () => {
      const node = document.querySelector(`.message-item[data-message-id="${numericId}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.classList.add('message-flash');
        setTimeout(() => node.classList.remove('message-flash'), 1500);
        return;
      }
      if (++attempts < maxAttempts) {
        setTimeout(tick, interval);
      }
    };

    setTimeout(tick, interval);
  }

  function notifyError(message) {
    if (typeof Toast !== 'undefined') {
      Toast.error({ titleKey: 'notifications.link_error', message });
    } else {
      console.error(message);
    }
  }

  /**
   * Report a link operation that threw. `titleKey` names what was being
   * attempted — that is what the user recognises — while the second line
   * comes from `ErrorPresenter`, so a private channel and a dropped
   * socket stop reading as the same "failed to open link".
   *
   * @param {*} error - Any thrown value.
   * @param {string} titleKey - i18n key naming the attempted operation.
   */
  function notifyFailure(error, titleKey) {
    if (typeof Toast === 'undefined') {
      console.error(titleKey, error);
      return;
    }
    Toast.fromError(error, { titleKey });
  }

  function notifyWarning(message) {
    if (typeof Toast !== 'undefined') {
      Toast.warning(message);
    }
  }

  function notifySuccess(message) {
    if (typeof Toast !== 'undefined') {
      Toast.success(message);
    }
  }

  function escapeHtml(value) {
    if (value == null) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  return {
    init,
    handle,
    parseLink,
    openLink,
    openWebPage,
  };
})();

if (typeof window !== 'undefined') {
  window.LinkNavigator = LinkNavigator;
}
