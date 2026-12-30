/**
 * Tooltip Component
 *
 * Minimalist hover/focus tooltip that replaces the browser-native
 * `title` attribute. Driven entirely by HTML data attributes:
 *
 *   <button data-tooltip="Settings">…</button>
 *   <button data-i18n-tooltip="modals.close">…</button>
 *   <button data-tooltip="..." data-tooltip-placement="bottom">…</button>
 *
 * `data-i18n-tooltip` takes precedence over `data-tooltip` and is
 * resolved through the global `I18n` service, so tooltips re-render
 * automatically when the language changes.
 *
 * A single tooltip element is reused for every target — show/hide is
 * driven by delegated mouse/focus events on `document`, so dynamically
 * inserted markup works without any extra wiring.
 */
const Tooltip = (function () {
  const SHOW_DELAY = 350;
  const HIDE_DELAY = 80;
  // How close to a corner of the tooltip its arrow may come.
  const ARROW_INSET = 14;
  const VIEWPORT_MARGIN = 8;
  const PLACEMENTS = ['top', 'bottom', 'right', 'left'];

  let rootEl = null;
  let contentEl = null;
  let currentTarget = null;
  let showTimer = 0;
  let hideTimer = 0;
  let visible = false;
  // A button may change its name while it is pointed at ('Cancel' while it
  // works, 'Hide' when done): what the tooltip says follows it.
  const renames = new MutationObserver(refresh);

  function ensureRoot() {
    if (rootEl && document.body.contains(rootEl)) return rootEl;
    rootEl = document.createElement('div');
    rootEl.className = 'app-tooltip';
    rootEl.setAttribute('role', 'tooltip');
    rootEl.setAttribute('aria-hidden', 'true');

    contentEl = document.createElement('span');
    contentEl.className = 'app-tooltip-content';
    rootEl.appendChild(contentEl);

    const arrow = document.createElement('span');
    arrow.className = 'app-tooltip-arrow';
    rootEl.appendChild(arrow);

    document.body.appendChild(rootEl);
    return rootEl;
  }

  function resolveText(target) {
    if (!target || !target.getAttribute) return '';
    const i18nKey = target.getAttribute('data-i18n-tooltip');
    if (i18nKey && typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const translated = I18n.t(i18nKey);
      if (translated && translated !== i18nKey) return translated;
    }
    return target.getAttribute('data-tooltip') || '';
  }

  function clearTimers() {
    if (showTimer) {
      clearTimeout(showTimer);
      showTimer = 0;
    }
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
  }

  /**
   * Pick the placement that keeps the tooltip on screen. Tries the
   * caller's preferred side first, then falls back to the opposite
   * side, then the remaining axis. Above or below a target at the edge
   * of the window the tooltip moves inwards as long as its arrow still
   * reaches the target. The result is the `{ x, y, side }` triple
   * consumed by `applyPosition`.
   */
  function pickPlacement(targetRect, tipRect, preferred) {
    const viewportW = document.documentElement.clientWidth;
    const viewportH = document.documentElement.clientHeight;
    const order = [preferred].concat(PLACEMENTS.filter((p) => p !== preferred));

    for (const side of order) {
      let x = 0;
      let y = 0;
      if (side === 'top') {
        x = targetRect.left + (targetRect.width - tipRect.width) / 2;
        y = targetRect.top - tipRect.height - VIEWPORT_MARGIN;
      } else if (side === 'bottom') {
        x = targetRect.left + (targetRect.width - tipRect.width) / 2;
        y = targetRect.bottom + VIEWPORT_MARGIN;
      } else if (side === 'left') {
        x = targetRect.left - tipRect.width - VIEWPORT_MARGIN;
        y = targetRect.top + (targetRect.height - tipRect.height) / 2;
      } else {
        x = targetRect.right + VIEWPORT_MARGIN;
        y = targetRect.top + (targetRect.height - tipRect.height) / 2;
      }

      if (side === 'top' || side === 'bottom') {
        const reach = Math.max(0, tipRect.width / 2 - ARROW_INSET);
        const inside = Math.max(VIEWPORT_MARGIN, Math.min(x, viewportW - tipRect.width - VIEWPORT_MARGIN));
        x += Math.max(-reach, Math.min(reach, inside - x));
      }

      const fitsX = x >= VIEWPORT_MARGIN && x + tipRect.width <= viewportW - VIEWPORT_MARGIN;
      const fitsY = y >= VIEWPORT_MARGIN && y + tipRect.height <= viewportH - VIEWPORT_MARGIN;
      if (fitsX && fitsY) return { x, y, side };
    }

    // Nothing fits cleanly — clamp the preferred placement to the
    // viewport so the tooltip stays visible even on tight layouts.
    const tipRectFallback = tipRect;
    let x = targetRect.left + (targetRect.width - tipRectFallback.width) / 2;
    let y = targetRect.top - tipRectFallback.height - VIEWPORT_MARGIN;
    x = Math.max(VIEWPORT_MARGIN, Math.min(x, viewportW - tipRectFallback.width - VIEWPORT_MARGIN));
    y = Math.max(VIEWPORT_MARGIN, Math.min(y, viewportH - tipRectFallback.height - VIEWPORT_MARGIN));
    return { x, y, side: preferred };
  }

  function applyPosition(target) {
    const preferred = (target.getAttribute('data-tooltip-placement') || 'top').toLowerCase();
    const safePreferred = PLACEMENTS.indexOf(preferred) !== -1 ? preferred : 'top';

    const targetRect = target.getBoundingClientRect();
    const tipRect = rootEl.getBoundingClientRect();
    const placement = pickPlacement(targetRect, tipRect, safePreferred);

    rootEl.dataset.placement = placement.side;
    const centre = targetRect.left + targetRect.width / 2 - placement.x;
    rootEl.style.setProperty('--arrow-x', `${Math.round(Math.max(ARROW_INSET, Math.min(centre, tipRect.width - ARROW_INSET)))}px`);
    rootEl.style.transform = `translate3d(${Math.round(placement.x)}px, ${Math.round(placement.y)}px, 0)`;
  }

  function show(target) {
    const text = resolveText(target);
    if (!text) return;
    ensureRoot();
    currentTarget = target;
    renames.disconnect();
    renames.observe(target, { attributeFilter: ['data-tooltip', 'data-i18n-tooltip'] });
    contentEl.textContent = text;
    rootEl.setAttribute('aria-hidden', 'false');

    // Render off-screen first so we can measure before positioning,
    // which avoids the one-frame flash that you'd get from showing
    // and then immediately moving the tooltip.
    rootEl.classList.add('app-tooltip-measuring');
    rootEl.classList.remove('app-tooltip-visible');
    rootEl.style.transform = 'translate3d(-9999px, -9999px, 0)';

    requestAnimationFrame(() => {
      if (currentTarget !== target) return;
      applyPosition(target);
      rootEl.classList.remove('app-tooltip-measuring');
      rootEl.classList.add('app-tooltip-visible');
      visible = true;
    });
  }

  function hide() {
    if (!rootEl) return;
    visible = false;
    currentTarget = null;
    renames.disconnect();
    rootEl.classList.remove('app-tooltip-visible');
    rootEl.setAttribute('aria-hidden', 'true');
  }

  function scheduleShow(target) {
    clearTimers();
    if (visible && currentTarget === target) return;
    if (visible) {
      // Already-open tooltip on a different target: swap content
      // without the entrance delay so the cursor sees a single fluid
      // hover, not a hide-then-show flicker.
      show(target);
      return;
    }
    showTimer = setTimeout(() => {
      showTimer = 0;
      show(target);
    }, SHOW_DELAY);
  }

  function scheduleHide() {
    clearTimers();
    if (!visible && !showTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      hide();
    }, HIDE_DELAY);
  }

  function findTarget(node) {
    if (!node || node.nodeType !== 1) return null;
    return node.closest('[data-tooltip], [data-i18n-tooltip]');
  }

  function onPointerEnter(event) {
    const target = findTarget(event.target);
    if (!target) return;
    // `findTarget` already matched [data-tooltip]/[data-i18n-tooltip],
    // so any leftover `title` is a duplicate — strip it to suppress
    // the native browser tooltip overlay.
    if (target.hasAttribute('title')) {
      target.removeAttribute('title');
    }
    scheduleShow(target);
  }

  function onPointerLeave(event) {
    const target = findTarget(event.target);
    if (!target) return;
    const next = event.relatedTarget;
    if (next && next.nodeType === 1 && target.contains(next)) return;
    scheduleHide();
  }

  function onFocusIn(event) {
    const target = findTarget(event.target);
    // Only for the keyboard: a button pressed with the mouse gets the focus
    // too, and its tooltip would stay over what the press has opened.
    if (!target || !event.target.matches(':focus-visible')) return;
    show(target);
  }

  function onPointerDown() {
    clearTimers();
    hide();
  }

  function onFocusOut(event) {
    const target = findTarget(event.target);
    if (!target) return;
    hide();
  }

  function onScrollOrResize() {
    if (visible && currentTarget && document.body.contains(currentTarget)) {
      applyPosition(currentTarget);
    } else if (visible) {
      hide();
    }
  }

  function refresh() {
    if (currentTarget) {
      const text = resolveText(currentTarget);
      if (text) {
        contentEl.textContent = text;
        applyPosition(currentTarget);
      } else {
        hide();
      }
    }
  }

  function setup() {
    if (setup.done) return;
    setup.done = true;
    ensureRoot();

    document.addEventListener('mouseover', onPointerEnter, true);
    document.addEventListener('mouseout', onPointerLeave, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusout', onFocusOut, true);

    // The page itself rarely scrolls (overflow: hidden on <body>),
    // but scrollable containers fire scroll events that bubble up
    // when captured. Capture-phase listener catches all of them.
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('languageChanged', refresh);

    // Hide on hidden tabs / context menu / any modal swap so the
    // tooltip never lingers over freshly-opened UI.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) hide();
    });
    document.addEventListener('modal-shown', hide);
    document.addEventListener('modal-hidden', hide);
  }

  return {
    setup,
    show,
    hide,
  };
})();

if (typeof window !== 'undefined') {
  window.Tooltip = Tooltip;
}
