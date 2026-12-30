/**
 * Launcher Component — Session manager
 *
 * Full-screen session picker shown when the client is started without a
 * specific session, when the catalogue is empty, or whenever the user
 * wants to switch / add / remove an account. The messenger UI is
 * hidden while the launcher is visible.
 *
 * The launcher exposes two views inside the same card:
 *   - list view: search / filter / sort the session catalogue
 *     (`web_list_sessions`), pick an entry, or trigger add / remove /
 *     refresh.
 *   - add view: create / edit a catalogue entry (`web_create_session` /
 *     `web_update_session`) with native Electron file pickers and
 *     preflight path validation via `filesystemAPI.exists` plus
 *     `web_validate_session` when available.
 *
 * Entries are addressed by their catalogue uuid (`id`) — runtime
 * `session_id`s are not used here. The orchestrator (MessengerApp)
 * starts the underlying MTProto session lazily when an entry is
 * activated.
 *
 * Public surface (called from MessengerApp orchestrator):
 *   init()
 *   show(accounts, options)
 *   hide()
 *   update(accounts)
 *   setError(state)
 *   setSubtitle(text)
 *   setBusy(id, busy)
 *   isVisible()
 *   openAddView()
 *   openEditView(account)
 *   closeAddView()
 *
 * Events emitted (on `document`):
 *   launcher-session-selected  { id }
 *   launcher-session-remove    { id }
 *   launcher-refresh
 *   launcher-add-account       { data }              (new catalogue entry)
 *   launcher-edit-account      { id, data }          (update existing entry)
 *
 * The component itself does not perform `web_*` calls — those are
 * handled by `AccountsComponent` and `MessengerApp`. The launcher
 * only emits intents and renders state.
 */
