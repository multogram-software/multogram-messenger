/**
 * Avatar Loader
 *
 * Shows the real profile photos of users, groups and channels in place of
 * the coloured initials, as an option (`settings.avatarMode`):
 *
 *   - `off`     — initials only; nothing is fetched (default).
 *   - `preview` — the tiny blurred preview Telegram ships with every peer
 *                 (`avatar.stripped_thumb`, a few hundred bytes). No request
 *                 at all: the bytes already came with the dialog list.
 *   - `full`    — the 160 px photo, fetched through `download_media`.
 *
 * Economy and account safety come first in `full` mode: only photos that
 * are actually on screen are fetched, the small variant only, at most
 * `AVATARS.CONCURRENCY` at a time with `AVATARS.REQUEST_SPACING` between
 * requests, a photo that scrolled away before its turn is dropped from the
 * queue, a FLOOD_WAIT pauses the whole queue, and the server keeps every
 * photo on disk — one seen once is never downloaded again.
 *
 * How a photo reaches the screen: `AvatarGenerator` marks an initials tile
 * with `data-avatar-id="<photo id>"` (see `attributesFor`). A loaded photo
 * becomes one CSS rule, `[data-avatar-id="…"]::after { background-image }`,
 * in a stylesheet owned by this module. The DOM itself is never touched, so
 * every tile of that peer — dialog row, chat header, story chip, sender of
 * a message — shows the photo at once, re-rendered rows keep it, and
 * renderers that compare their markup to decide on a repaint (the dialog
 * list does) see no change.
 */
