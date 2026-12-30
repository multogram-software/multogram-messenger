/**
 * Banner Component
 *
 * Inline status strip. Unlike `StateView` it does not take a region
 * over — the surrounding content stays visible and usable — and unlike
 * `Toast` it does not disappear on a timer. That makes it the right
 * surface for a failure attached to something the user is still working
 * with: a form that could not be submitted, a launcher that could not
 * start the selected account, a panel whose last refresh failed while
 * stale data is still on screen.
 *
 * Anatomy:
 *
 *   icon       — small variant glyph, tinted by the tone
 *   title      — one short sentence saying what happened
 *   description— one line saying what it means for the user
 *   actions    — the way out (retry, sign in again, open settings…)
 *   details    — the raw technical line, collapsed behind a disclosure
 *   dismiss    — optional close control
 *
 * A banner mounts into a host element that already exists in the markup
 * (an error slot in a form, a header strip). The host is emptied on
 * mount and marked `hidden` on clear, so a slot that is not showing a
 * banner takes no layout space.
 *
 * Usage:
 *   Banner.error(host, { titleKey: 'launcher.start_failed' });
 *   Banner.fromError(host, error, {
 *     action: 'web_start_session',
 *     onRetry: () => start(id),
 *     dismissible: true,
 *   });
 *   Banner.clear(host);
 */
