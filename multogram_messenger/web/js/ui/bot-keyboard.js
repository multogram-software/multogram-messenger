/**
 * Bot Keyboard
 *
 * Renders the two keyboards a bot attaches to its messages
 * (`message.reply_markup`, see API.md "Buttons"):
 *
 *   - inline keyboard (`type: "inline"`) — rows of buttons drawn under the
 *     message bubble; pressing one acts on that message (callback, link,
 *     web app, ...);
 *   - reply keyboard (`type: "keyboard"`) — rows of buttons shown in place
 *     of the composer's keyboard; pressing one sends its text or answers a
 *     request (phone, location, chat).
 *
 * Rendering only: what a press does is decided by `BotActions`. Every
 * button element carries `data-row` / `data-col` so the press handler can
 * find the button in the markup it was drawn from.
 */
const BotKeyboard = (function () {
  const SVG_ATTRS = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

  // Corner glyphs telling what a button does beyond sending a callback —
  // the same cues the official apps draw.
  const ICONS = {
    link: '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>',
    app: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/>',
    share: '<path d="M15 5l6 6-6 6"/><path d="M21 11H10a6 6 0 0 0-6 6v2"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
    game: '<path d="M8 5v14l11-7z"/>',
    card: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    key: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="m10 13 9-9"/><path d="m16 7 2 2"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>',
    location: '<path d="M12 22s7-6.1 7-12a7 7 0 0 0-14 0c0 5.9 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/>',
    chat: '<path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l1.9-5.2a8.4 8.4 0 0 1-.9-3.8A8.5 8.5 0 0 1 12.5 3h.5a8.5 8.5 0 0 1 8 8z"/>',
    poll: '<path d="M18 20V10"/><path d="M12 20V4"/><path d="M6 20v-6"/>',
  };

  const TYPE_ICONS = {
    url: 'link',
    url_auth: 'key',
    web_view: 'app',
    simple_web_view: 'app',
    switch_inline: 'share',
    copy_text: 'copy',
    game: 'game',
    buy: 'card',
    user_profile: 'user',
    request_phone: 'phone',
    request_geo: 'location',
    request_peer: 'chat',
    request_poll: 'poll',
  };

  const STYLE_COLORS = new Set(['primary', 'danger', 'success']);

  function icon(name) {
    const body = ICONS[name];
    return body ? `<svg ${SVG_ATTRS}>${body}</svg>` : '';
  }

  /**
   * The rows of a markup, or `null` when it carries no buttons to draw.
   */
  function rowsOf(markup) {
    if (!markup || !Array.isArray(markup.rows)) return null;
    const rows = markup.rows.filter((row) => Array.isArray(row) && row.length);
    return rows.length ? rows : null;
  }

  /** Whether `message` carries an inline keyboard with buttons. */
  function hasInline(message) {
    const markup = message && message.reply_markup;
    return !!(markup && markup.type === 'inline' && rowsOf(markup));
  }

  /** The button drawn at `row` / `col` of `markup`, or `null`. */
  function buttonAt(markup, row, col) {
    const rows = markup && Array.isArray(markup.rows) ? markup.rows : null;
    if (!rows || !rows[row] || !rows[row][col]) return null;
    return rows[row][col];
  }

  /** Position of a rendered button element: `{row, col}` or `null`. */
  function positionOf(element) {
    if (!element || !element.dataset) return null;
    const row = Number(element.dataset.row);
    const col = Number(element.dataset.col);
    if (!Number.isInteger(row) || !Number.isInteger(col)) return null;
    return { row, col };
  }

  function buildButton(button, row, col, className) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = className;
    element.dataset.row = String(row);
    element.dataset.col = String(col);
    element.dataset.type = button.type || 'button';
    const color = button.style && button.style.color;
    if (STYLE_COLORS.has(color)) element.dataset.style = color;
    if (button.type === 'disabled') element.disabled = true;

    const label = document.createElement('span');
    label.className = `${className}-label`;
    label.textContent = button.text || '';
    element.appendChild(label);

    const glyph = icon(TYPE_ICONS[button.type]);
    if (glyph) {
      const corner = document.createElement('span');
      corner.className = `${className}-icon`;
      corner.innerHTML = glyph;
      element.appendChild(corner);
    }

    if (button.type === 'url' && button.url) element.title = button.url;
    return element;
  }

  /**
   * Build the inline keyboard of `message`, or `null` when it has none.
   * The element is placed under the bubble by the renderer.
   */
  function createInline(message) {
    if (!hasInline(message)) return null;
    const container = document.createElement('div');
    container.className = 'inline-keyboard';
    container.dataset.messageId = String(message.id);
    container.setAttribute('role', 'group');

    message.reply_markup.rows.forEach((row, rowIndex) => {
      if (!Array.isArray(row) || !row.length) return;
      const rowEl = document.createElement('div');
      rowEl.className = 'inline-keyboard-row';
      row.forEach((button, colIndex) => {
        if (!button) return;
        rowEl.appendChild(buildButton(button, rowIndex, colIndex, 'inline-keyboard-button'));
      });
      container.appendChild(rowEl);
    });
    return container;
  }

  /**
   * Build the panel of a reply keyboard. `markup.resize` asks for buttons
   * sized to their content instead of a panel of fixed height.
   */
  function createReply(markup) {
    const rows = rowsOf(markup);
    if (!rows) return null;
    const panel = document.createElement('div');
    panel.className = 'reply-keyboard';
    if (markup.resize) panel.classList.add('is-resized');
    panel.setAttribute('role', 'group');

    markup.rows.forEach((row, rowIndex) => {
      if (!Array.isArray(row) || !row.length) return;
      const rowEl = document.createElement('div');
      rowEl.className = 'reply-keyboard-row';
      row.forEach((button, colIndex) => {
        if (!button) return;
        rowEl.appendChild(buildButton(button, rowIndex, colIndex, 'reply-keyboard-button'));
      });
      panel.appendChild(rowEl);
    });
    return panel;
  }

  /**
   * Show a press in flight on a button (a spinner over its label) and keep
   * it from being pressed again meanwhile.
   */
  function setPending(element, pending) {
    if (!element) return;
    element.classList.toggle('is-pending', pending === true);
    element.setAttribute('aria-busy', pending === true ? 'true' : 'false');
  }

  function isPending(element) {
    return !!(element && element.classList.contains('is-pending'));
  }

  return {
    icon,
    rowsOf,
    hasInline,
    buttonAt,
    positionOf,
    createInline,
    createReply,
    setPending,
    isPending,
  };
})();

if (typeof window !== 'undefined') {
  window.BotKeyboard = BotKeyboard;
}
