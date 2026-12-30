/**
 * Bot Actions
 *
 * What pressing a bot's button does — the single place every keyboard
 * press, bot command and bot link ends up, whatever drew it:
 *
 *   inline keyboard (under a message)
 *     callback        → `click_button`, the bot's answer as a toast / alert
 *                       / link (a cloud-password prompt first when the
 *                       button asks for it)
 *     url / url_auth  → the link (t.me links stay in the messenger;
 *                       others open after a confirmation, on the account's
 *                       route — see AccountNetwork)
 *     web_view        → the bot's web app (`WebAppView`)
 *     game            → `click_button` (game) → the game's page
 *     switch_inline   → `@bot query` in this chat's composer, or in a chat
 *                       the user picks
 *     user_profile    → that user's chat
 *     copy_text       → the clipboard
 *     buy             → not offered (payments are not supported)
 *
 *   reply keyboard (under the composer)
 *     button          → the text, sent as a message (a reply to the
 *                       keyboard's message in a group)
 *     request_phone   → the account's contact card, after a confirmation
 *     request_geo     → a location the user enters / takes from the device
 *     request_peer    → a chat the user picks among those that fit
 *     simple_web_view → the bot's web app (`sendData` answers the bot)
 *
 * A press in flight shows a spinner on its button and cannot be repeated
 * until it settles.
 */
