/**
 * Modals Component
 *
 * Shared modal lifecycle (show / hide / backdrop / escape) plus the
 * concrete settings-modal wiring. The settings panel keeps its
 * preferences in the application state (`StateStore`, key
 * `STATE_KEYS.SETTINGS`) and emits a
 * `settings-changed` DOM event so other components (the media
 * loader, the emoji processor, the i18n service) can react without
 * direct coupling.
 *
 * Cache management is part of the settings modal: it surfaces the
 * backend cache stats from `get_cache_info` and exposes a clear
 * action that calls `clear_cache` (downloads bucket) plus the
 * client-side blob revocation via `MediaCache.clearAll`.
 */
const ModalsComponent = (function () {
  const activeModals = new Set();

  // Per-modal exit-transition handles so a rapid show→hide→show doesn't
  // leave a stuck `.hidden` class or skip the fade-out animation.
  const exitState = new Map();
  // Safety net for the exit transition. The real signal is the scrim's
  // `opacity` transitionend; this only fires when the transition never
  // runs at all (reduced motion, throttled background tab).
  const HIDE_TRANSITION_MS = 260;

  const MODALS = {
    'settings-modal': {
      id: 'settings-modal',
      closeBtn: 'settings-close',
      saveBtn: 'settings-save',
    },
  };

  // `language` and `theme` default to null — meaning "follow the application"
  // — rather than to concrete values. They are the only two settings the panel
  // shares ownership of: the app resolves both at boot (host handshake config,
  // then persisted preference, then browser locale / system scheme) long
  // before this panel initialises. Giving them literal defaults made
  // `applySettings` unable to tell "the user picked English" from "nobody has
  // ever opened this panel", so a fresh profile silently forced en/dark over
  // whatever the app had just resolved — the settings panel overwrote the
  // host's language on every single launch.
  const DEFAULT_SETTINGS = {
    language: null,
    theme: null,
    playAnimatedEmoji: true,
    playAnimatedStickers: true,
    autoLoadMedia: true,
    loadOnIntersection: true,
    listThumbSize: 'small',
    // Profile photos: 'off' | 'preview' | 'full' (see AvatarLoader). Off
    // unless chosen: photos cost a request each.
    avatarMode: 'off',
    // Stories bar above the chat list and story rings around avatars.
    showStories: true,
    // Name of the microphone for voice messages ('' — the system's) and the language to
    // expect in speech ('auto' — read off the chat). See SpeechSettings.
    microphone: '',
    speechLanguage: 'auto',
    cacheAutoClearMode: 'never',
    cacheAutoClearMinutes: 30,
  };

  // Auto-clear scheduling state. Tracked at module level so a
  // re-schedule (settings save) cancels any in-flight timer cleanly.
  const AUTO_CLEAR_KEY = CONSTANTS.STATE_KEYS.CACHE_CLEARED_AT;
  const AUTO_CLEAR_MIN_MINUTES = 1;
  const AUTO_CLEAR_MAX_MINUTES = 10080; // 7 days — well under setTimeout's 24.8d ceiling.
  let autoClearTimer = null;

  function cancelExitTransition(modalId) {
    const pending = exitState.get(modalId);
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.modalElement) {
      pending.modalElement.removeEventListener('transitionend', pending.onEnd);
    }
    exitState.delete(modalId);
  }

  function showModal(modalId) {
    const modalElement = document.getElementById(modalId);
    if (!modalElement) {
      console.error(`Modal "${modalId}" not found`);
      return;
    }
    // Reopening mid-exit: clear the pending hide so we don't fight the
    // class toggles while the animation is still running.
    cancelExitTransition(modalId);

    activeModals.add(modalId);
    modalElement.classList.remove('hidden');
    document.body.classList.add('modal-open');

    // Two rAFs: the first commits `display: flex` (after `.hidden`
    // removal), the second triggers the opacity/transform transition.
    // A single frame is usually enough but the second guards against
    // browsers that batch style recalcs after layout.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        modalElement.classList.add('modal-show');
      });
    });

    document.dispatchEvent(new CustomEvent('modal-shown', { detail: { modalId } }));

    // A modal names its own focus target with `data-autofocus` (a
    // read-only summary focuses itself rather than its first row);
    // otherwise the first field or button takes it.
    setTimeout(() => {
      const target = modalElement.querySelector('[data-autofocus]')
        || modalElement.querySelector('input, textarea, button:not(.modal-close)');
      if (target) target.focus();
    }, 100);
  }

  function hideModal(modalId) {
    const modalElement = document.getElementById(modalId);
    if (!modalElement) return;
    if (!activeModals.has(modalId) && !modalElement.classList.contains('modal-show')) {
      return;
    }
    activeModals.delete(modalId);

    // Announced as the close starts, so a modal can undo a live preview
    // while it fades out rather than after it has gone.
    document.dispatchEvent(new CustomEvent('modal-hiding', { detail: { modalId } }));

    // If we never finished entering (or are already exiting), force-
    // commit the hidden state synchronously so nothing flickers.
    if (!modalElement.classList.contains('modal-show')) {
      cancelExitTransition(modalId);
      modalElement.classList.add('hidden');
      if (activeModals.size === 0) {
        document.body.classList.remove('modal-open');
      }
      document.dispatchEvent(new CustomEvent('modal-hidden', { detail: { modalId } }));
      return;
    }

    modalElement.classList.remove('modal-show');

    const finalize = () => {
      cancelExitTransition(modalId);
      // Guard against a race where showModal was called between hide
      // and finalize — `modal-show` would be back, and we must not
      // re-hide.
      if (modalElement.classList.contains('modal-show')) return;
      modalElement.classList.add('hidden');
      if (activeModals.size === 0) {
        document.body.classList.remove('modal-open');
      }
      document.dispatchEvent(new CustomEvent('modal-hidden', { detail: { modalId } }));
    };

    // Listen for the scrim's opacity transition. It bubbles to the modal
    // root, so one listener covers the whole card — and the scrim is the
    // right element to watch: the root itself no longer animates, because
    // an animated `opacity` there would break the scrim's blur (see
    // `css/modals.css`). The timer above is the safety net.
    const backdrop = modalElement.querySelector('.modal-backdrop');
    const onEnd = (event) => {
      if (event.propertyName !== 'opacity') return;
      if (backdrop ? event.target !== backdrop : event.target !== modalElement) return;
      finalize();
    };
    modalElement.addEventListener('transitionend', onEnd);
    const timer = setTimeout(finalize, HIDE_TRANSITION_MS);
    exitState.set(modalId, { modalElement, onEnd, timer });
  }

  function hideAllModals() {
    Array.from(activeModals).forEach(hideModal);
  }

  function setupModal(modal) {
    const { id, closeBtn, cancelBtn, saveBtn } = modal;
    const modalElement = document.getElementById(id);
    if (!modalElement) return;

    if (closeBtn) {
      const el = document.getElementById(closeBtn);
      if (el) el.addEventListener('click', () => hideModal(id));
    }
    if (cancelBtn) {
      const el = document.getElementById(cancelBtn);
      if (el) el.addEventListener('click', () => hideModal(id));
    }
    if (saveBtn) {
      const el = document.getElementById(saveBtn);
      if (el) {
        el.addEventListener('click', () => {
          document.dispatchEvent(new CustomEvent('modal-save', { detail: { modalId: id } }));
          hideModal(id);
        });
      }
    }

    const backdrop = modalElement.querySelector('.modal-backdrop');
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) hideModal(id);
      });
    }
    modalElement.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') hideModal(id);
    });
  }

  /**
   * Wire the settings modal — language / theme / emoji / media /
   * cache. Cache stats are refreshed on every open.
   */
  function setupSettingsModal() {
    const languageSelect = document.getElementById('language-select');
    const themeSelect = document.getElementById('theme-select');
    const animatedEmojiCheckbox = document.getElementById('play-animated-emoji');
    const animatedStickersCheckbox = document.getElementById('play-animated-stickers');
    const autoLoadCheckbox = document.getElementById('auto-load-media');
    const loadOnIntersectionCheckbox = document.getElementById('load-on-intersection');
    const listThumbSelect = document.getElementById('list-thumb-size');
    const avatarModeSelect = document.getElementById('avatar-mode');
    const showStoriesCheckbox = document.getElementById('show-stories');
    const cacheRefreshBtn = document.getElementById('cache-refresh-btn');
    const cacheClearBtn = document.getElementById('cache-clear-btn');
    const autoClearModeSelect = document.getElementById('cache-auto-clear-mode');
    const autoClearCustomInput = document.getElementById('cache-auto-clear-custom');

    if (languageSelect) {
      languageSelect.addEventListener('change', () => {
        if (typeof I18n !== 'undefined' && I18n.setLanguage) {
          // setLanguage is async in the JSON-loaded i18n; fire-and-forget
          // since the UI is re-rendered inside applyLanguage().
          Promise.resolve(I18n.setLanguage(languageSelect.value)).catch((error) => {
            console.warn('Failed to switch language:', error);
          });
        }
      });
    }
    if (themeSelect) {
      themeSelect.addEventListener('change', () => {
        document.documentElement.setAttribute('data-theme', themeSelect.value);
      });
    }

    if (cacheRefreshBtn) {
      cacheRefreshBtn.addEventListener('click', () => {
        refreshCacheStats(true);
      });
    }
    if (cacheClearBtn) {
      cacheClearBtn.addEventListener('click', async () => {
        await handleClearCache();
      });
    }

    if (autoClearModeSelect) {
      autoClearModeSelect.addEventListener('change', updateAutoClearCustomVisibility);
    }

    // Theme and language preview live while the panel is open; everything
    // else waits for Save. `opened` is what the app showed when the panel
    // opened: a close without Save puts it back, and every opening starts
    // from the saved settings — the panel never shows a choice that is not
    // in effect.
    let opened = null;
    document.addEventListener('modal-shown', (e) => {
      if (e.detail.modalId !== 'settings-modal' || opened) return;
      opened = {
        theme: document.documentElement.getAttribute('data-theme') || 'dark',
        language: (typeof I18n !== 'undefined' && I18n.current) || null,
      };
      fillSettingsControls(loadSettings());
    });
    document.addEventListener('modal-hiding', (e) => {
      if (e.detail.modalId !== 'settings-modal' || !opened) return;
      const previous = opened;
      opened = null;
      revertPreview(previous);
    });

    document.addEventListener('modal-save', (e) => {
      if (e.detail.modalId !== 'settings-modal') return;
      // Saved: the previews are kept.
      opened = null;
      const settings = {
        // Saving IS the explicit choice, so these two record a concrete value
        // rather than the null "follow the application" default. With the
        // control missing they fall back to what the app is currently showing —
        // never to a hardcoded en/dark, which would turn an unrelated save into
        // a silent language or theme change.
        language: languageSelect
          ? languageSelect.value
          : ((typeof I18n !== 'undefined' && I18n.current) || null),
        theme: themeSelect
          ? themeSelect.value
          : (document.documentElement.getAttribute('data-theme') || null),
        playAnimatedEmoji: animatedEmojiCheckbox
          ? animatedEmojiCheckbox.checked
          : DEFAULT_SETTINGS.playAnimatedEmoji,
        playAnimatedStickers: animatedStickersCheckbox
          ? animatedStickersCheckbox.checked
          : DEFAULT_SETTINGS.playAnimatedStickers,
        autoLoadMedia: autoLoadCheckbox ? autoLoadCheckbox.checked : DEFAULT_SETTINGS.autoLoadMedia,
        loadOnIntersection: loadOnIntersectionCheckbox
          ? loadOnIntersectionCheckbox.checked
          : DEFAULT_SETTINGS.loadOnIntersection,
        listThumbSize: listThumbSelect ? listThumbSelect.value : DEFAULT_SETTINGS.listThumbSize,
        avatarMode: avatarModeSelect ? avatarModeSelect.value : DEFAULT_SETTINGS.avatarMode,
        showStories: showStoriesCheckbox ? showStoriesCheckbox.checked : DEFAULT_SETTINGS.showStories,
        ...(typeof SpeechSettings !== 'undefined' ? SpeechSettings.values() : {}),
        cacheAutoClearMode: autoClearModeSelect ? autoClearModeSelect.value : DEFAULT_SETTINGS.cacheAutoClearMode,
        cacheAutoClearMinutes: clampCustomMinutes(
          autoClearCustomInput ? autoClearCustomInput.value : DEFAULT_SETTINGS.cacheAutoClearMinutes
        ),
      };
      saveSettings(settings);
      scheduleAutoClear(settings);
      document.dispatchEvent(new CustomEvent('settings-changed', { detail: settings }));
    });
  }

  function updateAutoClearCustomVisibility() {
    const select = document.getElementById('cache-auto-clear-mode');
    const row = document.getElementById('cache-auto-clear-custom-row');
    if (!select || !row) return;
    row.classList.toggle('hidden', select.value !== 'custom');
  }

  function clampCustomMinutes(raw) {
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return DEFAULT_SETTINGS.cacheAutoClearMinutes;
    if (parsed < AUTO_CLEAR_MIN_MINUTES) return AUTO_CLEAR_MIN_MINUTES;
    if (parsed > AUTO_CLEAR_MAX_MINUTES) return AUTO_CLEAR_MAX_MINUTES;
    return parsed;
  }

  /**
   * Resolve the configured interval to a millisecond count. Returns
   * `0` when auto-clear is disabled (mode `never` or invalid input).
   */
  function getAutoClearIntervalMs(settings) {
    const mode = (settings && settings.cacheAutoClearMode) || 'never';
    if (mode === 'never') return 0;
    let minutes;
    if (mode === 'custom') {
      minutes = clampCustomMinutes(settings.cacheAutoClearMinutes);
    } else {
      minutes = parseInt(mode, 10);
      if (!Number.isFinite(minutes) || minutes < AUTO_CLEAR_MIN_MINUTES) return 0;
      if (minutes > AUTO_CLEAR_MAX_MINUTES) minutes = AUTO_CLEAR_MAX_MINUTES;
    }
    return minutes * 60 * 1000;
  }

  /**
   * (Re)arm the auto-clear timer. Keeps a `last cleared` epoch in the
   * application state so the schedule survives reloads — on startup
   * we either fire immediately (overdue) or schedule the remainder
   * of the current window.
   */
  function scheduleAutoClear(settings) {
    if (autoClearTimer) {
      clearTimeout(autoClearTimer);
      autoClearTimer = null;
    }

    const interval = getAutoClearIntervalMs(settings);
    if (interval <= 0) return;

    const now = Date.now();
    const stored = Number(StateStore.get(AUTO_CLEAR_KEY, 0));
    let lastCleared;
    if (Number.isFinite(stored) && stored > 0 && stored <= now) {
      lastCleared = stored;
    } else {
      // No baseline yet, or the stored timestamp is in the future
      // (system clock changed). Reset to "now" so the next clear is
      // a full interval out, never sooner.
      lastCleared = now;
      StateStore.set(AUTO_CLEAR_KEY, lastCleared);
    }

    const elapsed = now - lastCleared;
    if (elapsed >= interval) {
      runAutoClear();
      return;
    }

    autoClearTimer = setTimeout(runAutoClear, Math.max(1000, interval - elapsed));
  }

  /**
   * Fire one auto-clear cycle: drop both in-memory blobs and the
   * on-disk download bucket, refresh the stats panel, and reschedule
   * for the next window. Failure does not stall the schedule —
   * we still bump the timestamp so a broken backend doesn't loop us
   * tight.
   */
  async function runAutoClear() {
    if (autoClearTimer) {
      clearTimeout(autoClearTimer);
      autoClearTimer = null;
    }

    try {
      if (typeof MediaCache !== 'undefined') {
        await MediaCache.clearAll();
      }
      if (typeof MediaLoaderUI !== 'undefined' && MediaLoaderUI.resetCache) {
        MediaLoaderUI.resetCache();
      }
      refreshCacheStats(false);
      if (CONSTANTS && CONSTANTS.APP && CONSTANTS.APP.DEBUG) {
        console.log('🧹 Cache auto-cleared');
      }
    } catch (error) {
      console.error('Auto cache clear failed:', error);
    }

    StateStore.set(AUTO_CLEAR_KEY, Date.now());

    scheduleAutoClear(loadSettings());
  }

  function saveSettings(settings) {
    try {
      StateStore.set(CONSTANTS.STATE_KEYS.SETTINGS, settings);
      Toast.success({ messageKey: 'notifications.settings_saved' });
    } catch (error) {
      console.error('Failed to save settings:', error);
      Toast.error({ messageKey: 'notifications.settings_save_failed' });
    }
  }

  function loadSettings() {
    const saved = StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, null);
    return Object.assign({}, DEFAULT_SETTINGS, saved && typeof saved === 'object' ? saved : {});
  }

  function applySettings(settings) {
    // Language and theme are PROJECTED from the app when the user has no saved
    // choice, and only IMPOSED on the app when they do. Reversing that — which
    // is what an unconditional write does — makes this panel stomp on the state
    // the app resolved at boot (see DEFAULT_SETTINGS).
    const liveTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const liveLanguage = (typeof I18n !== 'undefined' && I18n.current) || 'en';

    document.documentElement.setAttribute('data-theme', settings.theme || liveTheme);
    fillSettingsControls(settings);

    // Only switch when the user has a saved choice that differs from what the
    // app is already showing. Without the `settings.language` guard a profile
    // with no saved settings re-applied the panel's default on every boot; the
    // `!==` guard additionally stops a redundant bundle fetch and a spurious
    // `languageChanged` event when the two already agree.
    if (settings.language && settings.language !== liveLanguage
      && typeof I18n !== 'undefined' && I18n.setLanguage) {
      Promise.resolve(I18n.setLanguage(settings.language)).catch((error) => {
        console.warn('Failed to apply language from settings:', error);
      });
    }
  }

  /**
   * Project settings onto the panel's controls. Theme and language show the
   * saved choice, or what the app shows when there is none.
   */
  function fillSettingsControls(settings) {
    const effectiveTheme = settings.theme
      || document.documentElement.getAttribute('data-theme') || 'dark';
    const effectiveLanguage = settings.language
      || (typeof I18n !== 'undefined' && I18n.current) || 'en';

    const languageSelect = document.getElementById('language-select');
    if (languageSelect) languageSelect.value = effectiveLanguage;

    const themeSelect = document.getElementById('theme-select');
    if (themeSelect) themeSelect.value = effectiveTheme;

    const animatedEmojiCheckbox = document.getElementById('play-animated-emoji');
    if (animatedEmojiCheckbox) animatedEmojiCheckbox.checked = settings.playAnimatedEmoji !== false;

    const animatedStickersCheckbox = document.getElementById('play-animated-stickers');
    if (animatedStickersCheckbox) animatedStickersCheckbox.checked = settings.playAnimatedStickers !== false;

    const autoLoadCheckbox = document.getElementById('auto-load-media');
    if (autoLoadCheckbox) autoLoadCheckbox.checked = settings.autoLoadMedia !== false;

    const loadOnIntersectionCheckbox = document.getElementById('load-on-intersection');
    if (loadOnIntersectionCheckbox) {
      loadOnIntersectionCheckbox.checked = settings.loadOnIntersection !== false;
    }

    const listThumbSelect = document.getElementById('list-thumb-size');
    if (listThumbSelect && settings.listThumbSize) {
      listThumbSelect.value = settings.listThumbSize;
    }

    const avatarModeSelect = document.getElementById('avatar-mode');
    if (avatarModeSelect) {
      avatarModeSelect.value = settings.avatarMode || DEFAULT_SETTINGS.avatarMode;
    }

    const showStoriesCheckbox = document.getElementById('show-stories');
    if (showStoriesCheckbox) showStoriesCheckbox.checked = settings.showStories !== false;

    const autoClearModeSelect = document.getElementById('cache-auto-clear-mode');
    if (autoClearModeSelect) {
      autoClearModeSelect.value = settings.cacheAutoClearMode || DEFAULT_SETTINGS.cacheAutoClearMode;
    }
    const autoClearCustomInput = document.getElementById('cache-auto-clear-custom');
    if (autoClearCustomInput) {
      autoClearCustomInput.value = String(
        clampCustomMinutes(settings.cacheAutoClearMinutes != null
          ? settings.cacheAutoClearMinutes
          : DEFAULT_SETTINGS.cacheAutoClearMinutes)
      );
    }
    updateAutoClearCustomVisibility();

    // Programmatic `.value=` / `.checked=` writes don't fire any
    // events, so the custom controls won't see them on their own —
    // ask FormControls to re-project the underlying state.
    if (typeof FormControls !== 'undefined' && FormControls.sync) {
      FormControls.sync();
    }
  }

  /**
   * Put back the theme and language the app showed before the panel
   * previewed others (see `setupSettingsModal`).
   */
  function revertPreview(previous) {
    if (document.documentElement.getAttribute('data-theme') !== previous.theme) {
      document.documentElement.setAttribute('data-theme', previous.theme);
    }
    if (previous.language && typeof I18n !== 'undefined' && I18n.setLanguage
      && I18n.current !== previous.language) {
      Promise.resolve(I18n.setLanguage(previous.language)).catch((error) => {
        console.warn('Failed to restore the language:', error);
      });
    }
  }

  /**
   * Pull fresh cache stats from the backend and project them onto
   * the settings panel. `force=true` shows a transient "loading"
   * state on the values so the user has feedback when they hit
   * Refresh manually.
   */
  async function refreshCacheStats(force = false) {
    const diskCell = document.getElementById('cache-stats-disk');
    const countCell = document.getElementById('cache-stats-count');
    const memoryCell = document.getElementById('cache-stats-memory');
    if (!diskCell && !countCell && !memoryCell) return;

    if (force) {
      [diskCell, countCell, memoryCell].forEach((el) => el && (el.textContent = '…'));
    }

    try {
      const info = typeof MediaCache !== 'undefined' ? await MediaCache.info(false) : {};
      const downloads = (info && info.downloads) || {};
      const memory = typeof MediaCache !== 'undefined' ? MediaCache.stats() : { count: 0, bytes: 0 };
      const fmt = (typeof MediaUtils !== 'undefined' && MediaUtils.formatBytes)
        ? MediaUtils.formatBytes
        : (n) => `${n || 0} B`;

      if (diskCell) {
        const used = downloads.size_bytes || 0;
        const max = downloads.max_bytes || 0;
        diskCell.textContent = max > 0 ? `${fmt(used)} / ${fmt(max)}` : fmt(used);
      }
      if (countCell) {
        countCell.textContent = String(downloads.count || 0);
      }
      if (memoryCell) {
        memoryCell.textContent = `${memory.count} / ${fmt(memory.bytes)}`;
      }
    } catch (error) {
      console.warn('Cache info failed:', error);
      [diskCell, countCell, memoryCell].forEach((el) => el && (el.textContent = '—'));
    }
  }

  /**
   * Confirmation + clear flow. Drops both the in-memory blob URLs
   * and the on-disk download cache so the next render forces a
   * fresh fetch.
   */
  async function handleClearCache() {
    const confirmed = await Dialog.confirm(null, {
      titleKey: 'settings.cache_clear_confirm_title',
      messageKey: 'settings.cache_clear_confirm_message',
      okLabelKey: 'settings.cache_clear_confirm_ok',
      danger: true,
    });
    if (!confirmed) return;

    try {
      if (typeof MediaCache !== 'undefined') {
        await MediaCache.clearAll();
      }
      if (typeof MediaLoaderUI !== 'undefined' && MediaLoaderUI.resetCache) {
        MediaLoaderUI.resetCache();
      }
      // A manual clear counts as the start of the next auto-clear
      // window — otherwise the timer could fire moments later and
      // surprise the user.
      StateStore.set(AUTO_CLEAR_KEY, Date.now());
      scheduleAutoClear(loadSettings());
      Toast.success({ messageKey: 'notifications.cache_cleared' });
      refreshCacheStats(false);
    } catch (error) {
      console.error('Failed to clear cache:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.CLEAR_CACHE,
        titleKey: 'notifications.cache_clear_failed',
      });
    }
  }

  function setup() {
    Object.values(MODALS).forEach(setupModal);
    setupSettingsModal();

    const settings = loadSettings();
    applySettings(settings);
    scheduleAutoClear(settings);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activeModals.size > 0) {
        const lastModal = Array.from(activeModals).pop();
        hideModal(lastModal);
      }
    });

    const settingsBtn = document.getElementById('settings-btn');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
        showModal('settings-modal');
        // Don't block the modal open on the network round-trip;
        // the cache cells show "—" until the response lands.
        refreshCacheStats(false);
      });
    }

    console.log('⚙️ ModalsComponent initialized');
  }

  return {
    setup,
    showModal,
    hideModal,
    hideAllModals,
    getSettings: loadSettings,
    saveSettings,
    applySettings,
    refreshCacheStats,
    clearMediaCache: handleClearCache,
  };
})();
