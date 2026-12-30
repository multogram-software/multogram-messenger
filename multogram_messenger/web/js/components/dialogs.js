/**
 * Dialogs Component
 * Manages the list of conversations and related UI with optimized loading and updates.
 * Cache and API calls are keyed by `session_id` (Telegram session).
 */
const DialogsComponent = (function () {
  // Map<sessionId, Map<dialogId, dialogData>>
  const dialogsCache = new Map();
  // Map<sessionId, Array<filterSpec>> — raw `get_dialog_filters` payload
  const dialogFiltersCache = new Map();
  let currentDialogId = null;
  // Active folder identifier. `0` is reserved for the implicit "All
  // Chats" tab; positive ids reference user-defined folders from
  // `get_dialog_filters`; the synthetic `-1` is the server-side
  // archive (`folder_id=1`).
  let currentFilterId = 0;
  // Synthetic id used for the archive tab so it can coexist with real
  // user-defined folder ids in the same selection state.
  const ARCHIVED_FILTER_ID = -1;

  // Ranks of the list order (see `sortDialogs`): a pinned dialog takes its
  // pin position, every other one shares the last rank.
  const UNPINNED_RANK = Number.MAX_SAFE_INTEGER;
  const PINNED_UNRANKED = UNPINNED_RANK - 1;

  // Stamp of the latest activity seen here first — a live message, a send
  // — so dialogs active within the same second keep the order it happened in.
  let activitySequence = 0;
  // A `since` older than every stamp (see `mergeDialogSnapshot`): the newer
  // top message the list shows always wins.
  const BEFORE_ANY_ACTIVITY = -1;

  // Messages the account is sending, shown in their dialog's row until the
  // server confirms or refuses them (see `OutgoingMessages`):
  // Map<sessionId, Map<String(dialogId), Array<{ key, message, date, sequence }>>>
  const outgoingBySession = new Map();

  // Rows sliding to a new place in the list (see `animateRowMotion`).
  const ROW_MOTION = { id: 'dialog-row-motion', duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
  // Dialogs whose top message was deleted, waiting to be read again (see
  // `scheduleDialogResync`), and pin changes waiting for the list's head.
  const RESYNC_DELAY_MS = 500;
  const HEAD_REFRESH_DELAY_MS = 800;

  // Shared SVG icon markup used by both the initial-render template
  // path and the in-place patcher path so a pin/mute toggle round-trip
  // produces identical DOM.
  const PINNED_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
      '<path d="M16 12V4l1-1V1H7v2l1 1v8l-2 2v2h5.2v7h1.6v-7H18v-2z"/>' +
    '</svg>';
  const MUTED_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M13.73 21a2 2 0 0 1-3.46 0"/>' +
      '<path d="M18.63 13A17.89 17.89 0 0 1 18 8"/>' +
      '<path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/>' +
      '<path d="M18 8a6 6 0 0 0-9.33-5"/>' +
      '<line x1="1" y1="1" x2="23" y2="23"/>' +
    '</svg>';

  /**
   * Extract a list of dialogs from a `get_dialogs`-style response and
   * normalize field names so the renderer/cache can rely on a single
   * canonical shape.
   *
   * The new API returns `peer_id` / `peer_type` / `name` instead of
   * `id` / `type` / `title`; the most recent message timestamp also
   * lives inside `last_message.date`. The mapping below preserves the
   * original API fields and additionally exposes:
   *   - `id`    — numeric peer id (from `peer_id` or `id`)
   *   - `type`  — `'user' | 'bot' | 'group' | 'supergroup' | 'channel'`
   *   - `title` — display name (from `name` / `title`)
   *   - `date`  — last activity timestamp (top-level or last message)
   */
  function extractDialogs(response) {
    const raw = unwrapDialogs(response);
    if (!raw.length) return [];
    return raw
      .map((dialog) => normalizeDialog(dialog))
      // Skip rows with no `date` — these are stale stubs the server
      // sometimes echoes back (no top message, no last activity).
      // They cannot be ordered against the rest of the list and
      // would render as a row pinned to the bottom forever.
      .filter((dialog) => dialog && dialog.id != null && dialog.date > 0);
  }

  function unwrapDialogs(response) {
    if (!response) return [];
    if (Array.isArray(response)) return response;
    if (Array.isArray(response.dialogs)) return response.dialogs;
    if (response.result) {
      if (Array.isArray(response.result)) return response.result;
      if (Array.isArray(response.result.dialogs)) return response.result.dialogs;
    }
    if (response.data) {
      if (Array.isArray(response.data.dialogs)) return response.data.dialogs;
      if (response.data.result && Array.isArray(response.data.result.dialogs)) {
        return response.data.result.dialogs;
      }
    }
    return [];
  }

  function normalizeDialog(dialog) {
    if (!dialog || typeof dialog !== 'object') return null;

    const id = dialog.id != null ? dialog.id : dialog.peer_id;
    const title = dialog.title || dialog.name || '';
    const date = dialog.date || (dialog.last_message && dialog.last_message.date) || 0;

    let type = dialog.type;
    if (!type) {
      if (dialog.peer_type === 'user') {
        type = dialog.bot ? 'bot' : 'user';
      } else if (dialog.peer_type === 'channel') {
        type = dialog.megagroup ? 'supergroup' : 'channel';
      } else if (dialog.peer_type === 'chat') {
        type = 'group';
      } else {
        type = dialog.peer_type || 'user';
      }
    }

    return Object.assign({}, dialog, {
      id,
      title,
      type,
      date,
      bot: dialog.bot === true || type === 'bot',
      // Keep originals available for components that need them.
      peer_id: dialog.peer_id != null ? dialog.peer_id : id,
      peer_type: dialog.peer_type || (type === 'bot' ? 'user' : type),
    });
  }

  // Search state
  let isSearchActive = false;
  let currentSearchQuery = '';
  let searchResults = null;
  // Tracks the in-flight search so the helpers below can decide
  // whether their async result is still relevant. Lives at module
  // scope because both `performGlobalSearch` and `performLocalSearch`
  // need to read/write it from outside `setup()`.
  let currentSearchRequest = null;
  let searchTimeout = null;

  // Loading state
  let currentDialogRequest = null;
  let currentMessagesRequest = null;
  let dialogsLoadingMore = false;
  let dialogsHasMore = true;
  // Cursor returned by the previous `get_dialogs` page, plugged
  // straight back into the next request — `{ offset_date, offset_id,
  // offset_peer }`. `null` at the head of the list.
  let dialogsNextOffset = null;

  // DOM Elements
  const dialogsContainer = document.getElementById('dialogs-container');
  const dialogsList = document.getElementById('dialogs-list');
  const dialogsSearch = document.getElementById('dialogs-search');
  const dialogsStats = document.getElementById('dialogs-stats');
  const dialogsFilter = document.getElementById('dialogs-filter');

  // Floating overlay shown while older dialogs are paged in. Same
  // visual treatment as `#loading-indicator` in `.messages-container`
  // — position is owned by CSS, JS only toggles `style.display`.
  let dialogsLoadingIndicator = document.getElementById('dialogs-loading-indicator');

  /**
   * Setup event listeners and initialize component
   */
  function setup() {
    if (!dialogsLoadingIndicator) {
      dialogsLoadingIndicator = document.getElementById('dialogs-loading-indicator');
    }

    // Setup search with debounce
    dialogsSearch.addEventListener('input', (e) => {
      const query = e.target.value;

      // Clear previous timeout
      clearTimeout(searchTimeout);

      // Cancel previous search request
      if (currentSearchRequest) {
        currentSearchRequest.cancelled = true;
      }

      // Set new timeout for debouncing
      searchTimeout = setTimeout(() => {
        // Always use current input value, not the value from event
        const currentQuery = dialogsSearch.value;
        searchDialogs(currentQuery);
      }, 300);
    });

    function searchDialogs(query) {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (!currentAccount || !currentAccount.session_id) return;

      if (!query || query.trim() === '') {
        console.log('🔍 Search query empty, clearing search state');
        clearSearchState();
        renderDialogs();
        return;
      }

      isSearchActive = true;
      currentSearchQuery = query.trim();

      console.log('🔍 Searching dialogs with query:', query);

      const requestId = Date.now() + Math.random();
      currentSearchRequest = { id: requestId, cancelled: false };

      const isGlobalSearch = query.startsWith('@') || query.length >= 3;

      if (isGlobalSearch) {
        performGlobalSearch(query, currentAccount, requestId);
      } else {
        performLocalSearch(query, currentAccount, requestId);
      }
    }

    // Folder tabs are rendered dynamically from `get_dialog_filters`;
    // a delegated handler keeps the binding stable across re-renders.
    if (dialogsFilter) {
      dialogsFilter.addEventListener('click', (event) => {
        const button = event.target.closest('.filter-btn');
        if (!button || !dialogsFilter.contains(button)) return;
        const rawId = button.dataset.filterId;
        if (rawId == null) return;
        const filterId = parseInt(rawId, 10);
        if (Number.isFinite(filterId)) setFilter(filterId);
      });

      // Translate vertical wheel input to horizontal scroll so users
      // can reach off-screen folder tabs with a regular mouse wheel.
      // Native horizontal trackpad gestures (`deltaX`) keep their
      // direction; we only intercept the dominant-Y case to avoid
      // double-scrolling. `preventDefault` is required for the wheel
      // event to actually move the strip — hence `passive: false`.
      dialogsFilter.addEventListener(
        'wheel',
        (event) => {
          if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
          if (dialogsFilter.scrollWidth <= dialogsFilter.clientWidth) return;
          event.preventDefault();
          dialogsFilter.scrollLeft += event.deltaY;
        },
        { passive: false }
      );
    }

    // Setup scroll handlers for dialogs
    setupDialogsScrollHandler();

    document.addEventListener('account-changed', (e) => {
      console.log('Account changed, loading dialogs for session:', e.detail.session_id);
      handleAccountChange(e.detail);
    });

    // Same account, new session id (the server lost the old one): what the
    // list holds for the account moves to the new id.
    document.addEventListener('account-session-renewed', (e) => {
      const detail = e.detail || {};
      moveSessionEntry(dialogsCache, detail.previous_session_id, detail.session_id);
      moveSessionEntry(dialogFiltersCache, detail.previous_session_id, detail.session_id);
      moveSessionEntry(outgoingBySession, detail.previous_session_id, detail.session_id);
    });

    // A message the account sends shows in its dialog's row at once and
    // moves the dialog to the top (see `OutgoingMessages`).
    document.addEventListener('message-outgoing', (e) => {
      applyOutgoingMessage(e.detail || {});
    });

    // Nothing that happened while the connection was down reached the
    // live-updates stream: bring the list's head in line with the server.
    WebSocketManager.on('reconnected', () => {
      catchUpDialogs();
    });

    // Read marks of the open chat (ReadSync): what the user saw, at once,
    // and what the server confirmed. Telegram does not echo a session's
    // own marks back, so the badge follows from here.
    const onReadMark = (e) => {
      const detail = e.detail || {};
      applyReadUpTo(detail.accountId, detail.dialogId, detail.maxId, detail.remaining);
    };
    document.addEventListener('chat-seen', onReadMark);
    document.addEventListener('chat-read', onReadMark);

    // Rows carry generated wording — a service event's label, a media
    // name, "You:" — that `[data-i18n]` re-rendering cannot reach.
    window.addEventListener('languageChanged', () => {
      relabelDialogRows();
      updateDialogStats();
    });
    updateDialogStats();

    // A click on a ringed avatar opens the peer's stories instead of the
    // chat — captured here, before the row click below.
    if (dialogsList) {
      dialogsList.addEventListener(
        'click',
        (event) => {
          const avatarBox = event.target.closest('.dialog-avatar.story-ring');
          if (!avatarBox || typeof StoriesComponent === 'undefined') return;
          const row = avatarBox.closest('.dialog-item');
          const currentAccount = AccountsComponent.getCurrentAccount();
          const cache = currentAccount && currentAccount.session_id ? dialogsCache.get(currentAccount.session_id) : null;
          const dialog = row && cache ? cache.get(parseInt(row.dataset.id, 10)) : null;
          if (!dialog || !StoriesComponent.open(dialog.peer_type, dialog.id)) return;
          event.preventDefault();
          event.stopPropagation();
        },
        true
      );

      // One handler for every row, whichever path drew it.
      dialogsList.addEventListener('click', (event) => {
        const row = event.target.closest('.dialog-item');
        if (!row || !dialogsList.contains(row)) return;
        const dialogId = parseInt(row.dataset.id, 10);
        if (Number.isFinite(dialogId)) setCurrentDialog(dialogId);
      });
    }
    document.addEventListener('stories-changed', patchStoryRings);
    // Rows drawn while photos were off carry no photo marker, and the
    // other way round: the list is drawn again.
    document.addEventListener('avatar-mode-changed', () => {
      if (!isSearchMode()) renderDialogs();
    });

    // Live updates dispatched by `WebSocketManager.dispatchUpdate`.
    // Each event carries `{ session_id, update_type, data, ... }` for
    // a single parsed sub-update; the dialogs list patches itself
    // against the relevant types and falls back to a debounced head
    // refresh for the rest (channel posts, batched edits/deletes).
    WebSocketManager.on('update', (e) => {
      handleLiveUpdate(e.detail);
    });

    // Snapshot envelope sent by the backend right after subscribe
    // succeeds. We do not track `pts` / `seq` ourselves yet, so this
    // is a debug breadcrumb for now — kept as a hook for future
    // catch-up logic against `updates.getDifference`.
    WebSocketManager.on('updates-state', (e) => {
      if (CONSTANTS.APP.DEBUG) {
        console.log('📡 Updates state:', e.detail);
      }
    });

    // Legacy structured push events (`dialog_update` envelopes the
    // backend may still emit outside the live-updates pipeline).
    WebSocketManager.on('event', (e) => {
      const event = e.detail;
      if (event.type === 'dialog_update' && event.data && event.data.dialog) {
        updateDialog(event.data.dialog);
      }
    });
  }

  /**
   * Load older dialogs (pagination). Re-uses the cursor returned by
   * the previous page (`next_offset` triple) — no client-side guess
   * work, which is what the Android client does.
   */
  function loadOlderDialogs() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return Promise.resolve([]);
    if (dialogsLoadingMore || !dialogsHasMore) return Promise.resolve([]);
    if (!dialogsNextOffset) {
      console.log('📜 No pagination cursor — list is exhausted');
      return Promise.resolve([]);
    }

    return loadDialogs({ append: true, cursor: dialogsNextOffset });
  }

  /**
   * Setup scroll handler for dialogs list. Triggers older-page loads
   * when the viewport approaches the bottom, gated by a single rAF
   * tick + the in-flight / has-more flags — so even a fast wheel
   * spin can't queue up overlapping `get_dialogs` requests.
   *
   * Search mode disables paging entirely: the search renderer fully
   * replaces the list contents, and the scroll metric there refers
   * to results, not the cached dialog history.
   */
  function setupDialogsScrollHandler() {
    if (!dialogsList) return;

    // Trigger ~25% of the viewport before the very last row, so the
    // next page is already in flight when the user gets there. The
    // `loadOlderDialogs()` guards (in-flight, has-more, cursor) are
    // the actual throttle — this only avoids the wasted rAF check.
    const NEAR_END_RATIO = 0.25;
    const NEAR_END_MIN = 200;

    let frameQueued = false;

    const checkNearEnd = () => {
      frameQueued = false;
      if (dialogsLoadingMore || !dialogsHasMore || !dialogsNextOffset) return;
      if (isSearchMode()) return;

      const { scrollTop, scrollHeight, clientHeight } = dialogsList;
      if (scrollHeight <= clientHeight) return;

      const threshold = Math.max(NEAR_END_MIN, clientHeight * NEAR_END_RATIO);
      const distanceToBottom = scrollHeight - scrollTop - clientHeight;

      if (distanceToBottom <= threshold) {
        loadOlderDialogs().catch((error) => console.warn('⚠️ loadOlderDialogs failed:', error));
      }
    };

    dialogsList.addEventListener(
      'scroll',
      () => {
        if (frameQueued) return;
        frameQueued = true;
        requestAnimationFrame(checkNearEnd);
      },
      { passive: true }
    );
    console.log('📜 Dialogs scroll handler attached');
  }

  /**
   * Handle account change.
   *
   * Beyond the local cache reset and the `get_dialogs` head fetch,
   * this is also the lifecycle hook that arms (and re-arms after
   * account swaps) the live-updates push channel: any previously
   * subscribed sessions are dropped, then a fresh `subscribe_updates`
   * goes out for the new session. Subscriptions survive reconnects
   * automatically — `WebSocketManager` replays them on its own —
   * which is why we never re-subscribe from the connection events.
   */
  function handleAccountChange(accountDetail) {
    if (currentDialogRequest) {
      currentDialogRequest.cancelled = true;
    }
    if (currentMessagesRequest) {
      currentMessagesRequest.cancelled = true;
    }

    // Another account: the chat open on the previous one waits while this
    // one is checked for it (see `followOpenEntity`). The same account
    // picked again keeps its chat as it is.
    const accountChanged = accountDetail.id !== activeAccountId;
    activeAccountId = accountDetail.id;
    const holdToken =
      accountChanged && ChatManager.holdForAccountSwitch ? ChatManager.holdForAccountSwitch() : null;

    if (accountChanged) currentDialogId = null;
    currentFilterId = 0;
    dialogsHasMore = true;
    dialogsNextOffset = null;
    dialogsLoadingMore = false;

    const sessionId = accountDetail.session_id;
    if (!sessionId) {
      console.warn('⚠️ Account change without session_id, skipping dialogs reload');
      if (holdToken != null) ChatManager.closeAfterAccountSwitch(holdToken);
      return;
    }

    if (!dialogsCache.has(sessionId)) {
      dialogsCache.set(sessionId, new Map());
    }

    // Drop any prior subscriptions, then arm a fresh listener for the
    // new session. Both calls are fire-and-forget — a transient failure
    // on `subscribe_updates` should not block the dialogs from loading;
    // the user can still scroll, and the backend's reconnect path will
    // retry on its own. On hard failure the UI degrades to a manual
    // refresh (re-opening the dialog) without crashing.
    WebSocketManager.unsubscribeUpdates({ all: true }).catch(() => {
      // No subscriptions to drop, or session already gone — harmless.
    });
    WebSocketManager.subscribeUpdates(sessionId).catch((error) => {
      console.warn('⚠️ subscribe_updates failed:', error.message || error);
    });

    showDialogsLoading();

    // Fetch user-defined chat folders in parallel. They're optional —
    // a failure here just means the tab strip falls back to the
    // implicit "All Chats" + "Archived" pair.
    loadDialogFilters(sessionId).catch((error) => {
      console.warn('⚠️ Failed to load dialog filters:', error);
    });

    const account = AccountsComponent.getCurrentAccount();
    loadDialogs()
      .then(() => {
        console.log('✅ Dialogs loaded successfully');
      })
      .catch((error) => {
        console.error('❌ Failed to load dialogs:', error);
        showDialogsError(error);
      })
      .then(() => {
        if (holdToken != null) return followOpenEntity(holdToken, account);
        // Same account: the open chat stays, and so does its highlight.
        if (ChatManager.currentDialog) {
          currentDialogId = ChatManager.currentDialog.id;
          updateActiveDialogUI(currentDialogId);
        }
        return null;
      });
  }

  // Catalogue id of the account the list shows (see `handleAccountChange`).
  let activeAccountId = null;

  /**
   * After an account switch, open on the new account the chat that was
   * open on the previous one — when this account has it — or close the
   * view (see `ChatManager.holdForAccountSwitch`):
   *
   *   1. one of the account's dialogs in the list just loaded opens as it
   *      is (Saved Messages map to the account's own);
   *   2. a public chat (`@username`) is looked up by its username, two
   *      cheap requests: a channel or group the account belongs to opens
   *      with its real dialog, one it has not joined opens as a preview
   *      with the join bar; a private chat opens only when the account
   *      has a conversation with that user or bot;
   *   3. anything else is out of this account's reach — a private chat it
   *      never had, a private group it is not in, a ban — and the view
   *      closes with a short notice.
   *
   * A bare id is never looked up: for a peer the account does not know,
   * that walks its whole dialog list (dozens of requests, FLOOD_WAIT).
   * Every step re-checks that the view still waits on this switch: a
   * click on another chat or another switch meanwhile wins.
   */
  async function followOpenEntity(token, account) {
    const hold = ChatManager.accountSwitchHold;
    if (!hold || hold.token !== token || !account || !account.session_id) return;
    const entity = hold.entity;
    const stillHolding = () =>
      ChatManager.isHoldingForAccountSwitch(token) && AccountsComponent.getCurrentAccount() === account;
    const close = () => {
      if (!stillHolding()) return;
      ChatManager.closeAfterAccountSwitch(token);
      Toast.info({ messageKey: 'notifications.chat_not_on_account', params: { title: entity.title } });
    };

    // The chat was with this very account: here that id is its own Saved
    // Messages, another conversation altogether.
    if (!entity.self && account.tg_id != null && Number(entity.id) === Number(account.tg_id)) {
      close();
      return;
    }

    const targetId = entity.self ? Number(account.tg_id) : entity.id;
    const cache = dialogsCache.get(account.session_id);
    if (targetId != null && !Number.isNaN(targetId) && cache && cache.has(targetId)) {
      if (stillHolding()) setCurrentDialog(targetId);
      return;
    }
    if (entity.self) {
      if (stillHolding()) openSavedMessages();
      return;
    }
    if (!entity.username) {
      close();
      return;
    }

    const target = '@' + entity.username;
    try {
      const info = ChatManager.unwrapEntityInfo(await WebSocketManager.getEntityInfo(account.session_id, target));
      if (!stillHolding()) return;
      // The username may have moved to someone else since.
      if (!info || Number(info.id) !== Number(entity.id)) {
        close();
        return;
      }
      const type = info.type || entity.type;
      const privateChat = type === 'user' || type === 'bot' || type === 'private';
      const member = !privateChat && info.left !== true && info.kicked !== true;

      if (privateChat || member) {
        const dialog = await syncDialog(target);
        if (!stillHolding()) return;
        if (dialog && Number(dialog.id) === Number(entity.id) && cache && cache.has(dialog.id)) {
          setCurrentDialog(dialog.id);
          return;
        }
        if (privateChat) {
          close();
          return;
        }
      }
      if (info.kicked === true) {
        close();
        return;
      }
      // Not joined (or its dialog row is out of reach): a public preview.
      openSearchResult(entity.id, {
        type: entity.dialog.peer_type || 'channel',
        peer_type: entity.dialog.peer_type || 'channel',
        title: info.title || entity.title,
        username: info.username || entity.username,
        is_megagroup: info.megagroup === true || entity.type === 'supergroup',
        is_broadcast: info.broadcast === true || entity.type === 'channel',
        has_photo: info.has_photo === true,
      });
    } catch (error) {
      console.warn('⚠️ Could not look the open chat up on the new account:', error && error.message ? error.message : error);
      close();
    }
  }

  /**
   * Fetch the account's user-defined chat folders. The response
   * shape (`kind: 'default' | 'filter' | 'chatlist'`, plus
   * include/exclude/pinned peer triples and category flags) is what
   * the official Telegram client uses to render the tab strip above
   * the dialog list. We cache the raw spec per session and let
   * `applyClientFilter` filter the local dialog cache against it —
   * the server has no folder-aware `get_dialogs` mode, so all of the
   * matching happens here.
   */
  async function loadDialogFilters(sessionId) {
    if (!sessionId) return [];
    try {
      const response = await WebSocketManager.getDialogFilters(sessionId);
      const filters = extractDialogFilters(response);
      dialogFiltersCache.set(sessionId, filters);
      renderDialogFilters();
      // Prefetch peers referenced by the filters but absent from the
      // main `get_dialogs` page (typically muted bots / archived
      // channels in include-only filters). The official client uses
      // `messages.getPeerDialogs` for the same purpose; without it
      // the user-defined filter views render empty even though the
      // peers exist server-side. Run async — errors are non-fatal,
      // the filters still work for whatever peers happened to be in
      // the main dialog page.
      hydrateFilterPeers(sessionId, filters).catch((error) => {
        console.warn('⚠️ filter peer hydration failed:', error && error.message ? error.message : error);
      });
      return filters;
    } catch (error) {
      console.warn('⚠️ get_dialog_filters failed:', error.message || error);
      // Render the fallback strip so the user still sees "All Chats"
      // and the archive tab even when the API call fails.
      dialogFiltersCache.set(sessionId, []);
      renderDialogFilters();
      throw error;
    }
  }

  function extractDialogFilters(response) {
    const result = (response && response.result) || response || {};
    const raw = Array.isArray(result.filters) ? result.filters : [];
    return raw.filter((entry) => entry && typeof entry === 'object');
  }

  // Sessions that have already hydrated their filter peers — keeps
  // hot tab switches from reissuing the same `get_peer_dialogs` call
  // every time the user reopens the same account.
  const filterPeersHydratedSessions = new Set();

  // Per-session de-dupe so concurrent `setFilter` clicks don't
  // queue the same `get_peer_dialogs` more than once. Cleared once
  // the in-flight request resolves.
  const inflightPeerHydration = new Map();

  /**
   * Walk the filters spec, collect every distinct peer mentioned via
   * `include_peers` / `pinned_peers`, and resolve their dialog state
   * via `get_peer_dialogs`. Peers that already exist in `dialogsCache`
   * are skipped — they were returned by the main `get_dialogs` page
   * and need no extra round-trip.
   */
  async function hydrateFilterPeers(sessionId, filters, options = {}) {
    if (!sessionId || !Array.isArray(filters) || !filters.length) return [];
    if (typeof WebSocketManager === 'undefined' || typeof WebSocketManager.getPeerDialogs !== 'function') {
      return [];
    }
    if (!options.force && filterPeersHydratedSessions.has(sessionId)) return [];

    const cache = dialogsCache.get(sessionId) || new Map();
    const seen = new Set();
    const targets = [];
    filters.forEach((filter) => {
      if (!filter || typeof filter !== 'object') return;
      const sources = [filter.include_peers, filter.pinned_peers];
      sources.forEach((list) => {
        if (!Array.isArray(list)) return;
        list.forEach((descriptor) => {
          const target = buildPeerTarget(descriptor);
          if (!target) return;
          const key = peerKeyOfDescriptor(descriptor);
          if (!key || seen.has(key)) return;
          seen.add(key);
          // Skip peers already in cache — `get_dialogs` already
          // returned them, no need to refetch state we have.
          const numericId = Number(descriptor.peer_id);
          if (Number.isFinite(numericId) && cache.has(numericId)) return;
          targets.push(target);
        });
      });
    });

    if (!targets.length) {
      filterPeersHydratedSessions.add(sessionId);
      return [];
    }

    if (inflightPeerHydration.has(sessionId)) {
      return inflightPeerHydration.get(sessionId);
    }

    // The backend hard-caps each call at 100 peers — chunk longer
    // batches sequentially so every entry gets a chance to land in
    // the cache.
    const CHUNK = 100;
    const chunks = [];
    for (let i = 0; i < targets.length; i += CHUNK) {
      chunks.push(targets.slice(i, i + CHUNK));
    }

    const promise = (async () => {
      const dialogs = [];
      let anyChunkSucceeded = false;
      for (const chunk of chunks) {
        try {
          const response = await WebSocketManager.getPeerDialogs(sessionId, chunk);
          const fetched = extractDialogs(response);
          anyChunkSucceeded = true;
          if (fetched.length) {
            dialogs.push(...fetched);
            applyDialogRefresh(fetched);
          }
        } catch (error) {
          console.warn(
            '⚠️ get_peer_dialogs chunk failed:',
            error && error.message ? error.message : error
          );
        }
      }
      // Only mark the session as hydrated when at least one chunk
      // landed — a total failure (backend down / no resolvable
      // targets) leaves the flag unset so the next `setFilter` retry
      // re-issues the call instead of caching the failure.
      if (anyChunkSucceeded) filterPeersHydratedSessions.add(sessionId);
      return dialogs;
    })();

    inflightPeerHydration.set(sessionId, promise);
    try {
      return await promise;
    } finally {
      inflightPeerHydration.delete(sessionId);
    }
  }

  /**
   * Project a filter peer descriptor (`{peer_type, peer_id,
   * access_hash}` per the docs) into the shape `get_peer_dialogs`
   * expects. The backend also accepts bare ids and target strings,
   * but the descriptor form keeps `access_hash` available for peers
   * the resolver hasn't seen yet — required for muted bots /
   * archived channels that never appeared in the main dialogs page.
   */
  function buildPeerTarget(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') return null;
    if (descriptor.peer_id == null) return null;
    const target = {
      peer_type: descriptor.peer_type || '',
      peer_id: descriptor.peer_id,
    };
    if (descriptor.access_hash != null) target.access_hash = descriptor.access_hash;
    return target;
  }

  /**
   * Render the folder tab strip. Always emits the implicit "All
   * Chats" tab plus a synthetic "Archived" tab; user-defined filters
   * (kind `filter` / `chatlist`) slot in between, in the order the
   * server returned them.
   */
  function renderDialogFilters() {
    if (!dialogsFilter) return;

    const currentAccount = AccountsComponent.getCurrentAccount();
    const sessionId = currentAccount && currentAccount.session_id;
    const filters = (sessionId && dialogFiltersCache.get(sessionId)) || [];

    const tabs = [{ id: 0, kind: 'default', title: I18n.t('dialogs.all'), titleKey: 'dialogs.all' }];

    filters.forEach((filter) => {
      if (!filter || filter.kind === 'default') return;
      const id = Number(filter.id);
      if (!Number.isFinite(id) || id <= 0) return;
      const hasName = !!(filter.title && String(filter.title));
      tabs.push({
        id,
        kind: filter.kind || 'filter',
        title: hasName ? String(filter.title) : I18n.t('dialogs.folder_default', { id }),
        // Server-supplied folder names stay literal; only the
        // unnamed-folder fallback re-translates on language change.
        titleKey: hasName ? null : 'dialogs.folder_default',
        titleParams: hasName ? null : { id },
        emoticon: filter.emoticon || '',
      });
    });

    tabs.push({ id: ARCHIVED_FILTER_ID, kind: 'archived', title: I18n.t('dialogs.archived'), titleKey: 'dialogs.archived' });

    // If the previously selected folder no longer exists (filters
    // changed server-side) fall back to "All Chats" instead of
    // showing an orphaned cache against an unknown spec.
    if (!tabs.some((tab) => tab.id === currentFilterId)) {
      currentFilterId = 0;
    }

    dialogsFilter.innerHTML = tabs.map((tab) => buildFilterTabHTML(tab)).join('');
  }

  function buildFilterTabHTML(tab) {
    const isActive = tab.id === currentFilterId ? ' active' : '';
    const emoticon = tab.emoticon
      ? `<span class="filter-emoji">${Utils.escapeHtml(tab.emoticon)}</span>`
      : '';
    const title = Utils.escapeHtml(tab.title || '');
    const i18nAttr = tab.titleKey ? ` data-i18n="${Utils.escapeHtml(tab.titleKey)}"` : '';
    const i18nParams = tab.titleParams
      ? ` data-i18n-params='${Utils.escapeHtml(JSON.stringify(tab.titleParams))}'`
      : '';
    return (
      `<button type="button" class="filter-btn${isActive}" data-filter-id="${tab.id}" ` +
      `data-filter-kind="${tab.kind}" role="tab" aria-selected="${isActive ? 'true' : 'false'}">` +
      `${emoticon}<span class="filter-title"${i18nAttr}${i18nParams}>${title}</span></button>`
    );
  }

  /**
   * Apply the active folder filter to a dialog array. The default
   * tab and the archive tab map to server-side `folder_id` scopes —
   * but the cache is no longer guaranteed to be partitioned that way
   * (peers fetched via `get_peer_dialogs` for filter hydration, or
   * synthesised placeholders for first-contact updates, can land
   * with either archive state). Gate on `dialog.archived` here so
   * the implicit scopes stay consistent regardless of how the dialog
   * entered the cache. User-defined filters fall through to the
   * spec matcher, which already honours `flags.exclude_archived`.
   */
  function applyClientFilter(dialogs) {
    if (!Array.isArray(dialogs) || dialogs.length === 0) return dialogs || [];

    if (currentFilterId === ARCHIVED_FILTER_ID) {
      return dialogs.filter((dialog) => dialog && dialog.archived === true);
    }
    if (currentFilterId === 0) {
      return dialogs.filter((dialog) => !(dialog && dialog.archived === true));
    }

    const spec = getActiveFilterSpec();
    if (!spec) return dialogs;

    return dialogs.filter((dialog) => matchesFilterSpec(dialog, spec));
  }

  /**
   * Resolve the spec object backing the currently active folder tab.
   * Returns `null` for the implicit "All Chats" / "Archived" scopes
   * (they are server-side and need no client-side spec) or when the
   * tab references a filter id that the cache doesn't know about.
   */
  function getActiveFilterSpec() {
    if (currentFilterId === 0 || currentFilterId === ARCHIVED_FILTER_ID) return null;
    const currentAccount = AccountsComponent.getCurrentAccount();
    const sessionId = currentAccount && currentAccount.session_id;
    const filters = (sessionId && dialogFiltersCache.get(sessionId)) || [];
    return filters.find((entry) => Number(entry.id) === currentFilterId) || null;
  }

  /**
   * Single-dialog probe against the active folder. The implicit
   * scopes — "All Chats" (`id=0`) and "Archived" (`id=-1`) — gate on
   * `dialog.archived` because they map to server-side `folder_id`
   * partitions: a non-archived dialog must never appear in the
   * archive tab, and an archived dialog must never bleed back into
   * "All Chats" via a live-update bump. User-defined folders fall
   * through to `matchesFilterSpec`, which already honours
   * `flags.exclude_archived` for the cases where the user explicitly
   * opted into excluding archived dialogs.
   */
  function dialogMatchesActiveFilter(dialog) {
    if (!dialog) return false;
    const isArchived = dialog.archived === true;
    if (currentFilterId === ARCHIVED_FILTER_ID) return isArchived;
    if (currentFilterId === 0) return !isArchived;
    const spec = getActiveFilterSpec();
    if (!spec) return true;
    return matchesFilterSpec(dialog, spec);
  }

  function matchesFilterSpec(dialog, spec) {
    if (!dialog || !spec) return false;

    const flags = (spec.flags && typeof spec.flags === 'object') ? spec.flags : {};
    const peerKey = peerKeyOf(dialog);

    const includeIds = new Set((spec.include_peers || []).map(peerKeyOfDescriptor).filter(Boolean));
    const pinnedIds = new Set((spec.pinned_peers || []).map(peerKeyOfDescriptor).filter(Boolean));
    const excludeIds = new Set((spec.exclude_peers || []).map(peerKeyOfDescriptor).filter(Boolean));

    // `exclude_peers` always wins, even if a category flag would
    // otherwise admit the dialog.
    if (peerKey && excludeIds.has(peerKey)) return false;

    // `pinned_peers` and `include_peers` are explicit allow-lists —
    // they admit the dialog regardless of the category flags. Pinned
    // peers also keep their pin position when the filter renders, but
    // that's a separate concern handled by the sort step.
    if (peerKey && (includeIds.has(peerKey) || pinnedIds.has(peerKey))) return true;

    // Pure include-list filter (no category flags set, only specific
    // peers): we already failed the include lookup above, so reject.
    const anyCategoryFlag =
      flags.contacts || flags.non_contacts || flags.groups || flags.broadcasts || flags.bots;
    if (!anyCategoryFlag) return false;

    // Categorical match — at least one type flag has to admit the
    // dialog. If none of the category flags are set the filter is a
    // pure include-list and we already returned above.
    if (!matchesCategoryFlags(dialog, flags)) return false;

    if (flags.exclude_muted && dialog.muted) return false;
    if (flags.exclude_archived && dialog.archived) return false;
    if (flags.exclude_read && getUnreadCount(dialog) === 0) return false;

    return true;
  }

  function matchesCategoryFlags(dialog, flags) {
    const anyFlag =
      flags.contacts || flags.non_contacts || flags.groups || flags.broadcasts || flags.bots;
    if (!anyFlag) return false;

    const type = dialog.type || dialog.peer_type || 'user';
    if (type === 'bot') return !!flags.bots;
    if (type === 'user') {
      const isContact = dialog.contact === true || dialog.is_contact === true;
      return isContact ? !!flags.contacts : !!flags.non_contacts;
    }
    if (type === 'group' || type === 'supergroup' || type === 'chat') return !!flags.groups;
    if (type === 'channel') return !!flags.broadcasts;
    return false;
  }

  /**
   * Build a stable `${type}:${id}` cache key for a dialog. The
   * dialog cache stores numeric ids (`get_dialogs` returns numbers)
   * but `get_dialog_filters` ships peer ids as strings — coercing
   * both sides to strings here keeps the include/exclude/pinned
   * lookups symmetric.
   */
  function peerKeyOf(dialog) {
    if (!dialog) return '';
    const type = dialog.peer_type || dialog.type || '';
    const rawId = dialog.peer_id != null ? dialog.peer_id : dialog.id;
    if (rawId == null || type === '') return '';
    return `${type}:${String(rawId)}`;
  }

  function peerKeyOfDescriptor(descriptor) {
    if (!descriptor) return '';
    const type = descriptor.peer_type || '';
    const rawId = descriptor.peer_id;
    if (rawId == null || type === '') return '';
    return `${type}:${String(rawId)}`;
  }

  /**
   * Load a page of dialogs for the current account.
   *
   * Pagination follows the API exactly: pass the previous response's
   * `next_offset` triple back through the next call, and stop when
   * the server reports `has_more=false`. Initial loads (no `cursor`)
   * always reset the cache for the active filter so the head of the
   * list is reflected verbatim.
   */
  function loadDialogs(options = {}) {
    const limit = options.limit || CONSTANTS.UI.DIALOG_LOAD_LIMIT;
    const append = options.append === true;
    const cursor = options.cursor || null;

    return new Promise((resolve, reject) => {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (!currentAccount || !currentAccount.session_id) {
        reject(new Error('No account selected'));
        return;
      }

      if (currentDialogRequest) {
        currentDialogRequest.cancelled = true;
      }

      const requestId = Date.now() + Math.random();
      currentDialogRequest = { id: requestId, cancelled: false };

      if (!append) {
        dialogsLoadingMore = false;
        dialogsHasMore = true;
        dialogsNextOffset = null;
        showDialogsLoading();
      } else {
        dialogsLoadingMore = true;
        showDialogsLoadingMore();
      }

      const folderId = currentFilterId === ARCHIVED_FILTER_ID ? 1 : 0;
      const request = { limit, folder_id: folderId };
      if (cursor && typeof cursor === 'object') {
        if (cursor.offset_date) request.offset_date = cursor.offset_date;
        if (cursor.offset_id) request.offset_id = cursor.offset_id;
        if (cursor.offset_peer) request.offset_peer = cursor.offset_peer;
      }

      console.log(
        `📜 get_dialogs (folder=${folderId}, limit=${limit}, append=${append}, cursor=${cursor ? 'yes' : 'no'})`
      );

      // Activity seen from here on is newer than anything the page can hold.
      const requestedAt = activitySequence;

      WebSocketManager.getDialogs(currentAccount.session_id, request)
        .then((response) => {
          if (currentDialogRequest.cancelled || currentDialogRequest.id !== requestId) {
            return;
          }

          const result = (response && response.result) || response || {};
          const dialogs = extractDialogs(response);
          // Authoritative `has_more` / `next_offset` from the server;
          // fall back to "no more" so we never spin against a server
          // that explicitly stopped paginating.
          const hasMore = result.has_more === true && Array.isArray(result.dialogs) && result.dialogs.length > 0;
          const nextOffset = (hasMore && result.next_offset) || null;

          dialogsHasMore = hasMore;
          dialogsNextOffset = nextOffset;

          if (!dialogsCache.has(currentAccount.session_id)) {
            dialogsCache.set(currentAccount.session_id, new Map());
          }

          const accountDialogsCacheRef = dialogsCache.get(currentAccount.session_id);
          markDialogsFolder(dialogs, folderId);
          rankPinnedDialogs(dialogs, append ? accountDialogsCacheRef : null);

          // The head of the list replaces the cache, but keeps what arrived
          // live while the page was on its way (see `mergeDialogSnapshot`).
          const previous = append ? accountDialogsCacheRef : new Map(accountDialogsCacheRef);
          if (!append) {
            accountDialogsCacheRef.clear();
          }

          dialogs.forEach((dialog) => {
            accountDialogsCacheRef.set(dialog.id, mergeDialogSnapshot(previous.get(dialog.id), dialog, requestedAt));
          });

          if (append) {
            syncVisibleRows(new Set(dialogs.map((dialog) => String(dialog.id))));
          } else {
            renderDialogs();
          }

          dialogsLoadingMore = false;
          hideDialogsLoadingMore();
          if (!append) hideDialogsLoading();

          console.log(
            `📜 Page loaded — got ${dialogs.length}, has_more=${dialogsHasMore}, total cached=${accountDialogsCacheRef.size}`
          );

          resolve(dialogs);
        })
        .catch((error) => {
          if (currentDialogRequest.cancelled || currentDialogRequest.id !== requestId) {
            return;
          }

          dialogsLoadingMore = false;
          hideDialogsLoadingMore();

          console.error('❌ Dialog loading error:', error);

          if (!append) {
            showDialogsError(error);
            hideDialogsLoading();
          }

          reject(error);
        });
    });
  }

  // Dialog fields a row draws or is ordered by (see `hasDialogChanged`).
  const ROW_FIELDS = [
    'title',
    'username',
    'unread_count',
    'calculated_unread_count',
    'date',
    'muted',
    'pinned',
    'pin_rank',
    'archived',
    'draft',
    'read_outbox_max_id',
    'photo',
    'has_photo',
    'deleted',
    'self',
  ];
  const ROW_MESSAGE_FIELDS = ['id', 'text', 'date', 'out', 'media_type', 'removed'];

  /** Whether the row of `oldDialog` has to be redrawn for `newDialog`. */
  function hasDialogChanged(oldDialog, newDialog) {
    if (!oldDialog || !newDialog) return true;
    if (ROW_FIELDS.some((key) => oldDialog[key] !== newDialog[key])) return true;

    const oldMsg = oldDialog.last_message;
    const newMsg = newDialog.last_message;
    if (!oldMsg && !newMsg) return false;
    if (!oldMsg || !newMsg) return true;
    return ROW_MESSAGE_FIELDS.some((key) => oldMsg[key] !== newMsg[key]);
  }

  /**
   * Tell the dialogs of a `get_dialogs` page which folder they are in —
   * the request says it, the dialogs themselves do not (`folder_id` 1 is
   * the archive). The "All Chats" and "Archived" tabs filter on it.
   */
  function markDialogsFolder(dialogs, folderId) {
    const archived = folderId === 1;
    dialogs.forEach((dialog) => {
      dialog.archived = archived;
    });
  }

  /**
   * Number the pinned dialogs of a `get_dialogs` page in the order the
   * server lists them, which is the order the user pinned them in. A page
   * continuing the list (`cache` holds the ones before it) continues the
   * numbering.
   */
  function rankPinnedDialogs(dialogs, cache) {
    let rank = 0;
    if (cache) {
      cache.forEach((dialog) => {
        if (dialog.pinned === true && Number.isFinite(dialog.pin_rank)) rank = Math.max(rank, dialog.pin_rank + 1);
      });
    }
    dialogs.forEach((dialog) => {
      if (dialog.pinned !== true) return;
      dialog.pin_rank = rank;
      rank += 1;
    });
  }

  /**
   * Merge a server snapshot of a dialog (`incoming`, normalized) into what
   * the list holds for it (`existing`).
   *
   * The snapshot wins, with two exceptions:
   *   - what only this client knows carries over: the folder, the pin
   *     position, the activity stamp of the top message;
   *   - a snapshot taken before activity the list saw live since `since`
   *     (an `activitySequence` value) does not take the row back: when the
   *     list already shows a newer top message, it keeps it — with its date
   *     and unread count — unless that message was deleted meanwhile.
   * Without `since` the snapshot is taken as it is.
   */
  function mergeDialogSnapshot(existing, incoming, since) {
    if (!existing) return incoming;
    const merged = Object.assign({}, incoming);
    if (merged.archived === undefined && existing.archived !== undefined) merged.archived = existing.archived;
    if (merged.pinned === true && merged.pin_rank === undefined && Number.isFinite(existing.pin_rank)) {
      merged.pin_rank = existing.pin_rank;
    }

    const shown = existing.last_message;
    const shownId = shown ? Number(shown.id) : NaN;
    const incomingTop = Number(incoming.top_message_id || (incoming.last_message && incoming.last_message.id) || 0);
    if (Number.isFinite(shownId) && shownId === incomingTop && existing.activity_seq) {
      merged.activity_seq = existing.activity_seq;
    }

    const liveSince = since != null && (existing.activity_seq || 0) > since;
    if (liveSince && shown && !shown.removed && Number.isFinite(shownId) && shownId > incomingTop) {
      Object.assign(merged, {
        last_message: shown,
        date: existing.date,
        top_message_id: existing.top_message_id,
        unread_count: existing.unread_count,
        calculated_unread_count: existing.calculated_unread_count,
        activity_seq: existing.activity_seq,
      });
    }
    return merged;
  }

  /**
   * Full-panel shimmer skeleton. Sibling of `dialogs-list` inside
   * `.dialogs-container`, fades in over the existing list (and
   * empties the list so old rows can never bleed through).
   *
   * The min-visible-duration contract avoids a one-frame flash on
   * cache-warm responses; back-to-back show/hide pairs cancel any
   * pending dismissal so the fade never breaks mid-transition.
   */
  const LOADING_STATE_MIN_VISIBLE_MS = 700;
  const LOADING_STATE_FADE_MS = 220;
  let loadingStateEl = document.getElementById('dialogs-loading-state');
  let loadingStateShownAt = 0;
  let loadingStateHideTimer = null;
  let loadingStateRemoveTimer = null;

  function showDialogsLoading() {
    if (dialogsList) dialogsList.innerHTML = '';

    if (!loadingStateEl) {
      loadingStateEl = document.getElementById('dialogs-loading-state');
    }
    if (!loadingStateEl) return;

    if (loadingStateHideTimer) {
      clearTimeout(loadingStateHideTimer);
      loadingStateHideTimer = null;
    }
    if (loadingStateRemoveTimer) {
      clearTimeout(loadingStateRemoveTimer);
      loadingStateRemoveTimer = null;
    }

    loadingStateEl.style.display = 'block';
    // Force a layout flush so the transition observes the
    // `visible`-less starting state and animates into view.
    void loadingStateEl.offsetWidth;
    loadingStateEl.classList.add('visible');
    loadingStateShownAt = Date.now();
  }

  function hideDialogsLoading() {
    if (!loadingStateEl) return;

    const dismiss = () => {
      loadingStateHideTimer = null;
      loadingStateEl.classList.remove('visible');
      // Defer the actual `display: none` until the fade-out
      // finishes, otherwise the element snaps out without
      // animating.
      if (loadingStateRemoveTimer) clearTimeout(loadingStateRemoveTimer);
      loadingStateRemoveTimer = setTimeout(() => {
        loadingStateRemoveTimer = null;
        if (!loadingStateEl.classList.contains('visible')) {
          loadingStateEl.style.display = 'none';
        }
      }, LOADING_STATE_FADE_MS);
    };

    const elapsed = Date.now() - loadingStateShownAt;
    const remaining = LOADING_STATE_MIN_VISIBLE_MS - elapsed;

    if (loadingStateHideTimer) {
      clearTimeout(loadingStateHideTimer);
      loadingStateHideTimer = null;
    }

    if (remaining <= 0) {
      dismiss();
      return;
    }
    loadingStateHideTimer = setTimeout(dismiss, remaining);
  }

  /**
   * Show / hide the floating "loading conversations…" overlay. Lives
   * inside `.dialogs-container` so it stays anchored to the panel
   * regardless of `dialogsList` scroll position.
   *
   * The overlay is held visible for at least `LOADING_MIN_VISIBLE_MS`
   * after `show…` so a fast cache-warm response doesn't produce a
   * jittery one-frame flash. `hide…` queues a deferred dismissal
   * when the minimum hasn't elapsed yet, and any subsequent `show…`
   * cancels the pending hide so back-to-back pages stay continuous.
   */
  const LOADING_MIN_VISIBLE_MS = 1600;
  let loadingShownAt = 0;
  let loadingHideTimer = null;

  function showDialogsLoadingMore() {
    if (!dialogsLoadingIndicator) return;
    if (loadingHideTimer) {
      clearTimeout(loadingHideTimer);
      loadingHideTimer = null;
    }
    if (dialogsLoadingIndicator.style.display !== 'flex') {
      dialogsLoadingIndicator.style.display = 'flex';
      loadingShownAt = Date.now();
    }
  }

  function hideDialogsLoadingMore() {
    if (!dialogsLoadingIndicator) return;
    if (loadingHideTimer) {
      clearTimeout(loadingHideTimer);
      loadingHideTimer = null;
    }
    const elapsed = Date.now() - loadingShownAt;
    const remaining = LOADING_MIN_VISIBLE_MS - elapsed;
    if (remaining <= 0) {
      dialogsLoadingIndicator.style.display = 'none';
      return;
    }
    loadingHideTimer = setTimeout(() => {
      loadingHideTimer = null;
      dialogsLoadingIndicator.style.display = 'none';
    }, remaining);
  }

  /**
   * Show the dialogs failure state.
   *
   * The headline stays domain-specific ("could not load conversations")
   * while the explanation and the tone come from `ErrorPresenter`, which
   * knows whether this was a timeout, a dropped socket or a rejected
   * request. The raw protocol line travels along as the collapsed
   * technical detail rather than as body copy.
   */
  function showDialogsError(error) {
    if (!dialogsList || typeof StateView === 'undefined') return;

    StateView.fromError(dialogsList, error, {
      action: CONSTANTS.API_METHODS.GET_DIALOGS,
      titleKey: 'dialogs.load_failed',
      onRetry: () => {
        dialogsHasMore = true;
        dialogsNextOffset = null;
        loadDialogs();
      },
    });
  }

  /**
   * Clear search state and return to normal view
   */
  function clearSearchState() {
    isSearchActive = false;
    currentSearchQuery = '';
    searchResults = null;
    console.log('🔍 Search state cleared');
  }

  /**
   * Check if search is currently active
   */
  function isSearchMode() {
    return isSearchActive && currentSearchQuery && currentSearchQuery.length > 0;
  }

  /**
   * Run a global search via the backend (search_entities) and render results.
   */
  async function performGlobalSearch(query, currentAccount, requestId) {
    showSearchLoading();
    try {
      const response = await WebSocketManager.searchEntities(currentAccount.session_id, query, 50);

      if (!currentSearchRequest || currentSearchRequest.id !== requestId || currentSearchRequest.cancelled) {
        console.log('🚫 Global search request cancelled or superseded');
        hideDialogsLoading();
        return;
      }

      const currentQuery = dialogsSearch.value.trim();
      if (currentQuery !== query) {
        console.log('🔍 Search query changed during request, ignoring results');
        hideDialogsLoading();
        return;
      }

      const normalised = normaliseSearchResponse(response, currentQuery);
      searchResults = normalised;
      renderGlobalSearchResults(normalised, currentQuery);
    } catch (error) {
      if (currentSearchRequest && currentSearchRequest.id === requestId && !currentSearchRequest.cancelled) {
        console.error('❌ Global search failed:', error);
        const currentQuery = dialogsSearch.value.trim();
        if (currentQuery === query) {
          // `performLocalSearch` re-renders the list and hides the
          // skeleton on its own — defer to it so the overlay stays
          // visible across the fallback handover.
          performLocalSearch(currentQuery, currentAccount, requestId);
          return;
        }
      }
      hideDialogsLoading();
    }
  }

  /**
   * Search the locally cached dialogs (used as a fallback or for short queries).
   */
  function performLocalSearch(query, currentAccount, requestId) {
    if (!currentSearchRequest || currentSearchRequest.id !== requestId || currentSearchRequest.cancelled) {
      console.log('🚫 Local search request cancelled or superseded');
      return;
    }

    const currentQuery = dialogsSearch.value.trim();
    if (currentQuery !== query) {
      console.log('🔍 Search query changed during local search, ignoring');
      return;
    }

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (!accountDialogsCache) return;

    const wantsSaved = matchesSavedMessages(currentQuery);
    const filteredDialogs = Array.from(accountDialogsCache.values()).filter((dialog) => {
      if (wantsSaved && isSelfDialog(dialog)) return true;
      const title = (dialog.title || '').toLowerCase();
      const username = (dialog.username || '').toLowerCase();
      const searchQuery = currentQuery.toLowerCase();
      return title.includes(searchQuery) || username.includes(searchQuery);
    });
    const ownId = savedMessagesId(currentAccount);
    if (wantsSaved && ownId != null && !accountDialogsCache.has(ownId)) {
      filteredDialogs.push(buildSavedMessagesDialog(ownId));
    }

    console.log(`🔍 Found ${filteredDialogs.length} dialogs matching search query (local)`);

    if (currentSearchRequest && currentSearchRequest.id === requestId && !currentSearchRequest.cancelled) {
      searchResults = {
        success: true,
        query: currentQuery,
        total_entities: filteredDialogs.length,
        entities: filteredDialogs,
        messages: [],
        total_messages: 0,
      };
      hideDialogsLoading();
      reconcileDialogRows(sortDialogs(filteredDialogs), { patch: true });
    }
  }

  /**
   * Convert a `search_entities` response into the shape used by the
   * renderers. The new API splits matches into `users` / `chats` /
   * `channels` and `my_results`; older variants returned a single
   * `entities` / `results` / `matches` array. Both paths are merged
   * here into a unified `entities[]` list with canonical fields
   * (`id`, `title`, `username`, `type`).
   */
  function normaliseSearchResponse(response, query) {
    const data = response && response.result ? response.result : response || {};
    const messages = Array.isArray(data.messages) ? data.messages : [];

    let entities = [];

    if (Array.isArray(data.entities) && data.entities.length) {
      entities = data.entities.slice();
    } else if (Array.isArray(data.results) && data.results.length) {
      entities = data.results.slice();
    } else if (Array.isArray(data.matches) && data.matches.length) {
      entities = data.matches.slice();
    } else {
      const users = Array.isArray(data.users) ? data.users : [];
      const chats = Array.isArray(data.chats) ? data.chats : [];
      const channels = Array.isArray(data.channels) ? data.channels : [];
      const myResults = Array.isArray(data.my_results) ? data.my_results : [];

      entities = []
        .concat(myResults.map((entity) => normaliseSearchEntity(entity, { my: true })))
        .concat(users.map((entity) => normaliseSearchEntity(entity, { kind: 'user' })))
        .concat(chats.map((entity) => normaliseSearchEntity(entity, { kind: 'chat' })))
        .concat(channels.map((entity) => normaliseSearchEntity(entity, { kind: 'channel' })))
        .filter(Boolean);
    }

    return {
      success: true,
      query,
      entities,
      messages,
      total_entities: data.total_entities ?? data.total_count ?? entities.length,
      total_messages: data.total_messages ?? messages.length,
    };
  }

  /**
   * Normalise a single entity from `search_entities`. Maps user/chat/
   * channel fields onto the canonical shape consumed by
   * `generateSearchEntityHTML`.
   */
  function normaliseSearchEntity(entity, options = {}) {
    if (!entity || typeof entity !== 'object') return null;

    let type = entity.type;
    let title = entity.title;
    const username = entity.username || '';

    if (options.kind === 'user') {
      type = entity.bot ? 'bot' : 'user';
      title = [entity.first_name, entity.last_name].filter(Boolean).join(' ') || entity.username || '';
    } else if (options.kind === 'chat') {
      type = type || 'group';
      title = title || entity.name || '';
    } else if (options.kind === 'channel') {
      type = entity.is_megagroup ? 'supergroup' : entity.is_broadcast ? 'channel' : type || 'channel';
      title = title || entity.name || '';
    } else if (!type) {
      // Auto-detected based on present flags.
      if (entity.bot !== undefined || entity.first_name) type = entity.bot ? 'bot' : 'user';
      else if (entity.is_megagroup) type = 'supergroup';
      else if (entity.is_broadcast) type = 'channel';
      else type = 'user';
      title = title || [entity.first_name, entity.last_name].filter(Boolean).join(' ') || entity.name || '';
    }

    return Object.assign({}, entity, {
      id: entity.id,
      type,
      title: title || username || I18n.t('status.unknown'),
      username,
      is_my_result: options.my === true || entity.is_my_result === true,
    });
  }

  /**
   * Show search loading state. Reuses the same shimmer skeleton the
   * initial dialogs load draws — visually consistent with the rest
   * of the panel and more recognisable than a spinner. The overlay
   * lives in `.dialogs-container` (sibling to `.dialogs-list`), so
   * the existing list contents are blanked first to avoid bleed-
   * through during the fade.
   */
  function showSearchLoading() {
    showDialogsLoading();
  }

  /**
   * Render global search results
   */
  function renderGlobalSearchResults(response, query) {
    if (!dialogsList) return;

    hideDialogsLoading();

    const { entities = [], messages = [], total_entities = 0, total_messages = 0 } = response;
    const savedHTML = generateSavedMessagesHitHTML(query);

    if (total_entities === 0 && total_messages === 0 && !savedHTML) {
      StateView.empty(dialogsList, {
        icon: 'search',
        titleKey: 'dialogs.search_no_results',
        descriptionKey: 'dialogs.search_no_results_hint',
      });
      return;
    }

    let resultsHTML = savedHTML;

    // Messages section with sorting by date
    if (total_messages > 0 && messages.length > 0) {
      // Sort messages by date (newest first)
      const sortedMessages = [...messages].sort((a, b) => (b.date || 0) - (a.date || 0));

      resultsHTML += `
        <div class="search-section">
          <div class="search-section-header">
            <span class="search-section-title">
              <svg class="search-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 2 14 8 20 8"/>
                <line x1="16" y1="13" x2="8" y2="13"/>
                <line x1="16" y1="17" x2="8" y2="17"/>
              </svg>
              <span data-i18n="dialogs.search_section_messages">Messages</span>
            </span>
            <span class="search-section-count">${total_messages}</span>
          </div>
          <div class="search-results-messages">
            ${sortedMessages.map((message) => generateSearchMessageHTML(message, query)).join('')}
          </div>
        </div>
      `;
    }

    // Entities section (dialogs/contacts)
    if (total_entities > 0 && entities.length > 0) {
      resultsHTML += `
        <div class="search-section">
          <div class="search-section-header">
            <span class="search-section-title">
              <svg class="search-section-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
                <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
              </svg>
              <span data-i18n="dialogs.search_section_entities">Chats and Contacts</span>
            </span>
            <span class="search-section-count">${total_entities}</span>
          </div>
          <div class="search-results-entities">
            ${entities.map((entity) => generateSearchEntityHTML(entity, query)).join('')}
          </div>
        </div>
      `;
    }

    // Wrap in search results container
    dialogsList.innerHTML = `
      <div class="search-results-container">
        <div class="search-results-header">
          <div class="search-query"><span data-i18n="dialogs.search_results_for">Results for</span>: "<span class="query-text">${Utils.escapeHtml(query)}</span>"</div>
        </div>
        ${resultsHTML}
      </div>
    `;
    if (typeof I18n !== 'undefined' && I18n.translateTree) I18n.translateTree(dialogsList);

    // Add click handlers for search results
    setupSearchResultHandlers();
  }

  /**
   * Generate HTML for search message result
   */
  function generateSearchMessageHTML(message, query) {
    // The new `search_entities` payload exposes the conversation
    // through `peer { id, type, name, username }` (with the legacy
    // `peer_id` alongside) and the sender through `from_id`. The
    // dialog title also comes from `peer.name`, not from a top-level
    // `dialog_title`. Message normalisation gives us a `sender`
    // hint for incoming user-to-user messages (the peer is the
    // sender), but in groups/channels we may only have an id.
    const peer = message.peer || {};
    const peerType = peer.type || 'user';
    const dialogId = message.dialog_id != null ? message.dialog_id : peer.id != null ? peer.id : message.peer_id;
    const dialogTitle = message.dialog_title || peer.name || peer.username || I18n.t('dialogs.unknown_chat');

    let messageText = message.text || I18n.t('messages.empty_message');
    if (typeof MessageProcessor !== 'undefined' && MessageProcessor.generatePreview) {
      messageText = MessageProcessor.generatePreview(messageText);
    }
    const highlightedText = highlightSearchQuery(messageText, query);
    const formattedDate = Utils.formatTime(message.date || Math.floor(Date.now() / 1000));

    // For private user-to-user chats the sender == the peer (Telegram
    // omits `from_id` because it's redundant). For groups/channels we
    // either have a normalised `sender` from chat.js or we fall back
    // to the channel name (channel posts) / "You" (own outgoing).
    let senderName;
    if (message.out) {
      senderName = I18n.t('messages.you');
    } else if (message.sender && (message.sender.name || message.sender.username)) {
      senderName = message.sender.name || message.sender.username;
    } else if (peerType === 'user' || peerType === 'bot') {
      senderName = peer.name || peer.username || I18n.t('status.unknown');
    } else {
      senderName = peer.name || I18n.t('status.unknown');
    }

    const avatarEntity = {
      id: dialogId,
      title: dialogTitle,
      type: peerType,
      photo: peer.photo || null,
      has_photo: !!peer.photo,
    };

    return `
      <div class="search-message-item" data-chat-id="${dialogId}" data-message-id="${message.id}">
        <div class="search-message-chat-avatar">
          ${generateSearchAvatarHTML(avatarEntity)}
        </div>
        <div class="search-message-chat-content">
          <div class="search-message-chat-info">
            <div class="search-message-chat-title">${Utils.escapeHtml(dialogTitle)}</div>
            <span class="search-message-date">${formattedDate}</span>
          </div>
          <div class="search-message-text">
            <span class="search-message-from">${Utils.escapeHtml(senderName)}: </span>
            ${highlightedText}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Generate HTML for search entity result
   */
  function generateSearchEntityHTML(entity, query) {
    // Highlight title and username
    const highlightedTitle = highlightSearchQuery(entity.title || I18n.t('status.unknown'), query);
    const highlightedUsername = entity.username ? highlightSearchQuery(`@${entity.username}`, query) : '';

    // Determine entity type icon
    const typeIcon = getEntityTypeIcon(entity.type);
    const countSpec = ChatManager.participantsCountSpec(entity);

    return `
      <div class="search-entity-item" data-entity-id="${entity.id}" data-entity-type="${entity.type || 'user'}">
        <div class="search-entity-avatar">
          ${generateSearchAvatarHTML(entity)}
        </div>
        <div class="search-entity-info">
          <div class="search-entity-title">
            ${typeIcon} ${highlightedTitle}
          </div>
          ${highlightedUsername ? `<div class="search-entity-username">${highlightedUsername}</div>` : ''}
          ${
            countSpec
              ? `<div class="search-entity-meta">${Utils.escapeHtml(I18n.t(countSpec.key, countSpec.params))}</div>`
              : ''
          }
        </div>
        <div class="search-entity-actions">
          <div class="search-entity-type">${entity.type || 'user'}</div>
        </div>
      </div>
    `;
  }

  /**
   * Whether a query looks for Saved Messages: it begins the chat's name, or a
   * word of it, in the language of the interface or in English.
   */
  function matchesSavedMessages(query) {
    const wanted = String(query || '').trim().toLowerCase();
    if (!wanted) return false;
    return [I18n.t('dialogs.saved_messages'), 'Saved Messages'].some((name) => {
      const lower = name.toLowerCase();
      return lower.startsWith(wanted) || lower.split(/\s+/).some((word) => word.startsWith(wanted));
    });
  }

  /** Saved Messages above the results: the server's search never returns them. */
  function generateSavedMessagesHitHTML(query) {
    const ownId = savedMessagesId(AccountsComponent.getCurrentAccount());
    if (ownId == null || !matchesSavedMessages(query)) return '';
    return `
      <div class="search-section">
        <div class="search-entity-item" data-entity-id="${ownId}" data-entity-type="user">
          <div class="search-entity-avatar">
            <div class="avatar-initial search-avatar-img avatar-saved" data-color="5">${SAVED_MESSAGES_ICON}</div>
          </div>
          <div class="search-entity-info">
            <div class="search-entity-title">${highlightSearchQuery(I18n.t('dialogs.saved_messages'), query)}</div>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Generate avatar HTML for search results
   */
  function generateSearchAvatarHTML(entity) {
    if (entity.photo && entity.has_photo) {
      return `<img src="${entity.photo}" alt="${entity.title}" class="search-avatar-img">`;
    } else if (typeof AvatarGenerator !== 'undefined' && typeof AvatarGenerator.generateHTML === 'function') {
      return AvatarGenerator.generateHTML(entity, 'search-avatar-img');
    } else {
      // Fallback avatar
      const initials = entity.title ? entity.title.charAt(0).toUpperCase() : '?';
      let colorIndex = 0;

      if (entity.id) {
        if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
          colorIndex = Utils.getColorFromId(entity.id);
        } else {
          colorIndex = Math.abs(entity.id) % 7;
        }
      }

      return `<div class="avatar-initial search-avatar-img" data-color="${colorIndex}"><span>${initials}</span></div>`;
    }
  }

  /**
   * Get inline SVG markup tagging an entity row by kind. Sized via
   * `.entity-type-icon` so it sits inline with the title text.
   */
  function getEntityTypeIcon(type) {
    const wrap = (svg) =>
      `<span class="entity-type-icon" data-kind="${type || 'user'}" aria-hidden="true">${svg}</span>`;
    switch (type) {
      case 'channel':
        return wrap(
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M3 11l18-5v12L3 13v-2z"/>' +
            '<path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>' +
          '</svg>'
        );
      case 'group':
      case 'supergroup':
        return wrap(
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>' +
            '<circle cx="9" cy="7" r="4"/>' +
            '<path d="M23 21v-2a4 4 0 0 0-3-3.87"/>' +
            '<path d="M16 3.13a4 4 0 0 1 0 7.75"/>' +
          '</svg>'
        );
      case 'bot':
        return wrap(
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<rect x="3" y="7" width="18" height="13" rx="2"/>' +
            '<circle cx="8.5" cy="13.5" r="1.25" fill="currentColor"/>' +
            '<circle cx="15.5" cy="13.5" r="1.25" fill="currentColor"/>' +
            '<path d="M12 7V3"/>' +
            '<circle cx="12" cy="2.5" r="1" fill="currentColor"/>' +
          '</svg>'
        );
      case 'user':
      default:
        return wrap(
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>' +
            '<circle cx="12" cy="7" r="4"/>' +
          '</svg>'
        );
    }
  }

  /**
   * Highlight search query in text
   */
  function highlightSearchQuery(text, query) {
    if (!query || !text) return Utils.escapeHtml(text);

    const escapedText = Utils.escapeHtml(text);
    const escapedQuery = Utils.escapeHtml(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

    // Remove @ from query for highlighting if present
    const cleanQuery = escapedQuery.replace(/^@/, '');

    const regex = new RegExp(`(${cleanQuery})`, 'gi');
    return escapedText.replace(regex, '<mark class="search-highlight">$1</mark>');
  }

  /**
   * Setup event handlers for search results.
   *
   * Two distinct intents drive the behaviour:
   *   - `.search-message-item` — jump to the matched message inside its
   *     conversation (open the chat and centre the slice on the message).
   *   - `.search-entity-item`  — open the conversation only, anchored at
   *     the dialog tail like a regular dialog-row click.
   *
   * Both paths funnel through `openSearchResult`, which primes the
   * dialogs cache from the search hint so peers below the loaded
   * `get_dialogs` slice can still be opened in a single round-trip.
   */
  function setupSearchResultHandlers() {
    $(document)
      .off('click', '.search-message-item')
      .on('click', '.search-message-item', function () {
        const chatId = parseInt($(this).data('chat-id'), 10);
        const messageId = parseInt($(this).data('message-id'), 10);
        if (!Number.isFinite(chatId) || !Number.isFinite(messageId)) return;

        const message = findSearchMessage(chatId, messageId);
        const peerHint = (message && message.peer) || message;

        openSearchResult(chatId, peerHint, { jumpToMessageId: messageId });
      });

    $(document)
      .off('click', '.search-entity-item')
      .on('click', '.search-entity-item', function () {
        const entityId = parseInt($(this).data('entity-id'), 10);
        if (!Number.isFinite(entityId)) return;

        const entity = findSearchEntity(entityId);
        openSearchResult(entityId, entity);
      });
  }

  /**
   * Locate the original `search_entities` payload for a clicked
   * message result. The hit carries the peer descriptor we need to
   * synthesise a dialog without an extra `get_entity_info` round-trip.
   */
  function findSearchMessage(chatId, messageId) {
    if (!searchResults || !Array.isArray(searchResults.messages)) return null;
    return (
      searchResults.messages.find((m) => {
        if (!m) return false;
        const peerId = m.peer && m.peer.id != null ? m.peer.id : m.peer_id;
        return Number(m.id) === messageId && Number(peerId) === chatId;
      }) || null
    );
  }

  /**
   * Locate the original `search_entities` payload for a clicked
   * entity result so the synthesised dialog carries the title /
   * username / type the user just saw in the search panel.
   */
  function findSearchEntity(entityId) {
    if (!searchResults || !Array.isArray(searchResults.entities)) return null;
    return searchResults.entities.find((e) => e && Number(e.id) === entityId) || null;
  }

  /**
   * Open a chat referenced by a search result. When the peer is not
   * already in the dialogs cache (the match sits below the loaded
   * `get_dialogs` slice or is not one of the account's dialogs at
   * all), prime the cache with a synthetic dialog built from the
   * search hint so `setCurrentDialog` — which gates on cache
   * membership — can navigate in a single step. The synthetic entry
   * has `date=0`, so it stays at the bottom of the list and gets
   * backfilled by the live-update push channel after the chat opens.
   */
  function openSearchResult(peerId, hint, options = {}) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    let cache = dialogsCache.get(currentAccount.session_id);
    if (!cache) {
      cache = new Map();
      dialogsCache.set(currentAccount.session_id, cache);
    }

    if (!cache.has(peerId)) {
      if (peerId === savedMessagesId(currentAccount)) cache.set(peerId, buildSavedMessagesDialog(peerId));
      else if (hint) cache.set(peerId, buildSyntheticDialog(peerId, hint));
    }

    // Drive navigation FIRST. `exitSearchMode` rebuilds `.dialogs-list`
    // and the active-dialog highlight needs to apply to the freshly
    // rendered rows.
    const canOpen = cache.has(peerId);
    if (canOpen) setCurrentDialog(peerId, options);
    exitSearchMode();

    if (!canOpen) {
      Toast.error({ messageKey: 'notifications.could_not_open_chat' });
    }
  }

  /** The id Saved Messages of an account go by: its own, once it is known. */
  function savedMessagesId(account) {
    const id = account && account.tg_id != null ? Number(account.tg_id) : NaN;
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  function buildSavedMessagesDialog(ownId) {
    return buildSyntheticDialog(ownId, { type: 'user', title: I18n.t('dialogs.saved_messages') });
  }

  /**
   * Open the account's Saved Messages. Telegram lists them only once there is
   * something in them, so they open without a dialog in the list too.
   */
  function openSavedMessages() {
    const ownId = savedMessagesId(AccountsComponent.getCurrentAccount());
    if (ownId == null) {
      Toast.error({ messageKey: 'notifications.could_not_open_chat' });
      return;
    }
    openSearchResult(ownId, null);
  }

  /**
   * Build a minimal dialog record from a `search_entities` hit (entity
   * descriptor or message `peer`). Provides just enough metadata for
   * `ChatManager.showChat` to render the header — read marks, unread
   * counters, and `last_message` arrive through the live-update push
   * channel once the conversation is open.
   */
  function buildSyntheticDialog(peerId, hint) {
    const rawType = hint.type || hint.peer_type || 'user';
    const isUserLike = rawType === 'user' || rawType === 'bot';
    const type = hint.is_megagroup === true
      ? 'supergroup'
      : hint.is_broadcast === true
      ? 'channel'
      : rawType;
    const title =
      hint.title ||
      hint.name ||
      [hint.first_name, hint.last_name].filter(Boolean).join(' ') ||
      hint.username ||
      I18n.t('dialogs.unknown_chat');

    return {
      id: peerId,
      peer_id: peerId,
      type,
      peer_type: hint.peer_type || (isUserLike ? 'user' : type),
      title,
      name: title,
      username: hint.username || null,
      bot: type === 'bot' || hint.bot === true || hint.is_bot === true,
      megagroup: hint.is_megagroup === true || hint.megagroup === true,
      broadcast: hint.is_broadcast === true || hint.broadcast === true,
      photo: hint.photo || null,
      has_photo: hint.has_photo === true || !!hint.photo,
      access_hash: hint.access_hash != null ? hint.access_hash : null,
      unread_count: 0,
      calculated_unread_count: 0,
      date: 0,
      last_message: null,
    };
  }

  /**
   * Reset every piece of search state and re-render the dialogs
   * list from cache. Centralises the trio of "blank the input,
   * drop the active query, re-project from cache" so click handlers
   * and the input watcher behave identically.
   */
  function exitSearchMode() {
    $('#dialogs-search').val('');
    clearSearchState();
    hideDialogsLoading();
    renderDialogs();
  }

  /**
   * Switch the active folder tab. The implicit "All Chats" tab uses
   * `id=0`; positive ids reference user-defined folders from
   * `get_dialog_filters`; the synthetic `ARCHIVED_FILTER_ID` (`-1`)
   * maps to the server-side archive (`folder_id=1`).
   *
   * Switching always re-fetches the head of the corresponding list:
   * the on-disk cache is keyed by session, and mixing pages from
   * different `folder_id` values into the same cache would corrupt
   * the dialog ordering.
   */
  function setFilter(filterId) {
    const numericId = Number(filterId);
    if (!Number.isFinite(numericId)) return;
    if (numericId === currentFilterId) return;

    const previousId = currentFilterId;
    currentFilterId = numericId;

    if (dialogsFilter) {
      dialogsFilter.querySelectorAll('.filter-btn').forEach((btn) => {
        const btnId = parseInt(btn.dataset.filterId, 10);
        const isActive = btnId === currentFilterId;
        btn.classList.toggle('active', isActive);
        // Keep `aria-selected` in step with the visual `active`
        // class so the tab strip remains coherent for assistive
        // technology and any CSS that targets the ARIA attribute.
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      });
    }

    dialogsLoadingMore = false;

    // Crossing the "All Chats" / "Archived" boundary changes the
    // server-side `folder_id`, so the cached page is stale and has
    // to be discarded. User-defined folders all share `folder_id=0`
    // — keep the cache so dialogs already paged in stay visible
    // when their peer matches the freshly-selected filter.
    const archiveBoundaryCrossed =
      previousId === ARCHIVED_FILTER_ID || numericId === ARCHIVED_FILTER_ID;
    const currentAccount = AccountsComponent.getCurrentAccount();

    if (archiveBoundaryCrossed) {
      dialogsHasMore = true;
      dialogsNextOffset = null;
      if (currentAccount && currentAccount.session_id) {
        const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
        if (accountDialogsCache) accountDialogsCache.clear();
      }
      loadDialogs().catch(console.error);
      return;
    }

    // Same `folder_id` on both sides — re-rendering against the
    // existing cache is enough. `renderDialogs()` re-applies
    // `applyClientFilter` against `currentFilterId` and re-sorts.
    if (currentAccount && currentAccount.session_id) {
      const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
      if (accountDialogsCache && accountDialogsCache.size > 0) {
        renderDialogs();
        // Backstop: if the user clicked a filter before the initial
        // hydration finished (or it failed last time), poke
        // `get_peer_dialogs` again. The helper short-circuits when
        // the session is already hydrated and de-dupes concurrent
        // calls, so this is safe to run on every filter switch.
        const filters = dialogFiltersCache.get(currentAccount.session_id) || [];
        if (filters.length) {
          hydrateFilterPeers(currentAccount.session_id, filters).catch((error) => {
            console.warn(
              '⚠️ filter peer hydration failed (setFilter):',
              error && error.message ? error.message : error
            );
          });
        }
        return;
      }
    }

    // No cache to filter against (e.g. user switched filters before
    // the initial load resolved) — fall through to a fresh fetch.
    dialogsHasMore = true;
    dialogsNextOffset = null;
    loadDialogs().catch(console.error);
  }

  /**
   * Set the current active dialog. When `options.jumpToMessageId` is
   * provided, the bootstrap fetch is replaced with a centered slice
   * around that message instead of the dialog tail — used by the
   * search-results "open at message" flow so the user lands on the
   * matched message in a single round-trip.
   */
  function setCurrentDialog(dialogId, options = {}) {
    console.log('🎯 setCurrentDialog called with dialogId:', dialogId);

    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) {
      console.log('⚠️ No current account, cannot set dialog');
      return;
    }

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (accountDialogsCache && !accountDialogsCache.has(dialogId) && dialogId === savedMessagesId(currentAccount)) {
      accountDialogsCache.set(dialogId, buildSavedMessagesDialog(dialogId));
    }
    if (!accountDialogsCache || !accountDialogsCache.has(dialogId)) {
      console.log('⚠️ Dialog not found in cache:', dialogId);
      return;
    }

    // Generate unique request ID for this dialog change
    const requestId = Date.now() + Math.random();

    // Cancel previous requests
    if (currentDialogRequest) {
      currentDialogRequest.cancelled = true;
    }
    if (currentMessagesRequest) {
      currentMessagesRequest.cancelled = true;
    }

    // Set new current dialog immediately for UI responsiveness
    currentDialogId = dialogId;
    console.log('✅ Current dialog updated to:', dialogId);

    updateActiveDialogUI(dialogId);

    const dialogData = accountDialogsCache.get(dialogId);
    console.log('📄 Dialog data:', dialogData);

    // Show chat interface immediately
    ChatManager.showChat(dialogData);

    // Create new messages request
    currentMessagesRequest = { id: requestId, cancelled: false };

    const jumpToMessageId =
      options.jumpToMessageId != null && Number.isFinite(Number(options.jumpToMessageId))
        ? Number(options.jumpToMessageId)
        : null;

    // Load messages asynchronously. When a jump target is supplied
    // we fetch a slice centered on it; otherwise we anchor at the
    // dialog tail. The dialogs list keeps itself in sync via the
    // live-updates push channel — no follow-up `get_dialogs` is
    // needed after an open.
    const bootstrap = jumpToMessageId
      ? ChatManager.loadMessagesAroundId(jumpToMessageId)
      : ChatManager.loadInitialMessages(dialogId);

    bootstrap
      .then(() => {
        if (currentMessagesRequest && currentMessagesRequest.id === requestId && !currentMessagesRequest.cancelled) {
          console.log('✅ Messages loaded for dialog:', dialogId);
        } else {
          console.log('🚫 Messages request cancelled or superseded:', requestId);
        }
      })
      .catch((error) => {
        if (currentMessagesRequest && currentMessagesRequest.id === requestId && !currentMessagesRequest.cancelled) {
          console.error('❌ Failed to load messages for dialog:', dialogId, error);
        }
      });

    const event = new CustomEvent('dialog-changed', {
      detail: { dialogId, dialogData },
    });
    document.dispatchEvent(event);
  }

  /**
   * Update active dialog UI
   */
  function updateActiveDialogUI(dialogId) {
    const dialogElements = dialogsList.querySelectorAll('.dialog-item');
    dialogElements.forEach((el) => {
      if (parseInt(el.dataset.id) === dialogId) {
        el.classList.add('active');
      } else {
        el.classList.remove('active');
      }
    });
  }

  /**
   * Get the current active dialog
   */
  function getCurrentDialog() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || !currentDialogId) return null;

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (!accountDialogsCache) return null;

    return accountDialogsCache.get(currentDialogId);
  }

  /**
   * Update a dialog in the cache and UI. Accepts a raw API dialog, an
   * already-normalized one or a partial one — a renamed entity, a
   * membership flip: the fields it carries replace the cached ones, the
   * rest stay. It never takes the row back past a newer message the list
   * already shows (a copy of the dialog taken before it arrived).
   *
   * A dialog with a date goes through `applyDialogRefresh` (folder-aware,
   * keeps the row order); one without — opened from search, no message
   * yet — is patched where it stands.
   */
  function updateDialog(dialogData) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (!accountDialogsCache) return;

    const incoming = normalizeDialog(dialogData);
    if (!incoming || incoming.id == null) return;

    const existingDialog = accountDialogsCache.get(incoming.id);
    if (!existingDialog && !(incoming.date > 0)) return;
    const dialog = existingDialog
      ? normalizeDialog(Object.assign({}, existingDialog, dialogData, { id: incoming.id }))
      : incoming;

    if (dialog.date > 0) {
      applyDialogRefresh([dialog], { since: BEFORE_ANY_ACTIVITY });
      return;
    }

    if (dialog.last_read_message_id) {
      dialog.calculated_unread_count = calculateUnreadCount(dialog);
    }
    accountDialogsCache.set(dialog.id, dialog);

    if (!existingDialog || hasDialogChanged(existingDialog, dialog)) {
      updateDialogElement(dialog);
    }
    updateDialogStats();
  }

  /**
   * Update specific dialog element. Patches in place so the existing
   * DOM nodes (and their already-loaded `<img>` resources) survive —
   * a `replaceChild` here would force every emoji image and avatar
   * to re-fetch on each periodic refresh and produce visible flicker.
   */
  function updateDialogElement(dialogData) {
    const dialogElement = dialogsList.querySelector(`.dialog-item[data-id="${dialogData.id}"]`);
    if (dialogElement) {
      patchDialogElement(dialogElement, dialogData);
    }
  }

  /**
   * Re-word every rendered row in the active language. Patched in place,
   * like any refresh, so avatars and emoji images are not reloaded.
   */
  function relabelDialogRows() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    const accountDialogsCache = currentAccount && dialogsCache.get(currentAccount.session_id);
    if (!dialogsList || !accountDialogsCache) return;
    dialogsList.querySelectorAll('.dialog-item[data-id]').forEach((element) => {
      const dialog = accountDialogsCache.get(element.dataset.id)
        || accountDialogsCache.get(Number(element.dataset.id));
      if (dialog) patchDialogElement(element, dialog);
    });
  }

  /**
   * Draw the dialogs of the active folder from the cache, in list order
   * (`sortDialogs`). Rows already on screen are patched and moved rather
   * than rebuilt, so their avatars and emoji images stay loaded.
   */
  function renderDialogs() {
    if (isSearchMode()) return;

    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) {
      StateView.empty(dialogsList, {
        icon: 'account',
        titleKey: 'dialogs.select_account',
        descriptionKey: 'dialogs.select_account_hint',
      });
      return;
    }

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (!accountDialogsCache || accountDialogsCache.size === 0) {
      StateView.empty(dialogsList, {
        titleKey: 'dialogs.no_dialogs',
        descriptionKey: 'dialogs.no_dialogs_hint',
      });
      updateDialogStats();
      return;
    }

    reconcileDialogRows(sortDialogs(applyClientFilter(Array.from(accountDialogsCache.values()))), { patch: true });
    updateDialogStats();
  }

  /**
   * Bring the rows of the active folder in line with the cache after some
   * dialogs changed (`changedIds`, as `String(id)`): their rows are patched,
   * a dialog that now belongs to the folder gets a row, one that left it
   * loses its row, and every row takes its place in the list order. What
   * the user is looking at stays in place (`captureListLayout`);
   * `options.animate` lets the rows on screen slide to their new places.
   *
   * Search mode owns the whole list viewport, so nothing is drawn then —
   * the cache is already current, and leaving the search draws it.
   */
  function syncVisibleRows(changedIds, options = {}) {
    updateDialogStats();
    if (!dialogsList || isSearchMode()) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    const cache = currentAccount && currentAccount.session_id ? dialogsCache.get(currentAccount.session_id) : null;
    if (!cache) return;

    const visible = sortDialogs(applyClientFilter(Array.from(cache.values())));
    if (!visible.length) {
      renderDialogs();
      return;
    }
    reconcileDialogRows(visible, { patch: changedIds, keepView: true, animate: options.animate === true });
  }

  /**
   * Make `.dialogs-list` show exactly `dialogs`, in that order. Rows are
   * keyed by dialog id: an existing row is reused — patched when
   * `options.patch` is `true` or holds its id — and moved with
   * `insertBefore`, never rebuilt; a missing row is built; the rows of
   * dialogs no longer listed and anything else in the list (an empty state,
   * search results) are removed. A list with no row yet is written in one go.
   *
   * `options.keepView` keeps the first row the user sees where it is (see
   * `captureListLayout`); `options.animate` slides the rows on screen.
   */
  function reconcileDialogRows(dialogs, options = {}) {
    if (!dialogsList) return;
    if (!dialogs.length) {
      StateView.empty(dialogsList, {
        icon: 'search',
        titleKey: 'dialogs.no_search_matches',
        descriptionKey: 'dialogs.no_search_matches_hint',
      });
      return;
    }
    StateView.clear(dialogsList);

    const rows = new Map();
    Array.from(dialogsList.children).forEach((child) => {
      const key = child.classList.contains('dialog-item') ? child.dataset.id : null;
      if (key && !rows.has(key)) rows.set(key, child);
      else child.remove();
    });

    if (!rows.size) {
      dialogsList.innerHTML = dialogs.map((dialog) => generateDialogHTML(dialog)).join('');
      return;
    }

    const patch = options.patch;
    const animate = options.animate === true && !prefersReducedMotion();
    if (animate) settleRowMotion();
    const layout = options.keepView || animate ? captureListLayout(patch === true ? null : patch, animate) : null;

    let cursor = dialogsList.firstElementChild;
    dialogs.forEach((dialog) => {
      const key = String(dialog.id);
      let row = rows.get(key);
      if (row) {
        rows.delete(key);
        if (patch === true || (patch && patch.has(key))) patchDialogElement(row, dialog);
      } else {
        row = buildDialogElement(dialog);
        if (!row) return;
      }
      if (row === cursor) cursor = row.nextElementSibling;
      else dialogsList.insertBefore(row, cursor);
    });
    rows.forEach((row) => row.remove());

    if (!layout) return;
    if (options.keepView) restoreScrollAnchor(layout);
    if (animate) animateRowMotion(layout);
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /**
   * How the list looks before its rows move: the row the view is anchored
   * to — the first one on screen that is not about to move (`movingIds`) —
   * and, with `withPositions`, where each row on screen stands. At the very
   * top there is no anchor: a dialog moving to the top is seen arriving.
   */
  function captureListLayout(movingIds, withPositions) {
    const layout = { anchor: null, anchorTop: 0, positions: withPositions ? new Map() : null };
    const anchored = dialogsList.scrollTop > 0;
    if (!anchored && !withPositions) return layout;

    const view = dialogsList.getBoundingClientRect();
    for (const row of dialogsList.children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= view.top) continue;
      if (rect.top >= view.bottom) break;
      if (layout.positions) layout.positions.set(row, rect.top);
      if (anchored && !layout.anchor && !(movingIds && movingIds.has(row.dataset.id))) {
        layout.anchor = row;
        layout.anchorTop = rect.top;
      }
    }
    return layout;
  }

  /** Scroll so the anchored row stands where the user saw it. */
  function restoreScrollAnchor(layout) {
    const anchor = layout.anchor;
    if (!anchor || !anchor.isConnected) return;
    const shift = anchor.getBoundingClientRect().top - layout.anchorTop;
    if (Math.abs(shift) >= 1) {
      dialogsList.scrollTo({ top: dialogsList.scrollTop + shift, behavior: 'instant' });
    }
  }

  /** Stop rows mid-slide, so the positions measured next are their own. */
  function settleRowMotion() {
    if (typeof dialogsList.getAnimations !== 'function') return;
    dialogsList.getAnimations({ subtree: true }).forEach((animation) => {
      if (animation.id === ROW_MOTION.id) animation.cancel();
    });
  }

  /**
   * Slide the rows on screen from where they stood (`layout.positions`) to
   * where they stand now; a row that was not on screen fades in.
   */
  function animateRowMotion(layout) {
    if (!layout.positions || typeof Element.prototype.animate !== 'function') return;
    const view = dialogsList.getBoundingClientRect();
    const timing = { id: ROW_MOTION.id, duration: ROW_MOTION.duration, easing: ROW_MOTION.easing };
    for (const row of dialogsList.children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= view.top) continue;
      if (rect.top >= view.bottom) break;
      const before = layout.positions.get(row);
      if (before === undefined) {
        row.animate([{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], timing);
      } else if (Math.abs(before - rect.top) >= 1) {
        row.animate([{ transform: `translateY(${before - rect.top}px)` }, { transform: 'none' }], timing);
      }
    }
  }

  /**
   * The dialogs in list order, as the official clients keep it:
   *   1. pinned dialogs, in the order the user pinned them — inside a
   *      user-defined folder, the folder's own pins (`pinRanker`);
   *   2. every other dialog by its latest activity, newest first — the date
   *      of its last message, or of a message the account is sending to it;
   *   3. activity within the same second in the order it was seen here.
   * Returns a new array. The sort is stable, so the server's order settles
   * whatever is still tied.
   */
  function sortDialogs(dialogs) {
    const rankOf = pinRanker();
    return dialogs
      .map((dialog) => Object.assign({ dialog, rank: rankOf(dialog) }, activityOf(dialog)))
      .sort((a, b) => a.rank - b.rank || b.date - a.date || b.sequence - a.sequence)
      .map((entry) => entry.dialog);
  }

  /** When the dialog was last active: `{ date, sequence }` (see `sortDialogs`). */
  function activityOf(dialog) {
    const date = dialog.date || 0;
    const sequence = dialog.activity_seq || 0;
    const outgoing = latestOutgoing(dialog);
    if (!outgoing) return { date, sequence };
    return { date: Math.max(date, outgoing.date), sequence: Math.max(sequence, outgoing.sequence) };
  }

  // `pinRanker` result, kept while the active folder and its spec stay the same.
  let pinRankerCache = null;

  /**
   * `dialog → rank` for the active folder: a pinned dialog's position among
   * the pins, `UNPINNED_RANK` for the rest. "All Chats" and the archive
   * follow the server's pins (`pinned`, numbered by `rankPinnedDialogs`); a
   * user-defined folder pins its own `pinned_peers`, in their order.
   */
  function pinRanker() {
    const spec = getActiveFilterSpec();
    if (pinRankerCache && pinRankerCache.filterId === currentFilterId && pinRankerCache.spec === spec) {
      return pinRankerCache.rankOf;
    }

    let rankOf;
    if (spec) {
      const order = new Map();
      (spec.pinned_peers || []).forEach((descriptor, index) => {
        const key = peerKeyOfDescriptor(descriptor);
        if (key && !order.has(key)) order.set(key, index);
      });
      rankOf = (dialog) => {
        const rank = order.get(peerKeyOf(dialog));
        return rank === undefined ? UNPINNED_RANK : rank;
      };
    } else {
      rankOf = (dialog) => {
        if (!dialog || dialog.pinned !== true) return UNPINNED_RANK;
        return Number.isFinite(dialog.pin_rank) ? dialog.pin_rank : PINNED_UNRANKED;
      };
    }
    pinRankerCache = { filterId: currentFilterId, spec, rankOf };
    return rankOf;
  }

  /** Whether the dialog is pinned in the active folder. */
  function isPinnedInView(dialog) {
    return pinRanker()(dialog) !== UNPINNED_RANK;
  }

  /**
   * The newest message the current account is sending to `dialog`, or
   * `null` (see `applyOutgoingMessage`).
   */
  function latestOutgoing(dialog) {
    if (!dialog || outgoingBySession.size === 0) return null;
    const currentAccount = AccountsComponent.getCurrentAccount();
    const bySession = currentAccount && currentAccount.session_id
      ? outgoingBySession.get(currentAccount.session_id)
      : null;
    const entries = bySession ? bySession.get(String(dialog.id)) : null;
    return entries && entries.length ? entries[entries.length - 1] : null;
  }

  /**
   * The dialog as its row shows it: while the account is sending messages
   * to it, the newest of them stands in for the last message — unless the
   * dialog received a newer one meanwhile.
   */
  function presentedDialog(dialog) {
    const outgoing = latestOutgoing(dialog);
    if (!outgoing) return dialog;
    const last = dialog.last_message;
    const lastDate = (last && last.date) || dialog.date || 0;
    if (outgoing.date < lastDate) return dialog;
    return Object.assign({}, dialog, {
      last_message: outgoing.message,
      date: Math.max(outgoing.date, dialog.date || 0),
    });
  }

  /**
   * Telegram exposes the user's own profile as a regular `user` peer
   * inside the dialogs list. Rendering it with the user's first name
   * is misleading — the canonical UX is the "Saved Messages" entry
   * with the bookmark glyph. `isSelfDialog` takes the server's word
   * (`self`, set on the account's own user) and otherwise compares the
   * peer with the account's Telegram id (`tg_id` — `id` is the
   * catalogue's, which no peer is known by).
   */
  function isSelfDialog(dialogData) {
    if (!dialogData) return false;
    if (dialogData.self === true || dialogData.is_self === true) return true;
    if (dialogData.peer_type && dialogData.peer_type !== 'user') return false;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || account.tg_id == null) return false;
    const dialogId = dialogData.id != null ? dialogData.id : dialogData.peer_id;
    return dialogId != null && Number(dialogId) === Number(account.tg_id);
  }

  /**
   * The peer's account has been deleted on Telegram's side. The
   * server still echoes the dialog (so the user can read history)
   * but the `name` is null, the avatar is gone, and the canonical
   * UX is the grey "Deleted Account" placeholder.
   */
  function isDeletedDialog(dialogData) {
    return !!(dialogData && dialogData.deleted === true);
  }

  /**
   * Inline bookmark glyph used for the Saved Messages avatar. Sized
   * to fit the existing `.avatar-initial` shell and recoloured via
   * `currentColor` so it inherits the white-on-blue look from the
   * `data-color="5"` gradient.
   */
  const SAVED_MESSAGES_ICON = (
    '<svg class="saved-messages-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
    '<path d="M5 6.2C5 5.07989 5 4.51984 5.21799 4.09202C5.40973 3.71569 5.71569 3.40973 6.09202 3.21799C6.51984 3 7.07989 3 8.2 3H15.8C16.9201 3 17.4802 3 17.908 3.21799C18.2843 3.40973 18.5903 3.71569 18.782 4.09202C19 4.51984 19 5.07989 19 6.2V21L12 16L5 21V6.2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="currentColor"/>' +
    '</svg>'
  );

  /**
   * Deleted Account avatar glyph — sourced from
   * `icons/user-blocked-2.svg`. Drawn as strokes (no fill) and
   * recoloured via `currentColor` so the parent `.avatar-deleted`
   * tile owns the palette.
   */
  const DELETED_ACCOUNT_ICON = (
    '<svg class="deleted-account-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
    '<path d="M9 10H9.009M15 10H15.009M5 10C5 6.13401 8.13401 3 12 3C15.866 3 19 6.13401 19 10V21L18.1828 20.4552C17.4052 19.9368 17.0165 19.6777 16.605 19.6045C16.2421 19.54 15.8685 19.577 15.5253 19.7114C15.1362 19.8638 14.8058 20.1942 14.145 20.855C14.0649 20.9351 13.9351 20.935 13.8549 20.855C13.4039 20.4052 13.1548 20.1686 12.888 20.0364C12.3285 19.7591 11.6715 19.7591 11.112 20.0364C10.8452 20.1686 10.5961 20.4052 10.1451 20.855C10.0649 20.935 9.93508 20.9351 9.855 20.855C9.19423 20.1942 8.86384 19.8638 8.47469 19.7114C8.13152 19.577 7.75788 19.54 7.39501 19.6045C6.98352 19.6777 6.59475 19.9368 5.81722 20.4552L5 21V10Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>'
  );

  // Longest preview line a dialog row renders before ellipsis. The
  // row itself clips with CSS; the cap keeps the emoji pass from
  // converting a whole message body that will never be seen.
  const PREVIEW_MAX_LENGTH = 60;

  /**
   * Build the inner HTML for `.message-preview`. Shared by the full
   * renderer and the granular patcher so both produce byte-identical
   * markup — the patcher relies on string equality to skip a DOM
   * write (and therefore avoid emoji `<img>` flicker) when nothing
   * actually changed.
   *
   * The preview line itself comes from `MessagePreview`, which reads
   * every shape a `last_message` block can take (plain body, media
   * descriptor, service event, poll / contact / location) — the dialog
   * row only decides how long it may be and runs it through the emoji
   * pipeline.
   */
  function buildMessagePreviewHTML(dialog) {
    const last = dialog && dialog.last_message;
    if (!last || last.removed) return '';

    const preview = MessagePreview.toText(last, PREVIEW_MAX_LENGTH);
    if (!preview) return '';

    // Run the full preview string (icon + body) through `EmojiProcessor`
    // in a single pass so the media-type icon (📷, 🎥, …) and any emoji
    // inside the body are both converted to `<img>` tags. The
    // earlier two-pass approach prepended the raw icon character after
    // emoji processing, which leaked the native browser glyph into the
    // dialog row whenever the live `telegram_update` patcher rebuilt
    // the preview.
    if (EmojiProcessor && EmojiProcessor.processTextForElement) {
      return EmojiProcessor.processTextForElement(preview, 'preview');
    }
    return preview;
  }

  function buildTitleHTML(dialog, self, deleted) {
    let title;
    if (self) title = I18n.t('dialogs.saved_messages');
    else if (deleted) title = I18n.t('dialogs.deleted_account');
    else title = dialog.title || '';
    if (EmojiProcessor && EmojiProcessor.processTextForElement) {
      return EmojiProcessor.processTextForElement(title, 'title');
    }
    return title;
  }

  function buildAvatarHTML(dialog, self, deleted) {
    let title;
    if (self) title = I18n.t('dialogs.saved_messages');
    else if (deleted) title = I18n.t('dialogs.deleted_account');
    else title = dialog.title || '';

    if (self) {
      return `<div class="avatar-initial dialog-avatar-img avatar-saved" data-color="5">${SAVED_MESSAGES_ICON}</div>`;
    }
    if (deleted) {
      // Deleted peers never carry an avatar — skip the photo branch
      // and the colored-initial fallback so we never leak the old
      // first letter of the account name onto a tombstoned row.
      return `<div class="avatar-initial dialog-avatar-img avatar-deleted">${DELETED_ACCOUNT_ICON}</div>`;
    }
    if (dialog.photo && dialog.has_photo) {
      return `<img src="${dialog.photo}" alt="${title}" class="dialog-avatar-img">`;
    }
    if (typeof AvatarGenerator !== 'undefined' && typeof AvatarGenerator.generateHTML === 'function') {
      return AvatarGenerator.generateHTML(dialog, 'dialog-avatar-img');
    }
    const initials = title ? title.charAt(0).toUpperCase() : '?';
    let colorIndex = 0;
    if (dialog.id) {
      if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
        colorIndex = Utils.getColorFromId(dialog.id);
      } else {
        colorIndex = Math.abs(dialog.id) % 7;
      }
    }
    return `<div class="avatar-initial dialog-avatar-img" data-color="${colorIndex}"><span>${initials}</span></div>`;
  }

  function formatDialogTime(date) {
    return DateFormatter.listTime(date);
  }

  function getUnreadCount(dialog) {
    return dialog.calculated_unread_count !== undefined ? dialog.calculated_unread_count : dialog.unread_count || 0;
  }

  /**
   * The delivery mark of the row's last message when the account sent it:
   * `pending` while it is on its way, `read` once the peer read up to it,
   * `delivered` before that. `null` for anything else — an incoming or a
   * service message, Saved Messages, a channel post (nobody receives it to
   * read it) — the same rule the chat applies to its bubbles.
   */
  function deliveryStateOf(dialog, self) {
    const last = dialog && dialog.last_message;
    if (!last || last.out !== true || self || last.removed) return null;
    if (last.pending) return 'pending';
    if (dialog.type === 'channel' || last.type === 'service' || last.action_type) return null;
    const id = Number(last.id);
    if (!Number.isFinite(id) || id <= 0) return 'delivered';
    return Number(dialog.read_outbox_max_id) >= id ? 'read' : 'delivered';
  }

  /** The delivery mark (see `deliveryStateOf`), drawn with the chat's glyphs. */
  function buildDeliveryStatusHTML(state) {
    if (!state || typeof MessageRenderer === 'undefined' || !MessageRenderer.deliveryStatusIcon) return '';
    const label = Utils.escapeHtml(I18n.t(`status.${state}`));
    return (
      `<span class="delivery-status ${state}" data-state="${state}" title="${label}" aria-label="${label}">` +
      `${MessageRenderer.deliveryStatusIcon(state)}</span>`
    );
  }

  function generateDialogHTML(dialogData) {
    const dialog = presentedDialog(dialogData);
    const { id, username, date, muted } = dialog;
    const pinned = isPinnedInView(dialog);
    const isActive = currentDialogId === id;
    const self = isSelfDialog(dialog);
    const deleted = !self && isDeletedDialog(dialog);
    // Saved Messages and Deleted Account both swallow the username
    // strip — a `@deleted` handle is meaningless and the bookmark
    // tile already labels itself.
    const displayUsername = self || deleted ? '' : username;
    const unreadCount = getUnreadCount(dialog);
    const hasUnread = unreadCount > 0;
    const messagePreview = buildMessagePreviewHTML(dialog);
    const processedTitle = buildTitleHTML(dialog, self, deleted);
    const avatarHTML = buildAvatarHTML(dialog, self, deleted);
    const formattedTime = formatDialogTime(date);
    const deliveryStatus = buildDeliveryStatusHTML(deliveryStateOf(dialog, self));

    const stateClass = self
      ? ' dialog-saved-messages'
      : deleted
      ? ' dialog-deleted'
      : '';

    return `
      <div class="dialog-item ${isActive ? 'active' : ''}${stateClass}" data-id="${id}" data-date="${date || 0}">
        <div class="dialog-avatar${storyRingClass(dialog, self, deleted)}"${storyRingAttributes(dialog, self, deleted)}>
          ${avatarHTML}
          ${pinned ? `<div class="pinned-indicator">${PINNED_ICON_SVG}</div>` : ''}
        </div>
        <div class="dialog-content">
          <div class="dialog-header">
            <div class="dialog-title">
              <span class="title-text">${processedTitle}</span>
              ${displayUsername ? `<span class="dialog-username"> @${displayUsername}</span>` : ''}
            </div>
            <div class="dialog-meta">
              ${deliveryStatus}
              <div class="dialog-time" data-datetime="${date || ''}" data-datetime-style="list">${formattedTime}</div>
            </div>
          </div>
          <div class="dialog-message">
            <span class="message-preview">${messagePreview}</span>
            <div class="dialog-badges">
              ${muted ? `<span class="muted-icon">${MUTED_ICON_SVG}</span>` : ''}
              ${
                hasUnread
                  ? `<span class="dialog-unread">${unreadCount > 99 ? '99+' : unreadCount}</span>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Apply field-level updates to an existing `.dialog-item` instead
   * of replacing the element. The naive replace path forces the
   * browser to re-instantiate the avatar `<img>` inside the preview,
   * which produces a visible flicker on the periodic `get_dialogs`
   * refresh — even on dialogs whose fields didn't actually change.
   * String comparisons on the pre-built HTML let us skip writes
   * whenever a section is already up to date, so the DOM is only
   * touched where it must be.
   *
   * The patcher intentionally never touches the `active` class or
   * the `data-id` attribute. `active` is UI state owned by
   * `setCurrentDialog` / `updateActiveDialogUI` — re-deriving it
   * here from `currentDialogId === dialog.id` would flip the class
   * to the wrong row on any timing or id-type mismatch between the
   * cached selection and the freshly normalised payload. `data-id`
   * is the row's identity and must survive every refresh untouched.
   */
  function patchDialogElement(element, dialogData) {
    const dialog = presentedDialog(dialogData);
    const self = isSelfDialog(dialog);
    const deleted = !self && isDeletedDialog(dialog);

    if (element.classList.contains('dialog-saved-messages') !== self) {
      element.classList.toggle('dialog-saved-messages', self);
    }
    if (element.classList.contains('dialog-deleted') !== deleted) {
      element.classList.toggle('dialog-deleted', deleted);
    }

    const dateValue = String(dialog.date || 0);
    if (element.dataset.date !== dateValue) {
      element.dataset.date = dateValue;
    }

    const titleSpan = element.querySelector('.title-text');
    if (titleSpan) {
      const titleHTML = buildTitleHTML(dialog, self, deleted);
      if (titleSpan.innerHTML !== titleHTML) {
        titleSpan.innerHTML = titleHTML;
      }
    }

    const titleWrap = element.querySelector('.dialog-title');
    if (titleWrap) {
      let usernameSpan = titleWrap.querySelector('.dialog-username');
      const displayUsername = self || deleted ? '' : dialog.username || '';
      if (displayUsername) {
        const expected = ` @${displayUsername}`;
        if (!usernameSpan) {
          usernameSpan = document.createElement('span');
          usernameSpan.className = 'dialog-username';
          titleWrap.appendChild(usernameSpan);
        }
        if (usernameSpan.textContent !== expected) {
          usernameSpan.textContent = expected;
        }
      } else if (usernameSpan) {
        usernameSpan.remove();
      }
    }

    const timeEl = element.querySelector('.dialog-time');
    if (timeEl) {
      // `bind` rewrites the text only when the rendered label changed,
      // and re-stamps the timestamp so the row follows a language
      // switch without a full re-render.
      DateFormatter.bind(timeEl, dialog.date, 'list');
    }

    const metaEl = element.querySelector('.dialog-meta');
    if (metaEl) {
      patchDeliveryStatus(metaEl, deliveryStateOf(dialog, self));
    }

    const previewEl = element.querySelector('.message-preview');
    if (previewEl) {
      const previewHTML = buildMessagePreviewHTML(dialog);
      if (previewEl.innerHTML !== previewHTML) {
        previewEl.innerHTML = previewHTML;
      }
    }

    const badgesEl = element.querySelector('.dialog-badges');
    if (badgesEl) {
      patchDialogBadges(badgesEl, dialog);
    }

    const avatarBox = element.querySelector('.dialog-avatar');
    if (avatarBox) {
      patchDialogAvatar(avatarBox, dialog, self, deleted);
    }
  }

  /** Bring the row's delivery mark to `state` (`null` removes it). */
  function patchDeliveryStatus(metaEl, state) {
    const status = metaEl.querySelector(':scope > .delivery-status');
    if (!state) {
      if (status) status.remove();
      return;
    }
    if (status && status.dataset.state === state && status.title === I18n.t(`status.${state}`)) return;
    const html = buildDeliveryStatusHTML(state);
    if (!html) return;
    if (status) status.outerHTML = html;
    else metaEl.insertAdjacentHTML('afterbegin', html);
  }

  function patchDialogBadges(badgesEl, dialog) {
    let mutedIcon = badgesEl.querySelector('.muted-icon');
    if (dialog.muted) {
      if (!mutedIcon) {
        mutedIcon = document.createElement('span');
        mutedIcon.className = 'muted-icon';
        mutedIcon.innerHTML = MUTED_ICON_SVG;
        badgesEl.insertBefore(mutedIcon, badgesEl.firstChild);
      }
    } else if (mutedIcon) {
      mutedIcon.remove();
    }

    const unreadCount = getUnreadCount(dialog);
    let unreadBadge = badgesEl.querySelector('.dialog-unread');
    if (unreadCount > 0) {
      const text = unreadCount > 99 ? '99+' : String(unreadCount);
      if (!unreadBadge) {
        unreadBadge = document.createElement('span');
        unreadBadge.className = 'dialog-unread';
        badgesEl.appendChild(unreadBadge);
      }
      if (unreadBadge.textContent !== text) {
        unreadBadge.textContent = text;
      }
    } else if (unreadBadge) {
      unreadBadge.remove();
    }
  }

  /**
   * Story ring classes of a row's avatar box: the peer has active stories
   * (see `StoriesComponent.ringOf`). Saved Messages and deleted accounts
   * never carry one.
   */
  function storyRingClass(dialog, self, deleted) {
    if (self || deleted || typeof StoriesComponent === 'undefined') return '';
    return StoriesComponent.ringClasses(StoriesComponent.ringOf(dialog.peer_type, dialog.id));
  }

  function storyRingAttributes(dialog, self, deleted) {
    if (!storyRingClass(dialog, self, deleted)) return '';
    const label = I18n.t('stories.view');
    return ` data-tooltip="${label}" aria-label="${label}"`;
  }

  /** Bring a row's avatar box in line with the peer's story state. */
  function patchStoryRing(avatarBox, dialog, self, deleted) {
    const expectedClass = 'dialog-avatar' + storyRingClass(dialog, self, deleted);
    if (avatarBox.className === expectedClass) return;
    avatarBox.className = expectedClass;
    if (expectedClass === 'dialog-avatar') {
      avatarBox.removeAttribute('data-tooltip');
      avatarBox.removeAttribute('aria-label');
    } else {
      avatarBox.setAttribute('data-tooltip', I18n.t('stories.view'));
      avatarBox.setAttribute('aria-label', I18n.t('stories.view'));
    }
  }

  /** Re-derive every visible row's story ring (`stories-changed`). */
  function patchStoryRings() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    const cache = currentAccount && currentAccount.session_id ? dialogsCache.get(currentAccount.session_id) : null;
    if (!cache || !dialogsList) return;
    dialogsList.querySelectorAll('.dialog-item').forEach((element) => {
      const dialog = cache.get(parseInt(element.dataset.id, 10));
      const avatarBox = element.querySelector('.dialog-avatar');
      if (!dialog || !avatarBox) return;
      const self = isSelfDialog(dialog);
      patchStoryRing(avatarBox, dialog, self, !self && isDeletedDialog(dialog));
    });
  }

  function patchDialogAvatar(avatarBox, dialog, self, deleted) {
    patchStoryRing(avatarBox, dialog, self, deleted);
    const expectedAvatarHTML = buildAvatarHTML(dialog, self, deleted);
    const currentAvatar = avatarBox.querySelector('.dialog-avatar-img');
    const currentAvatarHTML = currentAvatar ? currentAvatar.outerHTML : '';
    if (currentAvatarHTML !== expectedAvatarHTML) {
      if (currentAvatar) {
        currentAvatar.outerHTML = expectedAvatarHTML;
      } else {
        avatarBox.insertAdjacentHTML('afterbegin', expectedAvatarHTML);
      }
    }

    let pinned = avatarBox.querySelector('.pinned-indicator');
    if (isPinnedInView(dialog)) {
      if (!pinned) {
        pinned = document.createElement('div');
        pinned.className = 'pinned-indicator';
        pinned.innerHTML = PINNED_ICON_SVG;
        avatarBox.appendChild(pinned);
      }
    } else if (pinned) {
      pinned.remove();
    }
  }

  /**
   * Build a fresh `.dialog-item` element. Clicks reach it through the
   * list's own handler (see `setup`), so a row needs no listener of its own.
   */
  function buildDialogElement(dialog) {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = generateDialogHTML(dialog);
    return wrapper.firstElementChild;
  }

  /**
   * Update the dialog statistics
   */
  function updateDialogStats() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    const accountDialogsCache = currentAccount && currentAccount.session_id
      ? dialogsCache.get(currentAccount.session_id)
      : null;
    if (!accountDialogsCache) {
      renderDialogStats(0, 0);
      return;
    }

    const totalDialogs = accountDialogsCache.size;
    let totalUnread = 0;

    accountDialogsCache.forEach((dialog) => {
      // Prefer calculated_unread_count when there is one
      const unreadCount =
        dialog.calculated_unread_count !== undefined ? dialog.calculated_unread_count : dialog.unread_count || 0;
      totalUnread += unreadCount;
    });

    renderDialogStats(totalDialogs, totalUnread);
  }

  /** The footer line: how many dialogs, how many unread, in the plural forms of the active language. */
  function renderDialogStats(total, unread) {
    if (!dialogsStats) return;
    const label = (count, key) => Utils.escapeHtml(
      I18n.t(I18n.pluralKey(count, key), { count: I18n.formatNumber(count) })
    );
    dialogsStats.innerHTML = `
      <span class="total-dialogs">${label(total, 'dialogs.total')}</span>
      <span class="unread-count">${label(unread, 'dialogs.unread_count')}</span>
    `;
  }

  function calculateUnreadCount(dialog) {
    if (!dialog || !dialog.last_read_message_id) {
      return dialog?.unread_count || 0;
    }

    // With last_read_message_id the count could be exact,
    // but that takes every message, which is not always there,
    // so the two are combined

    if (dialog.last_message && dialog.last_message.id > dialog.last_read_message_id) {
      // The last message is newer than the last read one
      // At least 1 unread
      return Math.max(1, dialog.unread_count || 0);
    }

    return dialog.unread_count || 0;
  }

  function updateUnreadCounts() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    const accountDialogsCache = dialogsCache.get(currentAccount.session_id);
    if (!accountDialogsCache) return;

    // Recount the unread messages of every dialog
    accountDialogsCache.forEach((dialog) => {
      if (dialog.last_read_message_id) {
        dialog.calculated_unread_count = calculateUnreadCount(dialog);
      }
    });

    // Update the statistics
    updateDialogStats();
  }

  /**
   * Apply fresh dialog data — server snapshots, live bumps, local edits —
   * without rebuilding the list. The cache is folder-agnostic (the union of
   * every dialog the account showed); `syncVisibleRows` then gives each
   * dialog that changed a row in the active folder or takes it away, and
   * puts the rows in list order, sliding them on screen. No `innerHTML`
   * reset happens, so avatars and emoji images keep their loaded bytes.
   *
   * `options.since` marks the data as a server snapshot requested at that
   * `activitySequence`: what the list saw live after it is kept (see
   * `mergeDialogSnapshot`).
   */
  function applyDialogRefresh(dialogs, options = {}) {
    if (!dialogs || dialogs.length === 0) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    let cache = dialogsCache.get(currentAccount.session_id);
    if (!cache) {
      cache = new Map();
      dialogsCache.set(currentAccount.session_id, cache);
    }

    const changed = new Set();
    dialogs.forEach((raw) => {
      const incoming = normalizeDialog(raw);
      if (!incoming || incoming.id == null || !(incoming.date > 0)) return;

      const existingDialog = cache.get(incoming.id);
      const dialog = mergeDialogSnapshot(existingDialog, incoming, options.since);
      if (dialog.last_read_message_id) {
        dialog.calculated_unread_count = calculateUnreadCount(dialog);
      }
      cache.set(dialog.id, dialog);
      if (!existingDialog || hasDialogChanged(existingDialog, dialog)) changed.add(String(dialog.id));
    });

    if (changed.size) syncVisibleRows(changed, { animate: true });
    else updateDialogStats();
  }

  /**
   * Follow a message the account is sending (`message-outgoing`, see
   * `OutgoingMessages`):
   *
   *   - `sending` — the message shows in its dialog's row with a clock, and
   *     the dialog moves to the top;
   *   - `sent` — it becomes the dialog's last message, with the id and date
   *     the server gave it, unless the dialog already shows that message (the
   *     live echo came first) or a newer one. A dialog the list does not
   *     hold yet is read from the server, so it appears on top;
   *   - `failed` — the row goes back to what it showed before; the message
   *     stays in the chat, marked as failed.
   */
  function applyOutgoingMessage(detail) {
    const sessionId = detail.sessionId;
    if (!sessionId || !detail.key) return;

    if (detail.phase === 'sending') {
      if (detail.dialogId == null) return;
      let bySession = outgoingBySession.get(sessionId);
      if (!bySession) {
        bySession = new Map();
        outgoingBySession.set(sessionId, bySession);
      }
      const key = String(detail.dialogId);
      if (!bySession.has(key)) bySession.set(key, []);
      activitySequence += 1;
      bySession.get(key).push({
        key: detail.key,
        message: detail.message,
        date: Number(detail.message && detail.message.date) || 0,
        sequence: activitySequence,
      });
      refreshOutgoingRow(sessionId, key);
      return;
    }

    const peerId = detail.peer && Number(detail.peer.id);
    const dialogId = detail.dialogId != null ? detail.dialogId : peerId || null;
    if (dialogId == null) return;
    const key = String(dialogId);
    const entry = takeOutgoing(sessionId, key, detail.key);

    if (detail.phase === 'sent') {
      recordSentMessage(sessionId, dialogId, entry, detail);
      return;
    }
    if (entry) refreshOutgoingRow(sessionId, key);
  }

  /** Remove the outgoing entry `entryKey` of a dialog and return it (or `null`). */
  function takeOutgoing(sessionId, dialogKey, entryKey) {
    const bySession = outgoingBySession.get(sessionId);
    const entries = bySession && bySession.get(dialogKey);
    if (!entries) return null;
    const index = entries.findIndex((entry) => entry.key === entryKey);
    const entry = index === -1 ? null : entries.splice(index, 1)[0];
    if (!entries.length) bySession.delete(dialogKey);
    if (!bySession.size) outgoingBySession.delete(sessionId);
    return entry;
  }

  /** Redraw and re-place one dialog's row, when its session is the one shown. */
  function refreshOutgoingRow(sessionId, dialogKey) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || currentAccount.session_id !== sessionId) return;
    syncVisibleRows(new Set([dialogKey]), { animate: true });
  }

  /** The `sent` step of `applyOutgoingMessage`. */
  function recordSentMessage(sessionId, dialogId, entry, detail) {
    const cache = dialogsCache.get(sessionId);
    const cacheKey = cache
      ? [dialogId, Number(dialogId), String(dialogId)].find((candidate) => cache.has(candidate))
      : undefined;
    const isCurrent = (() => {
      const currentAccount = AccountsComponent.getCurrentAccount();
      return !!currentAccount && currentAccount.session_id === sessionId;
    })();

    if (cacheKey === undefined) {
      // Not in the list yet (a forward to a chat further down, a new
      // recipient): read it, so it appears where it now belongs.
      if (isCurrent) {
        const peer = detail.peer;
        syncDialog(peer && peer.username ? `@${peer.username}` : Number(dialogId));
      }
      return;
    }

    const dialog = cache.get(cacheKey);
    const ids = Array.isArray(detail.ids) ? detail.ids : [];
    const id = ids.length ? ids[ids.length - 1] : null;
    const sent = detail.message || (entry && entry.message) || {};
    const date = detail.date || Number(sent.date) || 0;
    const shown = dialog.last_message;
    const shownId = shown ? Number(shown.id) : NaN;
    // Ids grow within a dialog; without one, the dates decide.
    const newer = id != null
      ? !(Number.isFinite(shownId) && shownId >= id)
      : !shown || (Number(shown.date) || 0) <= date;

    if (newer) {
      activitySequence += 1;
      cache.set(cacheKey, Object.assign({}, dialog, {
        last_message: Object.assign({}, sent, { id, date, out: true, pending: false }),
        date: Math.max(date, dialog.date || 0),
        top_message_id: id != null ? id : dialog.top_message_id,
        activity_seq: activitySequence,
      }));
    }
    if (isCurrent && (entry || newer)) {
      syncVisibleRows(new Set([String(dialog.id)]), { animate: true });
    }
  }

  /**
   * Drop a dialog the account no longer has — a chat it left, deleted or
   * blocked — from the cache, the list, the selection and the counters,
   * so no later re-render brings the row back. Returns whether the dialog
   * was in the cache.
   */
  function removeDialog(dialogId) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || dialogId == null) return false;

    const cache = dialogsCache.get(currentAccount.session_id);
    // Ids arrive as numbers from the API and as strings from `data-id`.
    const key = cache
      ? [dialogId, Number(dialogId), String(dialogId)].find((candidate) => cache.has(candidate))
      : undefined;
    const known = key !== undefined && cache.delete(key);
    if (currentDialogId != null && String(currentDialogId) === String(dialogId)) {
      currentDialogId = null;
    }

    const row = dialogsList && dialogsList.querySelector(`.dialog-item[data-id="${dialogId}"]`);
    if (row) {
      const fade = typeof row.animate === 'function'
        ? row.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: 'ease-out' })
        : null;
      const detach = () => {
        row.remove();
        // The last row of the active folder gone: show its empty state.
        if (!isSearchMode() && dialogsList && !dialogsList.querySelector('.dialog-item')) {
          renderDialogs();
        }
      };
      if (fade && fade.finished) fade.finished.then(detach, detach);
      else detach();
    }

    updateDialogStats();
    return known;
  }

  /** Move the entry `map` keeps for session `from` to session `to`. */
  function moveSessionEntry(map, from, to) {
    if (!from || !to || from === to || !map.has(from)) return;
    if (!map.has(to)) map.set(to, map.get(from));
    map.delete(from);
  }

  /**
   * Bring the head of the active folder in line with the server, patching
   * rows in place (`applyDialogRefresh`) rather than reloading the list —
   * after the connection came back, when whatever arrived meanwhile never
   * reached the live-updates stream, and after the pins changed elsewhere.
   */
  async function catchUpDialogs() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || isSearchMode()) return;
    const filterId = currentFilterId;
    const folderId = filterId === ARCHIVED_FILTER_ID ? 1 : 0;
    const since = activitySequence;
    try {
      const response = await WebSocketManager.getDialogs(currentAccount.session_id, {
        limit: CONSTANTS.UI.DIALOG_LOAD_LIMIT,
        folder_id: folderId,
      });
      if (AccountsComponent.getCurrentAccount() !== currentAccount) return;
      // Another side of the archive boundary: the cache holds other dialogs now.
      if ((currentFilterId === ARCHIVED_FILTER_ID) !== (filterId === ARCHIVED_FILTER_ID)) return;
      const fetched = extractDialogs(response);
      markDialogsFolder(fetched, folderId);
      rankPinnedDialogs(fetched, null);
      const released = releaseStalePins(fetched, folderId === 1);
      if (fetched.length) applyDialogRefresh(fetched, { since });
      if (released.size) syncVisibleRows(released, { animate: true });
    } catch (error) {
      console.warn('⚠️ Could not catch the dialogs up:', error && error.message ? error.message : error);
    }
  }

  /**
   * The head of a folder lists all its pinned dialogs first. A dialog of
   * that folder still pinned in the cache but not among them was unpinned
   * elsewhere: it is unpinned here too. Only a page whose pins end before
   * the page does says so. Returns the ids (`String`) of the dialogs released.
   */
  function releaseStalePins(page, archived) {
    const released = new Set();
    const currentAccount = AccountsComponent.getCurrentAccount();
    const cache = currentAccount && currentAccount.session_id ? dialogsCache.get(currentAccount.session_id) : null;
    const pinned = new Set(page.filter((dialog) => dialog.pinned === true).map((dialog) => String(dialog.id)));
    if (!cache || pinned.size >= page.length) return released;
    cache.forEach((dialog, key) => {
      if (dialog.pinned !== true || (dialog.archived === true) !== archived || pinned.has(String(dialog.id))) return;
      const unpinned = Object.assign({}, dialog, { pinned: false });
      delete unpinned.pin_rank;
      cache.set(key, unpinned);
      released.add(String(dialog.id));
    });
    return released;
  }

  /**
   * Bring one dialog in line with the server — after the account joined a
   * chat the list does not hold yet (opened from search or a link, kept
   * as a dateless synthetic row until now), or sent a message to one.
   * `target` is anything `get_peer_dialogs` resolves: `@username`, an id,
   * a peer descriptor. Resolves to the fresh dialog, or `null` when it
   * could not be fetched (the next list load picks it up then).
   */
  async function syncDialog(target) {
    if (target == null || target === '') return null;
    const fetched = await syncDialogs([target]);
    return fetched[0] || null;
  }

  /** `syncDialog` for several dialogs in one request; resolves to those fetched. */
  async function syncDialogs(targets) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || !targets.length) return [];
    const since = activitySequence;
    try {
      const response = await WebSocketManager.getPeerDialogs(currentAccount.session_id, targets);
      if (AccountsComponent.getCurrentAccount() !== currentAccount) return [];
      const fetched = extractDialogs(response);
      if (fetched.length) applyDialogRefresh(fetched, { since });
      return fetched;
    } catch (error) {
      console.warn('⚠️ Could not refresh the dialogs of', targets, error && error.message ? error.message : error);
      return [];
    }
  }

  // Dialogs whose top message was deleted, by `String(id)` → target.
  const resyncTargets = new Map();
  let resyncTimer = null;

  /**
   * Read a dialog again once its top message is gone: the row moves back to
   * the message before it, which only the server knows. Dialogs whose
   * messages go close together are read in one request.
   */
  function scheduleDialogResync(dialog) {
    if (!dialog || dialog.id == null) return;
    resyncTargets.set(String(dialog.id), dialog.username ? `@${dialog.username}` : dialog.id);
    if (resyncTimer) return;
    resyncTimer = setTimeout(() => {
      resyncTimer = null;
      const targets = Array.from(resyncTargets.values());
      resyncTargets.clear();
      syncDialogs(targets);
    }, RESYNC_DELAY_MS);
  }

  let headRefreshTimer = null;

  /** `catchUpDialogs` once a burst of pin changes is over. */
  function scheduleHeadRefresh() {
    clearTimeout(headRefreshTimer);
    headRefreshTimer = setTimeout(() => {
      headRefreshTimer = null;
      catchUpDialogs();
    }, HEAD_REFRESH_DELAY_MS);
  }

  // ---------------------------------------------------------------------
  // Live-updates handling
  // ---------------------------------------------------------------------

  /**
   * Fan-out for `WebSocketManager` `'update'` events. Every parsed
   * sub-update is routed here. The dispatch is purely local — we
   * patch the cached dialog row from the parsed payload (`peer_id` /
   * `from_id` / `id` / `date` / `text` / `text_html`) and never fire
   * a follow-up `get_dialogs` / `parse_messages` against the backend
   * from this path; that round-trip would race the user's clicks
   * (the typical source of stale-session `NO_SESSION` rejections).
   * Updates that target an unknown peer are dropped silently — the
   * dialog will appear after the user reloads or scrolls into the
   * relevant page of the list.
   */
  function handleLiveUpdate(detail) {
    if (!detail || !detail.update_type) return;

    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;
    if (detail.session_id && detail.session_id !== currentAccount.session_id) return;

    const data = detail.data || {};
    const envelopeDate = typeof detail.date === 'number' ? detail.date : null;

    switch (detail.update_type) {
      case 'updateNewMessage':
      case 'updateNewChannelMessage':
        applyParsedMessageBump(detail.container, data, currentAccount, envelopeDate);
        break;

      case 'updateEditMessage':
      case 'updateEditChannelMessage':
        applyParsedMessageEdit(detail.container, data, currentAccount);
        break;

      case 'updateShortSentMessage':
      case 'updateMessageID':
        // Outbound echo / random-id mapping for the local client's
        // own send. The row already follows the send itself, from the
        // moment it started (`applyOutgoingMessage`).
        break;

      case 'updateDialogPinned':
      case 'updatePinnedDialogs':
        // Pins changed on another device. The payload is not decoded,
        // so the head of the list — which lists every pin first — is
        // read again.
        scheduleHeadRefresh();
        break;

      case 'updatesTooLong':
        // Backend listener is catching up via `updates.getDifference`
        // on its own. The diff-poll backstop will replay the missed
        // events as regular update entries — no client-side action.
        break;

      case 'updateDeleteMessages':
      case 'updateDeleteChannelMessages':
        applyParsedDelete(detail.update_type, data, currentAccount);
        break;

      case 'updateReadHistoryInbox':
        applyInboxRead(data.peer_id, data.max_id, data.still_unread_count);
        break;
      case 'updateReadChannelInbox':
        applyInboxRead(data.channel_id, data.max_id, data.still_unread_count);
        break;

      case 'updateReadHistoryOutbox':
        applyOutboxRead(data.peer_id, data.max_id);
        break;
      case 'updateReadChannelOutbox':
        applyOutboxRead(data.channel_id, data.max_id);
        break;

      // Typing indicators, user status changes, reactions, views,
      // forwards, `updateChannelTooLong`, ... are intentionally
      // ignored here — the dialog list does not surface them today.
      default:
        break;
    }
  }

  /**
   * Resolve the message id across the two field-name conventions:
   * the full `updateNewMessage` payload uses `id`, while the
   * synthesised `updateShortMessage` / `updateShortChatMessage`
   * containers use `message_id`.
   */
  function resolveUpdateMessageId(data) {
    if (data == null) return null;
    if (data.id != null) return data.id;
    if (data.message_id != null) return data.message_id;
    return null;
  }

  /**
   * Resolve the implicit peer id for a parsed message-bearing
   * update. The generic `updateNewMessage` / `updateNewChannelMessage`
   * payloads expose `peer_id` directly; the synthesised PM / group
   * containers expose `user_id` / `chat_id` instead. Returns `null`
   * when the payload is too thin to identify the dialog.
   */
  function resolveUpdatePeerId(container, data) {
    if (data.peer_id != null) return data.peer_id;
    if (data.chat_id != null) return data.chat_id;
    if (data.user_id != null) return data.user_id;
    if (container === 'updateShortChatMessage') return data.chat_id;
    if (container === 'updateShortMessage') return data.user_id;
    return null;
  }

  /**
   * Synthesise a minimal *placeholder* dialog row for a peer the
   * cache has never seen. Used for first-contact scenarios — the
   * synthesised `updateShortMessage` container only carries
   * `user_id` / `message_id` / `text`, no peer profile, so the row
   * starts with empty `title` / `username` and relies on the avatar
   * generator's initial-letter fallback. The placeholder is left
   * with `date = 0` and no `last_message` so the regular
   * `applyParsedMessageBump` flow below treats it as a fresh peer
   * and writes the first `last_message` through the canonical path
   * (which also bumps `unread_count` / `top_message_id`). The async
   * `enrichSynthesisedDialog` follow-up patches title / photo /
   * type-specific flags once `get_entity_info` resolves the profile.
   */
  function buildSynthesisedDialog(container, data, peerId) {
    if (peerId == null) return null;

    let peerType = 'user';
    if (container === 'updateShortChatMessage') peerType = 'chat';
    else if (container === 'updateNewChannelMessage') peerType = 'channel';
    else if (data.peer && data.peer.type) peerType = data.peer.type;
    else if (data.chat_id != null) peerType = 'chat';

    const profile = data.peer && typeof data.peer === 'object' ? data.peer : null;
    const title = (profile && profile.name) || '';
    const username = (profile && profile.username) || null;

    return normalizeDialog({
      id: peerId,
      peer_id: peerId,
      peer_type: peerType,
      name: title,
      title,
      username,
      // Sentinel so a follow-up update doesn't treat the placeholder
      // as a real `last_message` for edit-detection. The bump path
      // immediately overwrites this with the parsed payload.
      date: 1,
      unread_count: 0,
      unread_mentions: 0,
      unread_reactions: 0,
      top_message_id: 0,
      pinned: false,
      muted: false,
      broadcast: peerType === 'channel' && profile && profile.type === 'channel'
        ? !(profile.megagroup === true)
        : false,
      megagroup: profile && profile.megagroup === true,
      verified: false,
      scam: false,
      __synthesised: true,
    });
  }

  /**
   * Enrich a synthesised dialog row with the proper peer profile
   * (title, username, photo, type-specific flags). Fires `get_entity_info`
   * in the background and patches the cached dialog in place once the
   * response arrives. Failures are swallowed — the row keeps its
   * placeholder title until a full `loadDialogs()` refresh resolves it.
   */
  function enrichSynthesisedDialog(sessionId, peerId, container, data) {
    if (!sessionId || peerId == null) return;
    if (typeof WebSocketManager === 'undefined' || typeof WebSocketManager.getEntityInfo !== 'function') {
      return;
    }

    // The backend's `get_entity_info` accepts raw peer ids the same
    // way `parse_messages` / `join_target` do — pass `peerId`
    // directly. The `container` / `data` arguments are kept around
    // for future shape-aware fallbacks and to avoid a breaking
    // signature change later.
    void container;
    void data;

    WebSocketManager.getEntityInfo(sessionId, peerId)
      .then((response) => {
        const cache = dialogsCache.get(sessionId);
        if (!cache || !cache.has(peerId)) return;
        const cached = cache.get(peerId);
        if (!cached.__synthesised) return;

        const payload = (response && response.result) || (response && response.data) || response || {};
        const inner = payload.user || payload.chat || payload.channel || payload.entity || payload;
        if (!inner || typeof inner !== 'object') return;

        const firstName = inner.first_name || '';
        const lastName = inner.last_name || '';
        const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();
        const title = inner.title || inner.name || fullName || cached.title || '';

        const enriched = normalizeDialog(Object.assign({}, cached, {
          title,
          name: title,
          username: inner.username || cached.username || null,
          first_name: firstName || cached.first_name || null,
          last_name: lastName || cached.last_name || null,
          bot: inner.bot === true || inner.is_bot === true,
          megagroup: inner.megagroup === true,
          broadcast: inner.broadcast === true,
          verified: inner.verified === true,
          scam: inner.scam === true,
          fake: inner.fake === true,
          premium: inner.premium === true,
          deleted: inner.deleted === true,
          access_hash: inner.access_hash != null ? inner.access_hash : cached.access_hash,
          photo: inner.photo || cached.photo,
          has_photo: !!(inner.photo || cached.photo),
          __synthesised: false,
        }));
        if (!enriched) return;

        cache.set(peerId, enriched);
        applyDialogRefresh([enriched]);
      })
      .catch((error) => {
        console.warn('get_entity_info failed for synthesised dialog:', error && error.message ? error.message : error);
      });
  }

  /**
   * The `last_message` block of a row, built from a parsed update alone:
   * `MessagePreview.extract` keeps every field the preview is drawn from
   * — body, media kind (stickers, voice, round video promoted from their
   * attributes), service action, poll, contact, location — and `meta`
   * adds the id, date, direction and sender.
   */
  function buildLastMessageFromUpdate(data, meta) {
    const preview = MessagePreview.extract(data);
    if (preview.text == null && preview.message == null) preview.text = '';
    return Object.assign(preview, meta);
  }

  /**
   * Patch the dialog row for a freshly arrived message. Builds the
   * `last_message` block from the parsed update payload, bumps the
   * dialog's `date` / `top_message_id`, and increments
   * `unread_count` for incoming messages. The list is then re-sorted
   * in place via the existing `applyDialogRefresh` patcher — no
   * `innerHTML` reset, so emoji `<img>` and avatar resources keep
   * their already-resolved bytes.
   *
   * Diff-poll edit detection: the listener's `updates.getDifference`
   * backstop dispatches edits as plain `updateNewMessage` with the
   * existing message id. When the incoming id matches the cached
   * `last_message.id` we route to the edit path so the preview is
   * refreshed without re-counting unread or re-sorting.
   *
   * Updates targeting peers absent from the cache are dropped. We
   * intentionally do not synthesise a placeholder row from a thin
   * update payload (no avatar, no participant counts, ambiguous peer
   * type) — the dialog will surface naturally next time the list is
   * loaded.
   */
  function applyParsedMessageBump(container, data, currentAccount, envelopeDate) {
    if (!data) return;
    const messageId = resolveUpdateMessageId(data);
    if (messageId == null) return;

    const peerId = resolveUpdatePeerId(container, data);
    if (peerId == null) return;

    let cache = dialogsCache.get(currentAccount.session_id);
    if (!cache) {
      cache = new Map();
      dialogsCache.set(currentAccount.session_id, cache);
    }

    // Unknown peer: synthesise a placeholder dialog from whatever the
    // update carries (peer info on full `updateNewMessage` payloads,
    // bare `user_id` / `chat_id` on the synthesised short variants).
    // The placeholder has no `last_message` yet — the bump path
    // below writes the first one through the canonical flow. The
    // async `get_entity_info` follow-up patches title / photo /
    // type-specific flags once the backend resolves the profile.
    let key = cacheKeyOf(cache, peerId);
    if (key === undefined) {
      const placeholder = buildSynthesisedDialog(container, data, peerId);
      if (!placeholder) return;
      cache.set(peerId, placeholder);
      key = peerId;
      enrichSynthesisedDialog(currentAccount.session_id, peerId, container, data);
    }

    const dialog = Object.assign({}, cache.get(key));
    const previousLast = dialog.last_message || {};

    if (previousLast.id != null && Number(previousLast.id) === Number(messageId)) {
      // Same id, fresh content — diff-poll edit path.
      applyParsedMessageEdit(container, data, currentAccount);
      return;
    }
    if (previousLast.id != null && Number(messageId) < Number(previousLast.id)) return;

    const messageDate = typeof data.date === 'number' && data.date > 0
      ? data.date
      : typeof envelopeDate === 'number' && envelopeDate > 0
      ? envelopeDate
      : Math.floor(Date.now() / 1000);
    const isOutgoing = data.out === true;

    // PMs delivered as the synthesised `updateShortMessage` envelope
    // omit `from_id` for inbound messages — the sender is `user_id`
    // (the peer itself). Outbound messages on this path are sent by
    // the local account.
    let fromId = data.from_id;
    if (fromId == null) {
      if (container === 'updateShortMessage') {
        fromId = isOutgoing ? currentAccount.id : data.user_id;
      } else if (isOutgoing) {
        fromId = currentAccount.id;
      }
    }

    // The preview is the new message's alone: nothing of the message it
    // replaces (its media, service action, poll, a removed mark) carries
    // over onto it.
    dialog.last_message = buildLastMessageFromUpdate(data, {
      id: messageId,
      date: messageDate,
      out: isOutgoing,
      from_id: fromId,
    });
    dialog.date = messageDate;
    dialog.top_message_id = messageId;
    activitySequence += 1;
    dialog.activity_seq = activitySequence;

    const ownChat = currentAccount.tg_id != null && Number(peerId) === Number(currentAccount.tg_id);
    // A message landing in the chat on screen is read as it is shown
    // (`ChatManager.seesArrivalIn`): it never adds to the badge.
    const seenOnArrival = !isOutgoing && typeof ChatManager !== 'undefined' &&
      typeof ChatManager.seesArrivalIn === 'function' && ChatManager.seesArrivalIn(peerId);
    if (seenOnArrival) {
      dialog.read_inbox_max_id = Math.max(Number(dialog.read_inbox_max_id) || 0, Number(messageId) || 0);
    } else if (!isOutgoing && !ownChat) {
      const previous = dialog.unread_count || 0;
      dialog.unread_count = previous + 1;
      dialog.calculated_unread_count = dialog.unread_count;
    }

    applyDialogRefresh([dialog]);
  }

  /**
   * Apply an edit update to the dialog's `last_message` preview. If
   * the edited message is not the last one we know about for this
   * peer, the dialog row stays as-is — the badge / preview reflect
   * the most recent message, not the edited one.
   */
  function applyParsedMessageEdit(container, data, currentAccount) {
    if (!data) return;
    const messageId = resolveUpdateMessageId(data);
    if (messageId == null) return;

    const peerId = resolveUpdatePeerId(container, data);
    if (peerId == null) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    const key = cache ? cacheKeyOf(cache, peerId) : undefined;
    if (key === undefined) return;

    const dialog = Object.assign({}, cache.get(key));
    const lastMessage = dialog.last_message;
    if (!lastMessage || Number(lastMessage.id) !== Number(messageId)) return;

    // An edit replaces the text; the attachment stays unless the edit names one.
    const edited = buildLastMessageFromUpdate(data, {
      id: lastMessage.id,
      date: lastMessage.date,
      out: lastMessage.out,
      from_id: lastMessage.from_id,
    });
    if (!data.media && !Array.isArray(data.content)) {
      ['media', 'media_type', 'media_details', 'content'].forEach((field) => {
        if (lastMessage[field] != null) edited[field] = lastMessage[field];
      });
    }
    dialog.last_message = edited;
    cache.set(key, dialog);
    updateDialogElement(dialog);
  }

  /**
   * A message of the current account was edited here (the composer's edit
   * mode): the row follows when it shows that message. The sending session
   * gets no live echo of its own edit.
   */
  function applyMessageEdit(data) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || !data) return;
    applyParsedMessageEdit(null, data, currentAccount);
  }

  /** The key a dialog is cached under (ids arrive as numbers or strings). */
  function cacheKeyOf(cache, dialogId) {
    if (!cache || dialogId == null) return undefined;
    return [dialogId, Number(dialogId), String(dialogId)].find((candidate) => cache.has(candidate));
  }

  /**
   * The top message of a dialog was deleted: its preview is cleared at
   * once (a deleted message's text must not linger) and the dialog is read
   * again (`scheduleDialogResync`), so the row shows the message before it
   * and moves back to that message's place in the list.
   *
   * Channel deletions name their channel; the rest name only message ids,
   * which private chats and basic groups share one numbering of — so only
   * those dialogs are swept, never a channel whose own ids may collide.
   */
  function applyParsedDelete(updateType, data, currentAccount) {
    const ids = Array.isArray(data.message_ids) ? data.message_ids : null;
    if (!ids || !ids.length) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    if (!cache) return;

    const clearTopMessage = (key, dialog) => {
      const lastId = dialog.last_message && dialog.last_message.id;
      if (lastId == null || !ids.includes(lastId)) return;
      const updated = Object.assign({}, dialog, {
        last_message: Object.assign({}, dialog.last_message, { text: '', removed: true }),
      });
      cache.set(key, updated);
      updateDialogElement(updated);
      scheduleDialogResync(updated);
    };

    if (updateType === 'updateDeleteChannelMessages') {
      const channelId = data.channel_id;
      if (channelId != null && cache.has(channelId)) clearTopMessage(channelId, cache.get(channelId));
      return;
    }

    cache.forEach((dialog, key) => {
      if (dialog.peer_type !== 'channel') clearTopMessage(key, dialog);
    });
  }

  /**
   * Reflect an `updateReadHistoryInbox` / `updateReadChannelInbox` —
   * we (the user) read up to `max_id` in this peer. Updates the
   * cached unread counters and the read pointer, then patches the row
   * so the badge clears without a `get_dialogs` round-trip.
   */
  function applyInboxRead(peerId, maxId, stillUnread) {
    if (peerId == null) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    if (!cache || !cache.has(peerId)) return;

    const dialog = Object.assign({}, cache.get(peerId));
    if (typeof maxId === 'number' && maxId > 0) {
      dialog.read_inbox_max_id = Math.max(dialog.read_inbox_max_id || 0, maxId);
    }
    if (typeof stillUnread === 'number' && stillUnread >= 0) {
      dialog.unread_count = stillUnread;
      dialog.calculated_unread_count = stillUnread;
    } else {
      dialog.unread_count = 0;
      dialog.calculated_unread_count = 0;
    }

    cache.set(peerId, dialog);
    updateDialogElement(dialog);
    updateDialogStats();
  }

  /**
   * `dialogId` of account `accountId` is read up to `maxId` — seen on
   * screen or confirmed by the server (see ReadSync). Only the account the
   * list shows is touched. The badge takes `remaining` — the messages still
   * unread after the mark, as the chat counted them — or clears when the
   * mark reaches the last message; otherwise it is left for the next sync,
   * never guessed.
   */
  function applyReadUpTo(accountId, dialogId, maxId, remaining) {
    if (dialogId == null || !(Number(maxId) > 0)) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id || currentAccount.id !== accountId) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    const key = cacheKeyOf(cache, dialogId);
    if (key === undefined) return;

    const dialog = Object.assign({}, cache.get(key));
    const max = Number(maxId);
    dialog.read_inbox_max_id = Math.max(dialog.read_inbox_max_id || 0, max);
    const lastId = Number(dialog.last_message && dialog.last_message.id);
    let unread = null;
    if (typeof remaining === 'number' && remaining >= 0) unread = remaining;
    else if (Number.isFinite(lastId) && lastId <= max) unread = 0;
    if (unread != null) {
      dialog.unread_count = unread;
      dialog.calculated_unread_count = unread;
    }

    cache.set(key, dialog);
    updateDialogElement(dialog);
    updateDialogStats();
  }

  /**
   * Reflect an `updateReadHistoryOutbox` / `updateReadChannelOutbox` —
   * the recipient has read up to `max_id` of *our* messages in this
   * peer. Only the read pointer is touched; the unread counters are
   * about *our* inbox and stay put.
   */
  function applyOutboxRead(peerId, maxId) {
    if (peerId == null || typeof maxId !== 'number' || maxId <= 0) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    if (!cache || !cache.has(peerId)) return;

    const dialog = Object.assign({}, cache.get(peerId));
    dialog.read_outbox_max_id = Math.max(dialog.read_outbox_max_id || 0, maxId);
    cache.set(peerId, dialog);
    updateDialogElement(dialog);
  }

  /**
   * Reset the unread counters for `dialogId` in the current account's
   * cache and refresh its UI. Called by chat.js once `parse_messages`
   * has been issued with `mark_read: true` so the dialog list stays
   * consistent with the server-side inbox state.
   */
  function markDialogAsRead(dialogId) {
    if (dialogId == null) return;
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;

    const cache = dialogsCache.get(currentAccount.session_id);
    if (!cache) return;

    const dialog = cache.get(dialogId);
    if (!dialog) return;

    if (!dialog.unread_count && !dialog.unread_mentions && !dialog.unread_reactions) return;

    dialog.unread_count = 0;
    dialog.unread_mentions = 0;
    dialog.unread_reactions = 0;
    dialog.calculated_unread_count = 0;
    if (dialog.last_message && dialog.last_message.id) {
      dialog.read_inbox_max_id = Math.max(dialog.read_inbox_max_id || 0, dialog.last_message.id);
    }

    cache.set(dialogId, dialog);
    updateDialogElement(dialog);
    updateDialogStats();
  }

  /**
   * Re-fetch the dialogs slice for the active account. Used by
   * components (e.g. LinkNavigator) that need an up-to-date cache
   * after the user joins a new chat from outside the dialogs list.
   */
  function refresh() {
    return loadDialogs();
  }

  // Public API
  return {
    setup,
    loadDialogs,
    loadDialogFilters,
    refresh,
    setCurrentDialog,
    openSavedMessages,
    getCurrentDialog,
    updateDialog,
    applyMessageEdit,
    removeDialog,
    syncDialog,
    markDialogAsRead,
    setFilter,
    updateUnreadCounts,
    getDialogCache(sessionId) {
      return dialogsCache.get(sessionId);
    },
    getDialogFilters(sessionId) {
      return dialogFiltersCache.get(sessionId) || [];
    },
  };
})();

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', function () {
  // We don't initialize immediately to avoid conflicts with the splash screen
  // The main app.js will call DialogsComponent.setup()
});
