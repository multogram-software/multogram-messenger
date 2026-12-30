/**
 * Messenger - Markup Mode
 *
 * The user's choice of how a message's text is read when it is sent
 * (`Markup.MODES`): converted when Markdown or HTML is found in it (the
 * default), always read as Markdown, always read as HTML, or sent exactly
 * as typed. The choice is a preference (`STATE_KEYS.COMPOSER`), shared by
 * every composer.
 *
 * Each composer gets a control (`attach`): a button in its pill that opens
 * the mode menu and shows what will happen to the text being typed — a
 * "MD" / "HTML" badge while it is going to be converted, so a conversion
 * never comes as a surprise.
 *
 *   MarkupMode.current();                 // 'auto'
 *   MarkupMode.attach(button, composer);  // composer: a RichComposer
 */
const MarkupMode = (function () {
  'use strict';

  // Delay between the last keystroke and the badge following the text.
  const DETECT_DELAY = 160;

  const OPTIONS = [
    { mode: 'auto', labelKey: 'composer.markup.auto', hintKey: 'composer.markup.auto_hint' },
    { mode: 'markdown', labelKey: 'composer.markup.markdown', hintKey: 'composer.markup.markdown_hint' },
    { mode: 'html', labelKey: 'composer.markup.html', hintKey: 'composer.markup.html_hint' },
    { mode: 'plain', labelKey: 'composer.markup.plain', hintKey: 'composer.markup.plain_hint' },
  ];

  const BADGES = { markdown: 'MD', html: 'HTML' };

  const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6 11-11-1.4-1.4z" fill="currentColor"/></svg>';

  let mode = null;
  const controls = new Set();
  let openControl = null;

  function t(key, params) {
    return I18n.t(key, params);
  }

  function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function stateKey() {
    return CONSTANTS.STATE_KEYS.COMPOSER;
  }

  /** The chosen mode (one of `Markup.MODES`). */
  function current() {
    if (mode === null) {
      const saved = StateStore.get(stateKey(), null);
      mode = Markup.normalizeMode(saved && saved.markup);
    }
    return mode;
  }

  function set(next) {
    mode = Markup.normalizeMode(next);
    const saved = StateStore.get(stateKey(), null);
    StateStore.set(stateKey(), Object.assign({}, saved && typeof saved === 'object' ? saved : {}, { markup: mode }));
    controls.forEach((control) => control.refresh());
  }

  /**
   * The language a text is going to be read as under the current mode:
   * 'markdown', 'html' or null (sent as typed).
   */
  function formatFor(text) {
    switch (current()) {
      case 'plain':
        return null;
      case 'markdown':
        return 'markdown';
      case 'html':
        return 'html';
      default:
        return Markup.detect(text);
    }
  }

  function closeMenu() {
    if (openControl) openControl.closeMenu();
  }

  class Control {
    constructor(button, composer) {
      this.button = button;
      this.composer = composer;
      this.timer = null;
      this.menu = null;
      this.onOutside = (event) => {
        if (this.menu && !this.menu.contains(event.target) && !this.button.contains(event.target)) this.closeMenu();
      };
      this.onKey = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.closeMenu();
          this.composer.focus();
        }
      };

      // The button never takes the focus (and the selection) from the field.
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', (event) => {
        event.preventDefault();
        if (this.menu) this.closeMenu();
        else this.openMenu();
      });
      composer.host.addEventListener('input', () => this.schedule());
      window.addEventListener('languageChanged', () => this.refresh());
      this.refresh();
    }

    schedule() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.refresh(), DETECT_DELAY);
    }

    refresh() {
      const chosen = current();
      const format = formatFor(this.composer.getText());
      const badge = this.button.querySelector('.markup-mode-badge');
      this.button.dataset.mode = chosen;
      this.button.dataset.format = format || '';
      if (badge) {
        badge.textContent = format ? BADGES[format] : '';
        badge.classList.toggle('hidden', !format);
      }
      let tooltip;
      if (format) tooltip = t(`composer.markup.will_convert_${format}`);
      else if (chosen === 'plain') tooltip = t('composer.markup.plain_active');
      else tooltip = t('composer.markup.title');
      this.button.setAttribute('aria-label', tooltip);
      this.button.setAttribute('data-tooltip', tooltip);
      if (this.menu) this.renderMenu();
    }

    renderMenu() {
      const chosen = current();
      const items = OPTIONS.map((option) => {
        const selected = option.mode === chosen;
        return `<button type="button" class="markup-menu-item${selected ? ' is-selected' : ''}" role="menuitemradio" ` +
          `aria-checked="${selected}" data-mode="${option.mode}">` +
          `<span class="markup-menu-check">${selected ? CHECK_ICON : ''}</span>` +
          '<span class="markup-menu-text">' +
          `<span class="markup-menu-label">${escapeHtml(t(option.labelKey))}</span>` +
          `<span class="markup-menu-hint">${escapeHtml(t(option.hintKey))}</span>` +
          '</span></button>';
      }).join('');
      this.menu.innerHTML =
        `<div class="markup-menu-title">${escapeHtml(t('composer.markup.title'))}</div>` +
        items +
        `<div class="markup-menu-footer">${escapeHtml(t('composer.markup.formatting_tip'))}</div>`;
    }

    openMenu() {
      closeMenu();
      const menu = document.createElement('div');
      menu.className = 'markup-menu';
      menu.setAttribute('role', 'menu');
      menu.addEventListener('mousedown', (event) => event.preventDefault());
      menu.addEventListener('click', (event) => {
        const item = event.target.closest('.markup-menu-item');
        if (!item) return;
        set(item.dataset.mode);
        this.closeMenu();
        this.composer.focus();
      });
      this.menu = menu;
      this.renderMenu();
      document.body.appendChild(menu);
      MenuPlacement.alongRect(menu, this.button.getBoundingClientRect(), { side: 'bottom', align: 'end', gap: 8 });
      this.button.classList.add('is-open');
      this.button.setAttribute('aria-expanded', 'true');
      openControl = this;
      document.addEventListener('mousedown', this.onOutside, true);
      document.addEventListener('keydown', this.onKey, true);
    }

    closeMenu() {
      if (!this.menu) return;
      this.menu.remove();
      this.menu = null;
      this.button.classList.remove('is-open');
      this.button.setAttribute('aria-expanded', 'false');
      if (openControl === this) openControl = null;
      document.removeEventListener('mousedown', this.onOutside, true);
      document.removeEventListener('keydown', this.onKey, true);
    }

    detach() {
      this.closeMenu();
      clearTimeout(this.timer);
      controls.delete(this);
    }
  }

  /**
   * Give a composer its mode control. `button` is the pill's markup button
   * (holding a `.markup-mode-badge`); `composer` the RichComposer.
   */
  function attach(button, composer) {
    if (!button || !composer) return null;
    const control = new Control(button, composer);
    controls.add(control);
    return control;
  }

  // A restored state snapshot may carry another choice than the one read.
  if (typeof StateStore !== 'undefined' && StateStore.whenRestored) {
    StateStore.whenRestored(() => {
      mode = null;
      controls.forEach((control) => control.refresh());
    });
  }

  return {
    OPTIONS,
    current,
    set,
    formatFor,
    attach,
    closeMenu,
  };
})();

if (typeof window !== 'undefined') {
  window.MarkupMode = MarkupMode;
}
