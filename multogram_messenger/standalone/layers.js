/**
 * Keeping up with new versions of Telegram: the question asked before an
 * account of an unknown version is opened, the part of the settings about the
 * daily check, and the word that a new messenger is out.
 */
(function () {
  'use strict';

  const SEEN_KEY = 'multogram-messenger.release-seen';

  const t = (key, params) => I18n.t(`standalone.layers.${key}`, params);

  // ------------------------------------------------------------- the question

  const startSession = WebSocketManager.startSession;
  WebSocketManager.startSession = async function (payload) {
    try {
      return await startSession.call(this, payload);
    } catch (error) {
      if (error.code !== 'LAYER_UNKNOWN') throw error;
      if (!(await agreed(payload.id))) {
        // Described already, for ErrorPresenter to show as it is.
        throw Object.assign(error, {
          message: t('declined'), kind: 'cancelled', severity: 'warning', params: {},
          titleKey: 'standalone.layers.ask_title', descriptionKey: 'standalone.layers.declined',
          retryable: true,
        });
      }
      return startSession.call(this, payload);
    }
  };

  /** Ask about one account; the answer "yes" is kept for this account. */
  async function agreed(id) {
    const about = await WebSocketManager.request('layers_question', { id });
    const application = `${about.application} ${about.version}`.trim();
    const text = [
      about.needed
        ? t('ask_layer', { application, needed: about.needed })
        : t('ask_version', { application }),
      t('ask_risk', { layer: about.layer }),
      t(about.checks ? 'ask_wait' : 'ask_checks_off'),
    ].join('\n\n');
    const confirmed = await Dialog.confirm(text, {
      titleKey: 'standalone.layers.ask_title',
      okLabelKey: 'standalone.layers.ask_open',
      cancelLabelKey: 'standalone.layers.ask_later',
      danger: true,
    });
    if (confirmed) await WebSocketManager.request('layers_agree', { id });
    return confirmed;
  }

  // ------------------------------------------------------------- the settings

  document.getElementById('voice-settings').insertAdjacentHTML('afterend', `
    <section class="settings-section" id="layers-settings">
      <div class="settings-section-head">
        <div class="settings-section-icon">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
          </svg>
        </div>
        <div class="settings-section-meta">
          <h4 data-i18n="standalone.layers.title"></h4>
          <p class="settings-section-hint" id="layers-known"></p>
        </div>
      </div>
      <div class="settings-card">
        <label class="settings-row settings-row-switch" data-checkbox-variant="switcher">
          <span class="settings-row-text">
            <span class="settings-row-label" data-i18n="standalone.layers.checks"></span>
            <span class="settings-row-hint" data-i18n="standalone.layers.checks_hint"></span>
          </span>
          <input type="checkbox" id="layers-checks" checked />
        </label>
        <div class="settings-row">
          <span class="settings-row-label" id="layers-version"></span>
          <button type="button" class="btn btn-secondary hidden" id="layers-release"></button>
        </div>
      </div>
    </section>`);

  const checks = document.getElementById('layers-checks');
  const release = document.getElementById('layers-release');
  let state = null;

  function show(answer) {
    state = answer;
    checks.checked = state.checks;
    document.getElementById('layers-known').textContent = t('known', {
      oldest: state.oldest,
      newest: state.newest,
      // The date is a day, not a moment: no time zone may move it.
      date: I18n.formatDate(`${state.updated}T00:00:00Z`, { dateStyle: 'medium', timeZone: 'UTC' }),
    });
    document.getElementById('layers-version').textContent = t('version', { version: state.version });
    release.classList.toggle('hidden', !state.release);
    release.textContent = state.release ? t('download', { version: state.release }) : '';
  }

  const download = () => Links.openExternal(state.page);
  release.addEventListener('click', download);

  checks.addEventListener('change', async () => {
    try {
      show(await WebSocketManager.request('layers_settings', { checks: checks.checked }));
    } catch (error) {
      checks.checked = !checks.checked;
      Toast.fromError(error);
    }
  });

  // ---------------------------------------------------------------- the news

  async function refresh() {
    show(await WebSocketManager.request('layers_state'));
    // Said once about each version; the settings go on saying it.
    if (!state.release || localStorage.getItem(SEEN_KEY) === state.release) return;
    localStorage.setItem(SEEN_KEY, state.release);
    Toast.info({
      message: t('released', { version: state.release }),
      duration: 15000,
      action: { labelKey: 'standalone.layers.open_page', onClick: download },
    });
  }

  const quietly = () => refresh().catch((error) => console.warn('Layers:', error && error.message));

  WebSocketManager.on('connected', quietly);
  setInterval(() => { if (WebSocketManager.isConnected()) quietly(); }, 3600 * 1000);
  document.addEventListener('modal-shown', (event) => {
    if (event.detail && event.detail.modalId === 'settings-modal') quietly();
  });
  window.addEventListener('languageChanged', () => { if (state) show(state); });
})();
