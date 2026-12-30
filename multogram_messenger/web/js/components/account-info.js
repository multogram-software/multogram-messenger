/**
 * Account Info Modal
 *
 * Drives the `#account-info-modal` popup: a read-only summary of one
 * account, opened from the account context menu (`account-item` →
 * right-click → Account info).
 *
 *   - Hero     — photo, name, Premium / verified marks, connection state;
 *   - Profile  — phone, username, bio, birthday, personal channel, user id;
 *   - Privacy  — who sees and reaches the account, per privacy key;
 *   - Session  — device and app the session presents, data center, proxy,
 *                session file, when the account was added and last used.
 *
 * What the catalogue already knows renders at once; the live details come
 * from two requests made in parallel — `web_get_account_info` (one
 * `users.getFullUser` of the account itself) and `get_privacy_settings` —
 * each filling its own part, so a slow or failed one never holds the other
 * back. Nothing is written: changes go through `ProfileModal`.
 */
const AccountInfoModal = (function () {
  const MODAL_ID = 'account-info-modal';

  // Where each Telegram data center stands, for the Session card.
  const DC_CITY_KEYS = {
    1: 'account_info.dc_city_miami',
    2: 'account_info.dc_city_amsterdam',
    3: 'account_info.dc_city_miami',
    4: 'account_info.dc_city_amsterdam',
    5: 'account_info.dc_city_singapore',
  };

  const svg = (body, extra = '') =>
    `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${body}</svg>`;

  const PHONE_PATH = '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>';

  const ICONS = {
    phone: svg(PHONE_PATH),
    call: svg(PHONE_PATH + '<path d="M15.05 5A5 5 0 0 1 19 8.95"/><path d="M15.05 1A9 9 0 0 1 23 8.94"/>'),
    at: svg('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"/>'),
    info: svg('<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'),
    gift: svg('<polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/>'),
    hash: svg('<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>'),
    device: svg('<rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/>'),
    layers: svg('<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>'),
    server: svg('<rect x="2" y="2" width="20" height="8" rx="2" ry="2"/><rect x="2" y="14" width="20" height="8" rx="2" ry="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/>'),
    shield: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
    file: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
    calendar: svg('<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>'),
    clock: svg('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>'),
    eye: svg('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
    image: svg('<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>'),
    forward: svg('<polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/>'),
    users: svg('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
    mic: svg('<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>'),
    copy: svg('<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    chevron: svg('<path d="M9 6l6 6-6 6"/>'),
    star: svg('<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>', ' class="account-info-mark-icon"'),
    // The seal is filled and the tick drawn over it (see account-info.css).
    verified: svg('<path d="M12 2l2.4 1.8 3-.2.9 2.9 2.5 1.7-1 2.8 1 2.8-2.5 1.7-.9 2.9-3-.2L12 22l-2.4-1.8-3 .2-.9-2.9-2.5-1.7 1-2.8-1-2.8 2.5-1.7.9-2.9 3 .2z"/><path d="M8.5 12.2l2.4 2.4 4.6-4.8"/>', ' class="account-info-mark-icon"'),
  };

  // The icon each privacy key wears in the Privacy grid.
  const PRIVACY_ICONS = {
    phone_number: ICONS.phone,
    last_seen: ICONS.eye,
    profile_photo: ICONS.image,
    bio: ICONS.info,
    birthday: ICONS.gift,
    forwards: ICONS.forward,
    chat_invite: ICONS.users,
    phone_call: ICONS.call,
    voice_messages: ICONS.mic,
  };

  const state = {
    account: null,
    // The live profile once `web_get_account_info` answered.
    profile: null,
    profileError: null,
    // `PrivacyRules.describe` of the answer once `get_privacy_settings` did.
    privacy: null,
    privacyError: null,
    // Bumped on every open and close: an answer for an earlier opening
    // finds a different token and is dropped.
    token: 0,
  };

  let initialized = false;
  let elements = {};

  function tr(key, params) {
    return typeof I18n !== 'undefined' && I18n.t ? I18n.t(key, params) : key;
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
      modal: document.getElementById(MODAL_ID),
      body: document.getElementById('account-info-body'),
      closeBtn: document.getElementById('account-info-close'),
      doneBtn: document.getElementById('account-info-done'),
    };
    if (!elements.modal || !elements.body) {
      console.warn('AccountInfoModal: #account-info-modal markup is missing');
      return;
    }

    if (elements.closeBtn) elements.closeBtn.addEventListener('click', close);
    if (elements.doneBtn) elements.doneBtn.addEventListener('click', close);
    const backdrop = elements.modal.querySelector('.modal-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close();
      });
    }
    elements.body.addEventListener('click', onBodyClick);

    // The summary is composed in the active language; follow a switch
    // while it is open.
    document.addEventListener('settings-changed', () => {
      if (isOpen()) render();
    });
  }

  function isOpen() {
    return !!(elements.modal && !elements.modal.classList.contains('hidden'));
  }

  /**
   * Public entry point: show the summary of a UI account model
   * (catalogue id + runtime session id).
   */
  function open(account) {
    if (!account) return;
    init();
    if (!elements.modal) return;

    state.token += 1;
    state.account = account;
    state.profile = null;
    state.profileError = null;
    state.privacy = null;
    state.privacyError = null;

    render();

    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.showModal) {
      ModalsComponent.showModal(MODAL_ID);
    } else {
      elements.modal.classList.remove('hidden');
      elements.modal.classList.add('modal-show');
    }
    // Only once shown: a hidden body ignores the reset and would reopen
    // where the previous account was left.
    elements.body.scrollTop = 0;

    if (account.session_id) {
      loadProfile();
      loadPrivacy();
    }
  }

  function close() {
    state.token += 1;
    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.hideModal) {
      ModalsComponent.hideModal(MODAL_ID);
    } else if (elements.modal) {
      elements.modal.classList.add('hidden');
      elements.modal.classList.remove('modal-show');
    }
  }

  async function loadProfile() {
    const token = state.token;
    const account = state.account;
    state.profileError = null;
    try {
      const response = await WebSocketManager.getAccountInfo({ id: account.id, session_id: account.session_id });
      if (token !== state.token) return;
      state.profile = extractProfile(response);
      // Keep the catalogue snapshot fresh, as the profile editor does, so
      // the accounts column follows a name or photo changed elsewhere.
      if (typeof AccountsComponent !== 'undefined' && AccountsComponent.profileFields) {
        Object.assign(account, AccountsComponent.profileFields(state.profile, account));
      }
    } catch (error) {
      if (token !== state.token) return;
      console.error('AccountInfoModal: profile load failed:', error);
      state.profileError = error;
    }
    render();
  }

  async function loadPrivacy() {
    const token = state.token;
    state.privacyError = null;
    try {
      const response = await WebSocketManager.getPrivacySettings(state.account.session_id, 'all');
      if (token !== state.token) return;
      const described = PrivacyRules.describe(response);
      if (!Object.keys(described).length) throw new Error(tr('account_info.privacy_unavailable'));
      state.privacy = described;
    } catch (error) {
      if (token !== state.token) return;
      console.error('AccountInfoModal: privacy load failed:', error);
      state.privacyError = error;
    }
    render();
  }

  function extractProfile(response) {
    if (!response || typeof response !== 'object') return {};
    if (response.profile && typeof response.profile === 'object') return response.profile;
    if (response.result && response.result.user) return response.result.user;
    if (response.user) return response.user;
    if (response.result && typeof response.result === 'object') return response.result;
    return response;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  /** The account merged with what the live profile adds. */
  function currentData() {
    const account = state.account || {};
    const profile = state.profile || {};
    return {
      account,
      profile,
      firstName: profile.first_name || account.first_name || '',
      lastName: profile.last_name || account.last_name || '',
      username: profile.username || account.username || '',
      phone: profile.phone || account.phone || '',
      userId: profile.user_id != null ? profile.user_id : account.tg_id,
      premium: profile.is_premium === true || account.is_premium === true,
      verified: profile.is_verified === true || account.is_verified === true,
    };
  }

  function render() {
    if (!elements.body || !state.account) return;
    const data = currentData();
    const live = !!state.account.session_id;

    elements.body.innerHTML = `
      ${renderHero(data)}
      <div class="account-info-notice hidden" data-slot="notice"></div>
      ${renderProfileSection(data)}
      ${live ? renderPrivacySection() : ''}
      ${renderSessionSection(data)}
    `;

    const notice = elements.body.querySelector('[data-slot="notice"]');
    if (!live) {
      Banner.set(notice, { variant: 'info', descriptionKey: 'account_info.not_running' }, { size: 'compact' });
    } else if (state.profileError) {
      Banner.set(notice, {
        error: state.profileError,
        titleKey: 'account_info.load_failed',
        onRetry: () => loadProfile(),
      }, { size: 'compact' });
    }
    const privacySlot = elements.body.querySelector('[data-slot="privacy-error"]');
    if (privacySlot && state.privacyError) {
      Banner.set(privacySlot, {
        error: state.privacyError,
        titleKey: 'privacy.load_failed',
        onRetry: () => { state.privacyError = null; render(); loadPrivacy(); },
      }, { size: 'compact' });
    }

  }

  function renderHero(data) {
    const { account } = data;
    const fullName = [data.firstName, data.lastName].filter(Boolean).join(' ')
      || account.name || data.username || formatPhone(data.phone) || '—';
    const initialSource = data.firstName || data.username || account.name || data.phone || '?';
    const colorSeed = data.userId || account.id || initialSource;
    const entity = {
      ...account,
      name: initialSource,
      id: colorSeed,
      avatar: account.profile_photo ? { ...account.profile_photo, session_id: account.session_id || null } : null,
    };
    const avatar = typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML
      ? AvatarGenerator.generateHTML(entity, 'account-info-avatar-img', String(colorSeed))
      : `<div class="avatar-initial account-info-avatar-img"><span>${escapeHtml(initialSource.charAt(0).toUpperCase())}</span></div>`;

    const marks = [
      data.premium ? `<span class="account-info-mark is-premium" title="${escapeHtml(tr('account_info.premium'))}">${ICONS.star}</span>` : '',
      data.verified ? `<span class="account-info-mark is-verified" title="${escapeHtml(tr('account_info.verified'))}">${ICONS.verified}</span>` : '',
    ].join('');

    const status = connectionState(account);
    return `
      <header class="account-info-hero">
        <div class="account-info-avatar">
          ${avatar}
          <span class="account-info-status-dot is-${status}"></span>
        </div>
        <h3 class="account-info-name" id="account-info-name">
          <span class="account-info-name-text">${escapeHtml(fullName)}</span>${marks}
        </h3>
        <div class="account-info-state is-${status}">${escapeHtml(tr(`account_info.state_${status}`))}</div>
      </header>
    `;
  }

  function connectionState(account) {
    if (typeof AccountsComponent !== 'undefined' && AccountsComponent.getAccountStatusClass) {
      const cls = AccountsComponent.getAccountStatusClass(account);
      if (cls === 'online' || cls === 'error') return cls;
    }
    return 'offline';
  }

  function renderProfileSection(data) {
    const { profile } = data;
    const loading = !!state.account.session_id && !state.profile && !state.profileError;
    const rows = [];

    const phone = formatPhone(data.phone);
    rows.push(row({ icon: ICONS.phone, labelKey: 'account_info.phone', value: phone, copy: phone }));
    rows.push(row({
      icon: ICONS.at,
      labelKey: 'account_info.username',
      value: data.username ? `@${data.username}` : '',
      copy: data.username ? `@${data.username}` : '',
    }));

    // Bio and birthday come with the live profile only; without it (not
    // running, or the request failed) they are unknown, not empty.
    if (loading || state.profile) {
      const about = typeof profile.about === 'string' ? profile.about.trim() : '';
      rows.push(row({ icon: ICONS.info, labelKey: 'account_info.bio', value: about, copy: about, multiline: true, loading }));

      const birthday = formatBirthday(profile.birthday);
      rows.push(row({ icon: ICONS.gift, labelKey: 'account_info.birthday', value: birthday.text, hint: birthday.age, loading }));
    }

    if (data.userId != null && data.userId !== '') {
      rows.push(row({ icon: ICONS.hash, labelKey: 'account_info.user_id', value: String(data.userId), copy: String(data.userId) }));
    }

    const channel = profile.personal_channel;
    return `
      <section class="account-info-section">
        ${sectionHead('account_info.section_profile', state.account.session_id ? 'profile' : '')}
        <div class="account-info-card">${rows.join('')}</div>
      </section>
      ${channel && channel.id != null ? renderChannelSection(channel) : ''}
    `;
  }

  function renderChannelSection(channel) {
    const title = channel.title || tr('account_info.channel_untitled');
    const entity = {
      id: channel.id,
      name: title,
      title,
      type: 'channel',
      avatar: channel.avatar ? { ...channel.avatar, session_id: state.account.session_id || null } : null,
    };
    const avatar = typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML
      ? AvatarGenerator.generateHTML(entity, 'account-info-channel-img', String(channel.id))
      : '';
    const opensHere = isCurrentAccount();
    const link = channel.username ? `https://t.me/${channel.username}` : '';
    const subtitle = channel.username ? `@${channel.username}` : tr('account_info.channel_private');
    const hintKey = opensHere ? 'account_info.channel_open' : (link ? 'account_info.channel_copy_link' : '');
    const tag = opensHere || link ? 'button' : 'div';
    return `
      <section class="account-info-section">
        <h4 class="account-info-section-title">${escapeHtml(tr('account_info.section_channel'))}</h4>
        <div class="account-info-card">
          <${tag} ${tag === 'button' ? 'type="button"' : ''} class="account-info-row account-info-channel"
            ${opensHere ? `data-open-peer="${escapeHtml(channel.id)}"` : (link ? `data-copy="${escapeHtml(link)}"` : '')}
            ${hintKey ? `title="${escapeHtml(tr(hintKey))}"` : ''}>
            <span class="account-info-channel-avatar">${avatar}</span>
            <span class="account-info-row-text">
              <span class="account-info-row-value">${escapeHtml(title)}</span>
              <span class="account-info-row-label">${escapeHtml(subtitle)}</span>
            </span>
            ${tag === 'button' ? `<span class="account-info-row-action">${opensHere ? ICONS.chevron : ICONS.copy}</span>` : ''}
          </${tag}>
        </div>
      </section>
    `;
  }

  function renderPrivacySection() {
    const loading = !state.privacy && !state.privacyError;
    let body = '';
    if (state.privacyError) {
      body = '<div class="account-info-section-error" data-slot="privacy-error"></div>';
    } else {
      body = `<div class="account-info-privacy${loading ? ' is-loading' : ''}">${
        PrivacyRules.KEYS.map((entry) => privacyTile(entry, loading ? null : state.privacy[entry.key])).join('')
      }</div>`;
    }
    return `
      <section class="account-info-section">
        ${sectionHead('account_info.section_privacy', 'privacy')}
        ${body}
      </section>
    `;
  }

  /**
   * A section title, with "Change" opening the editor on `editTab` when
   * the section can be edited there (the account must be running).
   */
  function sectionHead(titleKey, editTab) {
    const title = `<h4 class="account-info-section-title">${escapeHtml(tr(titleKey))}</h4>`;
    if (!editTab) return title;
    return `
      <div class="account-info-section-head">
        ${title}
        <button type="button" class="account-info-link" data-edit-tab="${editTab}">${escapeHtml(tr('account_info.change'))}</button>
      </div>
    `;
  }

  function privacyTile(entry, rule) {
    const label = tr(entry.labelKey);
    let value = '';
    let audience = 'unknown';
    let exceptions = '';
    let title = tr(entry.hintKey);
    if (rule) {
      audience = rule.audience;
      value = escapeHtml(tr(PrivacyRules.labelKeyOf(rule.audience)));
      const parts = [];
      if (rule.allowed) parts.push(`+${rule.allowed}`);
      if (rule.excluded) parts.push(`−${rule.excluded}`);
      if (parts.length) {
        exceptions = `<span class="account-info-privacy-exceptions">${parts.join(' ')}</span>`;
        title += '\n' + tr('account_info.privacy_exceptions', { allowed: rule.allowed, excluded: rule.excluded });
      }
    } else if (rule === undefined) {
      value = escapeHtml(tr('account_info.privacy_unknown'));
    } else {
      value = '<span class="account-info-skeleton"></span>';
    }
    return `
      <div class="account-info-privacy-tile" data-audience="${escapeHtml(audience)}" title="${escapeHtml(title)}">
        <span class="account-info-privacy-icon">${PRIVACY_ICONS[entry.key] || ICONS.shield}</span>
        <span class="account-info-privacy-text">
          <span class="account-info-privacy-label">${escapeHtml(label)}</span>
          <span class="account-info-privacy-value">${value}${exceptions}</span>
        </span>
      </div>
    `;
  }

  function renderSessionSection(data) {
    const { account, profile } = data;
    const device = profile.device || {};
    const rows = [];

    const deviceText = [device.device_model, device.system_version].filter(Boolean).join(' · ');
    if (deviceText) rows.push(row({ icon: ICONS.device, labelKey: 'account_info.device', value: deviceText }));
    if (device.app_version) {
      rows.push(row({
        icon: ICONS.layers,
        labelKey: 'account_info.app_version',
        value: device.app_version,
        hint: device.layer ? tr('account_info.layer', { layer: device.layer }) : '',
      }));
    }
    if (profile.dc_id) {
      const cityKey = DC_CITY_KEYS[profile.dc_id];
      rows.push(row({
        icon: ICONS.server,
        labelKey: 'account_info.data_center',
        value: tr('account_info.dc_value', { dc: profile.dc_id }),
        hint: cityKey ? tr(cityKey) : '',
      }));
    }

    rows.push(row({ icon: ICONS.shield, labelKey: 'account_info.proxy', value: describeProxy(account), emptyKey: 'account_info.proxy_direct' }));

    if (account.session_file) {
      const path = String(account.session_file);
      const name = path.split(/[\\/]/).pop() || path;
      rows.push(row({ icon: ICONS.file, labelKey: 'account_info.session_file', value: name, copy: path, title: path }));
    }
    if (account.created_at) {
      rows.push(row({
        icon: ICONS.calendar,
        labelKey: 'account_info.added',
        value: DateFormatter.fullDateTime(account.created_at),
      }));
    }
    const lastUsed = account.last_used_at;
    if (lastUsed) {
      rows.push(row({
        icon: ICONS.clock,
        labelKey: 'account_info.last_used',
        value: DateFormatter.relativeTime(lastUsed),
        title: DateFormatter.fullDateTime(lastUsed),
      }));
    }

    return `
      <section class="account-info-section">
        <h4 class="account-info-section-title">${escapeHtml(tr('account_info.section_session'))}</h4>
        <div class="account-info-card">${rows.join('')}</div>
      </section>
    `;
  }

  /**
   * One card row: icon, value over its label, and — for a value worth
   * taking elsewhere — the whole row copies it.
   */
  function row({ icon, labelKey, value, copy = '', hint = '', title = '', multiline = false, loading = false, emptyKey = 'account_info.not_set' }) {
    let valueHtml;
    let copyable = false;
    if (loading) {
      valueHtml = '<span class="account-info-skeleton"></span>';
    } else if (value) {
      valueHtml = escapeHtml(value);
      copyable = !!copy;
    } else {
      valueHtml = `<span class="account-info-empty">${escapeHtml(tr(emptyKey))}</span>`;
    }
    const label = escapeHtml(tr(labelKey)) + (hint && !loading ? ` <span class="account-info-row-hint">· ${escapeHtml(hint)}</span>` : '');
    const tooltip = title || (copyable ? tr('account_info.copy') : '');
    const tag = copyable ? 'button' : 'div';
    return `
      <${tag} ${copyable ? `type="button" data-copy="${escapeHtml(copy)}"` : ''} class="account-info-row${multiline ? ' is-multiline' : ''}"
        ${tooltip ? `title="${escapeHtml(tooltip)}"` : ''}>
        <span class="account-info-row-icon">${icon}</span>
        <span class="account-info-row-text">
          <span class="account-info-row-value">${valueHtml}</span>
          <span class="account-info-row-label">${label}</span>
        </span>
        ${copyable ? `<span class="account-info-row-action">${ICONS.copy}</span>` : ''}
      </${tag}>
    `;
  }

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  function formatPhone(phone) {
    const digits = String(phone || '').replace(/[^\d]/g, '');
    return digits ? `+${digits}` : '';
  }

  function formatBirthday(birthday) {
    if (!birthday || typeof birthday !== 'object') return { text: '', age: '' };
    const text = DateFormatter.calendarDay(birthday.day, birthday.month, birthday.year);
    if (!text || !birthday.year) return { text, age: '' };
    const now = new Date();
    let age = now.getFullYear() - Number(birthday.year);
    if (now.getMonth() + 1 < birthday.month || (now.getMonth() + 1 === birthday.month && now.getDate() < birthday.day)) {
      age -= 1;
    }
    return { text, age: age >= 0 ? tr(I18n.pluralKey(age, 'account_info.age'), { count: age }) : '' };
  }

  /**
   * "SOCKS5 · host:port" for the account's proxy. Credentials never reach
   * the screen.
   */
  function describeProxy(account) {
    const raw = account.proxy_url || (typeof account.proxy === 'string' ? account.proxy : '');
    if (raw) {
      try {
        const url = new URL(raw.includes('://') ? raw : `socks5://${raw}`);
        const scheme = url.protocol.replace(/:$/, '').toUpperCase();
        return `${scheme} · ${url.hostname}${url.port ? `:${url.port}` : ''}`;
      } catch (_) {
        return tr('account_info.proxy_configured');
      }
    }
    const proxy = account.proxy && typeof account.proxy === 'object' ? account.proxy : null;
    if (proxy && (proxy.host || proxy.addr)) {
      const scheme = String(proxy.type || proxy.scheme || proxy.proxy_type || 'socks5').toUpperCase();
      const port = proxy.port ? `:${proxy.port}` : '';
      return `${scheme} · ${proxy.host || proxy.addr}${port}`;
    }
    return '';
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function isCurrentAccount() {
    if (typeof AccountsComponent === 'undefined' || !AccountsComponent.getCurrentAccount) return false;
    const current = AccountsComponent.getCurrentAccount();
    return !!(current && state.account && current.id === state.account.id && state.account.session_id);
  }

  function onBodyClick(event) {
    const target = event.target.closest('[data-copy], [data-open-peer], [data-edit-tab]');
    if (!target || !elements.body.contains(target)) return;

    if (target.dataset.editTab) {
      openEditor(target.dataset.editTab);
      return;
    }
    if (target.dataset.openPeer) {
      const peerId = target.dataset.openPeer;
      close();
      if (typeof ChatManager !== 'undefined' && ChatManager.openPeer) ChatManager.openPeer(peerId);
      return;
    }
    if (target.dataset.copy && typeof FeedbackParts !== 'undefined') {
      FeedbackParts.copyText(target.dataset.copy, { successKey: 'notifications.copied' });
    }
  }

  function openEditor(tab) {
    const account = state.account;
    if (!account || !account.session_id) return;
    close();
    if (typeof ProfileModal !== 'undefined' && ProfileModal.open) {
      ProfileModal.open(account, { tab });
    }
  }

  return {
    init,
    open,
    close,
  };
})();

if (typeof window !== 'undefined') {
  window.AccountInfoModal = AccountInfoModal;
}
