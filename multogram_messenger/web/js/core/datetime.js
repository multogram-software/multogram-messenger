/**
 * Messenger - Date / Time Presentation
 *
 * Single source of truth for every human-readable date and time the
 * client paints. Two responsibilities:
 *
 *   1. **Formatting.** A small set of named styles (`clock`, `day`,
 *      `list`, `full`, `auto`, `relative`) rendered through `Intl`
 *      against the locale the active i18n language resolves to. No
 *      call site should reach for `toLocaleDateString` directly —
 *      that is what left date separators reading
 *      `Monday, August 17, 2026` in a Russian interface.
 *
 *   2. **Re-localization.** Formatted output is baked into text
 *      nodes, so a language switch has to repaint it. `bind()` writes
 *      the source timestamp and the chosen style onto the element as
 *      data attributes; `refresh()` walks those markers and re-renders
 *      them. The walk is wired to the `languageChanged` event, so
 *      every bound node follows the language for free.
 *
 * DOM contract (all attributes optional except `data-datetime`):
 *
 *   data-datetime          — Unix seconds (the source of truth)
 *   data-datetime-style    — style used for `textContent`
 *   data-datetime-title    — style used for the `title` attribute
 *   data-datetime-label    — i18n key rendered into `aria-label` with
 *                            the day label passed as `{date}`
 *
 * Usage:
 *   DateFormatter.clock(message.date)              → '14:05'
 *   DateFormatter.dayLabel(dayTimestampMs)         → 'Today'
 *   DateFormatter.bind(el, message.date, 'clock', { title: 'full' })
 *   DateFormatter.refresh(container)               → repaint subtree
 */
