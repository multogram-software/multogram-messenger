/**
 * State View Component
 *
 * Single source of truth for the in-place placeholder states a panel can
 * be in when it has no content to show: a failure, a caution, an empty
 * result, or a neutral hint. Transient feedback stays with `Toast`, and
 * a strip that leaves the surrounding content usable belongs to
 * `Banner`; this component owns the states that *replace* a region.
 *
 * Anatomy (in reading order, every part optional but the title):
 *
 *   figure     — tinted medallion carrying the variant icon
 *   title      — one short sentence saying what happened
 *   description— one line saying what it means for the user
 *   actions    — the way out (retry, switch account, clear search…)
 *   details    — the raw technical line, collapsed behind a disclosure
 *                so the surface stays calm but support stays possible
 *
 * The action row and the disclosure come from `FeedbackParts`, so they
 * are the same elements a `Banner` renders.
 *
 * Usage:
 *   StateView.empty(host, { titleKey: 'dialogs.no_dialogs' });
 *   StateView.error(host, {
 *     titleKey: 'errors.server_title',
 *     detail: 'Request timeout: get_dialogs',
 *     actions: [{ labelKey: 'errors.retry', variant: 'primary', onClick: reload }],
 *   });
 *   StateView.fromError(host, error, { action: 'get_dialogs', onRetry: reload });
 *   StateView.clear(host);
 *
 * Every render replaces the previous state of the same host, so callers
 * never have to clean up before drawing a new one.
 */
const StateView = (function () {
  const VARIANTS = ['error', 'warning', 'info', 'empty'];
  const DEFAULT_VARIANT = 'info';

  // Variant → aria role. Failures announce themselves; empty and
  // informational states are passive content.
  const ROLES = {
    error: 'alert',
    warning: 'alert',
    info: 'status',
    empty: null,
  };

  // Active state per host element, so a re-render can dispose the
  // previous instance without the caller tracking handles.
  const mounted = new WeakMap();

  function normaliseOptions(options, variant) {
    const opts = Object.assign({}, options || {});
    if (variant) opts.variant = variant;
    if (!VARIANTS.includes(opts.variant)) opts.variant = DEFAULT_VARIANT;
    if (!Array.isArray(opts.actions)) opts.actions = [];
    return opts;
  }

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------

  function buildElement(opts) {
    const classes = ['state-view', 'state-view-' + opts.variant];
    if (opts.size === 'compact') classes.push('state-view-compact');
    if (opts.layout === 'overlay') classes.push('state-view-overlay');
    if (opts.className) classes.push(opts.className);

    const root = document.createElement('div');
    root.className = classes.join(' ');

    const role = opts.role !== undefined ? opts.role : ROLES[opts.variant];
    if (role) root.setAttribute('role', role);

    const card = FeedbackParts.createElement('div', 'state-view-card', root);

    const figure = FeedbackParts.createElement('div', 'state-view-figure', card);
    figure.setAttribute('aria-hidden', 'true');
    figure.innerHTML = FeedbackParts.resolveIcon(opts.icon, opts.variant);

    const title = FeedbackParts.createElement('div', 'state-view-title', card);
    if (!FeedbackParts.applyText(title, opts.title, opts.titleKey, opts.params)) {
      card.removeChild(title);
    }

    const description = FeedbackParts.createElement('div', 'state-view-description', card);
    if (!FeedbackParts.applyText(description, opts.description, opts.descriptionKey, opts.params)) {
      card.removeChild(description);
    }

    FeedbackParts.buildActions(card, opts.actions, {
      variant: opts.variant,
      params: opts.params,
    });
    FeedbackParts.buildDetails(card, { detail: opts.detail, code: opts.code });

    return root;
  }

  /**
   * Render a state into `host`, replacing whatever it held before.
   *
   * @param {HTMLElement} host - Container the state takes over.
   * @param {object} options - See the component docblock.
   * @returns {{element: HTMLElement, host: HTMLElement, update: Function, remove: Function}|null}
   */
  function render(host, options) {
    if (!host || !host.appendChild) return null;

    const opts = normaliseOptions(options, options && options.variant);
    clear(host);

    const element = buildElement(opts);

    if (opts.layout === 'overlay') {
      host.appendChild(element);
    } else {
      host.innerHTML = '';
      host.appendChild(element);
    }

    // Entrance is a one-shot transition rather than a looping animation:
    // a placeholder that keeps moving reads as unresolved activity.
    requestAnimationFrame(() => element.classList.add('state-view-visible'));

    const handle = {
      element,
      host,
      variant: opts.variant,
      update(next) {
        return render(host, Object.assign({}, opts, next || {}));
      },
      remove() {
        if (mounted.get(host) === handle) mounted.delete(host);
        if (element.parentNode) element.parentNode.removeChild(element);
      },
    };

    mounted.set(host, handle);
    return handle;
  }

  /**
   * Remove the state currently mounted in `host` (no-op when there is
   * none). Only the state element is touched, so overlay hosts keep
   * their own content intact.
   *
   * Hosts are also rewritten by their owning component (a list re-render
   * assigns `innerHTML` wholesale), which detaches the state element
   * behind our back — the registry entry is therefore validated against
   * the live DOM rather than trusted.
   */
  function clear(host) {
    if (!host) return;
    const existing = mounted.get(host);
    if (existing) {
      existing.remove();
    }
    const stale = host.querySelector(':scope > .state-view');
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
  }

  /**
   * Whether `host` is currently showing a state. Detached entries left
   * behind by an external re-render do not count.
   */
  function isMounted(host) {
    if (!host) return false;
    const existing = mounted.get(host);
    if (existing && existing.element.parentNode === host) return true;
    if (existing) mounted.delete(host);
    return Boolean(host.querySelector(':scope > .state-view'));
  }

  function withVariant(variant) {
    return (host, options) => render(host, normaliseOptions(options, variant));
  }

  /**
   * Render a failure straight from a thrown value. `ErrorPresenter`
   * decides the tone, wording and whether a retry is worth offering;
   * this only wires the resulting descriptor to the view.
   *
   * @param {HTMLElement} host
   * @param {*} error - Any thrown value.
   * @param {object} [options] - `action` (failed request type), `onRetry`
   *   (adds a retry button when the failure is retryable), plus any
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
    ICONS: FeedbackParts.ICONS,
    render,
    clear,
    isMounted,
    fromError,
    error: withVariant('error'),
    warning: withVariant('warning'),
    info: withVariant('info'),
    empty: withVariant('empty'),
  };
})();

if (typeof window !== 'undefined') {
  window.StateView = StateView;
}
