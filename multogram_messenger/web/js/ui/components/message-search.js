/**
 * Message Search Component
 *
 * In-chat search overlay shown on top of `#center-panel` whenever
 * the user clicks `.search-messages-btn` in the chat header. Issues
 * `search_messages` requests against the dedicated Telegram socket
 * and renders a paginated, debounced result list. Clicking a result
 * jumps to the corresponding message in the messages list (or loads
 * around it when the message is not currently mounted).
 */
const MessageSearch = (function () {
  const DEBOUNCE_MS = 350;
  const PAGE_SIZE = 25;

  const FILTERS = [
    { id: 'all', label: 'All', i18n: 'search.filter_all' },
    { id: 'photo', label: 'Photos', i18n: 'search.filter_photos' },
    { id: 'video', label: 'Videos', i18n: 'search.filter_videos' },
    { id: 'document', label: 'Files', i18n: 'search.filter_files' },
    { id: 'url', label: 'Links', i18n: 'search.filter_links' },
    { id: 'voice', label: 'Voice', i18n: 'search.filter_voice' },
    { id: 'music', label: 'Music', i18n: 'search.filter_music' },
  ];

  function tr(key, fallback, params) {
    if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const value = I18n.t(key, params || {});
      if (value && value !== key) return value;
    }
    return fallback;
  }

  const state = {
    visible: false,
    query: '',
    filter: 'all',
    loading: false,
    hasMore: false,
    totalCount: 0,
    results: [],
    debounceTimer: null,
    currentRequestId: 0,
    currentDialogId: null,
    panel: null,
    elements: {},
    // Mobile view-restore flag — `show()` flips the shell to the
    // dialogs view so the panel is on screen; `hide()` flips it back.
    wasInChatView: false,
    // Handle for the deferred panel-hide on mobile. Hiding the panel
    // is delayed until the chat-panel slide finishes so the dialogs
    // underneath are never visible through the gap. A rapid reopen
    // cancels this timer (same pattern as ContextMenu).
    hideTimeout: null,
  };

  // Slide transition duration on mobile (center / right panels). Has
  // to match the `transition: transform 0.24s` rule in `responsive.css`
  // so the deferred panel-hide lines up with the chat-panel arriving
  // fully on screen. The small extra margin absorbs scheduling jitter.
  const MOBILE_SLIDE_MS = 260;

  /**
   * Mount the panel skeleton inside `#center-panel` (lazy — only the
   * first call creates DOM).
   */
  function ensurePanel() {
    if (state.panel) return state.panel;

    const center = document.getElementById('center-panel');
    if (!center) return null;

    const panel = document.createElement('div');
    panel.className = 'message-search-panel hidden';
    panel.id = 'message-search-panel';
    panel.innerHTML = `
      <div class="message-search-header">
        <button type="button" class="message-search-close" aria-label="Close search" data-i18n-aria-label="search.close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
        </button>
        <div class="message-search-input-wrap">
          <svg class="message-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M15.5 14h-.79l-.28-.27C15.41 12.59 16 11.11 16 9.5 16 5.91 13.09 3 9.5 3S3 5.91 3 9.5 5.91 16 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
          </svg>
          <input type="text" class="message-search-input" placeholder="Search messages" data-i18n-placeholder="search.placeholder" autocomplete="off" spellcheck="false" />
          <button type="button" class="message-search-clear hidden" aria-label="Clear" data-i18n-aria-label="tooltip.clear">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
          </button>
        </div>
      </div>
      <div class="message-search-filters" role="tablist"></div>
      <div class="message-search-status"></div>
      <div class="message-search-results" role="list"></div>
      <div class="message-search-footer hidden">
        <button type="button" class="message-search-load-more" data-i18n="search.load_more"></button>
      </div>
    `;

    center.appendChild(panel);
    if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
      I18n.translateTree(panel);
    }
    state.panel = panel;
    state.elements = {
      input: panel.querySelector('.message-search-input'),
      clear: panel.querySelector('.message-search-clear'),
      close: panel.querySelector('.message-search-close'),
      filters: panel.querySelector('.message-search-filters'),
      status: panel.querySelector('.message-search-status'),
      results: panel.querySelector('.message-search-results'),
      footer: panel.querySelector('.message-search-footer'),
      loadMore: panel.querySelector('.message-search-load-more'),
    };

    renderFilters();
    bindEvents();

    return panel;
  }

  function renderFilters() {
    state.elements.filters.innerHTML = '';
    FILTERS.forEach((filter) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'message-search-filter';
      button.dataset.filter = filter.id;
      button.textContent = tr(filter.i18n, filter.label);
      if (filter.i18n) button.setAttribute('data-i18n', filter.i18n);
      if (filter.id === state.filter) button.classList.add('active');
      button.addEventListener('click', () => {
        if (state.filter === filter.id) return;
        state.filter = filter.id;
        state.elements.filters.querySelectorAll('.message-search-filter').forEach((el) => {
          el.classList.toggle('active', el.dataset.filter === filter.id);
        });
        triggerSearch(true);
      });
      state.elements.filters.appendChild(button);
    });
  }

  function bindEvents() {
    state.elements.input.addEventListener('input', () => {
      const value = state.elements.input.value;
      state.query = value;
      state.elements.clear.classList.toggle('hidden', !value);
      clearTimeout(state.debounceTimer);
      state.debounceTimer = setTimeout(() => triggerSearch(true), DEBOUNCE_MS);
    });

    state.elements.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        clearTimeout(state.debounceTimer);
        triggerSearch(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        hide();
      }
    });

    state.elements.clear.addEventListener('click', () => {
      state.elements.input.value = '';
      state.query = '';
      state.elements.clear.classList.add('hidden');
      state.elements.input.focus();
      triggerSearch(true);
    });

    state.elements.close.addEventListener('click', () => hide());
    state.elements.loadMore.addEventListener('click', () => triggerSearch(false));
  }

  /**
   * Locate the dialog the search should run against. Falls back to
   * the active dialog inside ChatManager when the caller doesn't
   * supply one.
   */
  function getActiveDialog(dialog) {
    if (dialog) return dialog;
    if (typeof ChatManager !== 'undefined' && ChatManager.currentDialog) {
      return ChatManager.currentDialog;
    }
    return null;
  }

  function show(dialog) {
    const target = getActiveDialog(dialog);
    if (!target) return;

    ensurePanel();

    // A rapid reopen (close → reopen within the slide window) must
    // cancel the pending hide-cleanup so the freshly-shown panel does
    // not get `.hidden` slapped on it ~260ms later.
    if (state.hideTimeout != null) {
      clearTimeout(state.hideTimeout);
      state.hideTimeout = null;
    }

    state.currentDialogId = target.id;
    state.elements.input.value = '';
    state.query = '';
    state.elements.clear.classList.add('hidden');
    setStatus(tr('search.search_in', `Search in “${target.title || 'chat'}”`, { title: target.title || tr('search.this_chat', 'chat') }));
    state.results = [];
    state.totalCount = 0;
    state.hasMore = false;
    renderResults();
    state.elements.footer.classList.add('hidden');
    state.panel.classList.remove('hidden');
    state.visible = true;

    // The panel is mounted inside `#center-panel`. On the mobile
    // single-view stack the center-panel is hidden behind the chat
    // panel whenever the user is in chat view — the search trigger
    // sits on the chat header, so the user lands in chat view. Flip
    // the shell to the dialogs view so the panel is on screen, and
    // remember to flip back on `hide()`. No-op on desktop.
    state.wasInChatView = false;
    if (typeof MessengerApp !== 'undefined' && MessengerApp.mobile && MessengerApp.mobile.isActive) {
      const appEl = MessengerApp.mobile.appEl;
      if (appEl && appEl.getAttribute('data-view') === 'chat') {
        state.wasInChatView = true;
        MessengerApp.setMobileView('dialogs');
      }
    }

    setTimeout(() => state.elements.input.focus(), 50);
  }

  function hide() {
    if (!state.panel) return;
    state.visible = false;
    clearTimeout(state.debounceTimer);

    const restoreView =
      state.wasInChatView &&
      typeof MessengerApp !== 'undefined' &&
      MessengerApp.mobile && MessengerApp.mobile.isActive &&
      typeof MessengerApp.setMobileView === 'function';
    state.wasInChatView = false;

    if (restoreView) {
      // Mobile path. Trigger the slide back to chat first, but KEEP
      // the search panel mounted and visible — it acts as an opaque
      // mask over the dialogs while the chat panel slides over it
      // from the right. Without this hand-off the dialogs underneath
      // flash through the gap between `display: none` (instant) and
      // the chat panel finishing its slide (~240ms).
      MessengerApp.setMobileView('chat');
      if (state.hideTimeout != null) clearTimeout(state.hideTimeout);
      state.hideTimeout = setTimeout(() => {
        state.hideTimeout = null;
        // Bail out if a fresh `show()` already revealed the panel
        // again — in that case `state.visible` is true and adding
        // `.hidden` would tear down the freshly-mounted UI.
        if (!state.visible) state.panel.classList.add('hidden');
      }, MOBILE_SLIDE_MS);
    } else {
      // Desktop / mobile-dialogs-without-restore: nothing covers the
      // panel after we remove it, so a direct `display: none` is fine.
      state.panel.classList.add('hidden');
    }
  }

  function isOpen() {
    return state.visible === true;
  }

  function setStatus(message, variant) {
    if (!state.elements.status) return;
    state.elements.status.textContent = message || '';
    state.elements.status.dataset.variant = variant || '';
  }

  /**
   * Resolve a stable Telegram target id (`@username` / phone /
   * numeric id) for the dialog the search is scoped to.
   */
  function resolveTarget(dialog) {
    if (!dialog) return null;
    if (dialog.username) return `@${dialog.username}`;
    if (dialog.phone) return dialog.phone;
    return dialog.id;
  }

  async function triggerSearch(reset) {
    if (!state.visible || !state.currentDialogId) return;

    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) {
      setStatus(tr('notifications.no_active_account', 'No active account'), 'error');
      return;
    }

    const dialog =
      (typeof ChatManager !== 'undefined' && ChatManager.currentDialog) || null;
    if (!dialog || dialog.id !== state.currentDialogId) {
      setStatus(tr('search.open_chat_first', 'Open a chat to search inside it'), 'warning');
      return;
    }

    const target = resolveTarget(dialog);
    if (!target) {
      setStatus(tr('search.cannot_resolve_target', 'Cannot resolve chat target'), 'error');
      return;
    }

    const trimmed = state.query.trim();
    const filter = state.filter === 'all' ? '' : state.filter;
    if (!trimmed && !filter) {
      state.results = [];
      state.totalCount = 0;
      state.hasMore = false;
      renderResults();
      state.elements.footer.classList.add('hidden');
      setStatus(tr('search.search_in', `Search in “${dialog.title || 'chat'}”`, { title: dialog.title || tr('search.this_chat', 'chat') }));
      return;
    }

    if (reset) {
      state.results = [];
      state.totalCount = 0;
      state.hasMore = false;
    }

    state.loading = true;
    setStatus(reset ? tr('search.searching', 'Searching…') : tr('search.loading_more', 'Loading more…'));

    const requestId = ++state.currentRequestId;

    const options = {
      query: trimmed,
      filter,
      limit: PAGE_SIZE,
    };
    if (!reset && state.results.length) {
      const last = state.results[state.results.length - 1];
      if (last && last.id) options.offset_id = last.id;
    }

    try {
      const response = await WebSocketManager.searchMessages(account.session_id, target, options);
      if (requestId !== state.currentRequestId) return;

      const result = unwrapResult(response);
      const messages = Array.isArray(result.messages) ? result.messages : [];
      state.totalCount = result.count != null ? result.count : state.totalCount;

      if (reset) {
        state.results = messages.slice();
      } else {
        state.results = state.results.concat(messages);
      }

      state.hasMore = messages.length >= options.limit;
      state.loading = false;

      renderResults();
      state.elements.footer.classList.toggle('hidden', !state.hasMore);

      if (state.results.length === 0) {
        setStatus(tr('search.no_results', 'No messages found'), 'empty');
      } else {
        const total = state.totalCount || state.results.length;
        setStatus(tr('search.matches_count', `${state.results.length} of ${total} matches`, { count: state.results.length, total }));
      }
    } catch (error) {
      if (requestId !== state.currentRequestId) return;
      console.error('Message search failed:', error);
      state.loading = false;
      // The status line is one row inside a narrow panel, so it carries
      // the presenter's one-sentence summary rather than protocol text.
      const reason = typeof ErrorPresenter !== 'undefined'
        ? ErrorPresenter.summary(error, { action: CONSTANTS.API_METHODS.SEARCH_MESSAGES })
        : null;
      setStatus(reason || tr('search.search_failed', 'Search failed'), 'error');
    }
  }

  /**
   * Pull the `result` block out of any of the response envelopes
   * accepted by the Telegram module.
   */
  function unwrapResult(response) {
    if (!response || typeof response !== 'object') return {};
    if (response.result) return response.result;
    if (response.data && response.data.result) return response.data.result;
    if (Array.isArray(response.messages)) return response;
    return response;
  }

  function renderResults() {
    const list = state.elements.results;
    list.innerHTML = '';

    state.results.forEach((message) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'message-search-item';
      item.dataset.messageId = message.id;
      item.dataset.date = message.date;

      const meta = document.createElement('div');
      meta.className = 'message-search-meta';

      const name = document.createElement('span');
      name.className = 'message-search-name';
      name.textContent = resolveAuthorName(message);
      meta.appendChild(name);

      const date = document.createElement('span');
      date.className = 'message-search-date';
      date.textContent = formatMessageDate(message.date);
      meta.appendChild(date);

      const preview = document.createElement('div');
      preview.className = 'message-search-preview';
      preview.innerHTML = renderPreview(message);

      item.appendChild(meta);
      item.appendChild(preview);

      item.addEventListener('click', () => jumpToMessage(message));
      list.appendChild(item);
    });
  }

  function resolveAuthorName(message) {
    if (message.from && (message.from.name || message.from.username)) {
      return message.from.name || `@${message.from.username}`;
    }
    if (message.peer && (message.peer.name || message.peer.username)) {
      return message.peer.name || `@${message.peer.username}`;
    }
    if (message.from_id) return `id ${message.from_id}`;
    return I18n.t('status.unknown');
  }

  function formatMessageDate(unixSeconds) {
    if (!unixSeconds) return '';
    return DateFormatter.relativeTime(unixSeconds);
  }

  function renderPreview(message) {
    const text = message.text || message.caption || '';
    const safe = escapeHtml(text);
    const query = state.query.trim();
    if (!query) return safe || mediaLabel(message);
    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const highlighted = safe.replace(new RegExp(escapedQuery, 'gi'), (match) => `<mark>${match}</mark>`);
    return highlighted || mediaLabel(message);
  }

  function mediaLabel(message) {
    if (!message) return '';
    if (Array.isArray(message.media) && message.media.length) {
      const type = message.media[0].type;
      switch (type) {
        case 'photo': return `📷 ${tr('media.photo', 'Photo')}`;
        case 'video': return `🎥 ${tr('media.video', 'Video')}`;
        case 'document': return `📄 ${tr('media.document', 'Document')}`;
        case 'voice': return `🎤 ${tr('media.voice', 'Voice message')}`;
        case 'audio': return `🎵 ${tr('media.audio', 'Audio')}`;
        default: return type ? `📦 ${type}` : '';
      }
    }
    return '';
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

  /**
   * Hand off to `ChatManager.jumpToMessage`, which owns the lookup
   * ladder (DOM → in-memory groups → centered slice fetch) and the
   * scroll/flash effect. Cross-dialog jumps are not relevant here
   * since the in-chat search is always scoped to the active dialog.
   */
  function jumpToMessage(message) {
    if (!message || message.id == null) return;
    if (typeof ChatManager === 'undefined' || typeof ChatManager.jumpToMessage !== 'function') return;

    hide();
    ChatManager.jumpToMessage(message.id);
  }

  return {
    show,
    hide,
    toggle(dialog) {
      if (state.visible) {
        hide();
      } else {
        show(dialog);
      }
    },
    isOpen,
  };
})();

if (typeof window !== 'undefined') {
  window.MessageSearch = MessageSearch;
}
