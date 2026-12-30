/**
 * Forward Picker
 *
 * Standalone modal that lets the user pick a destination chat for a
 * message forward. Reuses the public APIs of `DialogsComponent` and
 * `WebSocketManager`:
 *
 *   - Frequent destinations: `get_top_peers` (server-ranked).
 *   - Fallback / "All chats": the existing `DialogsComponent` cache
 *     populated by `get_dialogs`.
 *   - Folder tabs: same `get_dialog_filters` cache the main panel
 *     consumes, applied client-side.
 *   - Search: instant client-side filtering against the merged list.
 *
 * The modal is registered with `ModalsComponent` for shared show/hide
 * lifecycle (backdrop, ESC, focus). The entry point is
 * `ForwardPicker.open({ accountSessionId, sourceTarget, messageId })`
 * which resolves with the chosen peer descriptor or `null` when the
 * user dismisses the modal.
 */
const ForwardPicker = (function () {
  const MODAL_ID = 'forward-modal';
  const SEARCH_DEBOUNCE = 200;
  const TOP_PEERS_LIMIT = 50;

  let setupDone = false;
  let activeRequest = null;
  let activeRequestId = 0;
  let activeAccountId = null;
  let activeFilterId = 0;
  let activeQuery = '';
  let allItems = [];
  let topPeerKeys = new Set();
  let searchDebounce = null;
  let pendingResolve = null;
  // Destinations the current caller accepts (`options.accept`) — a bot
  // asking for a chat of a given kind narrows the list; a forward takes all.
  let activeAccept = null;

  const ARCHIVED_FILTER_ID = -1;

  function setup() {
    if (setupDone) return;
    const modal = document.getElementById(MODAL_ID);
    if (!modal) return;

    const closeBtn = document.getElementById('forward-close');
    if (closeBtn) closeBtn.addEventListener('click', () => closeWith(null));

    const backdrop = modal.querySelector('.modal-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) closeWith(null);
      });
    }
    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeWith(null);
    });

    const searchInput = document.getElementById('forward-search');
    if (searchInput) {
      searchInput.addEventListener('input', (event) => {
        const query = String(event.target.value || '').trim();
        clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => {
          activeQuery = query;
          renderList();
        }, SEARCH_DEBOUNCE);
      });
    }

    const filterStrip = document.getElementById('forward-filter');
    if (filterStrip) {
      filterStrip.addEventListener('click', (event) => {
        const btn = event.target.closest('.filter-btn');
        if (!btn || !filterStrip.contains(btn)) return;
        const raw = btn.dataset.filterId;
        if (raw == null) return;
        const filterId = parseInt(raw, 10);
        if (Number.isFinite(filterId)) {
          setFilter(filterId);
        }
      });
      filterStrip.addEventListener(
        'wheel',
        (event) => {
          if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
          if (filterStrip.scrollWidth <= filterStrip.clientWidth) return;
          event.preventDefault();
          filterStrip.scrollLeft += event.deltaY;
        },
        { passive: false }
      );
    }

    const list = document.getElementById('forward-list');
    if (list) {
      list.addEventListener('click', (event) => {
        const row = event.target.closest('.forward-item');
        if (!row) return;
        const peerKey = row.dataset.peerKey;
        if (!peerKey) return;
        const entry = allItems.find((item) => item.peerKey === peerKey);
        if (!entry) return;
        closeWith(entry.dialog);
      });
    }

    setupDone = true;
  }

  /**
   * Open the picker for the given account. Resolves with the picked
   * dialog descriptor (same shape DialogsComponent caches) or `null`
   * if the user dismisses the modal.
   */
  function open(options = {}) {
    setup();
    const account = options.account
      || (typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount());
    if (!account || !account.session_id) {
      if (typeof Toast !== 'undefined') {
        Toast.error({ messageKey: 'notifications.no_active_account' });
      }
      return Promise.resolve(null);
    }

    if (pendingResolve) {
      pendingResolve(null);
      pendingResolve = null;
    }

    activeAccountId = account.session_id;
    activeFilterId = 0;
    activeQuery = '';
    activeAccept = typeof options.accept === 'function' ? options.accept : null;
    applyTitle(options.titleKey || 'forward.title');
    allItems = [];
    topPeerKeys = new Set();
    activeRequestId += 1;
    const requestId = activeRequestId;

    const searchInput = document.getElementById('forward-search');
    if (searchInput) searchInput.value = '';

    showModal();
    renderFilterStrip();
    renderLoading();

    return new Promise((resolve) => {
      pendingResolve = resolve;
      loadPeers(account.session_id, requestId).catch((error) => {
        console.warn('Forward picker load failed:', error);
      });
      requestAnimationFrame(() => {
        if (searchInput) searchInput.focus();
      });
    });
  }

  /**
   * The modal heading names what the pick is for ("Forward to...",
   * "Choose a chat", ...).
   */
  function applyTitle(titleKey) {
    const modal = document.getElementById(MODAL_ID);
    const heading = modal && modal.querySelector('.modal-header h3');
    if (!heading) return;
    heading.setAttribute('data-i18n', titleKey);
    heading.textContent = i18nText(titleKey, heading.textContent);
  }

  function showModal() {
    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.showModal) {
      ModalsComponent.showModal(MODAL_ID);
      return;
    }
    const modal = document.getElementById(MODAL_ID);
    if (modal) {
      modal.classList.remove('hidden');
      document.body.classList.add('modal-open');
    }
  }

  function hideModal() {
    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.hideModal) {
      ModalsComponent.hideModal(MODAL_ID);
      return;
    }
    const modal = document.getElementById(MODAL_ID);
    if (modal) {
      modal.classList.add('hidden');
      document.body.classList.remove('modal-open');
    }
  }

  function closeWith(result) {
    const resolver = pendingResolve;
    pendingResolve = null;
    hideModal();
    if (resolver) resolver(result || null);
  }

  /**
   * Pull the union of `get_top_peers` (preferred, server-ranked) and
   * the local dialogs cache (`get_dialogs`). `get_top_peers` failure
   * is non-fatal — the cached dialog list is the documented fallback.
   *
   * Categories `forward_users` / `forward_chats` map to the same
   * ranking the official Telegram client uses for the forward sheet
   * (the server's "people you forward to most" list).
   */
  async function loadPeers(sessionId, requestId) {
    activeRequest = { sessionId, id: requestId };

    let topPeers = [];
    try {
      const response = await WebSocketManager.getTopPeers(sessionId, {
        categories: ['forward_users', 'forward_chats'],
        offset: 0,
        limit: TOP_PEERS_LIMIT,
        hash: 0,
      });
      if (!isActive(requestId)) return;
      topPeers = extractTopPeers(response);
    } catch (error) {
      // The backend may not yet expose `get_top_peers`; fall back to
      // the cached dialogs list quietly so the picker still works.
      console.warn('get_top_peers unavailable, falling back to cache:', error && error.message ? error.message : error);
    }

    const cached = readCachedDialogs(sessionId);
    if (!isActive(requestId)) return;

    const { items, topKeys } = mergePeers(topPeers, cached);
    allItems = items;
    topPeerKeys = topKeys;
    renderList();
  }

  function isActive(requestId) {
    return activeRequest && activeRequest.id === requestId && pendingResolve;
  }

  /**
   * Normalize a `contacts.topPeers` envelope into the merge-ready
   * shape. Each entry carries the original `peer` plus a peerKey
   * matching the dialog cache keys.
   */
  function extractTopPeers(response) {
    if (!response) return [];
    const result = response.result || response.data || response;
    const categories = Array.isArray(result.categories) ? result.categories : [];
    const out = [];
    categories.forEach((cat) => {
      const peers = Array.isArray(cat && cat.peers) ? cat.peers : [];
      peers.forEach((entry) => {
        const peer = entry && entry.peer ? entry.peer : entry;
        if (!peer || peer.id == null) return;
        out.push({
          peer,
          rating: typeof entry.rating === 'number' ? entry.rating : 0,
          category: cat.category || '',
        });
      });
    });
    return out;
  }

  function readCachedDialogs(sessionId) {
    if (typeof DialogsComponent === 'undefined' || !DialogsComponent.getDialogCache) return [];
    const cache = DialogsComponent.getDialogCache(sessionId);
    if (!cache || typeof cache.values !== 'function') return [];
    const dialogs = [];
    cache.forEach((dialog) => {
      if (!dialog || dialog.id == null) return;
      dialogs.push(dialog);
    });
    return dialogs;
  }

  /**
   * Merge `top_peers` + cached dialogs into a deduplicated, sorted
   * list. Top peers come first (server-ranked); the rest is sorted by
   * the dialog's last activity (newest first).
   *
   * Destinations the calling account cannot write to are dropped —
   * see `canSendToDialog` for the rights model (creator / admin /
   * banned / default_banned / broadcast post_messages / participation).
   * Top-peer entries without a matching cached dialog are kept because
   * `get_top_peers` already returns peers we *can* interact with.
   */
  function mergePeers(topPeers, cachedDialogs) {
    const dialogIndex = new Map();
    cachedDialogs.forEach((dialog) => {
      const key = dialogKey(dialog);
      if (key) dialogIndex.set(key, dialog);
    });

    const seen = new Set();
    const topItems = [];
    const topKeys = new Set();

    topPeers.forEach((entry) => {
      const key = topPeerKey(entry.peer);
      if (!key || seen.has(key)) return;
      const cachedDialog = dialogIndex.get(key);
      if (cachedDialog && !canSendToDialog(cachedDialog)) {
        // Top-peer is a chat we cannot write to (banned / read-only /
        // left). Skip so we don't offer a destination that fails on
        // send.
        seen.add(key);
        return;
      }
      seen.add(key);
      topKeys.add(key);
      const dialog = cachedDialog || synthesizeDialogFromPeer(entry.peer);
      if (!dialog) return;
      topItems.push({ peerKey: key, dialog, isTop: true, rating: entry.rating });
    });

    const restItems = [];
    cachedDialogs
      .slice()
      .sort((a, b) => (b.date || 0) - (a.date || 0))
      .forEach((dialog) => {
        if (!canSendToDialog(dialog)) return;
        const key = dialogKey(dialog);
        if (!key || seen.has(key)) return;
        seen.add(key);
        restItems.push({ peerKey: key, dialog, isTop: false });
      });

    return { items: topItems.concat(restItems), topKeys };
  }

  /**
   * Resolve whether the calling account is permitted to send a
   * message (and therefore forward a message) to this destination.
   *
   * Rights model — same shape `get_dialogs` / `get_entity_info`
   * surfaces server-side:
   *   - `creator: true` → can do anything; banned rights ignored.
   *   - `admin_rights` (non-null) → admin; banned rights ignored.
   *     For broadcast channels (`broadcast && !megagroup`) the admin
   *     must additionally hold `post_messages`. Megagroup / basic-chat
   *     admins can always send.
   *   - `left: true` / `kicked: true` → not a participant, blocked.
   *   - Otherwise check `banned_rights.restricted.send_messages` and
   *     `default_banned_rights.restricted.send_messages`; either set
   *     to `true` blocks the message.
   *   - For broadcast channels with no admin rights and no creator
   *     flag, posting is always blocked — non-admins can't write to a
   *     read-only broadcast even when `default_banned_rights` is null.
   *
   * Private chats (peer_type === 'user') always allow sending — the
   * dialog cache only contains peers we have a conversation with, and
   * Telegram's send-to-user gating (block, privacy) is enforced at
   * send time by the server.
   */
  function canSendToDialog(dialog) {
    if (!dialog) return false;
    if (dialog.left === true || dialog.kicked === true) return false;
    if (dialog.creator === true) return true;

    const peerType = (dialog.peer_type || dialog.type || 'user').toLowerCase();
    if (peerType === 'user' || peerType === 'bot') return true;

    const isBroadcast = dialog.broadcast === true && dialog.megagroup !== true;
    const adminRights = dialog.admin_rights;
    const isAdmin = adminRights && typeof adminRights === 'object';

    if (isBroadcast) {
      // Read-only by default; only admins with post_messages (or the
      // creator, handled above) can publish.
      if (!isAdmin) return false;
      return adminRights.post_messages === true;
    }

    if (isAdmin) return true;

    if (isBanned(dialog.banned_rights, 'send_messages')) return false;
    if (isBanned(dialog.default_banned_rights, 'send_messages')) return false;
    return true;
  }

  /**
   * Read a `chatBannedRights` block's `restricted` map. The backend
   * normalises the TL flags into `{ restricted: { <flag>: bool }, ... }`
   * and the legacy flat shape is still accepted as a fallback so the
   * check survives older payloads.
   */
  function isBanned(block, key) {
    if (!block || typeof block !== 'object') return false;
    if (block.restricted && typeof block.restricted === 'object') {
      return block.restricted[key] === true;
    }
    return block[key] === true;
  }

  function topPeerKey(peer) {
    if (!peer || peer.id == null) return '';
    const type = peerKindFromTopPeer(peer);
    return `${type}:${String(peer.id)}`;
  }

  function dialogKey(dialog) {
    if (!dialog) return '';
    const peerType = peerKindFromDialog(dialog);
    const id = dialog.id != null ? dialog.id : dialog.peer_id;
    if (id == null) return '';
    return `${peerType}:${String(id)}`;
  }

  /**
   * `contacts.topPeers` uses simplified `type` strings (`user`,
   * `chat`, `channel`, `bot`). Normalize against the dialog cache
   * keys (`user`, `channel`, `chat`) so the merge can match.
   */
  function peerKindFromTopPeer(peer) {
    const raw = (peer && peer.type) ? String(peer.type).toLowerCase() : 'user';
    if (raw === 'bot') return 'user';
    if (raw === 'channel') return 'channel';
    if (raw === 'group' || raw === 'chat' || raw === 'supergroup') return 'chat';
    return 'user';
  }

  function peerKindFromDialog(dialog) {
    const raw = (dialog.peer_type || dialog.type || 'user').toLowerCase();
    if (raw === 'bot') return 'user';
    if (raw === 'channel' || raw === 'broadcast') return 'channel';
    if (raw === 'group' || raw === 'supergroup' || raw === 'chat') return 'chat';
    return 'user';
  }

  /**
   * Build a minimal dialog-shaped descriptor for a top-peer entry that
   * has no matching dialog in the cache (rare but possible — the
   * server can rank peers we have not paged in yet).
   */
  function synthesizeDialogFromPeer(peer) {
    if (!peer || peer.id == null) return null;
    const type = String(peer.type || 'user').toLowerCase();
    let normalizedType = 'user';
    if (type === 'bot') normalizedType = 'bot';
    else if (type === 'channel') normalizedType = 'channel';
    else if (type === 'group' || type === 'chat') normalizedType = 'group';
    else if (type === 'supergroup') normalizedType = 'supergroup';

    return {
      id: peer.id,
      peer_id: peer.id,
      title: peer.name || '',
      name: peer.name || '',
      username: peer.username || '',
      type: normalizedType,
      peer_type: normalizedType === 'channel' || normalizedType === 'supergroup'
        ? 'channel'
        : normalizedType === 'group'
        ? 'chat'
        : 'user',
      bot: normalizedType === 'bot',
      date: 0,
      _synthetic: true,
    };
  }

  // ---------------------------------------------------------------------
  // Filter tabs (folder strip) — reuses DialogsComponent's cached spec
  // ---------------------------------------------------------------------

  function renderFilterStrip() {
    const strip = document.getElementById('forward-filter');
    if (!strip) return;

    const filters = (typeof DialogsComponent !== 'undefined' && DialogsComponent.getDialogFilters)
      ? DialogsComponent.getDialogFilters(activeAccountId)
      : [];

    const tabs = [{ id: 0, kind: 'default', title: i18nText('dialogs.all', 'All Chats'), titleKey: 'dialogs.all' }];
    filters.forEach((filter) => {
      if (!filter || filter.kind === 'default') return;
      const id = Number(filter.id);
      if (!Number.isFinite(id) || id <= 0) return;
      const hasName = !!(filter.title && String(filter.title));
      const fallbackTitle = (typeof I18n !== 'undefined' && I18n.t)
        ? I18n.t('forward.folder_fallback', { id })
        : `Folder ${id}`;
      tabs.push({
        id,
        kind: filter.kind || 'filter',
        title: hasName ? String(filter.title) : fallbackTitle,
        // Server-supplied names stay literal; the unnamed-folder
        // fallback re-translates on language change.
        titleKey: hasName ? null : 'forward.folder_fallback',
        titleParams: hasName ? null : { id },
        emoticon: filter.emoticon || '',
      });
    });

    strip.innerHTML = tabs.map((tab) => buildTabHTML(tab)).join('');
  }

  function buildTabHTML(tab) {
    const isActive = tab.id === activeFilterId ? ' active' : '';
    const emoticon = tab.emoticon
      ? `<span class="filter-emoji">${escapeHtml(tab.emoticon)}</span>`
      : '';
    const title = escapeHtml(tab.title || '');
    const i18nAttr = tab.titleKey ? ` data-i18n="${escapeHtml(tab.titleKey)}"` : '';
    const i18nParams = tab.titleParams
      ? ` data-i18n-params='${escapeHtml(JSON.stringify(tab.titleParams))}'`
      : '';
    return (
      `<button type="button" class="filter-btn${isActive}" data-filter-id="${tab.id}" ` +
      `data-filter-kind="${tab.kind}" role="tab" aria-selected="${isActive ? 'true' : 'false'}">` +
      `${emoticon}<span class="filter-title"${i18nAttr}${i18nParams}>${title}</span></button>`
    );
  }

  function setFilter(filterId) {
    if (filterId === activeFilterId) return;
    activeFilterId = filterId;
    renderFilterStrip();
    renderList();
  }

  /**
   * Filter the merged list against the active folder + free-text
   * query, then render the result. Top-peers always show before
   * regular cached dialogs (when no query is in play).
   */
  function renderList() {
    const list = document.getElementById('forward-list');
    if (!list) return;

    const query = activeQuery.toLowerCase();
    const filtered = allItems.filter((item) => {
      if (activeAccept && !activeAccept(item.dialog)) return false;
      if (!matchesFolder(item.dialog)) return false;
      if (!query) return true;
      return matchesQuery(item.dialog, query);
    });

    if (!filtered.length) {
      const emptyKey = query ? 'forward.no_matches' : 'forward.empty';
      list.innerHTML = `
        <div class="forward-empty">
          <div class="empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
            </svg>
          </div>
          <div class="empty-message" data-i18n="${emptyKey}"></div>
        </div>
      `;
      if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
        I18n.translateTree(list);
      }
      return;
    }

    const showTopSection = !query && activeFilterId === 0
      && filtered.some((item) => item.isTop)
      && filtered.some((item) => !item.isTop);

    const parts = [];
    if (showTopSection) {
      const top = filtered.filter((item) => item.isTop);
      const rest = filtered.filter((item) => !item.isTop);
      parts.push('<div class="forward-section-title" data-i18n="forward.frequent"></div>');
      parts.push(top.map(renderItem).join(''));
      parts.push('<div class="forward-section-title" data-i18n="forward.chats"></div>');
      parts.push(rest.map(renderItem).join(''));
    } else {
      parts.push(filtered.map(renderItem).join(''));
    }

    list.innerHTML = parts.join('');

    if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
      I18n.translateTree(list);
    }
  }

  function renderLoading() {
    const list = document.getElementById('forward-list');
    if (!list) return;
    list.innerHTML = `
      <div class="forward-loading">
        <div class="spinner"></div>
        <span data-i18n="app.loading"></span>
      </div>
    `;
    if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
      I18n.translateTree(list);
    }
  }

  function matchesFolder(dialog) {
    if (activeFilterId === 0) return !(dialog && dialog.archived === true);
    if (activeFilterId === ARCHIVED_FILTER_ID) return dialog && dialog.archived === true;
    if (typeof DialogsComponent === 'undefined' || !DialogsComponent.getDialogFilters) return true;
    const filters = DialogsComponent.getDialogFilters(activeAccountId) || [];
    const spec = filters.find((entry) => Number(entry.id) === activeFilterId);
    if (!spec) return true;
    return matchesFilterSpec(dialog, spec);
  }

  function matchesFilterSpec(dialog, spec) {
    if (!dialog || !spec) return false;
    const flags = (spec.flags && typeof spec.flags === 'object') ? spec.flags : {};
    const peerKey = dialogKey(dialog);

    const includeIds = new Set((spec.include_peers || []).map(descKey).filter(Boolean));
    const pinnedIds = new Set((spec.pinned_peers || []).map(descKey).filter(Boolean));
    const excludeIds = new Set((spec.exclude_peers || []).map(descKey).filter(Boolean));

    if (peerKey && excludeIds.has(peerKey)) return false;
    if (peerKey && (includeIds.has(peerKey) || pinnedIds.has(peerKey))) return true;

    const anyCategoryFlag =
      flags.contacts || flags.non_contacts || flags.groups || flags.broadcasts || flags.bots;
    if (!anyCategoryFlag) return false;

    const type = (dialog.type || dialog.peer_type || 'user').toLowerCase();
    let categoryMatch = false;
    if (type === 'bot') categoryMatch = !!flags.bots;
    else if (type === 'user') {
      const isContact = dialog.contact === true || dialog.is_contact === true;
      categoryMatch = isContact ? !!flags.contacts : !!flags.non_contacts;
    } else if (type === 'group' || type === 'supergroup' || type === 'chat') {
      categoryMatch = !!flags.groups;
    } else if (type === 'channel') {
      categoryMatch = !!flags.broadcasts;
    }
    if (!categoryMatch) return false;

    if (flags.exclude_muted && dialog.muted) return false;
    if (flags.exclude_archived && dialog.archived) return false;
    return true;
  }

  function descKey(descriptor) {
    if (!descriptor) return '';
    const type = descriptor.peer_type || '';
    const rawId = descriptor.peer_id;
    if (rawId == null || type === '') return '';
    return `${type}:${String(rawId)}`;
  }

  function matchesQuery(dialog, query) {
    if (!dialog) return false;
    const title = (dialog.title || dialog.name || '').toLowerCase();
    if (title.includes(query)) return true;
    const username = (dialog.username || '').toLowerCase();
    if (username && (username.includes(query) || `@${username}`.includes(query))) return true;
    return false;
  }

  function renderItem(item) {
    const dialog = item.dialog;
    const title = dialog.title || dialog.name || '';
    const username = dialog.username || '';
    const kind = displayKind(dialog);
    const safeTitle = processTitleHTML(title);
    const usernameHTML = username
      ? `<span class="forward-item-username">@${escapeHtml(username)}</span>`
      : '';
    const peerKey = item.peerKey;

    return `
      <div class="forward-item" data-peer-key="${escapeHtml(peerKey)}" tabindex="0" role="button">
        <div class="forward-item-avatar">${buildAvatarHTML(dialog)}</div>
        <div class="forward-item-body">
          <div class="forward-item-header">
            <div class="forward-item-title">${safeTitle}</div>
            <span class="forward-item-type" data-kind="${escapeHtml(kind)}">${escapeHtml(kindLabel(kind))}</span>
          </div>
          ${usernameHTML ? `<div class="forward-item-subtitle">${usernameHTML}</div>` : ''}
        </div>
      </div>
    `;
  }

  function processTitleHTML(title) {
    if (!title) return '';
    if (typeof EmojiProcessor !== 'undefined' && EmojiProcessor.processTextForElement) {
      return EmojiProcessor.processTextForElement(title, 'title');
    }
    return escapeHtml(title);
  }

  /**
   * Map the dialog's peer/type fields onto the four user-visible peer
   * kinds the UI distinguishes: `user`, `bot`, `group`, `channel`.
   */
  function displayKind(dialog) {
    if (!dialog) return 'user';
    if (dialog.bot === true || dialog.type === 'bot') return 'bot';
    const type = (dialog.type || dialog.peer_type || 'user').toLowerCase();
    if (type === 'channel') return 'channel';
    if (type === 'supergroup' || type === 'group' || type === 'chat') return 'group';
    return 'user';
  }

  function kindLabel(kind) {
    switch (kind) {
      case 'channel': return i18nText('forward.kind_channel', 'Channel');
      case 'group': return i18nText('forward.kind_group', 'Group');
      case 'bot': return i18nText('forward.kind_bot', 'Bot');
      default: return i18nText('forward.kind_user', 'User');
    }
  }

  function buildAvatarHTML(dialog) {
    if (dialog && dialog.photo && dialog.has_photo) {
      const title = escapeHtml(dialog.title || dialog.name || '');
      return `<img src="${dialog.photo}" alt="${title}" class="dialog-avatar-img">`;
    }
    if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      return AvatarGenerator.generateHTML(dialog, 'dialog-avatar-img');
    }
    const title = dialog && (dialog.title || dialog.name) || '?';
    const initials = title.charAt(0).toUpperCase();
    let colorIndex = 0;
    if (dialog && dialog.id != null) {
      if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
        colorIndex = Utils.getColorFromId(dialog.id);
      } else {
        colorIndex = Math.abs(Number(dialog.id) || 0) % 7;
      }
    }
    return `<div class="avatar-initial dialog-avatar-img" data-color="${colorIndex}"><span>${escapeHtml(initials)}</span></div>`;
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

  function i18nText(key, fallback) {
    if (typeof I18n !== 'undefined' && I18n.t) {
      const value = I18n.t(key);
      if (value && value !== key) return value;
    }
    return fallback;
  }

  return {
    setup,
    open,
  };
})();