const DateFormatter = {
  // Language code → BCP 47 tag used for `Intl`. Languages absent from
  // the map fall through to the code itself, so adding a translation
  // bundle does not require touching this table for locales whose tag
  // matches their language code.
  LOCALES: {
    en: 'en-US',
    ru: 'ru-RU',
  },

  // `Intl.DateTimeFormat` instances are expensive to construct and are
  // rebuilt on every render otherwise. Keyed by `locale|style`.
  _formatters: new Map(),

  // Option sets per style. `day_full` is the absolute form of the
  // `day` style — the one used once the message is older than
  // yesterday.
  //
  // Clocks are pinned to `hourCycle: 'h23'` rather than the more
  // obvious `hour12: false`. The latter selects the locale's preferred
  // 24-hour cycle, and for `en-US` that is h24, which numbers midnight
  // as hour 24 — a message sent at 00:50 rendered as `24:50`.
  OPTIONS: {
    clock: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
    clock_seconds: { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' },
    day_full: { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
    day_short: { year: 'numeric', month: 'long', day: 'numeric' },
    day_month: { month: 'long', day: 'numeric' },
    weekday: { weekday: 'short' },
    list_day: { month: 'short', day: 'numeric' },
    list_year: { month: 'short', day: 'numeric', year: '2-digit' },
    full: { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  },

  // Styles `bind()` / `refresh()` accept. Maps the public style name
  // onto the method that renders it.
  STYLES: {
    clock: 'clock',
    day: 'dayLabel',
    list: 'listTime',
    full: 'fullDateTime',
    auto: 'autoTime',
    relative: 'relativeTime',
  },

  /**
   * BCP 47 tag for the active interface language. Falls back to
   * English when i18n has not initialised yet (splash-time renders).
   */
  locale() {
    const language = (typeof I18n !== 'undefined' && I18n.current) || 'en';
    return this.LOCALES[language] || language || 'en-US';
  },

  /**
   * Cached `Intl.DateTimeFormat` for a named option set in the active
   * locale. Invalid option sets degrade to the locale default rather
   * than throwing — a formatting helper must never break a render.
   */
  _formatter(style) {
    const locale = this.locale();
    const key = `${locale}|${style}`;
    let formatter = this._formatters.get(key);
    if (!formatter) {
      try {
        formatter = new Intl.DateTimeFormat(locale, this.OPTIONS[style] || {});
      } catch (_) {
        formatter = new Intl.DateTimeFormat(undefined, this.OPTIONS[style] || {});
      }
      this._formatters.set(key, formatter);
    }
    return formatter;
  },

  /**
   * Accept every timestamp shape the codebase passes around and
   * return a `Date` (or `null` when the value carries no date).
   *
   * Unix **seconds** is the wire format; `Date` objects and
   * millisecond epochs come from the grouping code, which works in
   * day-start milliseconds. The threshold discriminates the two: any
   * epoch below it, read as milliseconds, would land in 1970.
   */
  toDate(value) {
    if (value == null || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    const numeric = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    const MILLISECOND_THRESHOLD = 1e11; // ~1973 in ms, ~5138 in seconds
    const date = new Date(numeric < MILLISECOND_THRESHOLD ? numeric * 1000 : numeric);
    return Number.isNaN(date.getTime()) ? null : date;
  },

  /**
   * `HH:MM` clock. Used inside message bubbles, where the date
   * context already comes from the separator above the group.
   */
  clock(value, showSeconds = false) {
    const date = this.toDate(value);
    if (!date) return '';
    return this._formatter(showSeconds ? 'clock_seconds' : 'clock').format(date);
  },

  /**
   * Day label for date separators: `Today` / `Yesterday` for the two
   * most recent days, the full localized date beyond that.
   */
  dayLabel(value) {
    const date = this.toDate(value);
    if (!date) return '';

    const offset = this.dayOffset(date);
    if (offset === 0) return I18n.t('time.today');
    if (offset === 1) return I18n.t('time.yesterday');
    return this._formatter('day_full').format(date);
  },

  /**
   * Whole days between `date` and today, counted on calendar day
   * boundaries (not 24-hour spans) so "yesterday at 23:50" reads as
   * yesterday even at 00:10. Negative for future dates.
   */
  dayOffset(date) {
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const DAY_MS = 24 * 60 * 60 * 1000;
    return Math.round((startOfDay(new Date()) - startOfDay(date)) / DAY_MS);
  },

  /**
   * Dialog-list timestamp column: clock for today, day + month
   * within the current year, day + month + 2-digit year beyond it.
   */
  listTime(value) {
    const date = this.toDate(value);
    if (!date) return '';

    const now = new Date();
    if (this.dayOffset(date) === 0) return this._formatter('clock').format(date);
    if (date.getFullYear() === now.getFullYear()) return this._formatter('list_day').format(date);
    return this._formatter('list_year').format(date);
  },

  /**
   * A calendar day with no time attached (a birthday): day and month,
   * plus the year when it is known. Built from the parts rather than a
   * timestamp, so no time zone can move it to the neighbouring day.
   */
  calendarDay(day, month, year) {
    const d = Number(day);
    const m = Number(month);
    if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12)) return '';
    const y = Number(year);
    // A leap year stands in for a missing one, so 29 February renders.
    const date = new Date(y > 0 ? y : 2000, m - 1, d);
    return this._formatter(y > 0 ? 'day_short' : 'day_month').format(date);
  },

  /**
   * Absolute date + time. Used for hover titles where the visible
   * label is abbreviated.
   */
  fullDateTime(value) {
    const date = this.toDate(value);
    if (!date) return '';
    return this._formatter('full').format(date);
  },

  /**
   * Age-aware timestamp: clock inside the last day, weekday + clock
   * inside the last week, absolute date beyond that. This is the
   * general-purpose "when did this happen" label for lists that are
   * not the dialog list.
   */
  autoTime(value, showSeconds = false) {
    const date = this.toDate(value);
    if (!date) return '';

    const elapsed = Date.now() - date.getTime();
    const DAY_MS = 24 * 60 * 60 * 1000;
    const threshold = (typeof CONSTANTS !== 'undefined'
      && CONSTANTS.TIME_FORMATS
      && CONSTANTS.TIME_FORMATS.RELATIVE_THRESHOLD) || DAY_MS;

    if (elapsed < threshold) return this.clock(date, showSeconds);
    if (elapsed < 7 * DAY_MS) {
      return `${this._formatter('weekday').format(date)} ${this.clock(date)}`;
    }
    return this._formatter('day_short').format(date);
  },

  /**
   * Relative age ("5 minutes ago"). Falls back to the absolute label
   * once the distance stops being useful in relative terms.
   */
  relativeTime(value) {
    const date = this.toDate(value);
    if (!date) return '';

    const elapsed = Date.now() - date.getTime();
    if (elapsed < 0) return this.autoTime(date);

    const seconds = Math.floor(elapsed / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (seconds < 60) return I18n.t('time.now');
    if (minutes === 1) return I18n.t('time.minute_ago');
    if (minutes < 60) return I18n.t('time.minutes_ago', { count: minutes });
    if (hours === 1) return I18n.t('time.hour_ago');
    if (hours < 24) return I18n.t('time.hours_ago', { count: hours });
    if (days === 1) return I18n.t('time.day_ago');
    if (days < 7) return I18n.t('time.days_ago', { count: days });
    return this.autoTime(date);
  },

  /**
   * Render one named style. Unknown styles fall back to `auto` so a
   * typo in a data attribute degrades to a sensible label instead of
   * an empty node.
   */
  format(value, style) {
    const method = this.STYLES[style] || this.STYLES.auto;
    return this[method](value);
  },

  /**
   * Paint a timestamp onto an element and mark it for re-localization.
   *
   * @param {HTMLElement} element - Target node.
   * @param {number|Date} value   - Unix seconds / ms / Date.
   * @param {string} style        - Style for the visible text; pass
   *                                `null` to leave `textContent` alone
   *                                (attribute-only bindings).
   * @param {Object} [options]
   * @param {string} [options.title] - Style for the `title` attribute.
   * @param {string} [options.labelKey] - i18n key rendered into
   *                                `aria-label` with `{date}` bound to
   *                                the day label.
   */
  bind(element, value, style, options = {}) {
    if (!element) return element;
    const date = this.toDate(value);
    if (!date) return element;

    element.dataset.datetime = String(Math.floor(date.getTime() / 1000));
    if (style) element.dataset.datetimeStyle = style;
    else delete element.dataset.datetimeStyle;
    if (options.title) element.dataset.datetimeTitle = options.title;
    if (options.labelKey) element.dataset.datetimeLabel = options.labelKey;

    this.render(element);
    return element;
  },

  /**
   * Re-render one bound element from its data attributes. Writes are
   * skipped when the rendered value already matches, so the dialog
   * list's in-place patcher can call this on every update without
   * touching the DOM for a row whose label did not move.
   */
  render(element) {
    if (!element || !element.dataset) return;
    const raw = element.dataset.datetime;
    if (!raw) return;

    const style = element.dataset.datetimeStyle;
    if (style) {
      const text = this.format(raw, style);
      if (element.textContent !== text) element.textContent = text;
    }

    const titleStyle = element.dataset.datetimeTitle;
    if (titleStyle) {
      const title = this.format(raw, titleStyle);
      if (element.getAttribute('title') !== title) element.setAttribute('title', title);
    }

    const labelKey = element.dataset.datetimeLabel;
    if (labelKey) {
      const label = I18n.t(labelKey, { date: this.dayLabel(raw) });
      if (element.getAttribute('aria-label') !== label) element.setAttribute('aria-label', label);
    }
  },

  /**
   * Re-render every bound node in `root` (the document by default).
   * Cheap enough to run on a language switch: the selector only
   * matches nodes that opted in via `bind()`.
   */
  refresh(root) {
    const scope = root && root.querySelectorAll ? root : document;
    if (scope.dataset && scope.dataset.datetime) this.render(scope);
    scope.querySelectorAll('[data-datetime]').forEach((element) => this.render(element));
  },

  /**
   * Drop the formatter cache and repaint. Called on language change —
   * the cached `Intl` instances are locale-bound and would otherwise
   * keep formatting in the previous language.
   */
  onLanguageChanged() {
    this._formatters.clear();
    this.refresh(document);
  },
};

if (typeof window !== 'undefined') {
  window.DateFormatter = DateFormatter;
  window.addEventListener('languageChanged', () => DateFormatter.onLanguageChanged());
}
