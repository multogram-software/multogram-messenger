/**
 * Profile / Privacy Modal Component
 *
 * Drives the `#profile-modal` popup that exposes two tabs against a
 * single running session:
 *   - Profile  → `web_get_account_info` (read) + `edit_profile` (write)
 *   - Privacy  → `get_privacy_settings` (read) + `change_privacy` (per-key write)
 *
 * Privacy rules are committed immediately when the user picks a new
 * value (one `change_privacy` request per row). Profile edits batch
 * into a single `edit_profile` call when the Save button is pressed
 * so the user can edit several fields without flooding the backend.
 *
 * The component is opened from the account context menu
 * (`AccountsComponent` row → right-click → Edit Profile) and reuses
 * the standard modal lifecycle exposed by `ModalsComponent`.
 */
const ProfileModal = (function () {
  // The privacy vocabulary (keys, audiences, reading of the answer) is
  // shared with the account summary — see PrivacyRules.
  const PRIVACY_KEYS = PrivacyRules.KEYS;
  const PRIVACY_OPTIONS = PrivacyRules.OPTIONS;
  const PRIVACY_CUSTOM_VALUE = PrivacyRules.CUSTOM_VALUE;

  function tr(key, params) {
    if (typeof I18n !== 'undefined' && I18n && typeof I18n.t === 'function') {
      return I18n.t(key, params);
    }
    return key;
  }

  const ABOUT_LIMIT = 70;

  // Username availability: the live check runs after the user has
  // paused typing for this long. Long enough to skip intermediate
  // keystrokes during normal typing, short enough to feel responsive
  // when the user pauses to read the input back.
  const USERNAME_DEBOUNCE_MS = 700;
  const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{3,30}[A-Za-z0-9]$/;

  const state = {
    account: null,
    sessionId: null,
    profile: null,

    // Canonical server-side privacy values keyed by UI key.
    // `pendingPrivacy` mirrors the dropdown selections that diverge
    // from the canonical state; the Save action flushes that buffer
    // through `change_privacy` (one request per row).
    privacy: {},
    pendingPrivacy: {},

    photoChange: null,    // { mode: 'set'|'clear', path?: string }
    saving: false,

    // Username availability tracking. `token` invalidates stale
    // responses when the user keeps typing; `status` drives the
    // visual hint and gates the Save button.
    username: {
      token: 0,
      timer: null,
      status: 'idle', // idle | invalid | unchanged | checking | available | taken | error
      message: '',
      lastChecked: null,
    },
  };

  let initialized = false;
  let elements = {};

  function $id(id) {
    return document.getElementById(id);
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

  function init() {
    if (initialized) return;
    initialized = true;

    elements = {
      modal: $id('profile-modal'),
      closeBtn: $id('profile-close'),
      cancelBtn: $id('profile-cancel'),
      saveBtn: $id('profile-save'),
      tabs: document.querySelectorAll('#profile-modal .modal-tab'),
      panelProfile: $id('profile-tab-profile'),
      panelPrivacy: $id('profile-tab-privacy'),
      avatar: $id('profile-avatar'),
      identityName: $id('profile-identity-name'),
      identityHandle: $id('profile-identity-handle'),
      firstName: $id('profile-first-name'),
      lastName: $id('profile-last-name'),
      username: $id('profile-username'),
      usernameGroup: $id('profile-username-group'),
      usernameHint: $id('profile-username-hint'),
      usernameStatus: $id('profile-username-status'),
      about: $id('profile-about'),
      aboutCounter: $id('profile-about-counter'),
      photoPick: $id('profile-photo-pick'),
      photoClear: $id('profile-photo-clear'),
      privacyList: $id('privacy-list'),
      profileError: $id('profile-error'),
      privacyError: $id('privacy-error'),
      status: $id('profile-status'),
      backdrop: document.querySelector('#profile-modal .modal-backdrop'),
    };

    if (!elements.modal) {
      console.warn('ProfileModal: #profile-modal element is missing');
      return;
    }

    bindEvents();
    buildPrivacyList();
    console.log('👤 ProfileModal initialized');
  }

  function bindEvents() {
    if (elements.closeBtn) {
      elements.closeBtn.addEventListener('click', close);
    }
    if (elements.cancelBtn) {
      elements.cancelBtn.addEventListener('click', close);
    }
    if (elements.backdrop) {
      elements.backdrop.addEventListener('click', (e) => {
        if (e.target === elements.backdrop) close();
      });
    }
    elements.modal.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') close();
    });

    elements.tabs.forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });

    if (elements.about) {
      elements.about.addEventListener('input', updateAboutCounter);
    }

    if (elements.username) {
      elements.username.addEventListener('input', () => {
        // Normalise leading `@` so the canonical value never includes it.
        const raw = elements.username.value;
        if (raw.startsWith('@')) elements.username.value = raw.replace(/^@+/, '');
        scheduleUsernameCheck();
      });
      elements.username.addEventListener('blur', () => {
        // On blur, flush any pending debounce immediately — feels more
        // responsive when the user tabs to the next field.
        if (state.username.timer) {
          clearTimeout(state.username.timer);
          state.username.timer = null;
          runUsernameCheck();
        }
      });
    }

    if (elements.saveBtn) {
      elements.saveBtn.addEventListener('click', handleSaveProfile);
    }
    if (elements.photoPick) {
      elements.photoPick.addEventListener('click', handlePickPhoto);
    }
    if (elements.photoClear) {
      elements.photoClear.addEventListener('click', handleClearPhoto);
    }
  }

  function buildPrivacyList() {
    if (!elements.privacyList) return;
    elements.privacyList.innerHTML = '';

    PRIVACY_KEYS.forEach((entry) => {
      const row = document.createElement('div');
      row.className = 'privacy-row';
      row.dataset.key = entry.key;

      const labelText = tr(entry.labelKey);
      const hintText = tr(entry.hintKey);

      const text = document.createElement('div');
      text.className = 'privacy-row-text';
      text.innerHTML = `
        <span class="privacy-row-label" data-i18n="${entry.labelKey}">${escapeHtml(labelText)}</span>
        <span class="privacy-row-hint" data-i18n="${entry.hintKey}">${escapeHtml(hintText)}</span>
      `;

      const control = document.createElement('div');
      control.className = 'privacy-row-control';

      const select = document.createElement('select');
      select.dataset.privacyKey = entry.key;
      select.setAttribute('aria-label', labelText);
      select.setAttribute('data-i18n-aria-label', entry.labelKey);
      PRIVACY_OPTIONS.forEach((option) => {
        const opt = document.createElement('option');
        opt.value = option.value;
        opt.textContent = tr(option.labelKey);
        opt.setAttribute('data-i18n', option.labelKey);
        select.appendChild(opt);
      });
      select.addEventListener('change', () => handlePrivacyChange(entry.key, select.value));

      control.appendChild(select);

      row.appendChild(text);
      row.appendChild(control);
      elements.privacyList.appendChild(row);
    });

    if (typeof I18n !== 'undefined' && I18n && typeof I18n.translateTree === 'function') {
      I18n.translateTree(elements.privacyList);
    }
  }

  function updateAboutCounter() {
    if (!elements.about || !elements.aboutCounter) return;
    const length = (elements.about.value || '').length;
    elements.aboutCounter.textContent = String(length);
    elements.aboutCounter.classList.toggle('exceeded', length > ABOUT_LIMIT);
  }

  function switchTab(tab) {
    elements.tabs.forEach((el) => {
      const active = el.dataset.tab === tab;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (elements.panelProfile) {
      const isProfile = tab === 'profile';
      elements.panelProfile.classList.toggle('active', isProfile);
      elements.panelProfile.hidden = !isProfile;
    }
    if (elements.panelPrivacy) {
      const isPrivacy = tab === 'privacy';
      elements.panelPrivacy.classList.toggle('active', isPrivacy);
      elements.panelPrivacy.hidden = !isPrivacy;
    }
    updateSaveButtonHint();
  }

  /**
   * Refresh the save-button label and footer status to reflect any
   * outstanding work — profile diff, pending privacy edits, or
   * nothing at all. Run on every state mutation that could touch
   * either side.
   */
  function updateSaveButtonHint() {
    if (!elements.saveBtn) return;
    const labelEl = elements.saveBtn.querySelector('span');
    const pendingPrivacyCount = Object.keys(state.pendingPrivacy).length;
    if (pendingPrivacyCount > 0) {
      if (labelEl) {
        labelEl.textContent = pendingPrivacyCount === 1
          ? tr('profile.save_changes_with_one_privacy')
          : tr('profile.save_changes_with_privacy', { count: pendingPrivacyCount });
      }
      elements.saveBtn.classList.add('has-pending');
    } else {
      if (labelEl) labelEl.textContent = tr('profile.save');
      elements.saveBtn.classList.remove('has-pending');
    }
  }

  /**
   * Public entry point: open the modal for a given UI account model
   * (catalogue id + runtime session id).
   *
   * @param {object} account
   * @param {{ tab?: 'profile'|'privacy' }} [options] - the tab to start on.
   */
  async function open(account, options = {}) {
    if (!account || !account.session_id) {
      Toast.error({ messageKey: 'profile.account_not_running' });
      return;
    }
    init();
    if (!elements.modal) return;

    state.account = account;
    state.sessionId = account.session_id;
    state.profile = null;
    state.privacy = {};
    state.pendingPrivacy = {};
    state.photoChange = null;
    state.saving = false;

    clearError(elements.profileError);
    clearError(elements.privacyError);
    setStatus(tr('profile.loading'));
    renderHeader(account);
    fillForm({
      first_name: account.first_name || '',
      last_name: account.last_name || '',
      username: account.username || '',
      about: '',
      phone: account.phone || '',
    });
    setPrivacyDefaults();
    switchTab(options.tab === 'privacy' ? 'privacy' : 'profile');

    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.showModal) {
      ModalsComponent.showModal('profile-modal');
    } else {
      elements.modal.classList.remove('hidden');
      elements.modal.classList.add('modal-show');
    }

    if (typeof FormControls !== 'undefined' && FormControls.enhance) {
      FormControls.enhance(elements.modal);
    }

    await loadContent();
  }

  /**
   * Fetch the profile and privacy halves together. Split out of `open`
   * so the failure banner can re-run exactly this step instead of
   * reopening the modal and losing the user's unsaved edits.
   */
  async function loadContent() {
    setStatus(tr('profile.loading'));
    clearError(elements.profileError);

    try {
      await Promise.all([loadProfile(), loadPrivacy()]);
      setStatus('');
    } catch (error) {
      console.error('ProfileModal load failed:', error);
      setStatus('');
      showError(elements.profileError, {
        error,
        titleKey: 'profile.load_failed',
        onRetry: () => loadContent(),
      });
    }
  }

  function close() {
    // Drop any in-flight username probe so it cannot race with the
    // next modal open (token still invalidates stale responses, but
    // cancelling the timer here avoids a tail request after close).
    if (state.username.timer) {
      clearTimeout(state.username.timer);
      state.username.timer = null;
    }
    state.username.token += 1;

    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.hideModal) {
      ModalsComponent.hideModal('profile-modal');
    } else if (elements.modal) {
      elements.modal.classList.add('hidden');
      elements.modal.classList.remove('modal-show');
    }
  }

  function renderHeader(account) {
    if (!elements.avatar) return;
    const identity = account.first_name || account.username || account.name || account.phone || '?';
    const colorSeed = account.tg_id || account.id || identity;
    const entity = { ...account, name: identity, id: colorSeed, avatar: account.profile_photo ? { ...account.profile_photo, session_id: account.session_id || null } : null };

    let html = '';
    if (account.photo) {
      html = `<img src="${escapeHtml(account.photo)}" alt="${escapeHtml(identity)}" class="profile-avatar-img">`;
    } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      html = AvatarGenerator.generateHTML(entity, 'profile-avatar-img', String(colorSeed));
    } else {
      html = `<div class="avatar-initial profile-avatar-img"><span>${escapeHtml(identity.charAt(0).toUpperCase())}</span></div>`;
    }
    elements.avatar.innerHTML = html;

    if (elements.identityName) {
      const display = [account.first_name, account.last_name].filter(Boolean).join(' ') || account.name || identity;
      elements.identityName.textContent = display;
    }
    if (elements.identityHandle) {
      elements.identityHandle.textContent = account.username
        ? `@${account.username}`
        : (account.phone || '');
    }
  }

  function fillForm(profile) {
    if (!profile) return;
    if (elements.firstName) elements.firstName.value = profile.first_name || '';
    if (elements.lastName) elements.lastName.value = profile.last_name || '';
    if (elements.username) elements.username.value = (profile.username || '').replace(/^@/, '');
    if (elements.about) elements.about.value = profile.about || '';
    updateAboutCounter();
    resetUsernameState();
  }

  async function loadProfile() {
    const response = await WebSocketManager.getAccountInfo({
      id: state.account.id,
      session_id: state.sessionId,
    });
    const profile = extractProfile(response);
    state.profile = profile;
    fillForm(profile);
    if (state.account) {
      // Keep the catalogue snapshot fresh so the left panel and the
      // privacy header reflect the new identity without an extra round-trip.
      if (typeof AccountsComponent !== 'undefined' && AccountsComponent.profileFields) {
        Object.assign(state.account, AccountsComponent.profileFields(profile, state.account));
      }
      renderHeader(state.account);
    }
  }

  function extractProfile(response) {
    if (!response || typeof response !== 'object') return {};
    if (response.profile && typeof response.profile === 'object') return response.profile;
    if (response.result && response.result.user) return response.result.user;
    if (response.user) return response.user;
    if (response.result && typeof response.result === 'object') return response.result;
    return response;
  }

  function setPrivacyDefaults() {
    if (!elements.privacyList) return;
    elements.privacyList.querySelectorAll('select[data-privacy-key]').forEach((select) => {
      // Strip any stale synthetic option carried over from the
      // previous account so the dropdown rebuilds with a clean set.
      const stale = select.querySelector('option[data-synthetic="true"]');
      if (stale) stale.remove();
      select.value = 'everybody';
      select.disabled = true;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Seed the change-handler baseline so the synthetic events above
    // do not trigger spurious `change_privacy` requests.
    const baseline = {};
    PRIVACY_KEYS.forEach((entry) => { baseline[entry.key] = 'everybody'; });
    state.privacy = baseline;
    state.pendingPrivacy = {};
    elements.privacyList.querySelectorAll('.privacy-row.pending').forEach((row) => row.classList.remove('pending'));
  }

  async function loadPrivacy() {
    const response = await WebSocketManager.getPrivacySettings(state.sessionId, 'all');
    const settings = PrivacyRules.extractMap(response);
    // Seed an `everybody` baseline for every key not returned by the
    // server: the `<select>` defaults to that value, and recording
    // it here lets the `change` handler we attach skip the redundant
    // POST when we synthetically dispatch a change to rebuild the
    // dropdown popup.
    const baseline = {};
    PRIVACY_KEYS.forEach((entry) => {
      baseline[entry.key] = settings[entry.key] || 'everybody';
    });
    state.privacy = baseline;
    state.pendingPrivacy = {};
    applyPrivacyToUi(baseline);
    updateSaveButtonHint();
  }

  function applyPrivacyToUi(map) {
    if (!elements.privacyList) return;
    elements.privacyList.querySelectorAll('select[data-privacy-key]').forEach((select) => {
      const key = select.dataset.privacyKey;
      const value = map[key] || 'everybody';
      const isCustom = value === PRIVACY_CUSTOM_VALUE;
      const existingCustom = select.querySelector('option[data-synthetic="true"]');

      if (isCustom && !existingCustom) {
        // Append the synthetic "Custom rule" option so the dropdown
        // popup can display the server-side allow/disallow list state.
        const opt = document.createElement('option');
        opt.value = PRIVACY_CUSTOM_VALUE;
        opt.textContent = tr('privacy.rule_custom');
        opt.setAttribute('data-i18n', 'privacy.rule_custom');
        opt.dataset.synthetic = 'true';
        opt.disabled = true;
        select.appendChild(opt);
      } else if (!isCustom && existingCustom) {
        existingCustom.remove();
      }

      select.value = value;
      select.disabled = false;
      // The dropdown menu caches its item list and rebuilds it inside
      // the native `change` handler. Dispatch a synthetic change so
      // the new option set is reflected in the popup.
      // `handlePrivacyChange` short-circuits when
      // `state.privacy[key] === value`, so this does not refire the
      // network request.
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    if (typeof FormControls !== 'undefined' && FormControls.sync) {
      FormControls.sync(elements.privacyList);
    }
  }

  /**
   * Buffer a privacy edit locally. The actual `change_privacy` round
   * trip is deferred until the Save button is pressed (see
   * `flushPendingPrivacy`) so the user can revise their selections
   * without flooding the backend with intermediate states.
   */
  function handlePrivacyChange(key, value) {
    if (!state.sessionId) return;
    // `custom` is a synthetic UI marker for server-side allow / disallow
    // lists. The backend has no equivalent in `change_privacy` (only
    // `everybody | contacts | nobody`), so we cannot persist it.
    if (value === PRIVACY_CUSTOM_VALUE) return;

    const canonical = state.privacy[key];
    if (canonical === value) {
      // Selection matches the server-side baseline — drop the pending
      // diff if there was one (e.g. the user toggled and reverted).
      if (state.pendingPrivacy[key] !== undefined) {
        delete state.pendingPrivacy[key];
      }
    } else {
      state.pendingPrivacy[key] = value;
    }
    markPendingRow(key);
    updateSaveButtonHint();
  }

  /** Visual tick for pending rows so the user can see what changed. */
  function markPendingRow(key) {
    const row = elements.privacyList && elements.privacyList.querySelector(`.privacy-row[data-key="${key}"]`);
    if (!row) return;
    row.classList.toggle('pending', state.pendingPrivacy[key] !== undefined);
  }

  /**
   * Flush every buffered privacy change. Runs one `change_privacy`
   * request per key (the backend has no batch endpoint). Failures
   * stop the loop and surface a single error banner — the canonical
   * `state.privacy` is updated incrementally so a partial success
   * still narrows the next save to the keys that did not land.
   */
  async function flushPendingPrivacy() {
    const entries = Object.entries(state.pendingPrivacy);
    if (!entries.length) return { applied: 0, total: 0 };

    let applied = 0;
    for (const [key, value] of entries) {
      try {
        await WebSocketManager.changePrivacy(state.sessionId, key, value);
        state.privacy[key] = value;
        delete state.pendingPrivacy[key];
        markPendingRow(key);
        // Drop the synthetic "Custom rule" entry now that the user has
        // overridden it with one of the standard values.
        const select = elements.privacyList.querySelector(`select[data-privacy-key="${key}"]`);
        const custom = select && select.querySelector('option[data-synthetic="true"]');
        if (custom) {
          custom.remove();
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        applied += 1;
      } catch (error) {
        console.error('changePrivacy failed:', error);
        throw new Error(
          error && error.message
            ? tr('profile.privacy_update_failed', { name: labelForKey(key), error: error.message })
            : tr('profile.privacy_update_failed_short', { name: labelForKey(key) })
        );
      }
    }
    return { applied, total: entries.length };
  }

  function labelForKey(key) {
    const entry = PRIVACY_KEYS.find((e) => e.key === key);
    return entry ? tr(entry.labelKey) : key;
  }

  async function handlePickPhoto() {
    if (typeof window === 'undefined' || !window.dialogAPI || typeof window.dialogAPI.openFile !== 'function') {
      Toast.warning({ messageKey: 'profile.photo_picker_desktop_only' });
      return;
    }
    try {
      const result = await window.dialogAPI.openFile({
        properties: ['openFile'],
        filters: [
          { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] },
        ],
      });
      if (!result || !result.success) {
        throw new Error((result && result.error) || 'The file dialog did not open');
      }
      const { canceled, filePaths } = result.data || {};
      if (canceled || !filePaths || !filePaths.length) return;
      const path = filePaths[0];
      state.photoChange = { mode: 'set', path };
      setStatus(tr('profile.photo_new', { name: basename(path) }));
    } catch (error) {
      console.error('Photo pick failed:', error);
      Toast.error({ messageKey: 'profile.photo_pick_failed' });
    }
  }

  function handleClearPhoto() {
    state.photoChange = { mode: 'clear' };
    setStatus(tr('profile.photo_will_remove'));
  }

  function basename(path) {
    if (!path) return '';
    return String(path).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  }

  // ---------------------------------------------------------------------
  // Username availability check
  // ---------------------------------------------------------------------

  /**
   * Reset the username probe to the inert "idle" state. Called on
   * every fresh modal open and after the user types the current
   * value back in (nothing to verify).
   */
  function resetUsernameState() {
    if (state.username.timer) {
      clearTimeout(state.username.timer);
      state.username.timer = null;
    }
    state.username.token += 1;
    state.username.status = 'idle';
    state.username.message = '';
    state.username.lastChecked = null;
    renderUsernameStatus();
  }

  /**
   * Strip a leading `@` and lowercase comparison is *not* applied —
   * Telegram usernames are case-insensitive on the wire, but we keep
   * the user's casing for display.
   */
  function readUsernameInput() {
    if (!elements.username) return '';
    return (elements.username.value || '').trim().replace(/^@+/, '');
  }

  /** Stable lower-case form used for equality checks against state. */
  function canonicalUsername(value) {
    return (value || '').toLowerCase();
  }

  function scheduleUsernameCheck() {
    if (state.username.timer) {
      clearTimeout(state.username.timer);
      state.username.timer = null;
    }
    // Synchronously compute the cheap states first so the UI never
    // shows stale "available" feedback for an obviously invalid handle.
    const candidate = readUsernameInput();
    const current = canonicalUsername(state.profile && state.profile.username);

    if (candidate === '') {
      setUsernameStatus('idle', { key: 'profile.username_can_be_empty' });
      return;
    }
    if (canonicalUsername(candidate) === current) {
      setUsernameStatus('unchanged', { key: 'profile.username_unchanged' });
      return;
    }
    if (!USERNAME_PATTERN.test(candidate)) {
      setUsernameStatus('invalid', { key: 'profile.username_pattern_hint' });
      return;
    }

    setUsernameStatus('checking', { key: 'profile.username_checking_availability' });
    state.username.timer = setTimeout(() => {
      state.username.timer = null;
      runUsernameCheck();
    }, USERNAME_DEBOUNCE_MS);
  }

  /**
   * Fire the actual `check_user_username` request. Uses a monotonic
   * token to drop responses from stale debounce cycles so the user
   * never sees flicker between successive checks.
   */
  async function runUsernameCheck() {
    const candidate = readUsernameInput();
    if (!candidate || !state.sessionId) return;

    state.username.token += 1;
    const token = state.username.token;
    setUsernameStatus('checking', { key: 'profile.username_checking_availability' });

    try {
      const response = await WebSocketManager.checkUserUsername(state.sessionId, candidate);
      if (token !== state.username.token) return; // user moved on
      const result = unwrapUsernameResult(response);
      state.username.lastChecked = candidate;
      if (result && result.available === true) {
        setUsernameStatus('available', {
          key: 'profile.username_available_at',
          params: { username: candidate },
        });
      } else if (result && result.available === false) {
        setUsernameStatus('taken', {
          key: 'profile.username_taken_at',
          params: { username: candidate },
        });
      } else {
        setUsernameStatus('error', { key: 'profile.username_verify_failed' });
      }
    } catch (error) {
      if (token !== state.username.token) return;
      const messageSpec = decodeUsernameErrorKey(error);
      const status = (error && (error.code === 'USERNAME_NOT_MODIFIED'))
        ? 'unchanged'
        : 'error';
      setUsernameStatus(status, messageSpec);
      console.warn('check_user_username failed:', error);
    }
  }

  function unwrapUsernameResult(response) {
    if (!response || typeof response !== 'object') return null;
    if (response.available != null) return response;
    if (response.result && typeof response.result === 'object') return response.result;
    if (response.data && response.data.result) return response.data.result;
    return response;
  }

  function decodeUsernameErrorKey(error) {
    if (!error) return { key: 'profile.username_verify_failed' };
    switch (error.code) {
      case 'USERNAME_INVALID':
        return { key: 'profile.username_error_invalid' };
      case 'USERNAME_OCCUPIED':
        return { key: 'profile.username_error_occupied' };
      case 'USERNAME_NOT_MODIFIED':
        return { key: 'profile.username_unchanged' };
      case 'USERNAME_PURCHASE_AVAILABLE':
        return { key: 'profile.username_error_purchase' };
      default:
        return error.message
          ? { text: error.message }
          : { key: 'profile.username_verify_failed' };
    }
  }

  /**
   * Update the status badge + hint line. `messageSpec` is either a
   * `{key, params}` object — preferred, lets the hint re-translate on
   * language switch — or `{text: '…'}` for a literal API error string.
   */
  function setUsernameStatus(status, messageSpec) {
    state.username.status = status;
    if (messageSpec && typeof messageSpec === 'object' && (messageSpec.key || messageSpec.text)) {
      state.username.messageKey = messageSpec.key || null;
      state.username.messageParams = messageSpec.params || null;
      state.username.messageText = messageSpec.text || null;
    } else if (typeof messageSpec === 'string') {
      // Backward-compat for any legacy callsite still passing a string.
      state.username.messageKey = null;
      state.username.messageParams = null;
      state.username.messageText = messageSpec;
    } else {
      state.username.messageKey = null;
      state.username.messageParams = null;
      state.username.messageText = '';
    }
    state.username.message = state.username.messageText || (
      state.username.messageKey
        ? tr(state.username.messageKey, state.username.messageParams)
        : ''
    );
    renderUsernameStatus();
  }

  function renderUsernameStatus() {
    const group = elements.usernameGroup;
    const hint = elements.usernameHint;
    const status = elements.usernameStatus;
    if (group) group.dataset.state = state.username.status;
    if (hint) {
      if (state.username.messageKey) {
        // Tag the hint with the active key so a language switch
        // re-translates the validation message in place.
        if (typeof I18n !== 'undefined' && I18n.setText) {
          I18n.setText(hint, state.username.messageKey, state.username.messageParams || {});
        } else {
          hint.textContent = state.username.message;
        }
      } else if (state.username.messageText) {
        // Literal API error or backward-compat string — drop any prior
        // key marker so language switches don't clobber it.
        if (hint.hasAttribute('data-i18n')) {
          hint.removeAttribute('data-i18n');
          hint.removeAttribute('data-i18n-params');
        }
        hint.textContent = state.username.messageText;
      } else {
        // Idle state — fall back to the static guidance line.
        if (typeof I18n !== 'undefined' && I18n.setText) {
          I18n.setText(hint, 'profile.username_hint');
        } else {
          hint.textContent = tr('profile.username_hint');
        }
      }
    }
    if (status) {
      status.innerHTML = renderUsernameStatusIcon(state.username.status);
    }
  }

  function renderUsernameStatusIcon(status) {
    switch (status) {
      case 'checking':
        return `<span class="input-status-spinner" aria-label="${escapeHtml(tr('profile.checking_aria'))}" data-i18n-aria-label="profile.checking_aria"></span>`;
      case 'available':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 12 10 17 19 7"/></svg>';
      case 'unchanged':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l3 2"/></svg>';
      case 'taken':
      case 'invalid':
      case 'error':
        return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
      default:
        return '';
    }
  }

  /**
   * Resolve once the live availability probe is in a terminal state.
   * Used by Save so the user is never allowed to ship a half-checked
   * username (e.g. presses Save before the debounce timer fires).
   */
  async function awaitUsernameCheck() {
    if (state.username.timer) {
      clearTimeout(state.username.timer);
      state.username.timer = null;
      await runUsernameCheck();
      return;
    }
    if (state.username.status === 'checking') {
      // Already in flight — poll briefly until the in-flight request
      // settles. Polling beats hooking into the request promise because
      // a new debounce cycle could replace it at any moment.
      await new Promise((resolve) => {
        const start = Date.now();
        const tick = () => {
          if (state.username.status !== 'checking' || Date.now() - start > 6000) {
            resolve();
          } else {
            setTimeout(tick, 80);
          }
        };
        tick();
      });
    }
  }

  function buildProfilePatch() {
    const patch = {};
    const profile = state.profile || {};

    const firstRaw = elements.firstName ? elements.firstName.value.trim() : '';
    if (!firstRaw) {
      throw new Error(tr('profile.first_name_required'));
    }
    if (firstRaw !== (profile.first_name || '')) patch.first_name = firstRaw;

    const lastRaw = elements.lastName ? elements.lastName.value.trim() : '';
    if (lastRaw !== (profile.last_name || '')) patch.last_name = lastRaw;

    const aboutRaw = elements.about ? elements.about.value : '';
    if (aboutRaw.length > ABOUT_LIMIT) {
      throw new Error(tr('profile.bio_too_long', { max: ABOUT_LIMIT }));
    }
    if (aboutRaw !== (profile.about || '')) patch.about = aboutRaw;

    const usernameRaw = readUsernameInput();
    const currentUsername = (profile.username || '').replace(/^@+/, '');
    if (canonicalUsername(usernameRaw) !== canonicalUsername(currentUsername)) {
      if (usernameRaw === '') {
        // Clear-username intent. `cleanPayload` drops nulls so we pass
        // an empty string instead — the backend treats both the same.
        patch.username = '';
      } else {
        if (state.username.status === 'invalid' || !USERNAME_PATTERN.test(usernameRaw)) {
          throw new Error(tr('profile.username_invalid_rules'));
        }
        if (state.username.status === 'taken') {
          throw new Error(tr('profile.username_taken_error'));
        }
        if (state.username.status === 'error') {
          throw new Error(tr('profile.username_verify_error'));
        }
        if (state.username.status === 'checking') {
          throw new Error(tr('profile.username_still_checking'));
        }
        patch.username = usernameRaw;
      }
    }

    if (state.photoChange) {
      if (state.photoChange.mode === 'clear') patch.photo = null;
      else if (state.photoChange.mode === 'set' && state.photoChange.path) patch.photo = state.photoChange.path;
    }

    return patch;
  }

  async function handleSaveProfile() {
    if (state.saving) return;
    clearError(elements.profileError);
    clearError(elements.privacyError);

    // Settle the username probe before validating the patch so the
    // user is never blocked by a stale debounce window.
    await awaitUsernameCheck();

    let patch;
    try {
      patch = buildProfilePatch();
    } catch (error) {
      showError(elements.profileError, error.message);
      return;
    }

    const hasProfile = Object.keys(patch).length > 0;
    const hasPrivacy = Object.keys(state.pendingPrivacy).length > 0;

    if (!hasProfile && !hasPrivacy) {
      setStatus(tr('profile.no_changes'));
      return;
    }

    state.saving = true;
    setBusy(true);
    setStatus(tr('profile.saving'));

    let profileFailed = false;
    let privacyFailed = false;

    try {
      if (hasProfile) {
        try {
          await WebSocketManager.editProfile(state.sessionId, patch);
          state.photoChange = null;
        } catch (error) {
          console.error('editProfile failed:', error);
          showError(elements.profileError, {
            error,
            action: CONSTANTS.API_METHODS.EDIT_PROFILE,
            titleKey: 'profile.save_failed',
          });
          profileFailed = true;
        }
      }

      if (hasPrivacy) {
        try {
          await flushPendingPrivacy();
        } catch (error) {
          showError(elements.privacyError, {
            error,
            action: CONSTANTS.API_METHODS.CHANGE_PRIVACY,
            titleKey: 'profile.privacy_save_failed',
          });
          privacyFailed = true;
        }
      }

      if (!profileFailed && !privacyFailed) {
        Toast.success({ messageKey: 'profile.saved_short' });
        setStatus(tr('profile.saved_short'));
        setTimeout(() => setStatus(''), 2400);
      } else if (!profileFailed && privacyFailed) {
        Toast.warning({ messageKey: 'profile.saved_with_privacy_failed' });
        setStatus('');
      } else if (profileFailed && !privacyFailed) {
        Toast.warning({ messageKey: 'profile.saved_privacy_only' });
        setStatus('');
      } else {
        setStatus('');
      }

      // Pull fresh server state so the form, header and catalogue
      // stay consistent (premium username collisions etc. may rewrite
      // what we sent).
      if (hasProfile && !profileFailed) {
        try {
          await loadProfile();
        } catch (refreshError) {
          console.warn('Profile refresh after save failed:', refreshError);
        }
        if (typeof AccountsComponent !== 'undefined' && AccountsComponent.refreshProfile) {
          AccountsComponent.refreshProfile(state.account.id).catch(() => {});
        }
      }
      updateSaveButtonHint();
    } finally {
      state.saving = false;
      setBusy(false);
    }
  }

  function setBusy(busy) {
    if (elements.saveBtn) elements.saveBtn.disabled = busy;
    if (elements.firstName) elements.firstName.disabled = busy;
    if (elements.lastName) elements.lastName.disabled = busy;
    if (elements.username) elements.username.disabled = busy;
    if (elements.about) elements.about.disabled = busy;
    if (elements.photoPick) elements.photoPick.disabled = busy;
    if (elements.photoClear) elements.photoClear.disabled = busy;
    if (elements.privacyList) {
      elements.privacyList.querySelectorAll('select[data-privacy-key]').forEach((select) => {
        select.disabled = busy;
        if (typeof DropdownControl !== 'undefined' && DropdownControl.syncAll) {
          DropdownControl.syncAll(select.parentNode);
        }
      });
    }
  }

  function setStatus(text) {
    if (elements.status) elements.status.textContent = text || '';
  }

  function clearError(target) {
    if (!target || typeof Banner === 'undefined') return;
    Banner.clear(target);
  }

  /**
   * Render a failure into one of the modal's two slots.
   *
   * Takes whatever the caller holds — a validation sentence it composed
   * itself, or the value a request threw — and leaves the wording to
   * `Banner`, so a rejected field and a dropped connection do not end up
   * looking like the same problem.
   *
   * @param {HTMLElement} target - `profileError` or `privacyError`.
   * @param {null|string|Error|object} state
   */
  function showError(target, state) {
    if (!target || typeof Banner === 'undefined') return;
    Banner.set(target, state, { size: 'compact' });
  }

  return {
    init,
    open,
    close,
  };
})();

if (typeof window !== 'undefined') {
  window.ProfileModal = ProfileModal;
}