const AvatarLoader = (function () {
  const MODES = Object.freeze({ OFF: 'off', PREVIEW: 'preview', FULL: 'full' });
  const CONFIG = CONSTANTS.AVATARS;
  const ATTRIBUTE = 'data-avatar-id';
  // Photo ids are int64 decimals; anything else never reaches a selector.
  const PHOTO_ID = /^-?\d{1,20}$/;

  let mode = MODES.OFF;

  // photo id -> avatar descriptor, with the `session_id` of the account it
  // came through (the access hash inside is that account's).
  const descriptors = new Map();
  // photo id -> { url, full, revoke } — iteration order is age, for eviction.
  const photos = new Map();
  // photo id -> time of the last failure.
  const failures = new Map();
  // photo id -> CSSStyleRule painting it.
  const rules = new Map();
  // photo id -> Set<Element> waiting for that photo to scroll into view.
  const tracked = new Map();
  const visibility = new WeakMap();

  // Photos waiting for a turn, most recently seen last.
  const queue = [];
  const queued = new Set();
  let active = 0;
  let lastStart = 0;
  let pausedUntil = 0;
  let pumpTimer = null;

  let sheet = null;
  let intersection = null;
  let mutation = null;

  function init() {
    if (sheet) return;
    const style = document.createElement('style');
    style.id = 'avatar-photo-layer';
    document.head.appendChild(style);
    sheet = style.sheet;

    mode = normalizeMode(readSettings().avatarMode);
    if (mode === MODES.FULL) startObserving();

    document.addEventListener('settings-changed', (event) => {
      const settings = (event && event.detail) || {};
      if ('avatarMode' in settings) setMode(settings.avatarMode);
    });
    // The photos waiting for a turn were on the previous account's screen.
    document.addEventListener('account-changed', clearQueue);
  }

  function currentSessionId() {
    const account = typeof AccountsComponent !== 'undefined' ? AccountsComponent.getCurrentAccount() : null;
    return account && account.session_id ? account.session_id : null;
  }

  function readSettings() {
    if (typeof ModalsComponent !== 'undefined' && ModalsComponent.getSettings) {
      return ModalsComponent.getSettings();
    }
    return StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, {}) || {};
  }

  function normalizeMode(value) {
    return Object.values(MODES).includes(value) ? value : MODES.OFF;
  }

  function getMode() {
    return mode;
  }

  /**
   * Switch modes. Turning photos on from `off` needs the tiles re-rendered
   * (they were drawn without the attribute), which `avatar-mode-changed`
   * asks the components to do.
   */
  function setMode(next) {
    const value = normalizeMode(next);
    if (value === mode) return;
    const previous = mode;
    mode = value;

    clearQueue();
    clearLayer();
    if (mode === MODES.OFF) {
      stopObserving();
    } else {
      // Repaint what is known for the new mode.
      descriptors.forEach((descriptor, id) => paintKnown(id, descriptor));
      if (mode === MODES.FULL) startObserving();
      else stopObserving();
    }
    document.dispatchEvent(new CustomEvent('avatar-mode-changed', {
      detail: { mode, previous },
    }));
  }

  function isDescriptor(avatar) {
    return !!(avatar && typeof avatar === 'object' && avatar.type === 'peer_photo'
      && avatar.id != null && PHOTO_ID.test(String(avatar.id)));
  }

  /**
   * The attribute an avatar tile carries so its photo can be laid over it,
   * or `''` when photos are off or the peer has none. Registers the
   * descriptor and paints what can be painted without a request.
   *
   * An access hash belongs to the account that received it, so the
   * descriptor is kept with the session it came through — the open
   * account's, unless it names its own (an account's own photo) — and is
   * downloaded through that session.
   */
  function attributesFor(avatar) {
    if (mode === MODES.OFF || !isDescriptor(avatar)) return '';
    const id = String(avatar.id);
    const sessionId = avatar.session_id || currentSessionId();
    descriptors.set(id, sessionId === avatar.session_id ? avatar : Object.assign({}, avatar, { session_id: sessionId }));
    paintKnown(id, avatar);
    return ` ${ATTRIBUTE}="${id}"`;
  }

  /**
   * Paint the best picture known without a request: the photo when it was
   * loaded already (in either mode — it costs nothing more), otherwise the
   * inline preview.
   */
  function paintKnown(id, descriptor) {
    const known = bestKnown(id, descriptor);
    if (known) paint(id, known.url);
  }

  function bestKnown(id, descriptor) {
    const known = photos.get(id);
    if (known) return known;
    const hex = descriptor && descriptor.stripped_thumb;
    if (!hex || typeof MediaUtils === 'undefined') return null;
    const url = MediaUtils.inlineThumbToDataUrl(hex);
    return url ? remember(id, url, false, false) : null;
  }

  // --- CSS layer ------------------------------------------------------------

  function paint(id, url) {
    if (!sheet) return;
    let rule = rules.get(id);
    if (!rule) {
      // As specific as the base rule in widgets.css, and later in the
      // cascade, so it wins over the hidden resting state.
      const index = sheet.insertRule(`.avatar-initial[${ATTRIBUTE}="${id}"]::after{}`, sheet.cssRules.length);
      rule = sheet.cssRules[index];
      rules.set(id, rule);
    }
    rule.style.setProperty('background-image', `url("${url}")`);
    rule.style.setProperty('opacity', '1');
  }

  function unpaint(id) {
    const rule = rules.get(id);
    if (!rule || !sheet) return;
    rules.delete(id);
    const index = Array.prototype.indexOf.call(sheet.cssRules, rule);
    if (index >= 0) sheet.deleteRule(index);
  }

  function clearLayer() {
    if (!sheet) return;
    while (sheet.cssRules.length) sheet.deleteRule(sheet.cssRules.length - 1);
    rules.clear();
  }

  // --- Memory ----------------------------------------------------------------

  function remember(id, url, full, revoke) {
    const previous = photos.get(id);
    if (previous && previous.revoke && previous.url !== url) URL.revokeObjectURL(previous.url);
    photos.delete(id);
    const entry = { url, full, revoke };
    photos.set(id, entry);
    while (photos.size > CONFIG.MEMORY_LIMIT) {
      const [oldestId, oldest] = photos.entries().next().value;
      photos.delete(oldestId);
      unpaint(oldestId);
      if (oldest.revoke) URL.revokeObjectURL(oldest.url);
    }
    return entry;
  }

  // --- Visibility -------------------------------------------------------------

  function startObserving() {
    if (!intersection) {
      intersection = new IntersectionObserver(onIntersect, { rootMargin: CONFIG.VIEWPORT_MARGIN });
    }
    if (!mutation) {
      mutation = new MutationObserver(onMutations);
      mutation.observe(document.body, { childList: true, subtree: true });
    }
    observeTree(document.body);
  }

  function stopObserving() {
    if (mutation) mutation.disconnect();
    if (intersection) intersection.disconnect();
    mutation = null;
    intersection = null;
    tracked.clear();
  }

  function onMutations(records) {
    for (const record of records) {
      record.addedNodes.forEach(observeTree);
      record.removedNodes.forEach(forgetTree);
    }
  }

  function observeTree(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.hasAttribute(ATTRIBUTE)) observeElement(node);
    node.querySelectorAll(`[${ATTRIBUTE}]`).forEach(observeElement);
  }

  function forgetTree(node) {
    if (!node || node.nodeType !== 1 || !intersection) return;
    const forget = (element) => {
      const id = element.getAttribute(ATTRIBUTE);
      const set = tracked.get(id);
      if (!set || !set.delete(element)) return;
      intersection.unobserve(element);
      if (!set.size) tracked.delete(id);
    };
    if (node.hasAttribute(ATTRIBUTE)) forget(node);
    node.querySelectorAll(`[${ATTRIBUTE}]`).forEach(forget);
  }

  function observeElement(element) {
    const id = element.getAttribute(ATTRIBUTE);
    if (!intersection || !wantsPhoto(id)) return;
    let set = tracked.get(id);
    if (!set) {
      set = new Set();
      tracked.set(id, set);
    }
    if (set.has(element)) return;
    set.add(element);
    intersection.observe(element);
  }

  function onIntersect(entries) {
    entries.forEach((entry) => {
      visibility.set(entry.target, entry.isIntersecting);
      if (entry.isIntersecting) enqueue(entry.target.getAttribute(ATTRIBUTE));
    });
  }

  function isVisible(id) {
    const set = tracked.get(id);
    if (!set) return false;
    for (const element of set) {
      if (element.isConnected && visibility.get(element)) return true;
    }
    return false;
  }

  function untrack(id) {
    const set = tracked.get(id);
    if (!set) return;
    if (intersection) set.forEach((element) => intersection.unobserve(element));
    tracked.delete(id);
  }

  // --- Queue --------------------------------------------------------------------

  function wantsPhoto(id) {
    if (mode !== MODES.FULL || !id || !descriptors.has(id)) return false;
    const known = photos.get(id);
    if (known && known.full) return false;
    const failedAt = failures.get(id);
    return !(failedAt && Date.now() - failedAt < CONFIG.RETRY_AFTER);
  }

  function enqueue(id) {
    if (queued.has(id) || !wantsPhoto(id)) return;
    queued.add(id);
    queue.push(id);
    pump();
  }

  function clearQueue() {
    queue.length = 0;
    queued.clear();
    if (pumpTimer) clearTimeout(pumpTimer);
    pumpTimer = null;
  }

  function pump() {
    if (pumpTimer || active >= CONFIG.CONCURRENCY) return;

    // The most recently seen photo first; one that left the screen while
    // waiting is dropped and queued again when it comes back.
    let id = null;
    while (queue.length) {
      const candidate = queue.pop();
      queued.delete(candidate);
      if (wantsPhoto(candidate) && isVisible(candidate)) {
        id = candidate;
        break;
      }
    }
    if (id == null) return;

    const now = Date.now();
    const wait = Math.max(pausedUntil - now, lastStart + CONFIG.REQUEST_SPACING - now, 0);
    if (wait > 0) {
      queue.push(id);
      queued.add(id);
      pumpTimer = setTimeout(() => {
        pumpTimer = null;
        pump();
      }, wait);
      return;
    }

    lastStart = now;
    active += 1;
    fetchPhoto(id).finally(() => {
      active -= 1;
      pump();
    });
    pump();
  }

  async function fetchPhoto(id) {
    const descriptor = descriptors.get(id);
    if (!descriptor) return;
    // Through the session the descriptor came with (see `attributesFor`).
    const { session_id: sessionId, ...media } = descriptor;
    if (!sessionId) return;

    try {
      const response = await WebSocketManager.downloadMedia(sessionId, {
        media,
        thumbSize: 'small',
      });
      const result = (response && response.result) || response || {};
      if (result.success === false) throw new Error(result.error || 'Photo download failed');

      let url = null;
      let revoke = false;
      if (result.data) {
        url = URL.createObjectURL(MediaUtils.base64ToBlob(result.data, result.mime || 'image/jpeg'));
        revoke = true;
      } else if (result.media_url) {
        url = result.media_url;
      }
      if (!url) throw new Error('Photo download returned no bytes');

      // The mode may have changed while the request was out.
      remember(id, url, true, revoke);
      failures.delete(id);
      untrack(id);
      if (mode === MODES.FULL) paint(id, url);
    } catch (error) {
      const wait = floodWaitOf(error);
      if (wait) {
        // Telegram asked to slow down: the whole queue waits it out, and
        // this photo is tried again when it is next on screen.
        pausedUntil = Date.now() + wait * 1000;
      } else {
        failures.set(id, Date.now());
        untrack(id);
      }
      if (CONSTANTS.APP.DEBUG) console.warn('🖼️ Profile photo not loaded:', id, error && error.message);
    }
  }

  /** Seconds the server asked to wait before trying again, if it did. */
  function floodWaitOf(error) {
    if (typeof ErrorPresenter === 'undefined') return null;
    const info = ErrorPresenter.describe(error);
    return info.kind === ErrorPresenter.KINDS.RATE_LIMIT && info.retryAfter > 0 ? info.retryAfter : null;
  }

  return {
    MODES,
    init,
    getMode,
    setMode,
    attributesFor,
  };
})();

if (typeof window !== 'undefined') {
  window.AvatarLoader = AvatarLoader;
}
