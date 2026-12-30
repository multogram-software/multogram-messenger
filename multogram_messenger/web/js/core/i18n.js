/**
 * Messenger - Internationalization (i18n)
 *
 * Translations live in `/i18n/<lang>.json` and are loaded asynchronously
 * on demand. The current language is fetched on `init()`; switching to
 * another language lazily fetches its bundle and caches it. The chosen
 * language is kept in the application state (`StateStore`).
 *
 * Public API:
 *   await I18n.init({ language })     → load host/saved/browser language
 *   await I18n.setLanguage(lang)      → switch language (lazy fetch)
 *   I18n.t('key.path', { params })    → translate
 *   I18n.applyLanguage()              → re-render all [data-i18n] DOM
 *
 * HTML conventions:
 *   <span data-i18n="messages.send">Send</span>
 *   <input data-i18n="dialogs.search" placeholder="Search">
 *   <button data-i18n-tooltip="modals.close" data-tooltip="Close">…</button>
 */
const I18n = {
  // Current language (defaults to en until init() resolves the saved value).
  current: 'en',

  // Available languages (label shown in language picker).
  availableLanguages: {
    en: 'English',
    ru: 'Русский',
  },

  // Loaded translation bundles keyed by language code. Filled lazily.
  translations: {},

  // In-flight fetch promises, keyed by language code, used to dedupe
  // concurrent `setLanguage()` / `loadLanguage()` calls.
  _pending: {},

  // Base URL for translation bundles. Resolved relative to the page so
  // both Electron (file://) and HTTP serving work.
  baseUrl: 'i18n',

  /**
   * Initialize i18n system. Resolves once the active language bundle
   * has been fetched and applied to the DOM.
   *
   * @param {{language?: string}} [options] - `language` is the one the
   *   embedding host asked for in the handshake; it outranks the saved one.
   */
  async init(options = {}) {
    // Resolve the startup language in three steps:
    //
    //   1. An explicit choice — the language the embedding host asked for,
    //      else the user's own saved preference. If it names a bundle we
    //      ship, it wins outright.
    //   2. An explicit choice we cannot honour (the host interface offers more
    //      languages than the messenger ships bundles for — `uk`, `zh`, `hi`)
    //      falls back to English, NOT to the browser locale. Guessing from the
    //      browser here would silently contradict a deliberate choice: a
    //      Ukrainian interface on a Russian-locale machine would open the
    //      messenger in Russian, which nobody asked for.
    //   3. Only with no explicit choice at all is the browser locale a
    //      reasonable guess.
    let lang = 'en';
    const requested = options.language || this.readSavedLanguage();
    if (requested) {
      if (this.availableLanguages[requested]) {
        lang = requested;
      } else {
        console.warn(
          `[i18n] Requested language '${requested}' has no bundle — falling back to English. `
          + `Available: ${Object.keys(this.availableLanguages).join(', ')}`
        );
      }
    } else {
      const browserLang = (navigator.language || 'en').slice(0, 2);
      if (this.availableLanguages[browserLang]) lang = browserLang;
    }

    this.current = lang;

    // Fetch the active language eagerly so the first paint already has
    // translations. English is fetched alongside as a fallback bundle.
    await this.loadLanguage(lang);
    if (lang !== 'en') {
      // Fallback bundle is loaded in the background; never blocks.
      this.loadLanguage('en').catch(() => {});
    }

    this.applyLanguage();

    if (typeof CONSTANTS !== 'undefined' && CONSTANTS.APP && CONSTANTS.APP.DEBUG) {
      console.log(`🌐 i18n initialized with language: ${this.current}`);
    }
  },

  /** The language the user chose earlier, or null when there is none. */
  readSavedLanguage() {
    if (typeof StateStore === 'undefined') return null;
    return StateStore.get(CONSTANTS.STATE_KEYS.LANGUAGE, null);
  },

  /** Remember the language the user switched to. */
  saveLanguage(language) {
    if (typeof StateStore === 'undefined') return;
    StateStore.set(CONSTANTS.STATE_KEYS.LANGUAGE, language);
  },

  /**
   * Lazy-load a language bundle. Returns the cached bundle if already
   * loaded, otherwise dedupes concurrent fetches via `_pending`.
   * Failures resolve to an empty object so the caller never throws —
   * `t()` will fall back to English (or the key) automatically.
   */
  loadLanguage(lang) {
    if (this.translations[lang]) {
      return Promise.resolve(this.translations[lang]);
    }
    if (this._pending[lang]) {
      return this._pending[lang];
    }

    const url = `${this.baseUrl}/${lang}.json`;
    const promise = fetch(url, { cache: 'no-cache' })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => {
        this.translations[lang] = data || {};
        delete this._pending[lang];
        return this.translations[lang];
      })
      .catch((error) => {
        console.warn(`i18n: failed to load ${url}:`, error);
        this.translations[lang] = this.translations[lang] || {};
        delete this._pending[lang];
        return this.translations[lang];
      });

    this._pending[lang] = promise;
    return promise;
  },

  /**
   * Translate a key. Falls back to English, then returns the key itself
   * when nothing matches. Synchronous — translation bundles must be
   * loaded ahead of time via `init()` / `setLanguage()`.
   */
  t(key, params = {}) {
    if (!key) return '';
    const direct = this._lookup(this.translations[this.current], key);
    if (typeof direct === 'string') return this.interpolate(direct, params);

    if (this.current !== 'en') {
      const fallback = this._lookup(this.translations.en, key);
      if (typeof fallback === 'string') return this.interpolate(fallback, params);
    }
    return key;
  },

  /**
   * Internal helper: walk a dotted key path through a translation tree
   * and return the leaf string (or `undefined` when missing).
   */
  _lookup(tree, key) {
    if (!tree || typeof tree !== 'object') return undefined;
    const keys = key.split('.');
    let node = tree;
    for (const k of keys) {
      if (node && typeof node === 'object' && k in node) {
        node = node[k];
      } else {
        return undefined;
      }
    }
    return node;
  },

  /**
   * Substitute `{name}` placeholders with values from `params`.
   */
  interpolate(str, params) {
    if (!params || typeof str !== 'string') return str;
    return str.replace(/\{(\w+)\}/g, (match, key) => (
      Object.prototype.hasOwnProperty.call(params, key) ? params[key] : match
    ));
  },

  /**
   * Switch to another language. Lazily fetches the bundle, persists
   * the choice, then re-renders all `[data-i18n]` / `[data-i18n-tooltip]`
   * elements.
   */
  async setLanguage(language) {
    if (!this.availableLanguages[language]) {
      console.warn(`Language '${language}' is not available`);
      return;
    }
    if (language === this.current && this.translations[language]) {
      return;
    }

    await this.loadLanguage(language);
    this.current = language;
    this.saveLanguage(language);

    this.applyLanguage();

    window.dispatchEvent(new CustomEvent('languageChanged', { detail: { language } }));

    if (typeof CONSTANTS !== 'undefined' && CONSTANTS.APP && CONSTANTS.APP.DEBUG) {
      console.log(`🌐 Language changed to: ${language}`);
    }
  },

  getCurrentLanguage() {
    return this.current;
  },

  getAvailableLanguages() {
    return this.availableLanguages;
  },

  /**
   * Apply the active language to <html> and all annotated DOM nodes.
   */
  applyLanguage() {
    document.documentElement.lang = this.current;
    document.documentElement.dir = this.isRTL(this.current) ? 'rtl' : 'ltr';
    this.updateElementsWithI18n();
  },

  isRTL(lang) {
    return ['ar', 'he', 'fa', 'ur'].includes(lang);
  },

  /**
   * Re-render all i18n-annotated DOM. Intended for call after a
   * language change or after appending freshly-built markup that
   * already carries `data-i18n` attributes — this is what keeps
   * dynamically-rendered UI in sync with the active locale.
   *
   *   <element data-i18n="key.path">              → textContent
   *   <element data-i18n-html="key.path">         → innerHTML (trusted)
   *   <element data-i18n-attr="title:key,…">      → arbitrary attrs
   *   <input data-i18n-placeholder="key.path">    → placeholder
   *   <input data-i18n-value="key.path">          → value
   *   <element data-i18n-aria-label="key.path">   → aria-label
   *   <element data-i18n-tooltip="key.path">      → data-tooltip
   */
  updateElementsWithI18n(root) {
    const scope = root && root.querySelectorAll ? root : document;

    // Standard text content nodes.
    scope.querySelectorAll('[data-i18n]').forEach((element) => {
      const key = element.getAttribute('data-i18n');
      if (!key) return;
      const params = this._readParams(element);
      const translation = this.t(key, params);
      if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
        if (element.hasAttribute('placeholder')) {
          element.placeholder = translation;
        } else {
          element.value = translation;
        }
      } else {
        element.textContent = translation;
      }
    });

    // Innerhtml (use sparingly — translations may include simple markup).
    scope.querySelectorAll('[data-i18n-html]').forEach((element) => {
      const key = element.getAttribute('data-i18n-html');
      if (!key) return;
      element.innerHTML = this.t(key, this._readParams(element));
    });

    // Tooltip attribute kept in sync with active language.
    scope.querySelectorAll('[data-i18n-tooltip]').forEach((element) => {
      const key = element.getAttribute('data-i18n-tooltip');
      if (!key) return;
      element.setAttribute('data-tooltip', this.t(key, this._readParams(element)));
    });

    // Placeholder.
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((element) => {
      const key = element.getAttribute('data-i18n-placeholder');
      if (!key) return;
      element.setAttribute('placeholder', this.t(key, this._readParams(element)));
    });

    // Value (e.g. button[type=submit]).
    scope.querySelectorAll('[data-i18n-value]').forEach((element) => {
      const key = element.getAttribute('data-i18n-value');
      if (!key) return;
      element.value = this.t(key, this._readParams(element));
    });

    // aria-label.
    scope.querySelectorAll('[data-i18n-aria-label]').forEach((element) => {
      const key = element.getAttribute('data-i18n-aria-label');
      if (!key) return;
      element.setAttribute('aria-label', this.t(key, this._readParams(element)));
    });

    // title attribute.
    scope.querySelectorAll('[data-i18n-title]').forEach((element) => {
      const key = element.getAttribute('data-i18n-title');
      if (!key) return;
      element.setAttribute('title', this.t(key, this._readParams(element)));
    });

    // Generic attribute mapping: data-i18n-attr="title:key.path,aria-label:key.path"
    scope.querySelectorAll('[data-i18n-attr]').forEach((element) => {
      const spec = element.getAttribute('data-i18n-attr');
      if (!spec) return;
      const params = this._readParams(element);
      spec.split(',').forEach((pair) => {
        const [attr, key] = pair.split(':').map((p) => p && p.trim());
        if (!attr || !key) return;
        element.setAttribute(attr, this.t(key, params));
      });
    });
  },

  /**
   * Translate a freshly-built DOM subtree before insertion. Useful for
   * dynamically generated markup so users never see the raw key.
   */
  translateTree(node) {
    if (!node) return node;
    this.updateElementsWithI18n(node);
    return node;
  },

  /**
   * Update an element's text AND tag it with the active translation
   * key, so a future language switch re-renders to the same logical
   * string instead of clobbering it with whatever literal was baked
   * into the markup.
   *
   * Use this for JS-managed text nodes that hold translated content
   * (status messages, hints, subtitles) — anything where the content
   * is a translation of a key, not raw user data.
   *
   *   I18n.setText(el, 'launcher.add_title');
   *   I18n.setText(el, 'time.minutes_ago', { count: 5 });
   *   I18n.setText(el, null);  // detach key + clear marker
   */
  setText(element, key, params) {
    if (!element) return;
    if (key) {
      element.setAttribute('data-i18n', key);
      if (params && typeof params === 'object' && Object.keys(params).length > 0) {
        element.setAttribute('data-i18n-params', JSON.stringify(params));
      } else {
        element.removeAttribute('data-i18n-params');
      }
      element.textContent = this.t(key, params || {});
    } else {
      element.removeAttribute('data-i18n');
      element.removeAttribute('data-i18n-params');
    }
  },

  /**
   * Translate an HTML string before injection: parses, applies i18n,
   * and returns the resulting string. Lets callers keep their existing
   * `innerHTML = ...` flow without a separate DOM walk.
   */
  translateHtml(html) {
    if (typeof html !== 'string' || !html.includes('data-i18n')) return html;
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    this.updateElementsWithI18n(tpl.content);
    return tpl.innerHTML;
  },

  _readParams(element) {
    const raw = element.getAttribute('data-i18n-params');
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch (_) {
      return {};
    }
  },

  /**
   * BCP 47 tag for the active language, used by every `Intl`
   * consumer in the client. Language codes whose tag differs from
   * the code itself are listed in `DateFormatter.LOCALES`, the single
   * table both services read.
   */
  getLocale() {
    if (typeof DateFormatter !== 'undefined' && DateFormatter.LOCALES) {
      return DateFormatter.LOCALES[this.current] || this.current || 'en-US';
    }
    return this.current === 'ru' ? 'ru-RU' : 'en-US';
  },

  formatNumber(number, options = {}) {
    return new Intl.NumberFormat(this.getLocale(), options).format(number);
  },

  /**
   * A counter in Telegram's short form, the same in every language:
   * exact below 10 000, then thousands (`12.3K`) and millions (`1.2M`)
   * with one decimal, truncated rather than rounded so a counter never
   * shows more than it holds.
   */
  formatShortCount(number) {
    const value = Math.trunc(Number(number) || 0);
    const abs = Math.abs(value);
    const shorten = (divider, suffix) => {
      const tenths = Math.floor(abs / (divider / 10));
      const whole = Math.floor(tenths / 10);
      const fraction = tenths % 10;
      return (value < 0 ? '-' : '') + whole + (fraction ? '.' + fraction : '') + suffix;
    };
    if (abs >= 1000000) return shorten(1000000, 'M');
    if (abs >= 10000) return shorten(1000, 'K');
    return String(value);
  },

  formatDate(date, options = {}) {
    const dateObj = date instanceof Date ? date : new Date(date);
    return new Intl.DateTimeFormat(this.getLocale(), options).format(dateObj);
  },

  /**
   * Format relative time (e.g., "2 minutes ago"). Thin alias over the
   * `DateFormatter` service so callers holding an `I18n` reference
   * don't need a second import-equivalent.
   */
  formatRelativeTime(date) {
    return DateFormatter.relativeTime(date);
  },

  /**
   * Pluralize text based on count. Translation keys are expected at
   * `${baseKey}.one|few|many|other` depending on language.
   */
  pluralize(count, baseKey) {
    return this.t(this.pluralKey(count, baseKey), { count });
  },

  /**
   * The plural-form key for `count` under `baseKey` in the active
   * language — for callers that format the number themselves
   * (`I18n.t(I18n.pluralKey(n, key), { count: I18n.formatNumber(n) })`).
   */
  pluralKey(count, baseKey) {
    if (this.current === 'ru') {
      const mod10 = count % 10;
      const mod100 = count % 100;
      if (mod10 === 1 && mod100 !== 11) return `${baseKey}.one`;
      if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return `${baseKey}.few`;
      return `${baseKey}.many`;
    }
    return count === 1 ? `${baseKey}.one` : `${baseKey}.other`;
  },

  /**
   * Add new translations programmatically (used for runtime patching
   * or tests). Deep-merges into the existing bundle.
   */
  addTranslations(language, translations) {
    if (!this.translations[language]) this.translations[language] = {};
    if (typeof Utils !== 'undefined' && Utils.deepMerge) {
      this.translations[language] = Utils.deepMerge(this.translations[language], translations);
    } else {
      Object.assign(this.translations[language], translations);
    }
  },

  hasTranslation(key, language = this.current) {
    return typeof this._lookup(this.translations[language], key) === 'string';
  },
};

if (typeof window !== 'undefined') {
  window.I18n = I18n;
}