const LauncherComponent = (function () {
  const DEFAULT_SUBTITLE = 'Choose an account to continue';

  function t(key, params, fallback) {
    if (typeof window !== 'undefined' && window.I18n && typeof window.I18n.t === 'function') {
      const result = window.I18n.t(key, params);
      if (result && result !== key) return result;
    }
    return fallback != null ? fallback : key;
  }

  const SORT_KEYS = {
    recent: (a, b) => (b.last_activity || 0) - (a.last_activity || 0),
    name: (a, b) => primaryName(a).localeCompare(primaryName(b), undefined, { sensitivity: 'base' }),
    status: (a, b) => statusWeight(a) - statusWeight(b),
  };

  const state = {
    visible: false,
    view: 'list',
    accounts: [],
    busyId: null,
    query: '',
    statusFilter: 'all',
    sortKey: 'recent',
    closable: false,
    editingId: null,
  };

  const elements = {
    screen: null,
    listView: null,
    addView: null,
    sessions: null,
    sessionsCount: null,
    addBtn: null,
    refreshBtn: null,
    closeBtn: null,
    error: null,
    subtitle: null,
    searchInput: null,
    searchClear: null,
    sortSelect: null,
    filters: null,
    addTitle: null,
    addBackBtn: null,
    addCancelBtn: null,
    addForm: null,
    addError: null,
    sessionFileInput: null,
    sessionFileHint: null,
    browseSessionBtn: null,
    apiDataInput: null,
    apiDataHint: null,
    browseApiDataBtn: null,
    nameInput: null,
    notesInput: null,
    proxyBlock: null,
    proxyEnabled: null,
    proxyFields: null,
    proxyNote: null,
    proxyNoteText: null,
    proxyNoteApply: null,
    proxyType: null,
    proxyHost: null,
    proxyPort: null,
    proxyUsername: null,
    proxyPassword: null,
    submitBtn: null,
  };

  /* ------------------------------------------------------------------ *
   * Helpers
   * ------------------------------------------------------------------ */

  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function statusOf(account) {
    if (!account) return 'offline';
    if (account.connected === false) return 'offline';
    const status = String(account.status || '').toLowerCase();
    if (status === 'error' || status === 'failed' || status === 'unauthorized') return 'error';
    if (status === 'online' || status === 'connected') return 'online';
    return 'offline';
  }

  function statusLabel(account) {
    const s = statusOf(account);
    if (s === 'error' && String(account.status).toLowerCase() === 'unauthorized') return 'auth';
    return s;
  }

  function statusWeight(account) {
    const s = statusOf(account);
    if (s === 'online') return 0;
    if (s === 'offline') return 1;
    return 2; // error / unknown last
  }

  function primaryName(account) {
    return (
      account.name ||
      [account.first_name, account.last_name].filter(Boolean).join(' ') ||
      account.username ||
      account.phone ||
      account.id ||
      t('launcher.unknown_account', null, 'Unknown account')
    );
  }

  function metaText(account) {
    if (account.username) return '@' + account.username;
    if (account.phone) return account.phone;
    if (account.id) return 'id ' + String(account.id).slice(0, 8) + '…';
    return '';
  }

  function avatarMarkup(account) {
    if (account.photo) {
      return '<img src="' + escapeHtml(account.photo) + '" alt="' + escapeHtml(primaryName(account)) + '">';
    }
    // The avatar initial follows the Telegram profile's `first_name`
    // (delivered by `web_start_session` and `web_get_account_info`).
    // Falling back to the user-supplied catalogue `name` would risk
    // surfacing the wrong glyph (e.g. "M" from "My account") on an
    // account whose actual Telegram profile is "Oleh".
    const initialSource =
      account.first_name || account.username || account.name || account.phone || account.id || '';
    // The colour bucket follows the Telegram `user_id` — numeric,
    // stable across runs, and consistent with the messenger's peer
    // colours. The catalogue uuid is a string and collapses to a single
    // bucket through `Utils.getColorFromId`, so we only use it before
    // the first profile refresh has populated `tg_id`.
    const colorSeed = account.tg_id || account.id || account.phone || '';
    if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      const identity = account.session_id || account.id || account.phone || '';
      const avatarEntity = { ...account, name: initialSource, id: colorSeed, avatar: account.profile_photo ? { ...account.profile_photo, session_id: account.session_id || null } : null };
      return AvatarGenerator.generateHTML(avatarEntity, '', identity);
    }
    const initials = (initialSource || '?').charAt(0).toUpperCase();
    return '<span>' + escapeHtml(initials) + '</span>';
  }

  function hasElectronDialog() {
    return typeof window !== 'undefined' && !!window.dialogAPI && typeof window.dialogAPI.openFile === 'function';
  }

  function hasElectronFs() {
    return typeof window !== 'undefined' && !!window.filesystemAPI && typeof window.filesystemAPI.exists === 'function';
  }

  /* ------------------------------------------------------------------ *
   * DOM wiring
   * ------------------------------------------------------------------ */

  function findElements() {
    elements.screen = document.getElementById('launcher-screen');
    elements.listView = document.getElementById('launcher-list-view');
    elements.addView = document.getElementById('launcher-add-view');
    elements.sessions = document.getElementById('launcher-sessions');
    elements.sessionsCount = document.getElementById('launcher-sessions-count');
    elements.addBtn = document.getElementById('launcher-add-btn');
    elements.refreshBtn = document.getElementById('launcher-refresh-btn');
    elements.closeBtn = document.getElementById('launcher-close-btn');
    elements.error = document.getElementById('launcher-error');
    elements.subtitle = document.getElementById('launcher-subtitle');
    elements.searchInput = document.getElementById('launcher-search-input');
    elements.searchClear = document.getElementById('launcher-search-clear');
    elements.sortSelect = document.getElementById('launcher-sort-select');
    elements.filters = document.getElementById('launcher-filters');

    elements.addTitle = document.getElementById('launcher-add-title');
    elements.addBackBtn = document.getElementById('launcher-add-back');
    elements.addCancelBtn = document.getElementById('launcher-add-cancel');
    elements.addForm = document.getElementById('launcher-add-form');
    elements.addError = document.getElementById('launcher-add-error');

    elements.sessionFileInput = document.getElementById('launcher-session-file');
    elements.sessionFileHint = document.getElementById('launcher-session-file-hint');
    elements.browseSessionBtn = document.getElementById('launcher-browse-session');

    elements.apiDataInput = document.getElementById('launcher-api-data');
    elements.apiDataHint = document.getElementById('launcher-api-data-hint');
    elements.browseApiDataBtn = document.getElementById('launcher-browse-api-data');

    elements.nameInput = document.getElementById('launcher-account-name');
    elements.notesInput = document.getElementById('launcher-account-notes');

    elements.proxyBlock = document.getElementById('launcher-proxy');
    elements.proxyEnabled = document.getElementById('launcher-proxy-enabled');
    elements.proxyFields = document.getElementById('launcher-proxy-fields');
    elements.proxyNote = document.getElementById('launcher-proxy-note');
    elements.proxyNoteText = document.getElementById('launcher-proxy-note-text');
    elements.proxyNoteApply = document.getElementById('launcher-proxy-note-apply');
    elements.proxyType = document.getElementById('launcher-proxy-type');
    elements.proxyHost = document.getElementById('launcher-proxy-host');
    elements.proxyPort = document.getElementById('launcher-proxy-port');
    elements.proxyUsername = document.getElementById('launcher-proxy-username');
    elements.proxyPassword = document.getElementById('launcher-proxy-password');

    elements.submitBtn = document.getElementById('launcher-add-submit');

    if (!elements.screen || !elements.sessions) {
      console.warn('Launcher DOM elements not found');
    }
  }

  function bindEvents() {
    if (elements.addBtn) {
      elements.addBtn.addEventListener('click', () => openAddView());
    }
    if (elements.refreshBtn) {
      elements.refreshBtn.addEventListener('click', () => {
        document.dispatchEvent(new CustomEvent('launcher-refresh'));
      });
    }
    if (elements.closeBtn) {
      elements.closeBtn.addEventListener('click', () => {
        document.dispatchEvent(new CustomEvent('launcher-close'));
      });
    }

    if (elements.sessions) {
      elements.sessions.addEventListener('click', onSessionsClick);
    }

    if (elements.searchInput) {
      elements.searchInput.addEventListener('input', () => {
        state.query = elements.searchInput.value || '';
        if (elements.searchClear) {
          elements.searchClear.classList.toggle('hidden', !state.query);
        }
        renderList();
      });
    }

    if (elements.searchClear) {
      elements.searchClear.addEventListener('click', () => {
        if (!elements.searchInput) return;
        elements.searchInput.value = '';
        state.query = '';
        elements.searchClear.classList.add('hidden');
        elements.searchInput.focus();
        renderList();
      });
    }

    if (elements.sortSelect) {
      elements.sortSelect.addEventListener('change', () => {
        state.sortKey = elements.sortSelect.value || 'recent';
        renderList();
      });
    }

    if (elements.filters) {
      elements.filters.addEventListener('click', (event) => {
        const chip = event.target.closest('.launcher-filter-chip');
        if (!chip) return;
        const filter = chip.dataset.filter || 'all';
        if (filter === state.statusFilter) return;
        state.statusFilter = filter;
        elements.filters.querySelectorAll('.launcher-filter-chip').forEach((c) => {
          c.classList.toggle('active', c.dataset.filter === filter);
        });
        renderList();
      });
    }

    if (elements.addBackBtn) {
      elements.addBackBtn.addEventListener('click', () => closeAddView());
    }
    if (elements.addCancelBtn) {
      elements.addCancelBtn.addEventListener('click', () => closeAddView());
    }
    if (elements.addForm) {
      elements.addForm.addEventListener('submit', onAddSubmit);
    }
    if (elements.browseSessionBtn) {
      elements.browseSessionBtn.addEventListener('click', () =>
        browseFile({
          input: elements.sessionFileInput,
          hint: elements.sessionFileHint,
          title: t('launcher.dialog_select_session', null, 'Select session file'),
          extensions: ['session'],
          extensionName: t('launcher.filter_telegram_session', null, 'Telegram session'),
          onPicked: () => validateSessionPair(),
        })
      );
    }
    if (elements.browseApiDataBtn) {
      elements.browseApiDataBtn.addEventListener('click', () =>
        browseFile({
          input: elements.apiDataInput,
          hint: elements.apiDataHint,
          title: t('launcher.dialog_select_api_data', null, 'Select API data file'),
          extensions: ['json'],
          extensionName: t('launcher.filter_api_data', null, 'API data (JSON)'),
          onPicked: () => validateSessionPair(),
        })
      );
    }

    if (elements.sessionFileInput) {
      elements.sessionFileInput.addEventListener('blur', () => validateSessionPair());
    }
    if (elements.apiDataInput) {
      elements.apiDataInput.addEventListener('blur', () => validateSessionPair());
    }

    if (elements.proxyEnabled) {
      elements.proxyEnabled.addEventListener('change', () => applyProxyEnabledUi());
    }
    if (elements.proxyBlock) {
      elements.proxyBlock.addEventListener('input', renderProxyNote);
      elements.proxyBlock.addEventListener('change', renderProxyNote);
    }
    if (elements.proxyNoteApply) {
      elements.proxyNoteApply.addEventListener('click', () => {
        fillProxyFields(jsonProxy.found);
        renderProxyNote();
        focusMissingLogin();
      });
    }

    document.addEventListener('keydown', onGlobalKeydown);
  }

  function onGlobalKeydown(event) {
    if (!state.visible) return;
    if (event.key !== 'Escape') return;
    if (state.view === 'add') {
      event.preventDefault();
      closeAddView();
    } else if (state.closable) {
      event.preventDefault();
      document.dispatchEvent(new CustomEvent('launcher-close'));
    }
  }

  function onSessionsClick(event) {
    const actionBtn = event.target.closest('.launcher-session-action');
    if (actionBtn) {
      event.stopPropagation();
      const id = actionBtn.dataset.id;
      if (!id) return;
      const action = actionBtn.dataset.action;
      if (action === 'remove') {
        document.dispatchEvent(
          new CustomEvent('launcher-session-remove', { detail: { id } })
        );
      } else if (action === 'edit') {
        const account = state.accounts.find((a) => a.id === id);
        if (account) openEditView(account);
      }
      return;
    }
    const card = event.target.closest('.launcher-session');
    if (!card || card.classList.contains('is-loading')) return;
    const id = card.dataset.id;
    if (!id) return;
    document.dispatchEvent(
      new CustomEvent('launcher-session-selected', { detail: { id } })
    );
  }

  /* ------------------------------------------------------------------ *
   * Filtering / sorting
   * ------------------------------------------------------------------ */

  function applyFilters() {
    let list = state.accounts.slice();

    if (state.statusFilter && state.statusFilter !== 'all') {
      list = list.filter((account) => statusOf(account) === state.statusFilter);
    }

    const query = state.query.trim().toLowerCase();
    if (query) {
      list = list.filter((account) => {
        const haystack = [
          primaryName(account),
          account.first_name,
          account.last_name,
          account.username,
          account.phone,
          account.id,
          account.session_id,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.indexOf(query) !== -1;
      });
    }

    const sorter = SORT_KEYS[state.sortKey] || SORT_KEYS.recent;
    list.sort(sorter);
    return list;
  }

  function counts() {
    const c = { all: state.accounts.length, online: 0, offline: 0, error: 0 };
    state.accounts.forEach((account) => {
      const s = statusOf(account);
      if (c[s] !== undefined) c[s] += 1;
    });
    return c;
  }

  /* ------------------------------------------------------------------ *
   * Rendering
   * ------------------------------------------------------------------ */

  function render() {
    renderList();
  }

  function renderList() {
    if (!elements.sessions) return;

    updateFilterCounts();

    const list = applyFilters();
    renderCount(list.length);

    if (!list.length) {
      const isEmptySource = state.accounts.length === 0;
      const titleKey = isEmptySource ? 'launcher.no_sessions' : 'launcher.no_results';
      const bodyKey = isEmptySource ? 'launcher.no_sessions_hint' : 'launcher.no_results_hint';
      const title = t(titleKey, null, isEmptySource ? 'No saved sessions yet' : 'No matching sessions');
      const body = t(bodyKey, null, isEmptySource
        ? 'Click "Add account" to register your first session.'
        : 'Adjust the search or filter to find a session.');
      elements.sessions.style.gridTemplateColumns = '1fr';
      elements.sessions.innerHTML =
        '<div class="launcher-empty">' +
        '<div class="launcher-empty-title" data-i18n="' + titleKey + '">' + escapeHtml(title) + '</div>' +
        '<div data-i18n="' + bodyKey + '">' + escapeHtml(body) + '</div>' +
        '</div>';
      if (window.I18n && typeof window.I18n.translateTree === 'function') {
        window.I18n.translateTree(elements.sessions);
      }
      return;
    }

    elements.sessions.style.gridTemplateColumns = '';

    const html = list
      .map((account) => {
        const id = escapeHtml(account.id || '');
        const isBusy = state.busyId && state.busyId === account.id;
        const status = statusOf(account);
        const meta = metaText(account);
        const showStatusPill = status !== 'online';
        return (
          '<div class="launcher-session ' + (isBusy ? 'is-loading' : '') + '" data-id="' + id + '" role="button" tabindex="0">' +
          '<div class="launcher-session-avatar">' +
          avatarMarkup(account) +
          '<span class="status-dot ' + status + '"></span>' +
          '</div>' +
          '<div class="launcher-session-info">' +
          '<div class="launcher-session-name">' + escapeHtml(primaryName(account)) + '</div>' +
          (meta ? '<div class="launcher-session-meta">' + escapeHtml(meta) + '</div>' : '') +
          (showStatusPill
            ? '<span class="launcher-session-status ' + status + '">' + escapeHtml(statusLabel(account)) + '</span>'
            : '') +
          '</div>' +
          '<div class="launcher-session-actions">' +
          '<button type="button" class="launcher-session-action" data-action="edit" data-id="' + id + '" data-tooltip="Edit session" data-i18n-tooltip="tooltip.edit" aria-label="Edit session" data-i18n-aria-label="launcher.edit_session">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"></path>' +
          '<path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"></path>' +
          '</svg>' +
          '</button>' +
          '<button type="button" class="launcher-session-action is-danger" data-action="remove" data-id="' + id + '" data-tooltip="Remove session" data-i18n-tooltip="tooltip.remove" aria-label="Remove session" data-i18n-aria-label="launcher.remove_session">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<polyline points="3 6 5 6 21 6"></polyline>' +
          '<path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"></path>' +
          '<path d="M10 11v6M14 11v6"></path>' +
          '<path d="M9 6V4a2 2 0 012-2h2a2 2 0 012 2v2"></path>' +
          '</svg>' +
          '</button>' +
          '</div>' +
          '</div>'
        );
      })
      .join('');

    elements.sessions.innerHTML = html;
    if (window.I18n && typeof window.I18n.translateTree === 'function') {
      window.I18n.translateTree(elements.sessions);
    }
  }

  function updateFilterCounts() {
    if (!elements.filters) return;
    const c = counts();
    elements.filters.querySelectorAll('.launcher-filter-count').forEach((node) => {
      const key = node.dataset.count;
      if (key && c[key] !== undefined) node.textContent = c[key];
    });
  }

  function renderCount(visible) {
    if (!elements.sessionsCount) return;
    const total = state.accounts.length;
    if (total === 0) {
      elements.sessionsCount.textContent = '';
      return;
    }
    if (visible === total) {
      const key = total === 1 ? 'launcher.session_count_one' : 'launcher.session_count';
      const fallback = total + ' session' + (total === 1 ? '' : 's');
      elements.sessionsCount.textContent = t(key, { count: total }, fallback);
    } else {
      elements.sessionsCount.textContent = t(
        'launcher.session_count_filtered',
        { visible: visible, total: total },
        'Showing ' + visible + ' of ' + total + ' sessions'
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * Views
   * ------------------------------------------------------------------ */

  function setView(view) {
    state.view = view;
    if (!elements.listView || !elements.addView) return;
    elements.listView.classList.toggle('hidden', view !== 'list');
    elements.addView.classList.toggle('hidden', view !== 'add');
  }

  function openAddView() {
    state.editingId = null;
    setError(null);
    setAddError(null);
    setSubmitBusy(false);
    setView('add');
    if (elements.sessionFileInput) {
      elements.sessionFileInput.value = '';
      elements.sessionFileInput.readOnly = false;
      setHint(elements.sessionFileHint, '');
    }
    if (elements.apiDataInput) {
      elements.apiDataInput.value = '';
      elements.apiDataInput.readOnly = false;
      setHint(elements.apiDataHint, '');
    }
    [elements.nameInput, elements.notesInput].forEach((el) => {
      if (el) el.value = '';
    });
    resetProxyFields();
    forgetJsonProxy();
    applyEditModeUi();
    if (elements.sessionFileInput) {
      setTimeout(() => elements.sessionFileInput.focus(), 50);
    }
  }

  function openEditView(account) {
    if (!account || !account.id) return;
    state.editingId = account.id;
    setError(null);
    setAddError(null);
    setSubmitBusy(false);
    setView('add');

    if (elements.sessionFileInput) {
      elements.sessionFileInput.value = account.session_file || '';
      // The session_file column is part of the catalogue's UNIQUE index;
      // changing it would create a new entry, not patch this one. Keep
      // the field read-only in edit mode.
      elements.sessionFileInput.readOnly = true;
      setHint(
        elements.sessionFileHint,
        t('launcher.session_file_readonly_hint', null, 'Read-only — create a new entry to change the file'),
        'warn'
      );
    }
    if (elements.apiDataInput) {
      // `api_data_kind === 'inline'` means the column holds a JSON body
      // (string or object). The launcher only supports the path form
      // here; surface a warning hint so the user knows the inline body
      // is preserved verbatim by `web_update_session` if they leave
      // the field untouched.
      const kind = account.api_data_kind;
      if (kind === 'path' && typeof account.api_data === 'string') {
        elements.apiDataInput.value = account.api_data;
        elements.apiDataInput.readOnly = false;
        setHint(elements.apiDataHint, '');
      } else if (kind === 'inline') {
        elements.apiDataInput.value = '';
        elements.apiDataInput.readOnly = true;
        setHint(
          elements.apiDataHint,
          t('launcher.api_data_inline_hint', null, 'Inline JSON body — leave empty to keep it as-is'),
          'warn'
        );
      } else {
        elements.apiDataInput.value = '';
        elements.apiDataInput.readOnly = false;
        setHint(elements.apiDataHint, '');
      }
    }
    if (elements.nameInput) elements.nameInput.value = account.name || '';
    if (elements.notesInput) elements.notesInput.value = account.notes || '';

    hydrateProxyFields(account);
    forgetJsonProxy();
    lookUpJsonProxy(account);
    applyEditModeUi();
    if (elements.nameInput) {
      setTimeout(() => elements.nameInput.focus(), 50);
    }
  }

  /**
   * Toggle title, submit label, and browse-button availability based on
   * `state.editingId`. Called by both open-view paths.
   */
  function applyEditModeUi() {
    const editing = !!state.editingId;
    if (elements.addTitle) {
      const titleKey = editing ? 'launcher.edit_title' : 'launcher.add_title';
      const fallback = editing ? 'Edit session' : 'Add new session';
      elements.addTitle.setAttribute('data-i18n', titleKey);
      elements.addTitle.textContent = t(titleKey, null, fallback);
    }
    if (elements.browseSessionBtn) elements.browseSessionBtn.disabled = editing;
    if (elements.browseApiDataBtn) {
      // Disabled only when the row holds inline JSON — `apiDataInput`
      // becomes read-only in that case so the browse button has nothing
      // to do. For path-based or empty entries we still want it.
      elements.browseApiDataBtn.disabled = !!(elements.apiDataInput && elements.apiDataInput.readOnly);
    }
    if (elements.submitBtn) {
      const labelEl = elements.submitBtn.querySelector('span');
      if (labelEl) {
        const labelKey = editing ? 'launcher.save_changes' : 'launcher.start_session';
        const labelFallback = editing ? 'Save changes' : 'Start session';
        labelEl.setAttribute('data-i18n', labelKey);
        labelEl.textContent = t(labelKey, null, labelFallback);
      }
    }
  }

  function closeAddView() {
    state.editingId = null;
    setAddError(null);
    if (elements.sessionFileInput) elements.sessionFileInput.readOnly = false;
    if (elements.apiDataInput) elements.apiDataInput.readOnly = false;
    if (elements.browseSessionBtn) elements.browseSessionBtn.disabled = false;
    if (elements.browseApiDataBtn) elements.browseApiDataBtn.disabled = false;
    applyEditModeUi();
    setView('list');
  }

  /* ------------------------------------------------------------------ *
   * Add-account form
   * ------------------------------------------------------------------ */

  async function browseFile({ input, hint, title, extensions, extensionName, onPicked }) {
    if (!input) return;
    if (!hasElectronDialog()) {
      setHint(hint, t('launcher.picker_unavailable', null, 'File picker unavailable — type the absolute path.'), 'warn');
      return;
    }

    try {
      const result = await window.dialogAPI.openFile({
        title: title || t('launcher.dialog_select_file', null, 'Select file'),
        properties: ['openFile'],
        filters: [
          { name: extensionName || t('launcher.filter_file', null, 'File'), extensions: extensions || ['*'] },
          { name: t('launcher.filter_all_files', null, 'All files'), extensions: ['*'] },
        ],
      });

      if (!result || !result.success) {
        setHint(hint, result && result.error ? result.error : t('launcher.picker_failed', null, 'File picker failed'), 'err');
        return;
      }
      const data = result.data;
      if (!data || data.canceled || !data.filePaths || !data.filePaths.length) return;

      input.value = data.filePaths[0];
      if (typeof onPicked === 'function') {
        await onPicked();
      }
    } catch (error) {
      console.error('Launcher browseFile failed:', error);
      setHint(hint, t('launcher.dialog_open_failed', null, 'Could not open file dialog'), 'err');
    }
  }

  /**
   * Joint validation for the session_file + api_data pair. Prefers the
   * backend's `web_validate_session` (one round-trip validates both
   * fields the same way `web_create_session` will) and falls back to a
   * local `fs.exists` probe when the websocket is not connected yet.
   * Updates the two hint slots in-place.
   */
  async function validateSessionPair() {
    if (!elements.sessionFileInput) return true;
    const sessionFile = (elements.sessionFileInput.value || '').trim();
    const apiData = elements.apiDataInput ? (elements.apiDataInput.value || '').trim() : '';

    if (!sessionFile) {
      setHint(elements.sessionFileHint, t('launcher.required', null, 'Required'), 'err');
    } else {
      setHint(elements.sessionFileHint, '');
    }
    if (elements.apiDataInput && !apiData) {
      setHint(elements.apiDataHint, t('launcher.required', null, 'Required'), 'err');
    } else if (elements.apiDataInput) {
      setHint(elements.apiDataHint, '');
    }

    if (!sessionFile) return false;

    const wsReady = typeof WebSocketManager !== 'undefined'
      && WebSocketManager.isConnected
      && WebSocketManager.isConnected();

    if (wsReady) {
      try {
        const result = await WebSocketManager.validateSession({
          session_file: sessionFile,
          api_data: apiData || undefined,
        });
        const proxyTaken = takeJsonProxy(result, apiData);
        const ok = !!(result && result.ok);
        const errors = (result && Array.isArray(result.errors) && result.errors) || [];
        const warnings = (result && Array.isArray(result.warnings) && result.warnings) || [];

        // The backend returns combined errors / warnings; route each
        // message to the most relevant field hint when possible.
        const pickHint = (predicate) => {
          for (const message of [...errors, ...warnings]) {
            if (typeof message === 'string' && predicate(message)) return message;
          }
          return null;
        };
        const sessionMsg = pickHint((m) => /session/i.test(m) && !/api[_ ]?data/i.test(m));
        const apiDataMsg = pickHint((m) => /api[_ ]?data/i.test(m));

        if (sessionMsg) setHint(elements.sessionFileHint, sessionMsg, errors.includes(sessionMsg) ? 'err' : 'warn');
        else if (ok) setHint(elements.sessionFileHint, t('launcher.session_file_validated', null, 'Session file validated'), 'ok');
        if (apiDataMsg) setHint(elements.apiDataHint, apiDataMsg, errors.includes(apiDataMsg) ? 'err' : 'warn');
        else if (ok && apiData) {
          setHint(elements.apiDataHint, proxyTaken
            ? t('launcher.api_data_validated_proxy', null, 'API data validated, the proxy is filled in below')
            : t('launcher.api_data_validated', null, 'API data validated'), 'ok');
        }

        return ok;
      } catch (error) {
        // Soft-fail to the local probe below.
        console.warn('web_validate_session failed:', error && error.message);
      }
    }

    if (!hasElectronFs()) return true;

    const check = async (path, hint) => {
      if (!path) return true;
      try {
        const res = await window.filesystemAPI.exists(path);
        if (!res || !res.success) {
          setHint(hint, (res && res.error) || t('launcher.invalid_path', null, 'Invalid path'), 'err');
          return false;
        }
        if (res.exists) {
          setHint(hint, t('launcher.file_ok', null, 'File found'), 'ok');
          return true;
        }
        setHint(hint, t('launcher.file_not_found_at_path', null, 'File not found at this path'), 'err');
        return false;
      } catch (error) {
        const reason = typeof ErrorPresenter !== 'undefined'
          ? ErrorPresenter.summary(error)
          : (error && error.message);
        setHint(hint, t('launcher.validation_failed_with', { error: reason }, 'Validation failed: ' + reason), 'err');
        return false;
      }
    };

    const sessionOk = await check(sessionFile, elements.sessionFileHint);
    const apiOk = apiData ? await check(apiData, elements.apiDataHint) : true;
    return sessionOk && apiOk;
  }

  /* ------------------------------------------------------------------ *
   * Proxy block
   * ------------------------------------------------------------------ */

  function applyProxyEnabledUi() {
    const enabled = !!(elements.proxyEnabled && elements.proxyEnabled.checked);
    if (elements.proxyBlock) elements.proxyBlock.classList.toggle('is-enabled', enabled);
    if (elements.proxyFields) {
      elements.proxyFields.hidden = !enabled;
      elements.proxyFields.querySelectorAll('input, select').forEach((el) => {
        el.disabled = !enabled;
      });
      if (typeof FormControls !== 'undefined' && FormControls.sync) {
        FormControls.sync(elements.proxyFields);
      }
    }
  }

  function resetProxyFields() {
    if (elements.proxyEnabled) {
      elements.proxyEnabled.checked = false;
      elements.proxyEnabled.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (elements.proxyType) {
      elements.proxyType.value = 'socks5';
      elements.proxyType.dispatchEvent(new Event('change', { bubbles: true }));
    }
    [
      elements.proxyHost,
      elements.proxyPort,
      elements.proxyUsername,
      elements.proxyPassword,
    ].forEach((el) => {
      if (el) el.value = '';
    });
    applyProxyEnabledUi();
    if (typeof FormControls !== 'undefined' && FormControls.sync && elements.proxyBlock) {
      FormControls.sync(elements.proxyBlock);
    }
  }

  function hydrateProxyFields(account) {
    resetProxyFields();
    const descriptor = parseProxyDescriptor(account);
    if (descriptor) fillProxyFields(descriptor);
  }

  function fillProxyFields(descriptor) {
    if (elements.proxyEnabled) elements.proxyEnabled.checked = true;
    if (elements.proxyType && descriptor.type) {
      elements.proxyType.value = descriptor.type;
      elements.proxyType.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (elements.proxyHost) elements.proxyHost.value = descriptor.host || '';
    if (elements.proxyPort) elements.proxyPort.value = descriptor.port != null ? String(descriptor.port) : '';
    if (elements.proxyUsername) elements.proxyUsername.value = descriptor.username || '';
    if (elements.proxyPassword) elements.proxyPassword.value = descriptor.password || '';

    applyProxyEnabledUi();
    if (typeof FormControls !== 'undefined' && FormControls.sync && elements.proxyBlock) {
      FormControls.sync(elements.proxyBlock);
    }
  }

  /* The proxy an account's .json carries. It is a convenience, never a
   * substitute for the fields: it goes into them once per .json, only while
   * they hold nothing of the user's own, and afterwards the note under the
   * header offers it with a button. */
  const jsonProxy = {
    decidedFor: null,   // the api_data value the fields were last filled for
    found: null,        // its proxy as a descriptor, with `needsLogin`
    unreadable: false,  // it names a proxy that cannot be used
    placed: null,       // what the fields held after they were last filled here
  };

  function proxyFieldsState() {
    return JSON.stringify([
      !!(elements.proxyEnabled && elements.proxyEnabled.checked),
      ...[elements.proxyType, elements.proxyHost, elements.proxyPort, elements.proxyUsername, elements.proxyPassword]
        .map((el) => (el ? el.value.trim() : '')),
    ]);
  }

  /** Start over for the account the form was opened for. */
  function forgetJsonProxy() {
    const own = !!(elements.proxyEnabled && elements.proxyEnabled.checked);
    Object.assign(jsonProxy, {
      decidedFor: null,
      found: null,
      unreadable: false,
      placed: own ? null : proxyFieldsState(),
    });
    renderProxyNote();
  }

  function rememberJsonProxy(report) {
    const proxy = report && report.proxy;
    const found = proxy && proxy.url ? parseProxyDescriptor({ proxy_url: proxy.url }) : null;
    jsonProxy.found = found && { ...found, needsLogin: !!proxy.needs_login };
    jsonProxy.unreadable = !!(report && report.proxy_unreadable);
  }

  /**
   * Take the proxy out of a validation report into the fields.
   * Returns whether the fields were filled by this call.
   */
  function takeJsonProxy(report, apiData) {
    // An answer about a file that has been replaced meanwhile.
    if (elements.apiDataInput && elements.apiDataInput.value.trim() !== apiData) return false;
    // The inline .json of a saved account is read by lookUpJsonProxy.
    if (elements.apiDataInput && elements.apiDataInput.readOnly) return false;

    rememberJsonProxy(report);
    let filled = false;
    if (jsonProxy.decidedFor !== apiData) {
      jsonProxy.decidedFor = apiData;
      if (proxyFieldsState() === jsonProxy.placed) {
        // Also clears the proxy of the .json chosen before this one.
        resetProxyFields();
        if (jsonProxy.found) fillProxyFields(jsonProxy.found);
        jsonProxy.placed = proxyFieldsState();
        filled = !!jsonProxy.found;
      }
    }
    renderProxyNote();
    return filled;
  }

  /** A saved account keeps its proxy settings; its .json is only offered. */
  async function lookUpJsonProxy(account) {
    if (!account.api_data || !account.session_file) return;
    if (account.api_data_kind === 'path') jsonProxy.decidedFor = String(account.api_data).trim();
    try {
      const report = await WebSocketManager.validateSession({
        session_file: account.session_file,
        api_data: account.api_data,
      });
      if (state.editingId !== account.id) return;
      const typed = elements.apiDataInput && !elements.apiDataInput.readOnly
        && elements.apiDataInput.value.trim() !== jsonProxy.decidedFor;
      if (typed) return;
      rememberJsonProxy(report);
      renderProxyNote();
    } catch (_) {
      // The form works the same without the offer.
    }
  }

  function holdsJsonProxy() {
    const { found } = jsonProxy;
    if (!found || !elements.proxyEnabled || !elements.proxyEnabled.checked) return false;
    const same = (el, value) => !el || el.value.trim() === String(value == null ? '' : value);
    return same(elements.proxyType, found.type)
      && same(elements.proxyHost, found.host)
      && same(elements.proxyPort, found.port)
      // A login the .json leaves out is the user's to add.
      && (found.needsLogin || (same(elements.proxyUsername, found.username)
        && same(elements.proxyPassword, found.password)));
  }

  function renderProxyNote() {
    if (!elements.proxyNote) return;
    const { found, unreadable } = jsonProxy;
    const enabled = !!(elements.proxyEnabled && elements.proxyEnabled.checked);
    const held = holdsJsonProxy();
    const login = elements.proxyUsername ? elements.proxyUsername.value.trim() : '';

    let text = '';
    let level = null;
    if (held && found.needsLogin && !login) {
      text = t('launcher.proxy_from_json_login', null, 'Taken from the .json, but it has no login and password for the proxy. Add them here.');
      level = 'warn';
    } else if (held) {
      text = t('launcher.proxy_from_json', null, 'Taken from the .json. You can change it.');
      level = 'ok';
    } else if (found) {
      text = t('launcher.proxy_in_json', { address: `${found.host}:${found.port}` }, `The .json has a proxy: ${found.host}:${found.port}`);
    } else if (unreadable && !enabled) {
      text = t('launcher.proxy_json_unreadable', null, 'The .json names a proxy that could not be used. Turn the proxy on and fill it in.');
      level = 'warn';
    }

    setHint(elements.proxyNoteText, text, level);
    elements.proxyNote.classList.toggle('hidden', !text);
    if (elements.proxyNoteApply) elements.proxyNoteApply.classList.toggle('hidden', !found || held);
  }

  function focusMissingLogin() {
    if (jsonProxy.found && jsonProxy.found.needsLogin && elements.proxyUsername && !elements.proxyUsername.value) {
      elements.proxyUsername.focus();
    }
  }

  /**
   * Reconstruct a structured proxy descriptor from whatever shape the
   * catalogue stored. Priority: `metadata.proxy` (object form) →
   * `proxy_url` string → live runtime `proxy`. Returns `null` when no
   * proxy is set.
   */
  function parseProxyDescriptor(account) {
    if (!account) return null;

    const obj =
      (account.metadata && account.metadata.proxy && typeof account.metadata.proxy === 'object'
        ? account.metadata.proxy
        : null) ||
      (account.proxy && typeof account.proxy === 'object' ? account.proxy : null);
    if (obj) {
      return {
        type: (obj.type || 'socks5').toLowerCase(),
        host: obj.host || obj.hostname || '',
        port: obj.port != null ? Number(obj.port) : null,
        username: obj.username || obj.user || '',
        password: obj.password || obj.pass || '',
      };
    }

    if (typeof account.proxy_url === 'string' && account.proxy_url.trim()) {
      try {
        const raw = account.proxy_url.trim();
        const type = (/^([a-z0-9]+):/i.exec(raw) || [null, 'socks5'])[1].toLowerCase();
        // Read as SOCKS5: URL drops port 80 of an http address as its default.
        const url = new URL(raw.replace(/^[a-z0-9]+:/i, 'socks5:'));
        return {
          type,
          host: url.hostname,
          port: url.port ? Number(url.port) : null,
          username: url.username ? decodeURIComponent(url.username) : '',
          password: url.password ? decodeURIComponent(url.password) : '',
        };
      } catch (_) {
        // Malformed URL — preserve the raw string by leaving descriptor empty.
        return { type: 'socks5', host: '', port: null, username: '', password: '' };
      }
    }
    return null;
  }

  /**
   * Serialise the current proxy fields into the `proxy_url` string the
   * web_create_session / web_update_session API expects. Returns
   * `{ proxy_url, proxy }` — `proxy_url` covers the common SOCKS5/HTTP
   * URL case, `proxy` is the object form sent alongside when it has
   * credentials.
   */
  function readProxyFields() {
    const enabled = !!(elements.proxyEnabled && elements.proxyEnabled.checked);
    if (!enabled) {
      return { enabled: false, proxy_url: null, proxy: null, error: null };
    }

    const type = (elements.proxyType && elements.proxyType.value) || 'socks5';
    const host = elements.proxyHost ? elements.proxyHost.value.trim() : '';

    if (!host) {
      return { enabled: true, error: t('launcher.proxy_host_required', null, 'Proxy host is required') };
    }

    const port = elements.proxyPort && elements.proxyPort.value ? parseInt(elements.proxyPort.value, 10) : null;
    if (!port) return { enabled: true, error: t('launcher.proxy_port_required', null, 'Proxy port is required') };

    const username = elements.proxyUsername ? elements.proxyUsername.value.trim() : '';
    const password = elements.proxyPassword ? elements.proxyPassword.value : '';
    const credentials = username
      ? (password
          ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
          : `${encodeURIComponent(username)}@`)
      : '';

    const proxyUrl = `${type}://${credentials}${host}:${port}`;
    const proxy = { type, host, port };
    if (username) proxy.username = username;
    if (password) proxy.password = password;

    return {
      enabled: true,
      proxy_url: proxyUrl,
      proxy: username || password ? proxy : null,
      error: null,
    };
  }

  function setHint(target, message, level) {
    if (!target) return;
    target.textContent = message || '';
    target.classList.remove('is-ok', 'is-warn', 'is-err');
    if (level === 'ok') target.classList.add('is-ok');
    else if (level === 'warn') target.classList.add('is-warn');
    else if (level === 'err') target.classList.add('is-err');
  }

  /**
   * Render (or clear) the failure strip inside the add / edit form.
   * Same contract as `setError`, scoped to the form view.
   *
   * @param {null|string|Error|object} state
   */
  function setAddError(state) {
    if (!elements.addError || typeof Banner === 'undefined') return;
    Banner.set(elements.addError, state, { size: 'compact' });
  }

  async function onAddSubmit(event) {
    event.preventDefault();
    setAddError(null);

    const editing = !!state.editingId;

    const sessionFile = (elements.sessionFileInput && elements.sessionFileInput.value || '').trim();
    if (!sessionFile) {
      setAddError(t('launcher.session_file_required', null, 'Session file path is required'));
      if (elements.sessionFileInput) elements.sessionFileInput.focus();
      return;
    }

    const apiData = elements.apiDataInput ? (elements.apiDataInput.value || '').trim() : '';
    const apiDataReadOnly = !!(elements.apiDataInput && elements.apiDataInput.readOnly);
    if (!editing && !apiData) {
      setAddError(t('launcher.api_data_required', null, 'API data path is required'));
      if (elements.apiDataInput) elements.apiDataInput.focus();
      return;
    }

    // Preflight existence check (best-effort; backend also validates).
    // Skipped for read-only fields (edit mode keeps session_file pinned,
    // and inline `api_data_kind === 'inline'` rows hide the input).
    if (hasElectronFs()) {
      const probes = [];
      if (!editing) probes.push(sessionFile);
      if (apiData && !apiDataReadOnly) probes.push(apiData);
      for (const path of probes) {
        try {
          const res = await window.filesystemAPI.exists(path);
          if (res && res.success && res.exists === false) {
            setAddError(t('launcher.file_does_not_exist', { path: path }, 'File does not exist: ' + path));
            return;
          }
        } catch (_) {
          // Non-fatal: backend will surface a real error.
        }
      }
    }

    // Submitted before the check of the .json answered: its proxy must not be
    // missed, the account would connect without it.
    if (apiData && !apiDataReadOnly && jsonProxy.decidedFor !== apiData) {
      setSubmitBusy(true);
      await validateSessionPair();
      setSubmitBusy(false);
      if (jsonProxy.unreadable && !(elements.proxyEnabled && elements.proxyEnabled.checked)) {
        setAddError(t('launcher.proxy_json_unreadable', null, 'The .json names a proxy that could not be used. Turn the proxy on and fill it in.'));
        return;
      }
      if (holdsJsonProxy()) {
        if (jsonProxy.found.needsLogin && !elements.proxyUsername.value.trim()) {
          focusMissingLogin();
          return;
        }
        if (typeof Toast !== 'undefined') Toast.info(t('launcher.proxy_from_json_toast', null, 'The proxy was taken from the .json'));
      }
    }

    const name = (elements.nameInput && elements.nameInput.value || '').trim();
    const notes = (elements.notesInput && elements.notesInput.value || '').trim();

    const proxy = readProxyFields();
    if (proxy.error) {
      setAddError(proxy.error);
      return;
    }

    setSubmitBusy(true);
    try {
      let intent;
      if (editing) {
        // Edit mode: only mutable catalogue fields are sent on. The
        // session_file is the catalogue's natural key and cannot be
        // mutated in place; api_data is sent only when the user
        // actually typed a (new) path. Cached display fields like
        // `phone` are owned by the backend's profile auto-refresh — we
        // never overwrite them from the form.
        const patch = {
          name: name || null,
          notes: notes || null,
        };
        if (apiData && !apiDataReadOnly) patch.api_data = apiData;
        if (proxy.enabled) {
          patch.proxy_url = proxy.proxy_url;
          patch.proxy = proxy.proxy || null;
        } else {
          patch.proxy_url = null;
          patch.proxy = null;
        }
        intent = new CustomEvent('launcher-edit-account', {
          detail: {
            id: state.editingId,
            data: patch,
            respond: (err) => onAddResponse(err),
          },
        });
      } else {
        const payload = {
          session_file: sessionFile,
          api_data: apiData,
        };
        if (name) payload.name = name;
        if (notes) payload.notes = notes;
        if (proxy.enabled) {
          payload.proxy_url = proxy.proxy_url;
          if (proxy.proxy) payload.proxy = proxy.proxy;
        }
        intent = new CustomEvent('launcher-add-account', {
          detail: { data: payload, respond: (err) => onAddResponse(err) },
        });
      }
      document.dispatchEvent(intent);
    } catch (error) {
      console.error('Launcher submit dispatch failed:', error);
      setAddError({ error, titleKey: 'launcher.submit_failed' });
      setSubmitBusy(false);
    }
  }

  function onAddResponse(err) {
    setSubmitBusy(false);
    if (err) {
      setAddError(typeof err === 'string'
        ? err
        : { error: err, titleKey: 'launcher.add_session_failed' });
      return;
    }
    setAddError(null);
    closeAddView();
  }

  function setSubmitBusy(busy) {
    if (!elements.submitBtn) return;
    elements.submitBtn.disabled = busy;
    const labelEl = elements.submitBtn.querySelector('span');
    if (busy) {
      if (labelEl && !elements.submitBtn.dataset.label) {
        elements.submitBtn.dataset.label = labelEl.textContent;
        labelEl.textContent = state.editingId
          ? t('launcher.saving', null, 'Saving…')
          : t('launcher.starting', null, 'Starting…');
      }
    } else if (elements.submitBtn.dataset.label) {
      if (labelEl) labelEl.textContent = elements.submitBtn.dataset.label;
      delete elements.submitBtn.dataset.label;
    }
  }

  /* ------------------------------------------------------------------ *
   * Public API
   * ------------------------------------------------------------------ */

  function show(accounts, options) {
    options = options || {};
    state.accounts = Array.isArray(accounts) ? accounts.slice() : [];
    state.busyId = null;
    state.closable = options.closable === true;

    if (options.subtitleKey) {
      setSubtitle(null, options.subtitleKey, options.subtitleParams || null);
    } else {
      setSubtitle(options.subtitle || null);
    }
    setError(options.error || null);

    if (elements.closeBtn) {
      elements.closeBtn.classList.toggle('hidden', !state.closable);
    }

    setView('list');
    render();

    if (elements.screen) {
      elements.screen.classList.remove('hidden');
      elements.screen.style.display = '';
    }

    const appRoot = document.getElementById('app');
    if (appRoot) {
      appRoot.classList.add('hidden');
      appRoot.style.display = '';
    }

    state.visible = true;
    document.body.classList.add('launcher-mode');

    if (elements.searchInput) {
      setTimeout(() => {
        try { elements.searchInput.focus({ preventScroll: true }); } catch (_) { elements.searchInput.focus(); }
      }, 100);
    }
  }

  function hide() {
    if (elements.screen) {
      elements.screen.classList.add('hidden');
    }
    state.visible = false;
    state.view = 'list';
    document.body.classList.remove('launcher-mode');
  }

  function update(accounts) {
    state.accounts = Array.isArray(accounts) ? accounts.slice() : [];
    state.busyId = null;
    render();
  }

  /**
   * Render (or clear) the launcher-level failure strip.
   *
   * Accepts anything the orchestrator holds — nothing, a message, a
   * thrown value, or explicit banner options — and hands it to `Banner`,
   * which routes failures through `ErrorPresenter` so a dropped socket
   * and a revoked session read as different problems instead of as the
   * same red line.
   *
   * @param {null|string|Error|object} state
   */
  function setError(state) {
    if (!elements.error || typeof Banner === 'undefined') return;
    Banner.set(elements.error, state);
  }

  /**
   * Update the launcher subtitle. Pass an `i18nKey` (with optional
   * `params`) so the subtitle re-translates on language switch instead
   * of getting clobbered by the static markup. Plain `text` paths drop
   * any prior key tag.
   */
  function setSubtitle(text, i18nKey, params) {
    if (!elements.subtitle) return;
    if (i18nKey && typeof I18n !== 'undefined' && I18n.setText) {
      I18n.setText(elements.subtitle, i18nKey, params || {});
      return;
    }
    if (text) {
      if (elements.subtitle.hasAttribute('data-i18n')) {
        elements.subtitle.removeAttribute('data-i18n');
        elements.subtitle.removeAttribute('data-i18n-params');
      }
      elements.subtitle.textContent = text;
    } else if (typeof I18n !== 'undefined' && I18n.setText) {
      I18n.setText(elements.subtitle, 'launcher.subtitle');
    } else {
      elements.subtitle.textContent = DEFAULT_SUBTITLE;
    }
  }

  function setBusy(id, busy) {
    state.busyId = busy ? id : null;
    renderList();
  }

  function isVisible() {
    return state.visible;
  }

  function init() {
    findElements();
    bindEvents();
    if (elements.sortSelect) elements.sortSelect.value = state.sortKey;
    // Initial proxy state: switcher off, fields hidden + disabled so the
    // user sees a tidy collapsed block on first open.
    applyProxyEnabledUi();
    console.log('Launcher component initialized');
  }

  return {
    init,
    show,
    hide,
    update,
    setError,
    setSubtitle,
    setBusy,
    isVisible,
    openAddView,
    openEditView,
    closeAddView,
  };
})();
