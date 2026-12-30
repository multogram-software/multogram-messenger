/**
 * Toast Component
 *
 * Single source of truth for all transient, non-blocking notifications.
 * Modern lucid SVG icons, semi-transparent bottom progress line,
 * pause-on-hover, i18n-aware, and dedup-by-content (a repeat notification
 * refreshes the existing toast rather than stacking a duplicate).
 *
 * Usage:
 *   Toast.show('Saved');
 *   Toast.success('Joined chat');
 *   Toast.error('Could not resolve target');
 *   Toast.warning('Connection lost', { duration: 6000 });
 *
 * i18n-aware:
 *   Toast.success({ messageKey: 'notifications.settings_saved' });
 *   Toast.error({ titleKey: 'notifications.link_error', message: reason });
 *
 * Failures:
 *   Toast.fromError(error, { action: 'send_message', onRetry: resend });
 *   — wording and tone come from `ErrorPresenter`, so the same failure
 *   reads the same here as it does in a `Banner` or a `StateView`.
 *
 * One optional inline action:
 *   Toast.warning({ messageKey: '…', action: { labelKey: 'errors.retry', onClick: retry } });
 *
 * Dedup:
 *   By default a new toast with the same variant+title+message refreshes
 *   the existing one. Pass `dedupeKey` to override (or `dedupe: false`
 *   to always stack).
 */
