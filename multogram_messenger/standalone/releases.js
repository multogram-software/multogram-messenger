/**
 * New versions of the messenger. Nothing is done unasked: the user learns that
 * a version is out, looks at what it brings, downloads it with one button and
 * installs it with another.
 *
 *   Releases.open();      // the window about the version that is out
 */
const Releases = (function () {
  'use strict';

  const SEEN_KEY = 'multogram-messenger.release-seen';
  // The version this page waits for while the messenger is being replaced.
  const AWAITED_KEY = 'multogram-messenger.release-awaited';
  const POLL = 700;
  // GitHub is asked for several small files before an offer is made.
  const PATIENCE = { timeout: 90000 };
  /** After so long a silence something is wrong with the new version. */
  const SILENCE = 3 * 60 * 1000;

  /** How a copy from Python is updated. */
  const COMMAND = 'pipx upgrade multogram-messenger';

  const BUSY = ['downloading', 'checking', 'installing'];

  const t = (key, params) => I18n.t(`standalone.releases.${key}`, params);
  const ask = (type, options) => WebSocketManager.request(`release_${type}`, {}, options);
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  let state = null;
  let card = null;              // the window, while it is open
  let notice = null;            // what was said outside of it
  let polling = false;

  const isBusy = () => !!state && BUSY.includes(state.state);
  const openPage = () => Links.openExternal(state.page);

  // ---------------------------------------------------------- the settings

  document.querySelector('#layers-settings .settings-card').insertAdjacentHTML('afterbegin', `
    <div class="settings-row release-row">
      <span class="settings-row-text">
        <span class="settings-row-label" id="release-version"></span>
        <span class="settings-row-hint" id="release-status" role="status"></span>
      </span>
      <button type="button" class="btn btn-secondary" id="release-action"></button>
    </div>`);

  const action = document.getElementById('release-action');
  let looked = '';              // what came of the check the user asked for

  function renderRow() {
    const version = { version: state.release };
    document.getElementById('release-version').textContent = t('version', { version: state.version });
    document.getElementById('release-status').textContent = state.state === 'downloading'
      ? t('row.downloading', { ...version, percent: Math.floor(share() * 100) })
      : state.release ? t(`row.${state.state}`, version) : looked && t(`row.${looked}`);
    action.textContent = !state.release ? t('look')
      : t(state.state === 'ready' ? 'install' : isBusy() ? 'show' : 'see');
    action.classList.toggle('btn-primary', !!state.release && !isBusy());
    action.classList.toggle('btn-secondary', !state.release || isBusy());
  }

  action.addEventListener('click', async () => {
    if (state && state.release) {
      open();
      return;
    }
    action.disabled = true;
    try {
      looked = '';
      take(await ask('look', PATIENCE));
      looked = 'newest';
    } catch (error) {
      looked = 'unreachable';
    } finally {
      action.disabled = false;
      if (state) renderRow();
    }
  });

  // ------------------------------------------------------------ the window

  /** What is new, what is going on, and the one thing to do next. */
  function open() {
    if (card) return;
    if (notice) notice.close();
    const body = document.createElement('div');
    body.className = 'release';
    body.innerHTML = `
      <div class="release-news" tabindex="-1"><div class="spinner" role="status"></div></div>
      <p class="release-note"></p>
      <code class="release-command" hidden></code>
      <div class="release-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" hidden><span></span></div>
      <p class="release-status" role="status"></p>`;
    card = {
      body,
      offer: null,
      failure: null,
      dialog: Dialog.open({
        title: t('title', { version: state.release }),
        bodyElement: body,
        buttons: [
          { id: 'later', variant: 'secondary', label: t('later'), confirmed: false, onClick: onLater },
          { id: 'main', variant: 'primary', label: t('download'), confirmed: true, onClick: onMain },
        ],
        onClose: () => { card = null; },
      }),
    };
    renderCard();
    look();
  }

  async function look() {
    const shown = card;
    shown.failure = null;
    renderCard();
    try {
      shown.offer = await ask('offer', PATIENCE);
      take(shown.offer);
    } catch (error) {
      shown.failure = error.code;
    }
    if (shown === card) renderCard();
  }

  function onLater() {
    if (state.state !== 'downloading') return true;
    act('cancel');
    return false;
  }

  /** The main button; the window stays open unless there is nothing more to do here. */
  function onMain() {
    if (!card.offer) {
      look();
      return false;
    }
    if (card.offer.way === 'python') {
      FeedbackParts.copyText(COMMAND, { successKey: 'standalone.releases.copied' });
      return false;
    }
    if (card.offer.way === 'page') {
      openPage();
      return true;
    }
    if (isBusy()) return true;                     // goes on without the window
    if (state.state === 'ready') install();
    else act('download');
    return false;
  }

  async function act(type) {
    try {
      take(await ask(type));
    } catch (error) {
      Toast.fromError(error);
    }
  }

  const share = () => (state.size ? Math.min(1, state.received / state.size) : 0);

  /** What is new in the language of the page, or in English. */
  function newsOf(offer) {
    return [I18n.current, 'en'].map((language) => offer.news[language]).find((told) => told && told.length) || [];
  }

  function renderNews(host, news) {
    host.replaceChildren(...news.flatMap(({ version, changes }) => {
      const list = document.createElement('ul');
      list.append(...changes.map((change) => {
        const item = document.createElement('li');
        item.textContent = change;
        return item;
      }));
      if (news.length === 1) return [list];
      const heading = document.createElement('h4');
      heading.textContent = version;
      return [heading, list];
    }));
  }

  function renderCard() {
    const { body, dialog, offer, failure } = card;
    const part = (name) => body.querySelector(`.release-${name}`);
    const main = dialog.buttons.get('main');
    const later = dialog.buttons.get('later');
    const installable = !!offer && offer.way === 'install';
    const size = offer ? SpeechPackView.megabytes(offer.file_size) : '';
    const failed = failure || (state.state === 'failed' ? state.failure : null);

    if (offer && !part('news').firstElementChild?.matches('ul, h4')) renderNews(part('news'), newsOf(offer));
    part('news').hidden = !!failure || (!!offer && !newsOf(offer).length);
    part('note').textContent = offer && !installable ? t(`way.${offer.way}`)
      : state.state === 'ready' ? t('ready') : '';
    part('command').hidden = !offer || offer.way !== 'python';
    part('command').textContent = COMMAND;

    const moving = state.state === 'downloading' || state.state === 'checking';
    part('progress').hidden = !moving;
    part('progress').dataset.state = state.state;
    part('progress').setAttribute('aria-valuenow', String(Math.round(share() * 100)));
    part('progress').firstElementChild.style.width = `${share() * 100}%`;
    part('status').classList.toggle('is-failed', !!failed && !moving);
    part('status').textContent = state.state === 'downloading'
      ? t('downloading', { received: SpeechPackView.megabytes(state.received), size: SpeechPackView.megabytes(state.size) })
      : state.state === 'checking' ? t('checking')
        : failed ? t(`failed.${failed.toLowerCase()}`) : '';

    main.disabled = !offer && !failure;
    main.textContent = failure ? t('retry')
      : !offer ? t('wait')
        : !installable ? t(offer.way === 'python' ? 'copy' : 'open_page')
          : isBusy() ? t('background')
            : state.state === 'ready' ? t('install_now')
              : state.failure ? t('retry') : t('download_size', { size });
    later.textContent = t(state.state === 'downloading' ? 'cancel' : 'later');
  }

  // ------------------------------------------------------- the installation

  /** From here on the messenger itself is replaced, and this page waits. */
  async function install() {
    const version = state.release;
    const before = await health();
    card.dialog.close();
    const body = document.createElement('div');
    body.className = 'release-waiting';
    body.innerHTML = '<div class="spinner"></div><p role="status"></p>';
    body.querySelector('p').textContent = t('installing');
    const screen = Dialog.open({
      title: t('title', { version }), bodyElement: body, buttons: [], dismissible: false,
    });
    localStorage.setItem(AWAITED_KEY, version);
    try {
      take(await ask('install'));
    } catch (error) {
      console.warn('Releases:', error && error.message);
    }
    const until = Date.now() + SILENCE;
    for (;;) {
      await wait(1000);
      const now = await health();
      if (now && before && now.pid !== before.pid) {
        window.location.reload();                  // the next version has the next page
        return;
      }
      if (now && state.state !== 'installing') {   // it is still this one, and has given up
        screen.close();
        arrive();
        return;
      }
      if (Date.now() > until) {
        body.replaceChildren(body.querySelector('p'));
        body.querySelector('p').textContent = t('silent');
        return;
      }
    }
  }

  async function health() {
    try {
      return await (await fetch('/healthz', { cache: 'no-store' })).json();
    } catch (error) {
      return null;
    }
  }

  /** How the update this page waited for has ended. */
  function arrive() {
    const awaited = localStorage.getItem(AWAITED_KEY);
    if (!awaited || state.state === 'installing') return;
    localStorage.removeItem(AWAITED_KEY);
    if (awaited === state.version) {
      Toast.success({ message: t('installed', { version: state.version }) });
    } else if (state.failure) {
      open();
    }
  }

  // --------------------------------------------------------------- the state

  function take(answer) {
    const before = state;
    // Another version answers than the one this page came from.
    if (before && before.version !== answer.version) {
      window.location.reload();
      return;
    }
    state = answer;
    renderRow();
    if (card) renderCard();
    if (isBusy()) poll();
    if (before && !card && ['downloading', 'checking'].includes(before.state)) tell();
  }

  /** A download that ended while the window was closed. */
  function tell() {
    const options = {
      duration: 15000,
      dedupeKey: 'release',
      action: { labelKey: `standalone.releases.${state.state === 'ready' ? 'install' : 'see'}`, onClick: open },
    };
    if (state.state === 'ready') {
      notice = Toast.success({ ...options, message: t('row.ready', { version: state.release }) });
    } else if (state.state === 'failed') {
      notice = Toast.error({ ...options, message: t(`failed.${state.failure.toLowerCase()}`) });
    }
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      while (isBusy()) {
        await wait(POLL);
        if (WebSocketManager.isConnected()) take(await ask('state'));
      }
    } catch (error) {
      console.warn('Releases:', error && error.message);
    } finally {
      polling = false;
    }
  }

  async function refresh() {
    take(await ask('state'));
    arrive();
    // Said once about each version; the settings go on saying it.
    if (!state.release || card || localStorage.getItem(SEEN_KEY) === state.release) return;
    localStorage.setItem(SEEN_KEY, state.release);
    notice = Toast.info({
      message: t('row.offered', { version: state.release }),
      duration: 15000,
      dedupeKey: 'release',
      action: { labelKey: 'standalone.releases.see', onClick: open },
    });
  }

  const quietly = () => refresh().catch((error) => console.warn('Releases:', error && error.message));

  WebSocketManager.on('connected', quietly);
  setInterval(() => { if (WebSocketManager.isConnected()) quietly(); }, 3600 * 1000);
  document.addEventListener('modal-shown', (event) => {
    if (event.detail && event.detail.modalId === 'settings-modal') quietly();
  });
  window.addEventListener('languageChanged', () => { if (state) renderRow(); });

  return { open };
})();
