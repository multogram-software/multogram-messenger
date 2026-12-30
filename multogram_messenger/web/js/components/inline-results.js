/**
 * Inline Results
 *
 * Inline mode of bots: typing `@bot query` in the composer asks that bot
 * for results (`get_inline_results`) and lists them over the composer —
 * a grid for media (`gallery`), a list for articles — and picking one sends
 * it to the open chat as "via @bot" (`send_inline_result`), replying to the
 * message the composer replies to.
 *
 * A username is looked up once (`get_entity_info`) to learn whether it is a
 * bot with inline mode; anything else is left alone, so a plain mention
 * never queries anybody. Queries are debounced while typing, and stale
 * answers (the text changed meanwhile) are dropped. More results load as
 * the list is scrolled to its end.
 *
 * Thumbnails of media results are Telegram files (`download_media`); a
 * thumbnail an article links to on the bot's own server is not fetched —
 * that request would leave this machine directly, outside the account's
 * proxy — and a lettered tile stands in for it.
 */
const InlineResults = (function () {
  const QUERY_DELAY = 400;
  const THUMB_CONCURRENCY = 3;
  const PATTERN = /^@([A-Za-z][A-Za-z0-9_]{2,31})\s([\s\S]*)$/;

  // `username(lower)` → Promise<{id, username, name} | null> (null: no inline bot).
  const botLookups = new Map();

  const state = {
    bot: null,
    query: '',
    queryId: null,
    nextOffset: '',
    gallery: false,
    results: [],
    index: -1,
    loading: false,
    sequence: 0,
    timer: null,
    thumbQueue: [],
    thumbsInFlight: 0,
  };

  const els = {};
  let observer = null;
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

  function init() {
    if (initialised) return;
    initialised = true;
    els.panel = document.getElementById('inline-results');
    els.input = document.getElementById('message-input');
    if (!els.panel || !els.input) return;

    els.input.addEventListener('input', schedule);
    const area = els.input.closest('.input-area');
    if (area) area.addEventListener('keydown', onKeyDown, true);
    els.panel.addEventListener('mousedown', (event) => event.preventDefault());
    els.panel.addEventListener('click', onClick);
    els.panel.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('account-changed', () => {
      botLookups.clear();
      hide();
    });
    document.addEventListener('mousedown', (event) => {
      if (!isOpen()) return;
      if (els.panel.contains(event.target) || els.input.contains(event.target)) return;
      hide();
    });
    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(onTilesVisible, { root: els.panel, rootMargin: '120px' });
    }
  }

  function isOpen() {
    return !!els.panel && !els.panel.classList.contains('hidden');
  }

  function account() {
    return typeof AccountsComponent !== 'undefined' ? AccountsComponent.getCurrentAccount() : null;
  }

  // ---------------------------------------------------------------------
  // Querying
  // ---------------------------------------------------------------------

  function schedule() {
    clearTimeout(state.timer);
    const match = els.input.value.match(PATTERN);
    if (!match || !ChatManager.currentDialog) {
      state.sequence += 1;
      hide();
      return;
    }
    const username = match[1];
    const query = match[2];
    state.timer = setTimeout(() => run(username, query), QUERY_DELAY);
  }

  async function run(username, query) {
    const current = account();
    if (!current || !current.session_id || !ChatManager.currentDialog) return;
    const sequence = ++state.sequence;
    const bot = await lookupBot(current.session_id, username);
    if (sequence !== state.sequence) return;
    if (!bot) {
      hide();
      return;
    }
    state.loading = true;
    renderLoading(bot);
    try {
      const response = await WebSocketManager.getInlineResults(current.session_id, {
        bot: `@${bot.username}`,
        target: ChatManager.currentDialog.id,
        query,
      });
      if (sequence !== state.sequence) return;
      const answer = unwrap(response);
      Object.assign(state, {
        bot,
        query,
        queryId: answer.query_id || null,
        nextOffset: answer.next_offset || '',
        gallery: answer.gallery === true,
        results: Array.isArray(answer.results) ? answer.results : [],
        switchPm: answer.switch_pm || null,
        index: -1,
      });
      render();
    } catch (error) {
      if (sequence !== state.sequence) return;
      // A bot that is slow or refuses the query just shows nothing.
      console.warn('Inline query failed:', error && (error.code || error.message));
      hide();
    } finally {
      if (sequence === state.sequence) state.loading = false;
    }
  }

  /** Resolve `@username` once: the bot with inline mode, or `null`. */
  function lookupBot(sessionId, username) {
    const key = `${sessionId}:${username.toLowerCase()}`;
    if (!botLookups.has(key)) {
      botLookups.set(key, WebSocketManager.getEntityInfo(sessionId, `@${username}`)
        .then((response) => {
          const info = unwrap(response);
          if (!info || info.bot !== true || info.bot_inline !== true) return null;
          const name = [info.first_name, info.last_name].filter(Boolean).join(' ');
          return { id: info.id, username: info.username || username, name };
        })
        .catch(() => {
          botLookups.delete(key);
          return null;
        }));
    }
    return botLookups.get(key);
  }

  async function loadMore() {
    if (state.loading || !state.nextOffset || !state.bot) return;
    const current = account();
    if (!current || !current.session_id || !ChatManager.currentDialog) return;
    const sequence = state.sequence;
    state.loading = true;
    try {
      const response = await WebSocketManager.getInlineResults(current.session_id, {
        bot: `@${state.bot.username}`,
        target: ChatManager.currentDialog.id,
        query: state.query,
        offset: state.nextOffset,
      });
      if (sequence !== state.sequence) return;
      const answer = unwrap(response);
      const more = Array.isArray(answer.results) ? answer.results : [];
      state.queryId = answer.query_id || state.queryId;
      state.nextOffset = answer.next_offset || '';
      const start = state.results.length;
      state.results = state.results.concat(more);
      appendItems(more, start);
    } catch (_) {
      state.nextOffset = '';
    } finally {
      if (sequence === state.sequence) state.loading = false;
    }
  }

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------

  function hide() {
    if (!els.panel) return;
    els.panel.classList.add('hidden');
    els.panel.innerHTML = '';
    state.results = [];
    state.index = -1;
    state.thumbQueue = [];
  }

  function header(bot) {
    const head = document.createElement('div');
    head.className = 'inline-results-header';
    const name = document.createElement('span');
    name.className = 'inline-results-bot';
    name.textContent = `@${bot.username}`;
    head.appendChild(name);
    return head;
  }

  function renderLoading(bot) {
    if (state.results.length && state.bot && state.bot.username === bot.username) {
      els.panel.classList.add('is-loading');
      return;
    }
    els.panel.innerHTML = '';
    els.panel.appendChild(header(bot));
    const loading = document.createElement('div');
    loading.className = 'inline-results-loading';
    loading.innerHTML = '<div class="spinner"></div>';
    els.panel.appendChild(loading);
    els.panel.classList.remove('hidden');
  }

  function render() {
    els.panel.classList.remove('is-loading');
    els.panel.innerHTML = '';
    state.thumbQueue = [];
    if (observer) observer.disconnect();
    els.panel.appendChild(header(state.bot));

    if (state.switchPm && state.switchPm.text) {
      const pm = document.createElement('button');
      pm.type = 'button';
      pm.className = 'inline-results-switch';
      pm.dataset.action = 'switch-pm';
      pm.textContent = state.switchPm.text;
      els.panel.appendChild(pm);
    }

    if (!state.results.length) {
      const empty = document.createElement('div');
      empty.className = 'inline-results-empty';
      empty.textContent = tr('bots.inline_no_results');
      els.panel.appendChild(empty);
    } else {
      const list = document.createElement('div');
      list.className = state.gallery ? 'inline-results-grid' : 'inline-results-list';
      els.panel.appendChild(list);
      els.list = list;
      appendItems(state.results, 0);
    }
    els.panel.classList.remove('hidden');
    els.panel.scrollTop = 0;
  }

  function appendItems(items, start) {
    if (!els.list) return;
    items.forEach((result, offset) => {
      const index = start + offset;
      const item = state.gallery ? buildTile(result, index) : buildRow(result, index);
      els.list.appendChild(item);
    });
  }

  function mediaOf(result) {
    return result.photo || result.document || null;
  }

  /**
   * What a result will look like once sent, as far as the result tells: its
   * media kind, or the title of an article — the dialog list shows it until
   * the message itself arrives.
   */
  function messageOf(result) {
    if (result.photo) return { media_type: 'photo' };
    if (result.document) return { media_type: result.type || 'document' };
    return { text: result.title || result.description || '' };
  }

  function buildTile(result, index) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'inline-result-tile';
    tile.dataset.index = String(index);
    tile.title = result.title || '';
    const media = mediaOf(result);
    const preview = media && media.inline_thumb_hex && typeof MediaUtils !== 'undefined'
      ? MediaUtils.inlineThumbToDataUrl(media.inline_thumb_hex)
      : null;
    if (preview) tile.style.backgroundImage = `url("${preview}")`;
    if (media) queueThumb(tile, media);
    else tile.appendChild(letterTile(result));
    return tile;
  }

  function buildRow(result, index) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'inline-result-row';
    row.dataset.index = String(index);

    const thumb = document.createElement('div');
    thumb.className = 'inline-result-thumb';
    const media = mediaOf(result);
    if (media) queueThumb(thumb, media);
    else thumb.appendChild(letterTile(result));

    const text = document.createElement('div');
    text.className = 'inline-result-text';
    const title = document.createElement('div');
    title.className = 'inline-result-title';
    title.textContent = result.title || result.description || result.type;
    const description = document.createElement('div');
    description.className = 'inline-result-description';
    description.textContent = result.description || (result.url || '');
    text.append(title, description);
    row.append(thumb, text);
    return row;
  }

  function letterTile(result) {
    const letter = document.createElement('span');
    letter.className = 'inline-result-letter';
    const source = String(result.title || result.description || result.type || '?').trim();
    letter.textContent = Array.from(source)[0] ? Array.from(source)[0].toUpperCase() : '?';
    return letter;
  }

  // ---------------------------------------------------------------------
  // Thumbnails (Telegram files only), loaded as they scroll into view
  // ---------------------------------------------------------------------

  function queueThumb(host, media) {
    host._inlineMedia = media;
    if (observer) observer.observe(host);
    else enqueue(host);
  }

  function onTilesVisible(entries) {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      enqueue(entry.target);
    });
  }

  function enqueue(host) {
    state.thumbQueue.push(host);
    pumpThumbs();
  }

  function pumpThumbs() {
    while (state.thumbsInFlight < THUMB_CONCURRENCY && state.thumbQueue.length) {
      const host = state.thumbQueue.shift();
      if (!host.isConnected) continue;
      state.thumbsInFlight += 1;
      loadThumb(host).finally(() => {
        state.thumbsInFlight -= 1;
        pumpThumbs();
      });
    }
  }

  async function loadThumb(host) {
    const current = account();
    const media = host._inlineMedia;
    if (!current || !current.session_id || !media) return;
    try {
      const response = await WebSocketManager.downloadMedia(current.session_id, { media, thumbSize: 'small' });
      const result = unwrap(response);
      const src = result.encoding === 'base64' && result.data
        ? `data:${result.mime || 'image/jpeg'};base64,${result.data}`
        : result.media_url;
      if (!src || !host.isConnected) return;
      if (/^video\//.test(String(result.mime || ''))) {
        const video = document.createElement('video');
        video.muted = true;
        video.loop = true;
        video.autoplay = true;
        video.playsInline = true;
        video.src = src;
        host.appendChild(video);
      } else {
        host.style.backgroundImage = `url("${src}")`;
      }
      host.classList.add('is-loaded');
    } catch (_) {
      // The tile keeps its blurred preview.
    }
  }

  // ---------------------------------------------------------------------
  // Picking
  // ---------------------------------------------------------------------

  function onClick(event) {
    const pm = event.target.closest('[data-action="switch-pm"]');
    if (pm) {
      openBotWithStart();
      return;
    }
    const item = event.target.closest('[data-index]');
    if (!item) return;
    send(Number(item.dataset.index));
  }

  function onScroll() {
    if (!state.nextOffset || state.loading) return;
    const panel = els.panel;
    if (panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 160) loadMore();
  }

  function onKeyDown(event) {
    if (!isOpen() || !state.results.length) return;
    const count = state.results.length;
    const columns = state.gallery ? galleryColumns() : 1;
    let step = 0;
    if (event.key === 'ArrowDown') step = columns;
    else if (event.key === 'ArrowUp') step = -columns;
    else if (state.gallery && event.key === 'ArrowRight' && state.index >= 0) step = 1;
    else if (state.gallery && event.key === 'ArrowLeft' && state.index >= 0) step = -1;
    if (step) {
      event.preventDefault();
      event.stopPropagation();
      const next = state.index < 0 ? 0 : Math.max(0, Math.min(count - 1, state.index + step));
      highlight(next);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      state.sequence += 1;
      hide();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && state.index >= 0) {
      event.preventDefault();
      event.stopPropagation();
      send(state.index);
    }
  }

  function galleryColumns() {
    const first = els.list && els.list.firstElementChild;
    if (!first) return 1;
    return Math.max(1, Math.round(els.list.clientWidth / first.getBoundingClientRect().width));
  }

  function highlight(index) {
    state.index = index;
    if (!els.list) return;
    Array.from(els.list.children).forEach((node, i) => {
      node.classList.toggle('is-active', i === index);
      if (i === index) node.scrollIntoView({ block: 'nearest' });
    });
  }

  async function send(index) {
    const result = state.results[index];
    const current = account();
    const dialog = ChatManager.currentDialog;
    if (!result || !state.queryId || !current || !current.session_id || !dialog) return;
    const replyTo = ChatManager.replyContext && ChatManager.replyContext.msg_id;
    const queryId = state.queryId;
    state.sequence += 1;
    hide();
    ChatManager.clearInput();
    if (typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }
    // The result comes back as a new message; be at the end to see it land.
    ChatManager.scrollToBottom();
    try {
      await OutgoingMessages.track(
        { sessionId: current.session_id, dialogId: dialog.id, message: messageOf(result) },
        WebSocketManager.sendInlineResult(current.session_id, dialog.id, queryId, result.id, { replyTo })
      );
    } catch (error) {
      Toast.fromError(error, { titleKey: 'bots.inline_send_failed' });
    }
  }

  /** The bot asked to be set up first: open its chat with START. */
  async function openBotWithStart() {
    const bot = state.bot;
    const param = state.switchPm && state.switchPm.start_param;
    state.sequence += 1;
    hide();
    ChatManager.clearInput();
    if (!bot) return;
    await ChatManager.openPeer(bot.id);
    if (typeof BotComposer !== 'undefined' && ChatManager.currentDialog) {
      BotComposer.setPendingStart(ChatManager.currentDialog.id, param || '');
    }
  }

  return { init, hide, isOpen };
})();

if (typeof window !== 'undefined') {
  window.InlineResults = InlineResults;
}
