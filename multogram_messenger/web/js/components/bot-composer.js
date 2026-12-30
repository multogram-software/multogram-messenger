/**
 * Bot Composer
 *
 * Everything a bot adds around the composer of the open chat:
 *
 *   - menu button   — left of the input: the bot's command list ("Menu")
 *                     or its web app (a pill named by the bot);
 *   - commands      — the list the menu opens, and suggestions while
 *                     `/…` is typed;
 *   - reply keyboard — the keyboard the bot's latest message attached,
 *                     under the input, with a toggle to fold it away;
 *   - force reply   — the bot asking for an answer: the composer replies
 *                     to its message;
 *   - START         — a bot chat with no history (or one opened through a
 *                     `?start=` link, or a blocked bot: RESTART) shows a
 *                     start button instead of the composer;
 *   - intro         — "What can this bot do?" in an empty bot chat.
 *
 * State is per open chat and rebuilt from what `ChatManager` holds: the
 * bot's profile arrives with the entity info (`chat-entity-info`), the
 * keyboard is read off the loaded messages whenever they change.
 */
const BotComposer = (function () {
  // Reply keyboards the user folded away, by dialog: `dialogId → messageId`.
  const foldedKeyboards = new Map();
  // Force-reply requests already turned into a reply, by message key.
  const answeredForceReplies = new Set();
  // `?start=` parameters waiting for the user to press START, by dialog.
  const pendingStarts = new Map();

  const state = {
    dialog: null,
    info: null,
    botInfo: null,
    blocked: false,
    historyEmpty: false,
    keyboard: null,           // { message, markup }
    keyboardOpen: false,
    forceReply: null,         // { message, markup }
    commandsOpen: false,
    suggestion: { items: [], index: -1 },
  };

  const els = {};
  let initialised = false;

  function tr(key, params) {
    return typeof I18n !== 'undefined' ? I18n.t(key, params || {}) : key;
  }

  function init() {
    if (initialised) return;
    initialised = true;
    els.menuButton = document.getElementById('bot-menu-btn');
    els.menuLabel = document.getElementById('bot-menu-label');
    els.keyboardToggle = document.getElementById('bot-keyboard-toggle');
    els.keyboardPanel = document.getElementById('bot-reply-keyboard');
    els.commands = document.getElementById('bot-commands');
    els.startBar = document.getElementById('bot-start-bar');
    els.startButton = document.getElementById('bot-start-button');
    els.startLabel = document.getElementById('bot-start-label');
    els.input = document.getElementById('message-input');

    if (els.menuButton) els.menuButton.addEventListener('click', onMenuClick);
    if (els.keyboardToggle) els.keyboardToggle.addEventListener('click', () => setKeyboardOpen(!state.keyboardOpen, true));
    if (els.keyboardPanel) els.keyboardPanel.addEventListener('click', onKeyboardClick);
    if (els.commands) {
      els.commands.addEventListener('mousedown', (event) => event.preventDefault());
      els.commands.addEventListener('click', onCommandClick);
    }
    if (els.startButton) els.startButton.addEventListener('click', onStartClick);
    if (els.input) {
      els.input.addEventListener('input', updateSuggestions);
      // Capture on the pill so a picked suggestion wins over "Enter sends".
      const area = els.input.closest('.input-area');
      if (area) area.addEventListener('keydown', onInputKeyDown, true);
      els.input.addEventListener('blur', () => setTimeout(() => {
        if (!state.commandsOpen) hideCommands();
      }, 120));
    }
    document.addEventListener('mousedown', (event) => {
      if (!state.commandsOpen) return;
      if (els.commands.contains(event.target) || (els.menuButton && els.menuButton.contains(event.target))) return;
      hideCommands();
    });

    document.addEventListener('chat-entity-info', (event) => {
      const detail = event.detail || {};
      if (!state.dialog || detail.dialogId !== state.dialog.id) return;
      applyEntityInfo(detail.info || {});
    });

    if (typeof WebSocketManager !== 'undefined' && WebSocketManager.on) {
      WebSocketManager.on('update', (event) => onLiveUpdate(event && event.detail));
    }
    window.addEventListener('languageChanged', () => {
      renderMenuButton();
      renderKeyboard();
      renderStartBar();
    });
  }

  // ---------------------------------------------------------------------
  // Chat lifecycle (driven by ChatManager)
  // ---------------------------------------------------------------------

  function onChatOpened(dialog) {
    hideCommands();
    state.dialog = dialog || null;
    state.info = null;
    state.botInfo = null;
    state.blocked = false;
    state.historyEmpty = false;
    state.keyboard = null;
    state.keyboardOpen = false;
    state.forceReply = null;
    removeIntro();
    renderAll();
  }

  function onChatClosed() {
    onChatOpened(null);
  }

  /** The open chat's history came back empty (`true`) or with messages. */
  function onHistoryLoaded(empty) {
    state.historyEmpty = empty === true;
    renderStartBar();
    if (!state.historyEmpty) removeIntro();
  }

  /** Messages of the open chat were loaded, added, edited or removed. */
  function onMessagesChanged() {
    if (!state.dialog) return;
    if (state.historyEmpty && hasAnyMessage()) {
      state.historyEmpty = false;
      renderStartBar();
      removeIntro();
    }
    refreshKeyboard();
  }

  /** Remember a `?start=` parameter the user opened the bot with. */
  function setPendingStart(dialogId, startParam) {
    if (dialogId == null) return;
    pendingStarts.set(String(dialogId), String(startParam || ''));
    if (state.dialog && String(state.dialog.id) === String(dialogId)) renderStartBar();
  }

  function isBotChat() {
    const dialog = state.dialog;
    return !!dialog && (dialog.type === 'bot' || dialog.bot === true || (state.info && state.info.bot === true));
  }

  function currentBot() {
    const dialog = state.dialog;
    if (!dialog) return null;
    return {
      id: dialog.id,
      username: (state.info && state.info.username) || dialog.username || '',
      name: dialog.title || dialog.name || '',
    };
  }

  function applyEntityInfo(info) {
    state.info = info;
    state.blocked = info.blocked === true;
    state.botInfo = info.bot_info && typeof info.bot_info === 'object' ? info.bot_info : null;
    renderAll();
  }

  function renderAll() {
    renderMenuButton();
    renderStartBar();
    refreshKeyboard();
    if (state.historyEmpty) renderIntro();
  }

  function hasAnyMessage() {
    const groups = (typeof ChatManager !== 'undefined' && ChatManager.messageGroups) || [];
    return groups.some((group) => group && Array.isArray(group.messages) && group.messages.length > 0);
  }

  // ---------------------------------------------------------------------
  // Menu button and commands
  // ---------------------------------------------------------------------

  function commands() {
    return state.botInfo && Array.isArray(state.botInfo.commands) ? state.botInfo.commands : [];
  }

  function menuButton() {
    return state.botInfo && state.botInfo.menu_button ? state.botInfo.menu_button : { type: 'default' };
  }

  function renderMenuButton() {
    const button = els.menuButton;
    if (!button) return;
    const menu = menuButton();
    const isApp = isBotChat() && menu.type === 'web_app' && menu.url;
    const hasCommands = isBotChat() && commands().length > 0;
    const visible = isApp || hasCommands;
    button.classList.toggle('hidden', !visible);
    button.classList.toggle('is-web-app', !!isApp);
    if (!visible) return;
    const label = isApp ? (menu.text || tr('bots.open_app')) : tr('bots.menu');
    if (els.menuLabel) els.menuLabel.textContent = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-expanded', state.commandsOpen ? 'true' : 'false');
  }

  function onMenuClick(event) {
    event.preventDefault();
    const menu = menuButton();
    if (menu.type === 'web_app' && menu.url) {
      BotActions.openMenuApp(currentBot(), menu);
      return;
    }
    if (state.commandsOpen) {
      hideCommands();
    } else {
      showCommands(commands(), { fromMenu: true });
    }
  }

  function showCommands(list, options = {}) {
    const container = els.commands;
    if (!container || !list.length) {
      hideCommands();
      return;
    }
    const limit = CONSTANTS.BOTS.COMMAND_SUGGESTIONS_LIMIT;
    container.innerHTML = '';
    list.slice(0, limit).forEach((command, index) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'bot-command';
      row.dataset.index = String(index);
      row.setAttribute('role', 'option');
      const name = document.createElement('span');
      name.className = 'bot-command-name';
      name.textContent = `/${command.command}`;
      const description = document.createElement('span');
      description.className = 'bot-command-description';
      description.textContent = command.description || '';
      row.append(name, description);
      container.appendChild(row);
    });
    state.suggestion = { items: list.slice(0, limit), index: options.fromMenu ? -1 : 0 };
    highlightSuggestion();
    container.classList.remove('hidden');
    state.commandsOpen = true;
    renderMenuButton();
  }

  function hideCommands() {
    if (els.commands) els.commands.classList.add('hidden');
    state.commandsOpen = false;
    state.suggestion = { items: [], index: -1 };
    renderMenuButton();
  }

  function highlightSuggestion() {
    if (!els.commands) return;
    els.commands.querySelectorAll('.bot-command').forEach((row, index) => {
      const active = index === state.suggestion.index;
      row.classList.toggle('is-active', active);
      if (active) row.scrollIntoView({ block: 'nearest' });
    });
  }

  function onCommandClick(event) {
    const row = event.target.closest('.bot-command');
    if (!row) return;
    const command = state.suggestion.items[Number(row.dataset.index)];
    if (command) runCommand(command);
  }

  function runCommand(command) {
    hideCommands();
    if (els.input && /^\/\S*$/.test(els.input.value.trim())) {
      ChatManager.clearInput();
    }
    BotActions.sendCommand(command.command, currentBot());
  }

  /** Suggest the bot's commands while the input holds a bare `/prefix`. */
  function updateSuggestions() {
    if (!els.input || !isBotChat()) return;
    const match = els.input.value.match(/^\/([\w@]*)$/);
    if (!match) {
      if (state.commandsOpen && state.suggestion.index !== -1) hideCommands();
      else if (state.commandsOpen && els.input.value) hideCommands();
      return;
    }
    const prefix = match[1].toLowerCase();
    const list = commands().filter((command) => String(command.command).toLowerCase().startsWith(prefix));
    if (list.length) showCommands(list);
    else hideCommands();
  }

  function onInputKeyDown(event) {
    if (!state.commandsOpen || !state.suggestion.items.length) return;
    const count = state.suggestion.items.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const index = state.suggestion.index < 0 ? (step > 0 ? 0 : count - 1) : (state.suggestion.index + step + count) % count;
      state.suggestion.index = index;
      highlightSuggestion();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      hideCommands();
      return;
    }
    const picked = state.suggestion.items[state.suggestion.index];
    if (!picked) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      els.input.value = `/${picked.command} `;
      hideCommands();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      runCommand(picked);
    }
  }

  // ---------------------------------------------------------------------
  // Reply keyboard
  // ---------------------------------------------------------------------

  /** Messages of the open chat, newest first. */
  function messagesNewestFirst() {
    const groups = (typeof ChatManager !== 'undefined' && ChatManager.messageGroups) || [];
    const all = [];
    groups.forEach((group) => {
      if (group && Array.isArray(group.messages)) all.push(...group.messages);
    });
    return all
      .filter((message) => message && typeof message.id === 'number')
      .sort((a, b) => b.id - a.id);
  }

  function isGroupChat() {
    const type = state.dialog && (state.dialog.type || state.dialog.peer_type);
    return type === 'group' || type === 'supergroup' || type === 'chat';
  }

  /**
   * Whether a `selective` markup is meant for this account: in a group
   * it only is when the message mentions the account or replies to it.
   */
  function addressedToMe(message, markup) {
    if (!markup.selective || !isGroupChat()) return true;
    if (message.mentioned === true) return true;
    const replyId = message.reply_to_msg_id;
    if (!replyId) return false;
    const replied = ChatManager.findMessageById(Number(replyId));
    return !!(replied && replied.out);
  }

  /**
   * The reply keyboard in force: the newest incoming message that sets
   * one (a keyboard, a hide, or a force reply) and is addressed to the
   * account — the official applications' rule.
   */
  function resolveKeyboard() {
    for (const message of messagesNewestFirst()) {
      const markup = message.reply_markup;
      if (!markup || markup.type === 'inline' || message.out) continue;
      if (!addressedToMe(message, markup)) continue;
      if (markup.type === 'keyboard' && BotKeyboard.rowsOf(markup)) return { message, markup };
      if (markup.type === 'force_reply') return { message, markup, forceReply: true };
      return null; // hide
    }
    return null;
  }

  function refreshKeyboard() {
    const resolved = state.dialog ? resolveKeyboard() : null;
    const previous = state.keyboard;
    state.forceReply = resolved && resolved.forceReply ? resolved : null;
    state.keyboard = resolved && !resolved.forceReply ? resolved : null;

    if (state.forceReply) applyForceReply(state.forceReply);

    const dialogKey = state.dialog ? String(state.dialog.id) : '';
    if (!state.keyboard) {
      state.keyboardOpen = false;
    } else if (!previous || previous.message.id !== state.keyboard.message.id
               || JSON.stringify(previous.markup) !== JSON.stringify(state.keyboard.markup)) {
      // A keyboard shows itself, unless the user folded this very one.
      state.keyboardOpen = foldedKeyboards.get(dialogKey) !== state.keyboard.message.id;
    }
    renderKeyboard();
    refreshPlaceholder();
  }

  function renderKeyboard() {
    const panel = els.keyboardPanel;
    const toggle = els.keyboardToggle;
    if (!panel || !toggle) return;
    const keyboard = state.keyboard;
    toggle.classList.toggle('hidden', !keyboard);
    if (!keyboard) {
      panel.classList.add('hidden');
      panel.innerHTML = '';
      return;
    }
    const open = state.keyboardOpen;
    toggle.classList.toggle('is-open', open);
    const label = tr(open ? 'bots.keyboard_hide' : 'bots.keyboard_show');
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.dataset.tooltip = label;

    const signature = `${keyboard.message.id}:${JSON.stringify(keyboard.markup.rows)}`;
    if (panel.dataset.signature !== signature) {
      panel.innerHTML = '';
      const rendered = BotKeyboard.createReply(keyboard.markup);
      if (rendered) panel.appendChild(rendered);
      panel.dataset.signature = signature;
    }
    panel.classList.toggle('hidden', !open);
  }

  function setKeyboardOpen(open, byUser) {
    if (!state.keyboard) return;
    state.keyboardOpen = open;
    const dialogKey = state.dialog ? String(state.dialog.id) : '';
    if (byUser) {
      if (open) foldedKeyboards.delete(dialogKey);
      else foldedKeyboards.set(dialogKey, state.keyboard.message.id);
    }
    renderKeyboard();
  }

  async function onKeyboardClick(event) {
    const element = event.target.closest('.reply-keyboard-button');
    if (!element || !state.keyboard || BotKeyboard.isPending(element)) return;
    const position = BotKeyboard.positionOf(element);
    const keyboard = state.keyboard;
    const button = position && BotKeyboard.buttonAt(keyboard.markup, position.row, position.col);
    if (!button) return;
    BotKeyboard.setPending(element, true);
    let done = false;
    try {
      done = await BotActions.pressReply(keyboard.message, button);
    } finally {
      BotKeyboard.setPending(element, false);
    }
    // A one-time keyboard folds away once used; the toggle brings it back.
    if (done && keyboard.markup.single_use && state.keyboard === keyboard) {
      setKeyboardOpen(false, true);
    }
  }

  function applyForceReply(resolved) {
    const key = `${state.dialog.id}:${resolved.message.id}`;
    if (answeredForceReplies.has(key)) return;
    answeredForceReplies.add(key);
    if (typeof ContextMenuComponent === 'undefined' || !ContextMenuComponent.startReply) return;
    if (ChatManager.replyContext) return;
    ContextMenuComponent.startReply(resolved.message);
  }

  /** The composer placeholder the bot asked for, or `null`. */
  function inputPlaceholder() {
    const source = state.forceReply || (state.keyboard && state.keyboardOpen ? state.keyboard : null);
    const text = source && source.markup && source.markup.placeholder;
    return text ? String(text) : null;
  }

  function refreshPlaceholder() {
    if (!els.input || typeof ChatManager === 'undefined' || !ChatManager.resolveInputPlaceholder) return;
    els.input.setAttribute('placeholder', ChatManager.resolveInputPlaceholder(ChatManager.currentPermissions));
  }

  // ---------------------------------------------------------------------
  // START / RESTART
  // ---------------------------------------------------------------------

  function startState() {
    if (!isBotChat()) return null;
    const key = String(state.dialog.id);
    if (state.blocked) return { restart: true, param: pendingStarts.get(key) || '' };
    if (pendingStarts.has(key)) return { restart: false, param: pendingStarts.get(key) };
    if (state.historyEmpty) return { restart: false, param: '' };
    return null;
  }

  /** Whether the START bar stands in for the composer right now. */
  function blocksComposer() {
    return startState() !== null;
  }

  function renderStartBar() {
    const bar = els.startBar;
    if (!bar) return;
    const start = startState();
    bar.classList.toggle('hidden', !start);
    if (start && els.startLabel) {
      els.startLabel.textContent = tr(start.restart ? 'bots.restart' : 'bots.start');
    }
    if (typeof ChatManager !== 'undefined' && ChatManager.currentDialog === state.dialog && state.dialog) {
      if (start) ChatManager.hideMessageInput();
      else if (!ChatManager.currentPermissions || ChatManager.currentPermissions.canSend !== false) {
        ChatManager.showMessageInput();
      }
    }
  }

  async function onStartClick() {
    const start = startState();
    if (!start || !els.startButton || els.startButton.disabled) return;
    els.startButton.disabled = true;
    try {
      const done = await BotActions.startBot(start.param, { unblock: start.restart });
      if (!done) return;
      pendingStarts.delete(String(state.dialog.id));
      state.blocked = false;
      state.historyEmpty = false;
      removeIntro();
      renderStartBar();
    } finally {
      els.startButton.disabled = false;
    }
  }

  // ---------------------------------------------------------------------
  // Intro ("What can this bot do?")
  // ---------------------------------------------------------------------

  /**
   * Draw the bot's description into the empty chat. Returns `true` when
   * there is one to draw (the caller then skips its generic empty state).
   */
  function renderIntro() {
    if (!isBotChat() || !state.historyEmpty) return false;
    const description = state.botInfo && String(state.botInfo.description || '').trim();
    if (!description) return false;
    const host = ChatManager.getMessagesStateHost && ChatManager.getMessagesStateHost();
    if (!host) return false;
    if (typeof StateView !== 'undefined') StateView.clear(host);
    removeIntro();

    const root = document.createElement('div');
    // `state-view` lets the chat's own state handling clear it with the rest.
    root.className = 'state-view state-view-overlay bot-intro';
    const card = document.createElement('div');
    card.className = 'bot-intro-card';

    const media = state.botInfo.description_media;
    if (media && media.id) {
      const figure = document.createElement('div');
      figure.className = 'bot-intro-media';
      card.appendChild(figure);
      loadIntroMedia(figure, media, state.dialog.id);
    }
    const title = document.createElement('div');
    title.className = 'bot-intro-title';
    title.textContent = tr('bots.intro_title');
    const text = document.createElement('div');
    text.className = 'bot-intro-text';
    text.textContent = description;
    card.append(title, text);
    root.appendChild(card);
    host.appendChild(root);
    requestAnimationFrame(() => root.classList.add('state-view-visible'));
    return true;
  }

  function removeIntro() {
    document.querySelectorAll('.bot-intro').forEach((node) => node.remove());
  }

  async function loadIntroMedia(figure, media, dialogId) {
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return;
    const isVideo = media.type !== 'photo' && /^video\//.test(String(media.mime_type || ''));
    try {
      const response = await WebSocketManager.downloadMedia(account.session_id, {
        media,
        thumbSize: isVideo ? 'full' : 'medium',
      });
      if (!state.dialog || state.dialog.id !== dialogId) return;
      const result = (response && response.result) || response || {};
      const src = result.encoding === 'base64' && result.data
        ? `data:${result.mime || 'image/jpeg'};base64,${result.data}`
        : result.media_url;
      if (!src) return;
      let node;
      if (isVideo) {
        node = document.createElement('video');
        node.muted = true;
        node.loop = true;
        node.autoplay = true;
        node.playsInline = true;
      } else {
        node = document.createElement('img');
        node.alt = '';
      }
      node.src = src;
      figure.appendChild(node);
      figure.classList.add('is-loaded');
    } catch (error) {
      figure.remove();
    }
  }

  // ---------------------------------------------------------------------
  // Live updates
  // ---------------------------------------------------------------------

  function onLiveUpdate(detail) {
    if (!detail || !state.dialog || !state.botInfo) return;
    const data = detail.data || {};
    if (data.bot_id == null || String(data.bot_id) !== String(state.dialog.id)) return;
    if (detail.update_type === 'updateBotMenuButton' && data.menu_button) {
      state.botInfo = Object.assign({}, state.botInfo, { menu_button: data.menu_button });
      renderMenuButton();
    } else if (detail.update_type === 'updateBotCommands' && Array.isArray(data.commands)) {
      state.botInfo = Object.assign({}, state.botInfo, { commands: data.commands });
      renderMenuButton();
    }
  }

  return {
    init,
    onChatOpened,
    onChatClosed,
    onHistoryLoaded,
    onMessagesChanged,
    setPendingStart,
    renderIntro,
    blocksComposer,
    inputPlaceholder,
    botInfo: () => state.botInfo,
  };
})();

if (typeof window !== 'undefined') {
  window.BotComposer = BotComposer;
}