const BotActions = (function () {
  const pressesInFlight = new Set();
  // Main / direct-link mini apps the user already agreed to open this
  // session ("Open <app>?" is asked once, like the official apps do).
  const confirmedApps = new Set();

  // Bot API chat types of `switch_inline_query_chosen_chat` / web app
  // `switchInlineQuery` → dialog kinds.
  const CHAT_TYPE_KINDS = {
    users: ['user'],
    bots: ['bot'],
    groups: ['group', 'supergroup'],
    channels: ['channel'],
  };

  let initialised = false;

  function tr(key, params) {
    return typeof I18n !== 'undefined' ? I18n.t(key, params || {}) : key;
  }

  function unwrap(response) {
    if (response && typeof response === 'object' && response.result && typeof response.result === 'object') {
      return response.result;
    }
    return response || {};
  }

  /**
   * Inline keyboards are drawn by the shared message renderer; presses on
   * the main chat's messages are handled here.
   */
  function init() {
    if (initialised) return;
    initialised = true;
    document.addEventListener('click', (event) => {
      const via = event.target.closest('.message-via-bot-name');
      if (via && via.dataset.botUsername) {
        event.preventDefault();
        fillComposer(`@${via.dataset.botUsername} `);
        return;
      }
      const element = event.target.closest('.inline-keyboard-button');
      if (!element) return;
      const list = typeof ChatManager !== 'undefined' && ChatManager.elements && ChatManager.elements.messagesList;
      if (!list || !list.contains(element)) return;
      event.preventDefault();
      event.stopPropagation();
      const item = element.closest('.message-item');
      const messageId = item ? Number(item.dataset.messageId) : NaN;
      const message = Number.isFinite(messageId) ? ChatManager.findMessageById(messageId) : null;
      const position = BotKeyboard.positionOf(element);
      if (!message || !position) return;
      const button = BotKeyboard.buttonAt(message.reply_markup, position.row, position.col);
      if (button) pressInline(message, button, element);
    });
  }

  // ---------------------------------------------------------------------
  // Context
  // ---------------------------------------------------------------------

  function context() {
    const account = typeof AccountsComponent !== 'undefined' ? AccountsComponent.getCurrentAccount() : null;
    const dialog = typeof ChatManager !== 'undefined' ? ChatManager.currentDialog : null;
    if (!account || !account.session_id) {
      Toast.error({ messageKey: 'notifications.no_active_account' });
      return null;
    }
    if (!dialog) return null;
    return { account, dialog, sessionId: account.session_id, target: dialog.id };
  }

  function isBotDialog(dialog) {
    return !!dialog && (dialog.type === 'bot' || dialog.bot === true);
  }

  function isGroupDialog(dialog) {
    const type = dialog && (dialog.type || dialog.peer_type);
    return type === 'group' || type === 'supergroup' || type === 'chat';
  }

  /**
   * The bot a message's buttons belong to: the inline bot it was sent
   * through, the bot of a bot chat, or the bot that posted it in a group.
   */
  function botOf(message, dialog) {
    if (message && message.via_bot && message.via_bot.id != null) {
      return { id: message.via_bot.id, username: message.via_bot.username || '', name: message.via_bot.name || '' };
    }
    if (isBotDialog(dialog)) {
      return { id: dialog.id, username: dialog.username || '', name: dialog.title || dialog.name || '' };
    }
    const from = message && (message.from || message.sender);
    if (from && from.id != null) {
      return { id: from.id, username: from.username || '', name: from.name || '' };
    }
    return dialog ? { id: dialog.id, username: dialog.username || '', name: dialog.title || '' } : null;
  }

  function botTarget(bot) {
    return bot && bot.username ? `@${bot.username}` : bot && bot.id;
  }

  /** Reply target of a keyboard answer: the keyboard's message in a group. */
  function replyTargetFor(message, dialog) {
    return isGroupDialog(dialog) && message && Number.isFinite(Number(message.id)) ? Number(message.id) : 0;
  }

  // ---------------------------------------------------------------------
  // Inline keyboard
  // ---------------------------------------------------------------------

  async function pressInline(message, button, element) {
    const ctx = context();
    if (!ctx || !button) return;
    const key = `${ctx.dialog.id}:${message.id}:${element ? element.dataset.row + ':' + element.dataset.col : button.text}`;
    if (pressesInFlight.has(key)) return;

    switch (button.type) {
      case 'callback': {
        // A button guarding something sensitive (a bot's ownership, say)
        // asks for the account's cloud password first.
        let password;
        if (button.requires_password) {
          password = await promptPassword();
          if (!password) return undefined;
        }
        return track(key, element, () => pressCallback(ctx, message, button, password));
      }
      case 'game':
        return track(key, element, () => pressGame(ctx, message, button));
      case 'url':
      case 'url_auth':
        return openLink(button.url);
      case 'web_view':
        return WebAppView.open({
          source: 'inline_button',
          bot: botOf(message, ctx.dialog),
          target: ctx.target,
          url: button.url,
          title: botTitle(botOf(message, ctx.dialog)),
          privacyPolicyUrl: privacyPolicyUrl(),
        });
      case 'switch_inline':
        return switchInline(botOf(message, ctx.dialog), button.query || '', { samePeer: button.same_peer === true });
      case 'user_profile':
        if (button.user_id != null) return ChatManager.openPeer(button.user_id);
        return undefined;
      case 'copy_text':
        if (typeof FeedbackParts !== 'undefined') {
          FeedbackParts.copyText(button.copy_text || '', { successKey: 'bots.copied' });
        }
        return undefined;
      case 'buy':
        Toast.info({ messageKey: 'bots.payments_unsupported' });
        return undefined;
      default:
        return undefined;
    }
  }

  async function track(key, element, run) {
    pressesInFlight.add(key);
    BotKeyboard.setPending(element, true);
    try {
      await run();
    } finally {
      pressesInFlight.delete(key);
      BotKeyboard.setPending(element, false);
    }
  }

  async function pressCallback(ctx, message, button, password) {
    let response;
    try {
      response = await WebSocketManager.clickButton(ctx.sessionId, ctx.target, message.id, {
        button_data: button.data || '',
        password,
      });
    } catch (error) {
      // A bot that acted on the press but never answered it: Telegram
      // reports a timeout, the official apps just stop the spinner.
      if (error && error.code === 'BOT_RESPONSE_TIMEOUT') return;
      Toast.fromError(error, { titleKey: 'bots.button_failed' });
      return;
    }
    showAnswer(unwrap(response).answer, botOf(message, ctx.dialog));
  }

  function promptPassword() {
    return Dialog.prompt(tr('bots.password_prompt'), {
      title: tr('bots.password_title'),
      inputType: 'password',
      okLabel: tr('modals.ok'),
      cancelLabel: tr('modals.cancel'),
    });
  }

  async function pressGame(ctx, message, button) {
    let response;
    try {
      response = await WebSocketManager.clickButton(ctx.sessionId, ctx.target, message.id, { game: true });
    } catch (error) {
      Toast.fromError(error, { titleKey: 'bots.button_failed' });
      return;
    }
    const answer = unwrap(response).answer || {};
    if (answer.url) {
      const bot = botOf(message, ctx.dialog);
      WebAppView.open({ source: 'game', bot, target: ctx.target, url: answer.url, title: button.text || botTitle(bot) });
      return;
    }
    showAnswer(answer, botOf(message, ctx.dialog));
  }

  /**
   * Present a bot's callback answer: an alert when the bot asked for one,
   * otherwise a toast; a URL it sends the user to is opened.
   */
  function showAnswer(answer, bot) {
    if (!answer) return;
    const text = String(answer.message || '').trim();
    if (text) {
      if (answer.alert) {
        Dialog.alert(text, { title: botTitle(bot) || tr('bots.bot') });
      } else {
        Toast.info({ message: text, dedupe: false });
      }
    }
    if (answer.url) openLink(answer.url, { trusted: true });
  }

  function botTitle(bot) {
    if (!bot) return '';
    return bot.name || (bot.username ? `@${bot.username}` : '');
  }

  function privacyPolicyUrl() {
    const info = typeof BotComposer !== 'undefined' ? BotComposer.botInfo() : null;
    return (info && info.privacy_policy_url) || '';
  }

  // ---------------------------------------------------------------------
  // Links
  // ---------------------------------------------------------------------

  /**
   * Open a link a button carries. Telegram links stay in the messenger;
   * anything else opens in the system's browser once the user has seen
   * where it leads (`trusted` skips that for links the bot answered a press
   * with).
   */
  async function openLink(url, options = {}) {
    const href = Links.normalize(url);
    if (!href) return;
    if (Links.isTelegram(href) && typeof LinkNavigator !== 'undefined') {
      try {
        await LinkNavigator.handle(href);
      } catch (error) {
        Toast.fromError(error, { titleKey: 'notifications.link_open_failed' });
      }
      return;
    }
    if (!Links.isExternal(href)) {
      Toast.warning({ messageKey: 'bots.link_unsupported' });
      return;
    }
    if (!options.trusted) {
      const confirmed = await Dialog.confirm(tr('bots.open_link_message', { url: href }), {
        titleKey: 'bots.open_link_title',
        okLabelKey: 'bots.open_link_action',
      });
      if (!confirmed) return;
    }
    // In the system's browser, as every link that is not Telegram's.
    LinkNavigator.openWebPage(href);
  }

  // ---------------------------------------------------------------------
  // Inline mode hand-off
  // ---------------------------------------------------------------------

  /**
   * Put `@bot query` into a composer: this chat's when `samePeer`, else the
   * one of a chat the user picks (narrowed to `chatTypes` when given).
   */
  async function switchInline(bot, query, options = {}) {
    if (!bot || !bot.username) return;
    const text = `@${bot.username} ${query || ''}`;
    if (options.samePeer) {
      fillComposer(text);
      return;
    }
    const kinds = new Set();
    (options.chatTypes || []).forEach((type) => (CHAT_TYPE_KINDS[type] || []).forEach((kind) => kinds.add(kind)));
    const dialog = await ForwardPicker.open({
      titleKey: 'bots.choose_chat',
      accept: kinds.size ? (candidate) => kinds.has(candidate.type) : null,
    });
    if (!dialog) return;
    DialogsComponent.setCurrentDialog(dialog.id);
    setTimeout(() => fillComposer(text), 0);
  }

  function fillComposer(text) {
    const input = ChatManager.elements && ChatManager.elements.messageInput;
    if (!input) return;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    input.setSelectionRange(text.length, text.length);
  }

  // ---------------------------------------------------------------------
  // Reply keyboard
  // ---------------------------------------------------------------------

  /**
   * Press a button of the reply keyboard `message` carries. Resolves
   * `true` when the press went through (the keyboard of a `single_use`
   * markup then folds away).
   */
  async function pressReply(message, button) {
    const ctx = context();
    if (!ctx || !button) return false;
    const replyTo = replyTargetFor(message, ctx.dialog);

    switch (button.type) {
      case 'request_phone':
        return sharePhone(ctx, message, replyTo);
      case 'request_geo':
        return sendLocation(ctx, replyTo);
      case 'request_peer':
        return requestPeer(ctx, message, button);
      case 'request_poll':
        Toast.info({ messageKey: 'bots.polls_unsupported' });
        return false;
      case 'simple_web_view': {
        const bot = botOf(message, ctx.dialog);
        WebAppView.open({
          source: 'keyboard_button',
          bot,
          target: ctx.target,
          url: button.url,
          buttonText: button.text || '',
          title: botTitle(bot),
          privacyPolicyUrl: privacyPolicyUrl(),
        });
        return true;
      }
      default:
        return ChatManager.sendText(button.text || '', { replyTo });
    }
  }

  async function sharePhone(ctx, message, replyTo) {
    const bot = botOf(message, ctx.dialog);
    const confirmed = await Dialog.confirm(tr('bots.share_phone_message', { name: botTitle(bot) || tr('bots.this_bot') }), {
      titleKey: 'bots.share_phone_title',
      okLabelKey: 'bots.share_phone_action',
    });
    if (!confirmed) return false;
    try {
      await OutgoingMessages.track(
        { sessionId: ctx.sessionId, dialogId: ctx.dialog.id, message: { media_type: 'contact' } },
        WebSocketManager.sharePhone(ctx.sessionId, ctx.target, { replyTo })
      );
      return true;
    } catch (error) {
      Toast.fromError(error, { titleKey: 'bots.share_phone_failed' });
      return false;
    }
  }

  async function sendLocation(ctx, replyTo) {
    const location = await LocationPicker.pick();
    if (!location) return false;
    try {
      await OutgoingMessages.track(
        { sessionId: ctx.sessionId, dialogId: ctx.dialog.id, message: { media_type: 'geo' } },
        WebSocketManager.sendLocation(ctx.sessionId, ctx.target, location, { replyTo })
      );
      return true;
    } catch (error) {
      Toast.fromError(error, { titleKey: 'bots.location_failed' });
      return false;
    }
  }

  async function requestPeer(ctx, message, button) {
    const peerType = button.peer_type || {};
    if (peerType.kind === 'create_bot') {
      Toast.info({ messageKey: 'bots.create_bot_unsupported' });
      return false;
    }
    const titleKey = peerType.kind === 'channel'
      ? 'bots.choose_channel'
      : peerType.kind === 'group' ? 'bots.choose_group' : 'bots.choose_user';
    const dialog = await ForwardPicker.open({
      titleKey,
      accept: (candidate) => matchesPeerType(candidate, peerType),
    });
    if (!dialog) return false;
    try {
      const peer = dialog.username ? `@${dialog.username}` : dialog.id;
      await OutgoingMessages.track(
        { sessionId: ctx.sessionId, dialogId: ctx.dialog.id, message: { type: 'service', action_type: 'requested_peer' } },
        WebSocketManager.sendRequestedPeers(ctx.sessionId, ctx.target, message.id, button.button_id, [peer])
      );
      return true;
    } catch (error) {
      Toast.fromError(error, { titleKey: 'bots.request_peer_failed' });
      return false;
    }
  }

  /** Whether `dialog` is a peer a `request_peer` button accepts. */
  function matchesPeerType(dialog, peerType) {
    if (!dialog) return false;
    const type = dialog.type || dialog.peer_type;
    const isAdmin = dialog.creator === true || (dialog.admin_rights && typeof dialog.admin_rights === 'object');
    switch (peerType.kind) {
      case 'user':
        if (type !== 'user' && type !== 'bot') return false;
        if (dialog.self === true) return false;
        if (peerType.bot === true && type !== 'bot') return false;
        if (peerType.bot === false && type === 'bot') return false;
        if (peerType.premium === true && dialog.premium !== true) return false;
        return true;
      case 'group':
        if (type !== 'group' && type !== 'supergroup') return false;
        if (peerType.forum === true && dialog.forum !== true) return false;
        break;
      case 'channel':
        if (type !== 'channel') return false;
        break;
      default:
        return false;
    }
    if (peerType.creator && dialog.creator !== true) return false;
    if (peerType.admin && !isAdmin) return false;
    if (peerType.has_username === true && !dialog.username) return false;
    if (peerType.has_username === false && dialog.username) return false;
    return true;
  }

  // ---------------------------------------------------------------------
  // Starting bots and their apps
  // ---------------------------------------------------------------------

  /**
   * Start the open bot chat: `/start` (or the deep-link parameter through
   * `messages.startBot`). A bot the account blocked is unblocked first.
   */
  async function startBot(startParam, options = {}) {
    const ctx = context();
    if (!ctx || !isBotDialog(ctx.dialog)) return false;
    try {
      if (options.unblock) {
        await WebSocketManager.unblockUser(ctx.sessionId, ctx.target);
      }
      if (startParam) {
        await OutgoingMessages.track(
          { sessionId: ctx.sessionId, dialogId: ctx.dialog.id, message: { text: '/start' } },
          WebSocketManager.startBot(ctx.sessionId, ctx.target, startParam)
        );
        return true;
      }
      return ChatManager.sendText('/start');
    } catch (error) {
      Toast.fromError(error, { titleKey: 'notifications.start_bot_failed' });
      return false;
    }
  }

  /** Send a bot command picked from the menu (`/cmd@bot` in a group). */
  function sendCommand(command, bot) {
    const ctx = context();
    if (!ctx || !command) return false;
    const name = String(command).replace(/^\//, '');
    const suffix = isGroupDialog(ctx.dialog) && bot && bot.username ? `@${bot.username}` : '';
    return ChatManager.sendText(`/${name}${suffix}`);
  }

  /** Open the web app of the bot's menu button. */
  function openMenuApp(bot, menuButton) {
    const ctx = context();
    if (!ctx || !menuButton || !menuButton.url) return;
    WebAppView.open({
      source: 'menu',
      bot,
      target: ctx.target,
      url: menuButton.url,
      title: botTitle(bot),
      privacyPolicyUrl: privacyPolicyUrl(),
    });
  }

  /**
   * Open a bot's main mini app (`t.me/<bot>?startapp=…`), asking once per
   * session before an app the user did not open from the bot's chat.
   */
  async function openMainApp(bot, startParam, mode) {
    WebAppView.open({ source: 'main', bot, title: botTitle(bot) });
  }

  /**
   * Open a direct-link mini app (`t.me/<bot>/<app>?startapp=…`): look it
   * up, ask the user (offering to let the bot write to them when the app
   * asks for that), then open it.
   */
  async function openDirectApp(bot, shortName, startParam, mode) {
    WebAppView.open({ source: 'app', bot, title: botTitle(bot) });
  }

  return {
    init,
    pressInline,
    pressReply,
    showAnswer,
    openLink,
    switchInline,
    startBot,
    sendCommand,
    openMenuApp,
    openMainApp,
    openDirectApp,
    botOf,
    matchesPeerType,
  };
})();

if (typeof window !== 'undefined') {
  window.BotActions = BotActions;
}