const Banner = (function () {
  const VARIANTS = ['error', 'warning', 'info', 'success'];
  const DEFAULT_VARIANT = 'info';

  // Variant → aria role. Failures and cautions interrupt; neutral and
  // positive notes are polite status updates.
  const ROLES = {
    error: 'alert',
    warning: 'alert',
    info: 'status',
    success: 'status',
  };

  // Active banner per host element, so a re-render disposes the previous
  // instance without the caller tracking handles.
  const mounted = new WeakMap();

  function normaliseOptions(options, variant) {
    const opts = Object.assign({}, options || {});
    if (variant) opts.variant = variant;
    if (!VARIANTS.includes(opts.variant)) opts.variant = DEFAULT_VARIANT;
    if (!Array.isArray(opts.actions)) opts.actions = [];
    return opts;
  }

  function buildElement(opts, dismiss) {
    const classes = ['banner', 'banner-' + opts.variant];
    if (opts.size === 'compact') classes.push('banner-compact');
    if (opts.className) classes.push(opts.className);

    const root = document.createElement('div');
    root.className = classes.join(' ');

    const role = opts.role !== undefined ? opts.role : ROLES[opts.variant];
    if (role) root.setAttribute('role', role);

    const icon = FeedbackParts.createElement('span', 'banner-icon', root);
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = FeedbackParts.resolveIcon(opts.icon, opts.variant, 2);

    const body = FeedbackParts.createElement('div', 'banner-body', root);

    const title = FeedbackParts.createElement('div', 'banner-title', body);
    if (!FeedbackParts.applyText(title, opts.title, opts.titleKey, opts.params)) {
      body.removeChild(title);
    }

    const description = FeedbackParts.createElement('div', 'banner-description', body);
    if (!FeedbackParts.applyText(description, opts.description, opts.descriptionKey, opts.params)) {
      body.removeChild(description);
    }

    FeedbackParts.buildActions(body, opts.actions, {
      variant: opts.variant,
      params: opts.params,
      onDismiss: dismiss,
    });
    FeedbackParts.buildDetails(body, { detail: opts.detail, code: opts.code });

    if (opts.dismissible) {
      FeedbackParts.buildDismiss(root, 'banner-dismiss', dismiss);
    }

    return root;
  }

  /**
   * Render a banner into `host`, replacing whatever it held before.
   *
   * @param {HTMLElement} host - Slot the banner occupies.
   * @param {object} options - See the component docblock.
   * @returns {{element: HTMLElement, host: HTMLElement, update: Function, remove: Function}|null}
   */
  function render(host, options) {
    if (!host || !host.appendChild) return null;

    const opts = normaliseOptions(options, options && options.variant);
    clear(host);

    let handle = null;
    const dismiss = () => {
      if (handle) handle.remove();
      if (typeof opts.onDismiss === 'function') opts.onDismiss();
    };

    const element = buildElement(opts, dismiss);

    host.innerHTML = '';
    host.appendChild(element);
    host.classList.remove('hidden');

    // Entrance is a one-shot transition: a strip that keeps animating
    // pulls attention away from the content it is annotating.
    requestAnimationFrame(() => element.classList.add('banner-visible'));

    handle = {
      element,
      host,
      variant: opts.variant,
      update(next) {
        return render(host, Object.assign({}, opts, next || {}));
      },
      remove() {
        if (mounted.get(host) === handle) mounted.delete(host);
        if (element.parentNode) element.parentNode.removeChild(element);
        if (!host.childElementCount) host.classList.add('hidden');
      },
    };

    mounted.set(host, handle);
    return handle;
  }

  /**
   * Remove the banner currently mounted in `host` and collapse the slot.
   * Safe to call on a host that never had one.
   */
  function clear(host) {
    if (!host) return;
    const existing = mounted.get(host);
    if (existing) {
      existing.remove();
      return;
    }
    const stale = host.querySelector(':scope > .banner');
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    if (!host.childElementCount) {
      host.innerHTML = '';
      host.classList.add('hidden');
    }
  }

  /**
   * Whether `host` is currently showing a banner. Entries detached by an
   * external re-render do not count.
   */
  function isMounted(host) {
    if (!host) return false;
    const existing = mounted.get(host);
    if (existing && existing.element.parentNode === host) return true;
    if (existing) mounted.delete(host);
    return Boolean(host.querySelector(':scope > .banner'));
  }

  function withVariant(variant) {
    return (host, options) => render(host, normaliseOptions(options, variant));
  }

  /**
   * One entry point for callers that hold "whatever came back" — a slot
   * that is either empty, carrying a message, or carrying a failure.
   * Without it every such callsite grows the same four-way branch.
   *
   *   Banner.set(host, null)                       → clears the slot
   *   Banner.set(host, 'Session file is required') → plain error strip
   *   Banner.set(host, { error, action, onRetry }) → described failure
   *   Banner.set(host, { titleKey, variant })      → explicit content
   *
   * @param {HTMLElement} host
   * @param {null|string|Error|object} state
   * @param {object} [defaults] - Options every form of `state` inherits.
   */
  function set(host, state, defaults) {
    if (!host) return null;
    if (state == null || state === '') {
      clear(host);
      return null;
    }

    const base = Object.assign({ variant: 'error' }, defaults || {});

    if (typeof state === 'string') {
      return render(host, Object.assign(base, { description: state }));
    }
    if (state instanceof Error) {
      return fromError(host, state, base);
    }

    const options = Object.assign(base, state);
    if (options.error !== undefined) {
      const error = options.error;
      delete options.error;
      return fromError(host, error, options);
    }
    return render(host, options);
  }

  /**
   * Render a failure straight from a thrown value. `ErrorPresenter`
   * decides the tone, wording and whether a retry is worth offering;
   * this only wires the resulting descriptor to the view.
   *
   * @param {HTMLElement} host
   * @param {*} error - Any thrown value.
   * @param {object} [options] - `action` (failed request type), `onRetry`
   *   (adds a retry action when the failure is retryable), plus any
   *   `render` option and any `ErrorPresenter.describe` override.
   */
  function fromError(host, error, options = {}) {
    const info = ErrorPresenter.describe(error, options);

    const actions = Array.isArray(options.actions) ? options.actions.slice() : [];
    if (typeof options.onRetry === 'function' && info.retryable) {
      actions.unshift({
        labelKey: 'errors.retry',
        label: 'Retry',
        variant: 'primary',
        icon: 'refresh',
        onClick: options.onRetry,
      });
    }

    return render(host, Object.assign({}, options, {
      variant: info.severity === 'warning' ? 'warning' : 'error',
      titleKey: options.titleKey || info.titleKey,
      descriptionKey: options.descriptionKey || info.descriptionKey,
      params: options.params || info.params,
      detail: options.detail != null ? options.detail : info.detail,
      code: options.code != null ? options.code : info.code,
      icon: options.icon || info.icon,
      actions,
    }));
  }

  return {
    render,
    set,
    clear,
    isMounted,
    fromError,
    error: withVariant('error'),
    warning: withVariant('warning'),
    info: withVariant('info'),
    success: withVariant('success'),
  };
})();

if (typeof window !== 'undefined') {
  window.Banner = Banner;
}
