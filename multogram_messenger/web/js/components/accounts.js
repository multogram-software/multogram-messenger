/**
 * Messenger - Accounts Component
 *
 * Each "account" in the UI corresponds to a row in the web session
 * catalogue (SQLite, managed via `web_*` API). The catalogue is the
 * stable source of truth — runtime MTProto state is layered on top:
 *
 *   account = {
 *     id:            catalogue uuid (web_list_sessions.id)
 *     session_id:    runtime id from web_start_session, or null
 *     session_file:  absolute .session path
 *     name / phone / username / proxy_url / notes / metadata
 *     connected, active, status, last_activity
 *     profile fields (filled from get_account_info when running)
 *   }
 *
 * The left panel only renders running sessions (those with a non-null
 * `session_id`). Non-running catalogue entries are exposed via the
 * launcher, which uses `getAccounts()` directly.
 */

// What the live profile adds to an account and the catalogue does not
// store: the current photo's descriptor and a few flags. A catalogue
// reload keeps them for as long as the same session runs.
const LIVE_PROFILE_FIELDS = ['profile_photo', 'is_verified', 'is_bot', 'lang_code'];

const AccountsComponent = {
  accounts: [],
  currentAccountIndex: -1,

  // Session starts in flight, by catalogue id: an account is started once
  // however many callers need it running at the same moment.
  sessionStarts: new Map(),

  // Runtime sessions whose profile was fetched for their photo (see
  // `ensureProfilePhotos`) — once per session, whatever the outcome.
  profileRequests: new Set(),
  profileSweep: null,

  elements: {
    accountsList: null,
  },

  setup() {
    this.findElements();
    this.bindEvents();

    // A request that meets a session the server no longer has gets it back
    // through the account it belongs to.
    WebSocketManager.setSessionRenewer((staleSessionId) => this.renewSession(staleSessionId));

    if (CONSTANTS.APP.DEBUG) {
      console.log('👥 Accounts Component setup completed');
    }
  },

  findElements() {
    this.elements.accountsList = document.getElementById('accounts-list');

    if (!this.elements.accountsList) {
      console.error('❌ Required element #accounts-list not found');
      throw new Error('AccountsComponent: accounts-list element not found');
    }
  },

  bindEvents() {
    document.addEventListener('account-added', (e) => {
      this.handleAccountAdded(e.detail);
    });

    // Avatars drawn while profile photos were off carry no photo marker,
    // and a running account may not know its photo yet.
    document.addEventListener('avatar-mode-changed', () => {
      this.renderAccounts();
      this.ensureProfilePhotos();
    });

    document.addEventListener('account-removed', (e) => {
      this.handleAccountRemoved(e.detail);
    });

    document.addEventListener('session-unauthorized', (e) => {
      this.handleSessionUnauthorized(e.detail);
    });
  },

  /**
   * Announce that an account could not be used: `account-failed`
   * `{ id, session_id, session_file, phone, code, message, stage }`. `stage` is
   * `start` when its session did not start, `session` when Telegram signed a
   * running session out. What the failure means for the account is the
   * embedding host's to decide (the SDK forwards the event).
   */
  reportAccountFailure(account, error, stage) {
    const source = account || {};
    const code = (error && (WebSocketManager.authorizationCode(error) || error.code)) || null;
    document.dispatchEvent(new CustomEvent('account-failed', {
      detail: {
        id: source.id || null,
        session_id: source.session_id || null,
        session_file: source.session_file || null,
        phone: source.phone || null,
        code,
        message: (error && error.message) || code || '',
        stage,
      },
    }));
  },

  /** A running session Telegram no longer honours: the account is signed out. */
  handleSessionUnauthorized(detail) {
    if (!detail || !detail.session_id) return;
    const account = this.accounts.find((a) => a.session_id === detail.session_id);
    if (!account || (account.start_error && account.start_error.code === detail.code)) return;
    account.start_error = { code: detail.code, message: detail.message };
    this.reportAccountFailure(account, detail, 'session');
  },

  /**
   * Pull the catalogue (`web_list_sessions`) and the running snapshot
   * (`web_get_active_sessions({only_mine: true})`), merge them, and
   * enrich every running entry with its Telegram profile.
   *
   * @param {{ preloaded?: Array }} [options] When provided, skip the
   *   `web_list_sessions` round-trip and use the inlined catalogue
   *   (typically from `web_init({include_sessions: true})`).
   * @returns {Promise<Array>} Merged account snapshot.
   */
  async loadAccounts(options = {}) {
    console.log('👥 Loading catalogue + active sessions...');

    try {
      const catalogue = Array.isArray(options.preloaded)
        ? options.preloaded
        : this.extractSessions(await WebSocketManager.listSessions());

      let runningById = new Map();
      let runningByFile = new Map();
      try {
        const active = await WebSocketManager.getActiveSessions({ onlyMine: true });
        const running = this.extractSessions(active);
        running.forEach((entry) => {
          if (entry.id) runningById.set(entry.id, entry);
          const file = entry.session_file ? this.normalizeFile(entry.session_file) : null;
          if (file) runningByFile.set(file, entry);
        });
      } catch (error) {
        console.warn('⚠️ Failed to query active sessions:', error.message || error);
      }

      const previousId = this.getCurrentAccount() ? this.getCurrentAccount().id : null;
      const previousById = new Map(this.accounts.map((account) => [account.id, account]));

      const next = catalogue.map((entry) => {
        const running =
          (entry.id && runningById.get(entry.id)) ||
          (entry.session_file && runningByFile.get(this.normalizeFile(entry.session_file))) ||
          null;
        const account = this.buildAccount(entry, running);
        this.keepLiveProfile(account, previousById.get(account.id));
        return account;
      });

      this.accounts = next;
      this.currentAccountIndex = previousId ? this.accounts.findIndex((a) => a.id === previousId) : -1;

      this.renderAccounts();
      this.ensureProfilePhotos();
      console.log(`✅ Loaded ${this.accounts.length} catalogue entr${this.accounts.length === 1 ? 'y' : 'ies'}`);
      return this.accounts;
    } catch (error) {
      console.error('❌ Failed to load accounts:', error);
      throw error;
    }
  },

  /**
   * Activate an account by its catalogue id. Starts the MTProto session
   * lazily when the entry is not running yet. Resolves with the account
   * once it has a runtime `session_id`; rejects if the start fails.
   *
   * `web_start_session` refreshes the profile on the backend and ships
   * it inline (`refresh_profile=true` by default), so a follow-up
   * `web_get_account_info` call is unnecessary on the hot path.
   */
  async activateAccount(catalogueId) {
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account) {
      throw new Error('Catalogue entry not found: ' + catalogueId);
    }

    // Opening an account is the way back for one the user hid.
    this.setHidden(account, false);

    if (!account.session_id) {
      await this.startAccountSession(account);
    }

    const index = this.accounts.findIndex((a) => a.id === account.id);
    if (index !== -1) this.setCurrentAccount(index);
    return account;
  },

  /**
   * Start the account's MTProto session (`web_start_session`) and lay the
   * runtime fields over the entry. Concurrent calls for one account share a
   * single start. A failure is kept on the entry (`start_error`) — so
   * whoever lists the catalogue (the SDK's host) can tell why the account
   * did not come up — announced as `account-failed`, and rethrown.
   */
  startAccountSession(account) {
    const pending = this.sessionStarts.get(account.id);
    if (pending) return pending;

    const startPayload = { id: account.id };
    if (account.proxy_url) startPayload.proxy_url = account.proxy_url;
    const start = WebSocketManager.startSession(startPayload)
      .then(
        (result) => {
          this.applyRuntime(account, result || {});
          if (account.profile_photo === undefined) this.ensureProfilePhotos();
          return account;
        },
        (error) => {
          account.start_error = { code: error.code || null, message: error.message || '' };
          this.reportAccountFailure(account, error, 'start');
          throw error;
        }
      )
      .finally(() => this.sessionStarts.delete(account.id));
    this.sessionStarts.set(account.id, start);
    return start;
  },

  /** Lay a `web_start_session` result over the account entry. */
  applyRuntime(account, runtime) {
    delete account.start_error;
    account.session_id = runtime.session_id || null;
    account.session_file = runtime.session_file || account.session_file;
    account.connected = true;
    account.active = true;
    account.status = 'online';
    if (runtime.proxy) account.proxy = runtime.proxy;
    if (runtime.api_data_source) account.api_data_source = runtime.api_data_source;

    if (runtime.profile) {
      Object.assign(account, this.profileFields(runtime.profile, account));
      account.profile_synced_at = Date.now();
    }
  },

  /**
   * Bring back the session of the account whose runtime id the server no
   * longer knows — the dedicated socket reconnected and the server reclaimed
   * the previous connection's sessions, or someone stopped it. Installed as
   * `WebSocketManager`'s session renewer.
   *
   * Resolves with the new session id (`null` when no account runs on
   * `staleSessionId`) and announces it as `account-session-renewed`
   * `{ id, previous_session_id, session_id, account }`, so whatever keeps
   * the old id follows. A start that fails leaves the account offline and
   * rejects with the start's cause.
   */
  async renewSession(staleSessionId) {
    const account = staleSessionId ? this.accounts.find((a) => a.session_id === staleSessionId) : null;
    if (!account || !account.id) return null;

    console.warn('🔄 Session', staleSessionId, 'of account', account.id, 'is gone — starting it again');
    try {
      await this.startAccountSession(account);
    } catch (error) {
      account.connected = false;
      account.status = 'offline';
      this.renderAccounts();
      throw error;
    }

    this.renderAccounts();
    if (account.session_id && account.session_id !== staleSessionId) {
      document.dispatchEvent(new CustomEvent('account-session-renewed', {
        detail: {
          id: account.id,
          previous_session_id: staleSessionId,
          session_id: account.session_id,
          account,
        },
      }));
    }
    return account.session_id;
  },

  /**
   * Re-fetch the dynamic profile (and persist it to the catalogue when
   * a catalogue id is known). Cheap to call on demand — the response
   * also carries the updated catalogue row.
   */
  async refreshProfile(catalogueId) {
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account || !account.session_id) return null;
    try {
      const response = await WebSocketManager.getAccountInfo({
        id: account.id,
        session_id: account.session_id,
      });
      const data = response || {};
      // A catalogue reload during the request replaced the entry; the
      // answer belongs to the one that is current, while it runs the same
      // session.
      const current = this.getAccountByCatalogueId(catalogueId);
      const target = current && current.session_id === account.session_id ? current : account;
      if (data.profile) {
        Object.assign(target, this.profileFields(data.profile, target));
        target.profile_synced_at = data.session && data.session.profile_synced_at
          ? data.session.profile_synced_at
          : Date.now();
      }
      if (data.session) {
        target.metadata = data.session.metadata || target.metadata;
        target.notes = data.session.notes != null ? data.session.notes : target.notes;
        target.updated_at = data.session.updated_at || target.updated_at;
      }
      this.renderAccounts();
      return target;
    } catch (error) {
      console.warn('⚠️ refreshProfile failed:', error.message || error);
      return null;
    }
  },

  /**
   * Carry what the live profile added to an account (`LIVE_PROFILE_FIELDS`)
   * over a catalogue reload, while the same session runs: rebuilt from the
   * catalogue row alone, the account would be drawn with initials again.
   */
  keepLiveProfile(account, previous) {
    if (!previous || !account.session_id || previous.session_id !== account.session_id) return;
    LIVE_PROFILE_FIELDS.forEach((field) => {
      if (previous[field] !== undefined) account[field] = previous[field];
    });
  },

  /**
   * Fetch the profile of each running account whose photo is not known —
   * a session the server was already running when this window opened, or
   * one whose start answered without the profile. Only while profile
   * photos are shown, one account at a time, once per session: a single
   * `users.getFullUser` each. Concurrent calls share one sweep, which
   * picks up accounts that appear while it runs.
   */
  ensureProfilePhotos() {
    if (this.profileSweep) return this.profileSweep;
    this.profileSweep = (async () => {
      let account = this.nextAccountWithoutPhoto();
      while (account) {
        this.profileRequests.add(account.session_id);
        await this.refreshProfile(account.id);
        account = this.nextAccountWithoutPhoto();
      }
    })().finally(() => {
      this.profileSweep = null;
    });
    return this.profileSweep;
  },

  nextAccountWithoutPhoto() {
    if (typeof AvatarLoader === 'undefined' || AvatarLoader.getMode() === 'off') return null;
    return this.accounts.find((account) => account.session_id
      && account.profile_photo === undefined
      && !this.profileRequests.has(account.session_id)) || null;
  },

  /**
   * Activate by runtime session_id. Kept for compatibility with callers
   * that already know the runtime id (e.g. URL parameter, startup
   * intent).
   */
  setCurrentAccountBySessionId(sessionId) {
    if (!sessionId) return null;
    const index = this.accounts.findIndex((a) => a.session_id === sessionId);
    if (index === -1) {
      console.warn('⚠️ No running account found for session id:', sessionId);
      return null;
    }
    this.setCurrentAccount(index);
    return this.accounts[index];
  },

  clearCurrentAccount() {
    if (this.currentAccountIndex === -1) return;
    this.currentAccountIndex = -1;
    this.renderAccounts();
  },

  /**
   * Snapshot accessor used by the launcher / orchestrator.
   */
  getAccounts() {
    return this.accounts.slice();
  },

  /**
   * Lower case + forward-slash form so the running-session lookup is
   * robust against the different shapes the backend may return
   * (mixed-case drive letters, mixed separators on Windows).
   */
  normalizeFile(value) {
    if (!value || typeof value !== 'string') return '';
    return value.replace(/\\/g, '/').toLowerCase();
  },

  extractSessions(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.sessions)) return data.sessions;
    if (data.result && Array.isArray(data.result.sessions)) return data.result.sessions;
    return [];
  },

  /**
   * Compose a UI account model from a catalogue entry and (optionally)
   * the matching running session. The new catalogue already carries
   * the cached display fields (`phone`, `username`, `first_name`,
   * `last_name`, `user_id`, `is_premium`, `avatar`) so the build is a
   * pure projection — no follow-up profile fetch is required. The
   * authoritative refresh happens server-side as part of
   * `web_start_session` (`refresh_profile=true` default).
   */
  buildAccount(catalogueEntry, runningEntry) {
    const account = {
      id: catalogueEntry.id,
      session_id: runningEntry ? runningEntry.session_id || null : null,
      session_file: catalogueEntry.session_file || (runningEntry && runningEntry.session_file) || '',

      // Cached catalogue display fields (kept in sync by the backend on
      // every `web_start_session` / `web_get_account_info` call).
      name: catalogueEntry.name || '',
      phone: catalogueEntry.phone || '',
      username: catalogueEntry.username || null,
      first_name: catalogueEntry.first_name || null,
      last_name: catalogueEntry.last_name || null,
      tg_id: catalogueEntry.user_id || null,
      is_premium: catalogueEntry.is_premium === true,
      avatar: catalogueEntry.avatar || null,

      // Catalogue identity / device descriptor.
      api_data: catalogueEntry.api_data || null,
      api_data_kind: catalogueEntry.api_data_kind || null,

      // Networking.
      proxy_url: catalogueEntry.proxy_url || null,
      proxy: runningEntry ? runningEntry.proxy || null : null,

      // Free-form catalogue payload.
      notes: catalogueEntry.notes || '',
      metadata: catalogueEntry.metadata || {},

      // Timestamps.
      created_at: catalogueEntry.created_at,
      updated_at: catalogueEntry.updated_at,
      last_used_at: catalogueEntry.last_used_at,
      profile_synced_at: catalogueEntry.profile_synced_at || null,
      last_activity: runningEntry ? runningEntry.last_activity : null,

      // Runtime status.
      active: runningEntry ? runningEntry.active !== false : false,
      connected: runningEntry ? runningEntry.connected !== false : false,
      status: runningEntry ? (runningEntry.connected === false ? 'offline' : 'online') : 'offline',
      unread_count: 0,
    };

    if (account.first_name || account.last_name) {
      account.name = account.name || [account.first_name, account.last_name].filter(Boolean).join(' ');
    }

    return account;
  },

  /**
   * Pull a user-profile object out of a `get_account_info` response.
   * The backend currently nests it as `data.result.user`, but older
   * variants used `data.result` or a flat object — handle them all.
   */
  extractProfile(info) {
    if (!info || typeof info !== 'object') return {};
    if (info.result && info.result.user) return info.result.user;
    if (info.user) return info.user;
    if (info.result) return info.result;
    return info;
  },

  /**
   * Project Telegram profile fields onto the UI account model. Returns
   * a partial object suitable for `Object.assign(account, ...)`.
   *
   * The runtime profile uses `user_id` (per WEB_API.md §6.1) — older
   * variants exposed it as `id`, so both are tolerated when reading.
   */
  profileFields(profile, account) {
    if (!profile) return {};
    const tgId = profile.user_id != null ? profile.user_id : profile.id;
    return {
      tg_id: tgId != null ? tgId : account.tg_id,
      name: this.buildDisplayName(profile) || account.name,
      first_name: profile.first_name,
      last_name: profile.last_name,
      username: profile.username || account.username,
      phone: profile.phone || account.phone,
      is_premium: profile.premium === true || profile.is_premium === true,
      is_verified: profile.verified === true || profile.is_verified === true,
      is_bot: profile.bot === true || profile.is_bot === true,
      lang_code: profile.lang_code || account.lang_code,
      // The current Telegram photo (an `avatar` descriptor); a fresh
      // profile without one means the photo was removed.
      profile_photo: profile.profile_photo || null,
    };
  },

  buildDisplayName(profile) {
    if (!profile) return '';
    if (profile.first_name || profile.last_name) {
      return [profile.first_name, profile.last_name].filter(Boolean).join(' ');
    }
    if (profile.username) return profile.username;
    if (profile.phone) return profile.phone;
    return '';
  },

  /**
   * The left panel mirrors the messenger UI — it only shows sessions
   * that are actually running. Catalogue-only entries belong in the
   * launcher.
   */
  getRunningAccounts() {
    // Stable, deterministic order so the list always looks the same regardless
    // of the order sessions were loaded or started (see compareAccounts).
    return this.accounts.filter((a) => !!a.session_id).sort((a, b) => this.compareAccounts(a, b));
  },

  /**
   * Deterministic ordering for the accounts list: alphabetically by display
   * name (case-insensitive, natural number order), then by phone, then by the
   * catalogue id as a final total-order tiebreaker. Independent of load / start
   * order and of runtime state, so the panel is always laid out identically.
   */
  compareAccounts(a, b) {
    const label = (acc) =>
      (acc.name || acc.first_name || acc.username || acc.phone || acc.id || '').toString().trim();
    const byName = label(a).localeCompare(label(b), undefined, { sensitivity: 'base', numeric: true });
    if (byName !== 0) return byName;
    const phoneA = (a.phone || '').replace(/\D/g, '');
    const phoneB = (b.phone || '').replace(/\D/g, '');
    if (phoneA !== phoneB) return phoneA < phoneB ? -1 : 1;
    return String(a.id || '').localeCompare(String(b.id || ''));
  },

  renderAccounts() {
    if (!this.elements.accountsList) {
      console.error('❌ accountsList element not found for rendering');
      return;
    }

    const running = this.getRunningAccounts();

    if (running.length === 0) {
      this.elements.accountsList.innerHTML = `
        <div class="no-accounts-message">
          <div class="no-accounts-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
              <circle cx="12" cy="7" r="4"/>
            </svg>
          </div>
          <div class="no-accounts-text" data-i18n="accounts.empty_title">No accounts</div>
          <button class="no-accounts-cta" type="button" id="no-accounts-add-btn" data-i18n="accounts.empty_cta">Add account</button>
        </div>
      `;
      if (typeof I18n !== 'undefined' && I18n && typeof I18n.translateTree === 'function') {
        I18n.translateTree(this.elements.accountsList);
      }
      const cta = this.elements.accountsList.querySelector('#no-accounts-add-btn');
      if (cta) {
        cta.addEventListener('click', () => this.requestAddAccount());
      }
      return;
    }

    const currentId = this.getCurrentAccount() ? this.getCurrentAccount().id : null;

    const accountsHTML = running
      .map((account) => {
        const isActive = account.id === currentId;
        const statusClass = this.getAccountStatusClass(account);
        const identity = account.session_id || account.id || account.phone || '';

        // The avatar initial follows the Telegram profile's `first_name`
        // (delivered by `web_start_session` and `web_get_account_info`).
        // The catalogue's free-form `name` field is user-supplied and
        // would otherwise leak into the initial — "Oleh" should always
        // show "O" regardless of how the session was labelled.
        const initialSource =
          account.first_name || account.username || account.name || account.phone || identity;

        // The colour bucket follows the Telegram `user_id` once it has
        // been resolved (numeric, stable across sessions and consistent
        // with the messenger's peer colours). The catalogue uuid is a
        // string and would collapse every entry to the same bucket
        // through `Utils.getColorFromId`'s parseInt, so we only fall
        // back to it before the first profile refresh.
        const colorSeed = account.tg_id || account.id || identity;
        const avatarEntity = { ...account, name: initialSource, id: colorSeed, avatar: account.profile_photo ? { ...account.profile_photo, session_id: account.session_id || null } : null };

        let avatarHTML = '';
        if (account.photo) {
          avatarHTML = `<img src="${account.photo}" alt="${initialSource || identity}" class="account-avatar-img">`;
        } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
          avatarHTML = AvatarGenerator.generateHTML(avatarEntity, 'account-avatar-img', identity);
        } else {
          const initials = (initialSource || '?').charAt(0).toUpperCase();
          const colorIndex = this.getColorIndexFromIdentity(colorSeed);
          avatarHTML = `
          <div class="avatar-initial account-avatar-img" data-color="${colorIndex}">
            <span>${initials}</span>
          </div>
        `;
        }

        return `
        <div class="account-item ${isActive ? 'active' : ''}" data-id="${account.id || ''}" data-session-id="${account.session_id || ''}">
          <div class="account-avatar">
            ${avatarHTML}
            <div class="account-status ${statusClass}"></div>
          </div>
          ${
            account.unread_count > 0
              ? `<div class="account-unread">${account.unread_count > 99 ? '99+' : account.unread_count}</div>`
              : ''
          }
        </div>
      `;
      })
      .join('');

    this.elements.accountsList.innerHTML = accountsHTML;

    this.elements.accountsList.querySelectorAll('.account-item').forEach((item) => {
      item.addEventListener('click', () => {
        const id = item.dataset.id;
        if (!id) return;
        const index = this.accounts.findIndex((a) => a.id === id);
        if (index !== -1) this.setCurrentAccount(index);
      });
    });

    if (CONSTANTS.APP.DEBUG) {
      console.log('✅ Accounts rendered:', running.length);
    }
  },

  setCurrentAccount(index) {
    if (index < 0 || index >= this.accounts.length) {
      console.warn('⚠️ Invalid account index:', index);
      return;
    }

    this.currentAccountIndex = index;
    const account = this.accounts[index];

    console.log('🔄 Setting current account:', account.id || account.session_id || account.phone);

    this.persistLastSession(account.id);
    this.renderAccounts();
    this.dispatchAccountChanged(account);
  },

  /**
   * Persist the last picked catalogue id so the next launch can restore
   * it automatically (when `STARTUP.REMEMBER_LAST` is enabled). Runtime
   * `session_id` values are ephemeral and intentionally not persisted.
   */
  persistLastSession(catalogueId) {
    if (!CONSTANTS.STARTUP || CONSTANTS.STARTUP.REMEMBER_LAST === false) return;
    if (!catalogueId) {
      StateStore.remove(CONSTANTS.STATE_KEYS.LAST_SESSION);
    } else {
      StateStore.set(CONSTANTS.STATE_KEYS.LAST_SESSION, catalogueId);
    }
  },

  getRememberedCatalogueId() {
    if (!CONSTANTS.STARTUP || CONSTANTS.STARTUP.REMEMBER_LAST === false) return null;
    return StateStore.get(CONSTANTS.STATE_KEYS.LAST_SESSION, null);
  },

  getCurrentAccount() {
    if (this.currentAccountIndex >= 0 && this.currentAccountIndex < this.accounts.length) {
      return this.accounts[this.currentAccountIndex];
    }
    return null;
  },

  getAccountStatusClass(account) {
    if (account.connected === false) return 'offline';
    if (!account.status) return 'offline';

    switch (String(account.status).toLowerCase()) {
      case 'online':
      case 'connected':
        return 'online';
      case 'error':
      case 'failed':
      case 'unauthorized':
        return 'error';
      default:
        return 'offline';
    }
  },

  getColorIndexFromIdentity(identity) {
    if (!identity) return 0;
    let hash = 0;
    for (let i = 0; i < identity.length; i++) {
      hash = identity.charCodeAt(i) + ((hash << 5) - hash);
    }
    return Math.abs(hash) % 7;
  },

  dispatchAccountChanged(account) {
    if (!account || !account.session_id) {
      console.warn('⚠️ Account is not running — cannot dispatch account-changed', account);
      return;
    }

    console.log('📢 Dispatching account changed event:', account.session_id);

    const event = new CustomEvent('account-changed', {
      detail: {
        id: account.id,
        session_id: account.session_id,
        phone: account.phone,
        name: account.name,
        username: account.username,
        account,
      },
    });

    document.dispatchEvent(event);
  },

  /**
   * Open the launcher in switch/add mode. The launcher is the single
   * place where the user adds new sessions and picks between existing
   * ones — there is no separate popup.
   *
   * @param {Object} [options]
   * @param {boolean} [options.openAddView]  Open the add form directly.
   * @param {boolean} [options.closable]     Show the close button so the
   *   user can return to the messenger without picking an account.
   */
  requestAddAccount(options = {}) {
    const fm = typeof MessengerApp !== 'undefined' ? MessengerApp : null;
    if (!fm || typeof fm.enterLauncherMode !== 'function') {
      console.warn('MessengerApp is not available — cannot open launcher');
      return;
    }

    const accounts = this.getAccounts();
    const subtitleKey = accounts.length
      ? 'accounts.subtitle_switch_or_add'
      : 'accounts.subtitle_first_session';
    const subtitle = (typeof I18n !== 'undefined' && I18n && typeof I18n.t === 'function')
      ? I18n.t(subtitleKey)
      : (accounts.length
          ? 'Switch to a different account or add a new one'
          : 'Add your first session to continue');

    fm.enterLauncherMode({
      accounts,
      subtitle,
      subtitleKey,
      closable: options.closable !== undefined ? options.closable : accounts.length > 0,
    });

    if (options.openAddView && typeof LauncherComponent !== 'undefined' && LauncherComponent.openAddView) {
      LauncherComponent.openAddView();
    }
  },

  /** @deprecated Use `requestAddAccount` — kept for backward compatibility. */
  showAddAccountModal() {
    this.requestAddAccount({ openAddView: true });
  },

  handleAccountAdded(accountData) {
    console.log('✅ Account added:', accountData);

    this.accounts.push(accountData);
    this.renderAccounts();

    document.dispatchEvent(
      new CustomEvent('account-list-changed', {
        detail: { reason: 'added', account: accountData },
      })
    );
  },

  handleAccountRemoved(accountData) {
    console.log('🗑️ Account removed:', accountData);

    const id = accountData.id || accountData.session_id;
    const index = id
      ? this.accounts.findIndex((acc) => acc.id === id || acc.session_id === id)
      : -1;
    if (index === -1) return;

    this.accounts.splice(index, 1);

    if (this.currentAccountIndex === index) {
      this.currentAccountIndex = -1;
    } else if (this.currentAccountIndex > index) {
      this.currentAccountIndex--;
    }

    this.renderAccounts();

    document.dispatchEvent(
      new CustomEvent('account-list-changed', {
        detail: { reason: 'removed', id: accountData.id, session_id: accountData.session_id },
      })
    );
  },

  /**
   * Register a new catalogue entry and immediately start the session.
   * The `data` payload mirrors `web_create_session`.
   */
  async addAccount(data) {
    if (!data || !data.session_file) {
      throw new Error('Account data must include session_file');
    }

    const catalogueRequest = this.buildCatalogueRequest(data);
    console.log('➕ Creating catalogue entry:', catalogueRequest.session_file);
    // Adding a session file again undoes an earlier "Delete" of it.
    this.setHidden(data, false);

    let catalogueId = null;
    let startedSessionId = null;
    try {
      const created = await WebSocketManager.createSession(catalogueRequest);
      const session = (created && created.session) || created || {};
      catalogueId = session.id;
      if (!catalogueId) {
        throw new Error('web_create_session returned no id');
      }

      const startPayload = { id: catalogueId };
      if (data.proxy_url || catalogueRequest.proxy_url) {
        startPayload.proxy_url = data.proxy_url || catalogueRequest.proxy_url;
      } else if (data.proxy && typeof data.proxy === 'object') {
        startPayload.proxy = data.proxy;
      }

      console.log('🔌 Starting MTProto session for', catalogueId);
      let started;
      try {
        started = await WebSocketManager.startSession(startPayload);
      } catch (error) {
        this.reportAccountFailure({
          id: catalogueId,
          session_file: catalogueRequest.session_file,
          phone: catalogueRequest.phone,
        }, error, 'start');
        throw error;
      }
      const runtime = started || {};
      startedSessionId = runtime.session_id || null;

      // `web_start_session` runs `refresh_profile` by default and ships
      // the updated profile inline. Merge it onto the catalogue row so
      // the picker and left panel show authoritative names immediately
      // without an extra `web_get_account_info` round-trip.
      const enrichedCatalogue = { ...session };
      if (runtime.profile && typeof runtime.profile === 'object') {
        const profile = runtime.profile;
        if (profile.username) enrichedCatalogue.username = profile.username;
        if (profile.first_name) enrichedCatalogue.first_name = profile.first_name;
        if (profile.last_name) enrichedCatalogue.last_name = profile.last_name;
        if (profile.phone) enrichedCatalogue.phone = profile.phone;
        if (profile.user_id) enrichedCatalogue.user_id = profile.user_id;
        if (typeof profile.is_premium === 'boolean') enrichedCatalogue.is_premium = profile.is_premium;
        if (profile.avatar !== undefined) enrichedCatalogue.avatar = profile.avatar;
        enrichedCatalogue.profile_synced_at = Date.now();
      }

      const account = this.buildAccount(enrichedCatalogue, {
        id: catalogueId,
        session_id: runtime.session_id,
        session_file: runtime.session_file || session.session_file,
        connected: true,
        active: true,
        proxy: runtime.proxy,
      });
      if (runtime.api_data_source) account.api_data_source = runtime.api_data_source;
      // The catalogue row above holds the stored fields only; the photo
      // and the live flags come from the profile itself.
      if (runtime.profile && typeof runtime.profile === 'object') {
        Object.assign(account, this.profileFields(runtime.profile, account));
      }

      this.handleAccountAdded(account);
      if (account.profile_photo === undefined) this.ensureProfilePhotos();
      return account;
    } catch (error) {
      // Roll back the catalogue row when the runtime side fails: this
      // matches the "create → start" canonical flow and keeps the
      // launcher's list free of half-finished entries. Only a session this
      // call started is let go — a start that failed started nothing, and
      // whatever already runs from the file is not this call's to stop.
      if (catalogueId) {
        try {
          if (startedSessionId) await WebSocketManager.stopSession(startedSessionId);
          await WebSocketManager.deleteSession(catalogueId, { stopRunning: false });
        } catch (cleanupError) {
          console.warn('⚠️ Failed to roll back catalogue entry after start failure:', cleanupError.message || cleanupError);
        }
      }
      console.error('❌ Failed to add account:', error);
      throw error;
    }
  },

  /**
   * Translate launcher form data into a `web_create_session` payload.
   * The device descriptor lives in the mandatory `api_data` field —
   * the launcher passes a path string (JSON file) but inline objects
   * and pre-serialised strings are also accepted.
   */
  buildCatalogueRequest(data) {
    if (!data.api_data) {
      throw new Error('api_data is required (path to JSON, inline object, or JSON string)');
    }

    const payload = {
      name: (data.name && String(data.name).trim()) || data.phone || data.session_file,
      session_file: data.session_file,
      api_data: data.api_data,
    };

    // Cached display fields — overwritten by the backend's auto-refresh
    // on the first successful `web_start_session`.
    if (data.phone) payload.phone = data.phone;
    if (data.username) payload.username = String(data.username).replace(/^@/, '');
    if (data.first_name) payload.first_name = data.first_name;
    if (data.last_name) payload.last_name = data.last_name;
    if (data.user_id != null) payload.user_id = data.user_id;
    if (typeof data.is_premium === 'boolean') payload.is_premium = data.is_premium;
    if (data.avatar) payload.avatar = data.avatar;

    if (data.proxy_url) {
      payload.proxy_url = data.proxy_url;
    } else if (typeof data.proxy === 'string' && data.proxy.trim()) {
      payload.proxy_url = data.proxy.trim();
    }
    if (data.notes) payload.notes = data.notes;

    const metadata = (data.metadata && typeof data.metadata === 'object') ? { ...data.metadata } : {};
    // Object-form proxy descriptors don't fit `proxy_url`; stash them
    // in metadata so the launcher can rebuild the flattened form later.
    if (data.proxy && typeof data.proxy === 'object') metadata.proxy = data.proxy;
    if (Object.keys(metadata).length) payload.metadata = metadata;

    return payload;
  },

  /**
   * Delete a catalogue entry. By default the running MTProto session
   * bound to the same file is stopped in the same call.
   */
  async removeAccount(catalogueId, options = {}) {
    if (!catalogueId) {
      throw new Error('removeAccount requires a catalogue id');
    }

    console.log('🗑️ Deleting catalogue entry:', catalogueId);

    try {
      await WebSocketManager.deleteSession(catalogueId, {
        stopRunning: options.stopRunning !== false,
      });
      this.handleAccountRemoved({ id: catalogueId });
      return true;
    } catch (error) {
      console.error('❌ Failed to delete catalogue entry:', error);
      throw error;
    }
  },

  /**
   * Stop a running session without removing its catalogue entry. The
   * catalogue row remains so the user can restart it later from the
   * launcher.
   */
  async stopAccount(catalogueId) {
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account || !account.session_id) return false;

    try {
      // Its live updates go with it (a failure only means none were left).
      await WebSocketManager.unsubscribeUpdates(account.session_id).catch(() => null);
      await WebSocketManager.stopSession(account.session_id);
      account.session_id = null;
      account.connected = false;
      account.active = false;
      account.status = 'offline';
      this.renderAccounts();
      document.dispatchEvent(
        new CustomEvent('account-list-changed', {
          detail: { reason: 'stopped', id: catalogueId, account },
        })
      );
      return true;
    } catch (error) {
      console.error('❌ Failed to stop session:', error);
      throw error;
    }
  },

  /**
   * Take an account off the sidebar. Its session stops for this window
   * only — the server keeps it while another window uses it — and the
   * account stays in the launcher. It is remembered as hidden, so neither
   * the host's account list nor the last-session restore starts it again
   * until the user opens it (`activateAccount`).
   */
  async hideAccount(catalogueId) {
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account) return false;
    if (account.session_id) await this.stopAccount(catalogueId);
    this.setHidden(account, true);
    this.forgetLastSession(catalogueId);
    return true;
  },

  /**
   * Remove an account from the messenger: its catalogue entry is deleted
   * (the running session stopped with it) and its session file remembered
   * as hidden, so a host that lists the account does not bring it back by
   * itself. The `.session` file on disk is kept; adding it again restores
   * the account.
   */
  async deleteAccount(catalogueId) {
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account) return false;
    if (account.session_id) {
      await WebSocketManager.unsubscribeUpdates(account.session_id).catch(() => null);
    }
    await this.removeAccount(catalogueId);
    this.setHidden(account, true);
    this.forgetLastSession(catalogueId);
    return true;
  },

  /** The account last opened is not reopened at the next start. */
  forgetLastSession(catalogueId) {
    if (this.getRememberedCatalogueId() === catalogueId) this.persistLastSession(null);
  },

  /** Normalised session files of the hidden accounts. */
  hiddenFiles() {
    const saved = StateStore.get(CONSTANTS.STATE_KEYS.HIDDEN_ACCOUNTS, []);
    return new Set((Array.isArray(saved) ? saved : []).map((file) => this.normalizeFile(file)).filter(Boolean));
  },

  /** Whether the user took this account (any entry naming its session file) off the sidebar. */
  isHidden(entry) {
    const file = entry && this.normalizeFile(entry.session_file);
    return !!file && this.hiddenFiles().has(file);
  },

  setHidden(entry, hidden) {
    const file = entry && this.normalizeFile(entry.session_file);
    if (!file) return;
    const files = this.hiddenFiles();
    if (files.has(file) === !!hidden) return;
    if (hidden) files.add(file);
    else files.delete(file);
    StateStore.set(CONSTANTS.STATE_KEYS.HIDDEN_ACCOUNTS, Array.from(files));
  },

  /**
   * Apply a partial update for an account (status, unread, etc.).
   */
  updateAccountStatus(accountData) {
    if (!accountData) return;
    const id = accountData.id;
    const sessionId = accountData.session_id;
    const account =
      (id && this.accounts.find((acc) => acc.id === id)) ||
      (sessionId && this.accounts.find((acc) => acc.session_id === sessionId)) ||
      (accountData.phone && this.accounts.find((acc) => acc.phone === accountData.phone));

    if (account) {
      Object.assign(account, accountData);
      this.renderAccounts();
      console.log('🔄 Account status updated:', account.id || account.session_id, account.status);
    }
  },

  /**
   * Persist editable catalogue fields (`name`, `phone`, `proxy_url`,
   * `notes`, `metadata`) via `web_update_session`. Runtime-only fields
   * are not accepted here — they are derived from MTProto state.
   *
   * @returns {Promise<Object>} The updated account.
   */
  async updateAccountFields(catalogueId, patch) {
    if (!catalogueId || !patch || typeof patch !== 'object') {
      throw new Error('updateAccountFields requires id and patch');
    }
    const account = this.getAccountByCatalogueId(catalogueId);
    if (!account) {
      throw new Error('Catalogue entry not found: ' + catalogueId);
    }

    const fields = {};
    const allowed = [
      'name',
      'phone',
      'username',
      'first_name',
      'last_name',
      'user_id',
      'is_premium',
      'avatar',
      'api_data',
      'proxy_url',
      'notes',
      'metadata',
    ];
    allowed.forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        fields[key] = patch[key];
      }
    });

    // Normalise the leading `@` on usernames so the cached display
    // matches what the backend stores after `web_get_account_info`.
    if (Object.prototype.hasOwnProperty.call(fields, 'username') && typeof fields.username === 'string') {
      fields.username = fields.username.replace(/^@/, '');
    }

    // Object-form proxy descriptors don't fit `proxy_url`; route them
    // through `metadata.proxy` so the launcher can re-hydrate them.
    if (Object.prototype.hasOwnProperty.call(patch, 'proxy') && typeof patch.proxy === 'object') {
      const metadata = { ...(fields.metadata || account.metadata || {}) };
      if (patch.proxy === null) delete metadata.proxy;
      else metadata.proxy = patch.proxy;
      fields.metadata = metadata;
    }

    if (!Object.keys(fields).length) return account;

    const response = await WebSocketManager.updateSession(catalogueId, fields);
    const updated = (response && response.session) || response || {};
    Object.assign(account, {
      name: updated.name != null ? updated.name : account.name,
      phone: updated.phone != null ? updated.phone : account.phone,
      username: updated.username != null ? updated.username : account.username,
      first_name: updated.first_name != null ? updated.first_name : account.first_name,
      last_name: updated.last_name != null ? updated.last_name : account.last_name,
      avatar: updated.avatar != null ? updated.avatar : account.avatar,
      api_data: updated.api_data != null ? updated.api_data : account.api_data,
      api_data_kind: updated.api_data_kind != null ? updated.api_data_kind : account.api_data_kind,
      proxy_url: updated.proxy_url != null ? updated.proxy_url : account.proxy_url,
      notes: updated.notes != null ? updated.notes : account.notes,
      metadata: updated.metadata != null ? updated.metadata : account.metadata,
      updated_at: updated.updated_at || account.updated_at,
    });

    this.renderAccounts();
    document.dispatchEvent(
      new CustomEvent('account-list-changed', {
        detail: { reason: 'updated', id: catalogueId, account },
      })
    );
    return account;
  },

  getAccountByCatalogueId(id) {
    if (!id) return null;
    return this.accounts.find((acc) => acc.id === id) || null;
  },

  getAccountBySessionId(sessionId) {
    return this.accounts.find((acc) => acc.session_id === sessionId) || null;
  },

  getAccountByPhone(phone) {
    return this.accounts.find((acc) => acc.phone === phone) || null;
  },

  hasAccounts() {
    return this.accounts.length > 0;
  },

  getTotalUnreadCount() {
    return this.accounts.reduce((total, account) => total + (account.unread_count || 0), 0);
  },

  destroy() {
    this.accounts = [];
    this.currentAccountIndex = -1;

    if (this.elements.accountsList) {
      this.elements.accountsList.innerHTML = '';
    }

    console.log('👥 Accounts Component destroyed');
  },
};

document.addEventListener('DOMContentLoaded', function () {
  // Initialised by app.js.
});