const Toast = (function () {
  const VARIANTS = ['info', 'success', 'warning', 'error'];
  const DEFAULT_DURATION = 3500;
  const ERROR_DURATION = 5000;
  const MIN_DURATION = 1500;
  const MAX_VISIBLE = 4;
  const LEAVE_MS = 200;

  // Strips leading status emoji that legacy callsites used to prefix
  // messages with (e.g. "❌ Failed", "✅ Joined"). The variant colour
  // + icon already carries that signal, so we drop it from the text
  // to keep notifications clean. Only Extended_Pictographic glyphs
  // (with their VS-16, skin-tone and ZWJ modifiers) plus leading
  // whitespace are stripped — regular punctuation is preserved.
  const LEADING_EMOJI_RE = /^(?:\s+|\p{Extended_Pictographic}[️‍\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*)+/u;

  let containerEl = null;
  const active = [];

  function ensureContainer() {
    if (containerEl && document.body.contains(containerEl)) return containerEl;
    containerEl = document.createElement('div');
    containerEl.id = 'toast-root';
    containerEl.className = 'toast-root';
    containerEl.setAttribute('role', 'region');
    containerEl.setAttribute('aria-live', 'polite');
    containerEl.setAttribute('aria-label', I18n.t('notifications.title'));
    containerEl.setAttribute('data-i18n-aria-label', 'notifications.title');
    containerEl.setAttribute('data-i18n-aria-label', 'notifications.title');
    document.body.appendChild(containerEl);
    if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
      I18n.translateTree(containerEl);
    }
    return containerEl;
  }

  // Modern stroke-style icons matching the rest of the app's SVG set.
  function variantIcon(variant) {
    switch (variant) {
      case 'success':
        return (
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" '
          + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
          + '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/></svg>'
        );
      case 'warning':
        return (
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" '
          + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
          + '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>'
          + '<line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
        );
      case 'error':
        return (
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" '
          + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
          + '<circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/>'
          + '<line x1="9" y1="9" x2="15" y2="15"/></svg>'
        );
      case 'info':
      default:
        return (
          '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" '
          + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
          + '<circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/>'
          + '<line x1="12" y1="8" x2="12.01" y2="8"/></svg>'
        );
    }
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

  function cleanText(value) {
    if (value == null) return '';
    return String(value).replace(LEADING_EMOJI_RE, '').trim();
  }

  function translate(key, params) {
    if (!key) return '';
    if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const translated = I18n.t(key, params || {});
      // I18n.t falls back to returning the key when missing — surface
      // that as an empty string so the caller's plain `message` wins.
      if (translated && translated !== key) return translated;
    }
    return '';
  }

  function resolveText(direct, key, params) {
    const translated = translate(key, params);
    return cleanText(translated || direct || '');
  }

  function defaultDuration(variant) {
    return variant === 'error' ? ERROR_DURATION : DEFAULT_DURATION;
  }

  function normaliseOptions(input, options) {
    // Accept any of:
    //   show('text')
    //   show('text', { ...options })
    //   show('text', 'success')              // legacy variant-as-string
    //   show({ message, variant, ... })
    let opts;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      opts = Object.assign({}, input);
    } else {
      opts = Object.assign({}, typeof options === 'string' ? { variant: options } : (options || {}));
      opts.message = input;
    }
    if (!VARIANTS.includes(opts.variant)) opts.variant = 'info';
    return opts;
  }

  function computeDedupeKey(opts, title, message) {
    if (opts.dedupe === false) return null;
    if (opts.dedupeKey) return String(opts.dedupeKey);
    return `${opts.variant}|${title}|${message}`;
  }

  function findByKey(key) {
    if (!key) return null;
    for (let i = 0; i < active.length; i += 1) {
      if (active[i].dedupeKey === key) return active[i];
    }
    return null;
  }

  function startTimer(instance, ms) {
    if (instance.timer) clearTimeout(instance.timer);
    instance.timer = setTimeout(() => instance.close(), ms);
  }

  function paintProgress(instance, ms) {
    const progressEl = instance.progressEl;
    if (!progressEl) return;
    // Reset to full width without animation, then animate to zero.
    progressEl.style.transition = 'none';
    progressEl.style.transform = 'scaleX(1)';
    // Force reflow so the next change animates from the new baseline.
    // eslint-disable-next-line no-unused-expressions
    progressEl.offsetWidth;
    requestAnimationFrame(() => {
      progressEl.style.transition = `transform ${ms}ms linear`;
      progressEl.style.transform = 'scaleX(0)';
    });
  }

  function show(input, options) {
    const opts = normaliseOptions(input, options);
    const variant = opts.variant;

    const title = resolveText(opts.title, opts.titleKey, opts.params);
    const message = resolveText(opts.message, opts.messageKey, opts.params);
    if (!title && !message) return null;

    const duration = opts.duration === 0
      ? 0
      : Math.max(MIN_DURATION, opts.duration || defaultDuration(variant));

    const dedupeKey = computeDedupeKey(opts, title, message);
    const existing = findByKey(dedupeKey);
    if (existing) {
      existing.count += 1;
      if (existing.countEl) {
        existing.countEl.textContent = `×${existing.count}`;
        existing.countEl.classList.remove('toast-count-pulse');
        // Force reflow to retrigger the pulse animation.
        // eslint-disable-next-line no-unused-expressions
        existing.countEl.offsetWidth;
        existing.countEl.classList.add('toast-count-pulse');
        existing.countEl.hidden = false;
      }
      if (duration > 0) {
        startTimer(existing, duration);
        paintProgress(existing, duration);
      }
      // Subtle bump animation so the user notices the refresh.
      existing.element.classList.remove('toast-bump');
      // eslint-disable-next-line no-unused-expressions
      existing.element.offsetWidth;
      existing.element.classList.add('toast-bump');
      return existing;
    }

    const container = ensureContainer();
    const toast = document.createElement('div');
    toast.className = `toast toast-${variant}`;
    toast.setAttribute('role', variant === 'error' || variant === 'warning' ? 'alert' : 'status');

    // Only inline markup is accepted as a custom glyph. The other
    // feedback surfaces also take icon *names*, so a name arriving here
    // must fall back to the variant icon rather than being injected.
    const iconHtml = typeof opts.icon === 'string' && opts.icon.trim().startsWith('<svg')
      ? opts.icon
      : variantIcon(variant);
    const titleHtml = title ? `<div class="toast-title">${escapeHtml(title)}</div>` : '';
    const messageHtml = message ? `<div class="toast-message">${escapeHtml(message)}</div>` : '';
    const progressHtml = duration > 0 ? '<div class="toast-progress"></div>' : '';

    // At most one action: a notification that offers a choice belongs in
    // a dialog, and a second button here would compete with the close
    // control for the same corner.
    const actionLabel = opts.action
      ? resolveText(opts.action.label, opts.action.labelKey, opts.action.params || opts.params)
      : '';
    const actionHtml = actionLabel
      ? `<button type="button" class="toast-action">${escapeHtml(actionLabel)}</button>`
      : '';

    toast.innerHTML = `
      <div class="toast-icon">${iconHtml}</div>
      <div class="toast-body">
        ${titleHtml}
        ${messageHtml}
        ${actionHtml}
      </div>
      <span class="toast-count" hidden></span>
      <button type="button" class="toast-close" aria-label="Dismiss">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"
             stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
      </button>
      ${progressHtml}
    `;

    const instance = {
      element: toast,
      variant,
      dedupeKey,
      count: 1,
      countEl: toast.querySelector('.toast-count'),
      progressEl: toast.querySelector('.toast-progress'),
      timer: null,
      closed: false,
      close() {
        if (instance.closed) return;
        instance.closed = true;
        if (instance.timer) {
          clearTimeout(instance.timer);
          instance.timer = null;
        }
        toast.classList.add('toast-leave');
        const idx = active.indexOf(instance);
        if (idx !== -1) active.splice(idx, 1);
        setTimeout(() => {
          if (toast.parentNode) toast.parentNode.removeChild(toast);
        }, LEAVE_MS);
      },
    };

    toast.querySelector('.toast-close').addEventListener('click', () => instance.close());

    const actionEl = toast.querySelector('.toast-action');
    if (actionEl) {
      actionEl.addEventListener('click', (event) => {
        if (typeof opts.action.onClick === 'function') opts.action.onClick(event);
        // The action resolves the notification, so the toast has said its
        // piece — keeping it on screen would only invite a second click.
        if (opts.action.keepOpen !== true) instance.close();
      });
    }

    if (duration > 0) {
      paintProgress(instance, duration);
      startTimer(instance, duration);
    }

    container.appendChild(toast);
    active.push(instance);

    while (active.length > MAX_VISIBLE) {
      active[0].close();
    }

    requestAnimationFrame(() => {
      toast.classList.add('toast-enter');
    });

    return instance;
  }

  function clearAll() {
    [...active].forEach((instance) => instance.close());
  }

  function withVariant(variant) {
    return (input, options) => {
      const opts = normaliseOptions(input, options);
      opts.variant = variant;
      return show(opts);
    };
  }

  /**
   * Announce a failure without taking over the surface the user is on.
   * `ErrorPresenter` supplies the headline, the one-line explanation and
   * whether retrying is worth offering; the raw protocol text is left
   * out entirely, because a toast has no room to hide it behind a
   * disclosure — surfaces that need it use `Banner` or `StateView`.
   *
   * Failures dedupe on their kind by default, so a burst of the same
   * problem (every dialog in a list failing to refresh) collapses into
   * one notification with a counter.
   *
   * @param {*} error - Any thrown value.
   * @param {object} [options] - `action` (failed request type), `onRetry`,
   *   plus any `show` option and any `ErrorPresenter.describe` override.
   */
  function fromError(error, options = {}) {
    const info = ErrorPresenter.describe(error, options);
    const opts = Object.assign({}, options);

    delete opts.onRetry;
    delete opts.kind;

    opts.variant = info.severity === 'warning' ? 'warning' : 'error';
    // A caller that names the operation ("Reaction failed") keeps that as
    // the headline, because it says which of several things on screen
    // broke; the presenter's classification then explains why, on the
    // second line. Without a domain headline the classification leads.
    opts.title = options.title || ErrorPresenter.title(info);
    opts.message = options.message || ErrorPresenter.description(info);
    opts.params = Object.assign({}, info.params, options.params);
    opts.dedupeKey = options.dedupeKey || 'error:' + info.kind + ':' + (info.code || '');

    if (typeof options.onRetry === 'function' && info.retryable) {
      opts.action = options.action && typeof options.action === 'object'
        ? options.action
        : { labelKey: 'errors.retry', label: 'Retry', onClick: options.onRetry };
    } else if (opts.action && typeof opts.action !== 'object') {
      // `action` doubles as the failed request type for `describe`;
      // drop the string form so it is not mistaken for a button spec.
      delete opts.action;
    }

    return show(opts);
  }

  return {
    show,
    info: withVariant('info'),
    success: withVariant('success'),
    warning: withVariant('warning'),
    error: withVariant('error'),
    fromError,
    clearAll,
  };
})();

if (typeof window !== 'undefined') {
  window.Toast = Toast;
}
