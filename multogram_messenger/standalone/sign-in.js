/**
 * Two more ways to add accounts on the launcher screen: signing in by phone
 * number, and importing many `.session` + `.json` pairs at once, chosen in a
 * dialog or dropped onto the window.
 */
(function () {
  'use strict';

  const API_KEY = 'multogram-messenger.api';        // the user's own api_id / api_hash
  const TIMEOUT = 90000;                            // a slow proxy takes its time

  const t = (key, params) => I18n.t(`standalone.${key}`, params);
  const byId = (id) => document.getElementById(id);

  const card = document.querySelector('.launcher-card');
  const screen = byId('launcher-screen');

  /** Bring the list up to date and, when asked, open one of its accounts. */
  async function refreshAccounts(openId) {
    await MessengerApp.refreshLauncherSessions();
    if (openId) {
      document.dispatchEvent(new CustomEvent('launcher-session-selected', { detail: { id: openId } }));
    }
  }

  // --------------------------------------------------------------- markup

  function button(id, key, icon) {
    return `
      <button class="btn btn-secondary" id="${id}" type="button">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>
        <span data-i18n="standalone.${key}"></span>
      </button>`;
  }

  function field(name, { type = 'text', hint = '', placeholder = '', mode = '', optional = false } = {}) {
    return `
      <div class="form-group">
        <label for="sign-in-${name}">
          <span data-i18n="standalone.sign_in.${name}"></span>
          ${optional ? '<span class="muted" data-i18n="profile.optional"></span>' : ''}
        </label>
        <input id="sign-in-${name}" type="${type}" autocomplete="off" spellcheck="false"
               ${mode ? `inputmode="${mode}"` : ''}
               ${placeholder ? `data-i18n-placeholder="standalone.sign_in.${placeholder}"` : ''} />
        ${hint ? `<div class="form-hint" data-i18n="standalone.sign_in.${hint}"></div>` : ''}
      </div>`;
  }

  document.querySelector('#launcher-list-view .launcher-actions').insertAdjacentHTML('beforeend',
    button('launcher-phone-btn', 'phone_button',
      '<rect x="6" y="2" width="12" height="20" rx="2.5"></rect><line x1="11" y1="18" x2="13" y2="18"></line>')
    + button('launcher-import-btn', 'import_button',
      '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline>'
      + '<line x1="12" y1="15" x2="12" y2="3"></line>'));
  byId('launcher-list-view').insertAdjacentHTML('beforeend',
    '<p class="standalone-hint" data-i18n="standalone.import_hint"></p>');

  card.insertAdjacentHTML('beforeend', `
    <div class="launcher-view standalone-sign-in" id="sign-in">
      <div class="launcher-add-header">
        <button class="btn-icon" id="sign-in-back" type="button" data-i18n-tooltip="tooltip.back">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline>
          </svg>
        </button>
        <div class="launcher-add-title" data-i18n="standalone.sign_in.title"></div>
      </div>
      <form class="launcher-form" id="sign-in-form" novalidate>
        <div data-step="start">
          ${field('phone', { type: 'tel', placeholder: 'phone_placeholder' })}
          <div class="form-row">
            ${field('api_id', { mode: 'numeric' })}
            ${field('api_hash')}
          </div>
          <div class="form-hint">
            <span data-i18n="standalone.sign_in.api_hint"></span>
            <a href="https://my.telegram.org/apps" id="sign-in-api-link"
               data-i18n="standalone.sign_in.api_open"></a>
          </div>
          ${field('proxy', { placeholder: 'proxy_placeholder', hint: 'proxy_hint', optional: true })}
        </div>
        <div data-step="code">
          <p class="standalone-note" id="sign-in-delivery"></p>
          ${field('code')}
        </div>
        <div data-step="password">
          <p class="standalone-note" data-i18n="standalone.sign_in.password_hint"></p>
          ${field('password', { type: 'password' })}
        </div>
        <div class="form-error hidden" id="sign-in-error"></div>
        <div class="launcher-actions">
          <button type="button" class="btn btn-secondary" id="sign-in-cancel" data-i18n="launcher.cancel"></button>
          <button type="submit" class="btn btn-primary" id="sign-in-submit"></button>
        </div>
      </form>
    </div>
    <div class="standalone-drop" aria-hidden="true"><span data-i18n="standalone.drop_here"></span></div>`);

  // -------------------------------------------------------------- sign-in

  const SignIn = {
    step: 'start',
    loginId: null,
    busy: false,

    open() {
      const saved = this.savedApi();
      byId('sign-in-form').reset();
      byId('sign-in-api_id').value = saved.api_id || '';
      byId('sign-in-api_hash').value = saved.api_hash || '';
      this.loginId = null;
      this.show('start');
      card.classList.add('signing-in');
      byId('sign-in-phone').focus();
    },

    close() {
      if (this.loginId) WebSocketManager.request('login_cancel').catch(() => {});
      this.loginId = null;
      card.classList.remove('signing-in');
      byId('sign-in-form').reset();                 // no password stays in the page
    },

    show(step) {
      this.step = step;
      this.fail(null);
      byId('sign-in').querySelectorAll('[data-step]').forEach((part) => {
        part.hidden = part.dataset.step !== step;
      });
      I18n.setText(byId('sign-in-submit'),
        step === 'start' ? 'standalone.sign_in.send_code' : 'standalone.sign_in.confirm');
      const input = byId(`sign-in-${step === 'start' ? 'phone' : step}`);
      if (step !== 'start') input.value = '';
      input.focus();
    },

    fail(error) {
      const key = error && error.code ? `sign_in.errors.${error.code}` : '';
      const text = key ? t(key) : '';
      const known = text && text !== `standalone.${key}`;
      Banner.set(byId('sign-in-error'), known ? text : error, { size: 'compact' });
    },

    work(busy) {
      this.busy = busy;
      const submit = byId('sign-in-submit');
      submit.disabled = busy;
      if (busy) I18n.setText(submit, 'standalone.sign_in.working');
      else if (card.classList.contains('signing-in')) {
        I18n.setText(submit, this.step === 'start'
          ? 'standalone.sign_in.send_code' : 'standalone.sign_in.confirm');
      }
    },

    async submit() {
      if (this.busy) return;
      const value = (name) => byId(`sign-in-${name}`).value.trim();
      let type;
      let payload;
      if (this.step === 'start') {
        payload = {
          phone: value('phone'), api_id: value('api_id'), api_hash: value('api_hash'),
          lang: I18n.getCurrentLanguage(),
        };
        if (!payload.phone || !payload.api_id || !payload.api_hash) {
          this.fail(t('sign_in.required'));
          return;
        }
        if (value('proxy')) payload.proxy_url = value('proxy');
        type = 'login_start';
      } else if (this.step === 'code') {
        payload = { login_id: this.loginId, code: value('code') };
        type = 'login_code';
      } else {
        payload = { login_id: this.loginId, password: byId('sign-in-password').value };
        type = 'login_password';
      }

      this.fail(null);
      this.work(true);
      try {
        const result = await WebSocketManager.request(type, payload, { timeout: TIMEOUT });
        await this.next(result, payload);
      } catch (error) {
        console.warn(`${type}:`, error && error.message);
        this.fail(error);
      } finally {
        this.work(false);
      }
    },

    async next(result, sent) {
      this.loginId = result.login_id || null;
      if (result.status === 'code_sent') {
        this.saveApi({ api_id: sent.api_id, api_hash: sent.api_hash });
        const delivery = `standalone.sign_in.code_${result.delivery}`;
        I18n.setText(byId('sign-in-delivery'),
          I18n.t(delivery) === delivery ? 'standalone.sign_in.code_other' : delivery);
        this.show('code');
      } else if (result.status === 'password_needed') {
        this.show('password');
      } else if (result.status === 'signed_in') {
        this.close();
        Toast.success({ messageKey: 'standalone.sign_in.done' });
        await refreshAccounts(result.account && result.account.id);
      }
    },

    savedApi() {
      try {
        return JSON.parse(localStorage.getItem(API_KEY)) || {};
      } catch (_) {
        return {};
      }
    },

    saveApi(values) {
      try {
        localStorage.setItem(API_KEY, JSON.stringify(values));
      } catch (_) { /* private mode: typed again next time */ }
    },
  };

  byId('launcher-phone-btn').addEventListener('click', () => SignIn.open());
  byId('sign-in-back').addEventListener('click', () => SignIn.close());
  byId('sign-in-cancel').addEventListener('click', () => SignIn.close());
  byId('sign-in-form').addEventListener('submit', (event) => {
    event.preventDefault();
    SignIn.submit();
  });
  byId('sign-in-api-link').addEventListener('click', (event) => {
    event.preventDefault();
    Links.openExternal(event.currentTarget.href);
  });
  byId('sign-in').addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    SignIn.close();
  });

  // --------------------------------------------------------------- import

  /** Files as accounts: `name.session` goes with `name.json`. */
  function pairs(files) {
    const found = new Map();
    for (const file of files) {
      const match = /^(.+)\.(session|json)$/i.exec(file.name);
      if (!match) continue;
      const key = match[1].toLowerCase();
      if (!found.has(key)) found.set(key, { name: match[1] });
      found.get(key)[match[2].toLowerCase()] = file;
    }
    const all = Array.from(found.values());
    return {
      whole: all.filter((pair) => pair.session && pair.json),
      noJson: all.filter((pair) => !pair.json).map((pair) => pair.name),
      noSession: all.filter((pair) => !pair.session).map((pair) => pair.name),
    };
  }

  /** The person's name when the .json states it, else the name of the files. */
  async function nameOf(pair) {
    try {
      const { first_name: first, last_name: last } = JSON.parse(await pair.json.text());
      return [first, last].filter(Boolean).join(' ').trim() || pair.name;
    } catch {
      return pair.name;                              // the server says what is wrong with the file
    }
  }

  const listed = (names) => names.slice(0, 5).join(', ') + (names.length > 5 ? '…' : '');

  /**
   * Add every pair to the list, with the proxy its .json names. Nothing
   * connects yet: an account goes online when it is opened, so there is time
   * to give each its proxy first.
   */
  async function importFiles(files) {
    if (!files.length) return;
    const { whole, noJson, noSession } = pairs(files);
    if (whole.length > 5) Toast.info({ messageKey: 'standalone.importing' });
    let added = 0;
    let known = 0;
    let withProxy = 0;
    const checkProxy = [];               // named in the .json, but not usable as it is
    for (const pair of whole) {
      try {
        const sessionFile = await Shell.upload(pair.session, pair.session.name, 'session');
        const accounts = MessengerApp.components.accounts.getAccounts();
        if (accounts.some((account) => account.session_file === sessionFile)) {
          known += 1;
          continue;
        }
        const apiData = await Shell.upload(pair.json, pair.json.name, 'session');
        const { proxy, proxy_unreadable: unreadable } = await WebSocketManager.validateSession({
          session_file: sessionFile,
          api_data: apiData,
        });
        const name = await nameOf(pair);
        await WebSocketManager.createSession({
          name,
          session_file: sessionFile,
          api_data: apiData,
          ...(proxy && { proxy_url: proxy.url }),
        });
        added += 1;
        if (proxy) withProxy += 1;
        if (unreadable || (proxy && proxy.needs_login)) checkProxy.push(name);
      } catch (error) {
        Toast.error(t('import_failed', { name: pair.name, error: error.message }));
      }
    }
    if (added) {
      Toast.success(t(withProxy ? 'imported_proxy' : 'imported', { count: added, proxies: withProxy }));
      await refreshAccounts();
    }
    if (checkProxy.length) Toast.warning(t('import_check_proxy', { names: listed(checkProxy) }), { duration: 12000 });
    if (known) Toast.info(t('import_known', { count: known }));
    // Without a single pair the general explanation says more than two lists.
    if (!whole.length && (!noJson.length || !noSession.length)) Toast.warning(t('import_none'), { duration: 7000 });
    else {
      if (noJson.length) Toast.warning(t('import_no_json', { names: listed(noJson) }), { duration: 7000 });
      if (noSession.length) Toast.warning(t('import_no_session', { names: listed(noSession) }), { duration: 7000 });
    }
  }

  byId('launcher-import-btn').addEventListener('click', async () => {
    importFiles(await Shell.choose({ multiple: true, extensions: ['session', 'json'] }));
  });

  /** Files of a drop, folders opened. */
  async function dropped(transfer) {
    const entries = Array.from(transfer.items)
      .map((item) => item.webkitGetAsEntry && item.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length) return Array.from(transfer.files);
    const files = [];
    const read = async (entry) => {
      if (entry.isFile) {
        files.push(await new Promise((resolve, reject) => entry.file(resolve, reject)));
        return;
      }
      const reader = entry.createReader();
      for (;;) {                                    // up to 100 entries at a time
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) return;
        for (const child of batch) await read(child);
      }
    };
    for (const entry of entries) await read(entry);
    return files;
  }

  const hasFiles = (event) => event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files');

  screen.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    screen.classList.add('dropping');
  });
  screen.addEventListener('dragleave', (event) => {
    if (!screen.contains(event.relatedTarget)) screen.classList.remove('dropping');
  });
  screen.addEventListener('drop', async (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    screen.classList.remove('dropping');
    importFiles(await dropped(event.dataTransfer));
  });
  // A file that misses its target must not replace the messenger with itself.
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (event) => {
      if (hasFiles(event)) event.preventDefault();
    });
  }
})();
