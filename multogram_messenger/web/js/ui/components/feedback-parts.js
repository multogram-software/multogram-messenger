/**
 * Feedback Parts
 *
 * Shared building blocks for the three surfaces that report a status to
 * the user:
 *
 *   Toast     — transient, floats above everything, never blocks.
 *   Banner    — inline strip; the surrounding content stays usable.
 *   StateView — in place of a region's content, when there is nothing
 *               else to show there.
 *
 * The three differ in *where* they live, not in *what* they are made of:
 * all of them carry a variant glyph, a short headline, an optional
 * explanation, an optional action row and an optional technical
 * disclosure. Those pieces live here so a failure reads identically
 * wherever it surfaces, and so a change to (say) the details disclosure
 * lands on every surface at once.
 *
 * The action row and the disclosure render with shared class names
 * (`feedback-action*`, `feedback-details*`); each host surface only
 * overrides spacing and alignment for its own density.
 *
 * Usage:
 *   const card = FeedbackParts.createElement('div', 'banner-body', root);
 *   FeedbackParts.applyText(card, 'Retry', 'errors.retry');
 *   FeedbackParts.buildActions(card, actions);
 *   FeedbackParts.buildDetails(card, { detail, code });
 */
const FeedbackParts = (function () {
  /**
   * Stroke icon set, matching the app's existing 24×24 lucid geometry.
   * Callers ask for a shape by name (`icon: 'search'`) instead of
   * pasting markup at the callsite.
   */
  const ICONS = {
    error:
      '<circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/>'
      + '<line x1="9" y1="9" x2="15" y2="15"/>',
    warning:
      '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>'
      + '<line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    info:
      '<circle cx="12" cy="12" r="9"/><line x1="12" y1="11" x2="12" y2="16"/>'
      + '<line x1="12" y1="8" x2="12.01" y2="8"/>',
    success:
      '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
    empty:
      '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7'
      + 'a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    account: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    offline:
      '<line x1="2" y1="2" x2="22" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/>'
      + '<path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/>'
      + '<path d="M16.85 11.25a10 10 0 0 1 2.22 1.68"/><path d="M5 12.55a10 10 0 0 1 5.17-2.39"/>'
      + '<line x1="12" y1="20" x2="12.01" y2="20"/>',
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    lock:
      '<rect x="4" y="10" width="16" height="11" rx="2"/>'
      + '<path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>',
    copy:
      '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>'
      + '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    chevron: '<polyline points="9 18 15 12 9 6"/>',
    close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    refresh:
      '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/>'
      + '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  };

  // Monotonic suffix for the `aria-controls` pairing of a disclosure.
  let disclosureCounter = 0;

  function svg(paths, strokeWidth = 1.75) {
    return (
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + strokeWidth + '" '
      + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>'
    );
  }

  /**
   * Resolve an `icon` option: an explicit `<svg>` string is used
   * verbatim, a registry name is expanded, and anything unresolved falls
   * back to `fallback` (normally the surface's variant).
   */
  function resolveIcon(icon, fallback, strokeWidth) {
    if (typeof icon === 'string' && icon.trim().startsWith('<svg')) return icon;
    if (typeof icon === 'string' && ICONS[icon]) return svg(ICONS[icon], strokeWidth);
    return svg(ICONS[fallback] || ICONS.info, strokeWidth);
  }

  /**
   * Translate a key, returning an empty string when it does not resolve.
   * `I18n.t` echoes the key back on a miss, which would otherwise print
   * `errors.retry` on screen.
   */
  function translate(key, params) {
    if (!key) return '';
    if (typeof I18n === 'undefined' || typeof I18n.t !== 'function') return '';
    const value = I18n.t(key, params || {});
    return value && value !== key ? value : '';
  }

  /**
   * Write text into `element`, tagging it with the i18n key when that
   * key actually resolves — a tagged node is re-rendered on a language
   * switch instead of freezing the string baked in at render time. An
   * unresolved key is left untagged so `applyLanguage` cannot later
   * overwrite the literal fallback with the raw key.
   *
   * @returns {boolean} whether any text was written.
   */
  function applyText(element, direct, key, params) {
    if (!element) return false;
    const translated = translate(key, params);
    if (translated && typeof I18n !== 'undefined' && typeof I18n.setText === 'function') {
      I18n.setText(element, key, params);
      return true;
    }
    element.removeAttribute('data-i18n');
    element.removeAttribute('data-i18n-params');
    element.textContent = translated || direct || '';
    return Boolean(element.textContent);
  }

  /**
   * `data-i18n-*` markers name an I18n *channel*, not always the
   * attribute it writes: the `tooltip` channel drives the app's own
   * `data-tooltip`, while every other channel writes the attribute of
   * the same name. Only the exceptions are listed.
   */
  const ATTRIBUTE_CHANNELS = {
    tooltip: 'data-tooltip',
  };

  /**
   * Attach a translated label to an attribute — the live value plus the
   * `data-i18n-*` marker that keeps it correct across a language switch.
   *
   * @param {HTMLElement} element
   * @param {string} channel - I18n channel name (`aria-label`, `tooltip`…).
   * @param {string} key - i18n key.
   * @param {string} [fallback] - Literal used when the key does not resolve.
   */
  function applyAttributeText(element, channel, key, fallback) {
    if (!element) return;
    const label = translate(key) || fallback || '';
    if (!label) return;
    element.setAttribute(ATTRIBUTE_CHANNELS[channel] || channel, label);
    element.setAttribute('data-i18n-' + channel, key);
  }

  function createElement(tag, className, parent) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (parent) parent.appendChild(element);
    return element;
  }

  /**
   * Render the way out of a state: retry, switch account, clear search.
   *
   * Each entry is `{ label | labelKey, variant, icon, params, onClick,
   * autoFocus, dismiss }`. The first entry defaults to `primary` so the
   * common single-action case needs no configuration; `dismiss` marks an
   * action that should also close the surface it belongs to, which the
   * host wires through `options.onDismiss`.
   *
   * @returns {HTMLElement|null} the row, or null when nothing was usable.
   */
  function buildActions(host, actions, options = {}) {
    if (!host || !Array.isArray(actions)) return null;
    const usable = actions.filter((action) => action && (action.label || action.labelKey));
    if (!usable.length) return null;

    const container = createElement('div', 'feedback-actions', host);

    usable.forEach((action, index) => {
      const kind = action.variant === 'primary' || (index === 0 && action.variant == null)
        ? 'primary'
        : 'secondary';
      const button = createElement('button', 'feedback-action feedback-action-' + kind, container);
      button.type = 'button';

      if (action.icon) {
        const icon = createElement('span', 'feedback-action-icon', button);
        icon.setAttribute('aria-hidden', 'true');
        icon.innerHTML = resolveIcon(action.icon, options.variant, 2);
      }

      const label = createElement('span', 'feedback-action-label', button);
      applyText(label, action.label, action.labelKey, action.params || options.params);

      button.addEventListener('click', (event) => {
        if (typeof action.onClick === 'function') action.onClick(event);
        if (action.dismiss && typeof options.onDismiss === 'function') options.onDismiss(event);
      });

      if (action.autoFocus) {
        requestAnimationFrame(() => button.focus());
      }
    });

    return container;
  }

  /**
   * Technical disclosure, collapsed by default.
   *
   * Protocol text ("Request timeout: get_dialogs") is noise for the
   * person reading the panel and the only useful thing for the person
   * debugging it, so it stays one click away and copyable instead of
   * being printed under the headline where it competes with the sentence
   * that actually explains the situation. The stable error code, when
   * there is one, is pinned as a chip above the raw line because that is
   * the part worth quoting in a bug report.
   *
   * @param {HTMLElement} host
   * @param {object} options - `detail` (raw text), `code` (stable error
   *   code), `label` position via `align`.
   * @returns {HTMLElement|null}
   */
  function buildDetails(host, options = {}) {
    if (!host) return null;
    const detail = typeof options.detail === 'string' ? options.detail.trim() : '';
    const code = typeof options.code === 'string' ? options.code.trim() : '';
    if (!detail && !code) return null;

    disclosureCounter += 1;
    const bodyId = 'feedback-details-' + disclosureCounter;

    const section = createElement('div', 'feedback-details', host);

    const toggle = createElement('button', 'feedback-details-toggle', section);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', bodyId);

    const chevron = createElement('span', 'feedback-details-chevron', toggle);
    chevron.setAttribute('aria-hidden', 'true');
    chevron.innerHTML = svg(ICONS.chevron, 2);

    const toggleLabel = createElement('span', 'feedback-details-label', toggle);
    applyText(toggleLabel, 'Details', 'errors.details');

    const body = createElement('div', 'feedback-details-body', section);
    body.id = bodyId;
    body.hidden = true;

    const content = createElement('div', 'feedback-details-content', body);

    if (code) {
      const chip = createElement('code', 'feedback-details-code', content);
      chip.textContent = code;
    }

    if (detail) {
      const text = createElement('code', 'feedback-details-text', content);
      text.textContent = detail;
    }

    const copy = createElement('button', 'feedback-details-copy', body);
    copy.type = 'button';
    copy.innerHTML = svg(ICONS.copy, 2);
    applyAttributeText(copy, 'aria-label', 'errors.copy_details', 'Copy details');
    // `data-tooltip` is the app's own tooltip channel; the paired
    // `data-i18n-tooltip` keeps it correct across a language switch.
    applyAttributeText(copy, 'tooltip', 'errors.copy_details', 'Copy details');

    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!expanded));
      body.hidden = expanded;
      section.classList.toggle('feedback-details-open', !expanded);
      applyText(
        toggleLabel,
        expanded ? 'Details' : 'Hide details',
        expanded ? 'errors.details' : 'errors.hide_details'
      );
    });

    copy.addEventListener('click', () => {
      copyText([code, detail].filter(Boolean).join('\n'));
    });

    return section;
  }

  /**
   * Copy to clipboard with a confirmation toast. Falls back to a
   * throwaway textarea where the async clipboard API is unavailable
   * (non-secure origins, older embedded webviews). `options.successKey`
   * names the confirmation; it defaults to the error-details wording the
   * disclosure uses.
   */
  async function copyText(text, options = {}) {
    if (!text) return false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const proxy = document.createElement('textarea');
        proxy.value = text;
        proxy.setAttribute('readonly', 'readonly');
        proxy.style.position = 'fixed';
        proxy.style.opacity = '0';
        document.body.appendChild(proxy);
        proxy.select();
        document.execCommand('copy');
        document.body.removeChild(proxy);
      }
      if (typeof Toast !== 'undefined' && Toast.success) {
        Toast.success(options.successKey
          ? { messageKey: options.successKey }
          : { messageKey: 'errors.details_copied', message: 'Details copied' });
      }
      return true;
    } catch (_) {
      if (typeof Toast !== 'undefined' && Toast.error) {
        Toast.error({ messageKey: 'notifications.copy_failed', message: 'Copy failed' });
      }
      return false;
    }
  }

  /**
   * Build the dismiss control shared by `Banner` and `Toast`.
   */
  function buildDismiss(host, className, onDismiss) {
    const button = createElement('button', className, host);
    button.type = 'button';
    button.innerHTML = svg(ICONS.close, 2.5);
    applyAttributeText(button, 'aria-label', 'modals.close', 'Close');
    if (typeof onDismiss === 'function') {
      button.addEventListener('click', onDismiss);
    }
    return button;
  }

  return {
    ICONS,
    svg,
    resolveIcon,
    translate,
    applyText,
    applyAttributeText,
    createElement,
    buildActions,
    buildDetails,
    buildDismiss,
    copyText,
  };
})();

if (typeof window !== 'undefined') {
  window.FeedbackParts = FeedbackParts;
}
