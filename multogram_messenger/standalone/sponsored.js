/**
 * Sponsored messages of Telegram: under the last post of a channel, above the
 * chat of a bot. Telegram's API terms (3.3) ask every client to show them.
 * They come from Telegram and are never this project's own.
 */
(function () {
  'use strict';

  // Telegram's own addresses open without asking.
  const TRUSTED = /(^|\.)(telegram\.(org|me|dog)|t\.me|te\.?legra\.ph|graph\.org|fragment\.com|telesco\.pe)$/i;

  const list = document.getElementById('messages-list');
  const header = document.getElementById('chat-header');

  let shown = null;                                 // { element, message, sessionId, inList }
  let turn = 0;
  const seen = new IntersectionObserver((entries) => {
    // A view counts once the whole text has been on the screen.
    if (!shown || !entries.some((entry) => entry.intersectionRatio >= 0.99)) return;
    seen.disconnect();
    tell('view_sponsored_message');
  }, { threshold: [0.99] });

  function tell(type) {
    WebSocketManager.request(type, {
      session_id: shown.sessionId, random_id: shown.message.random_id,
    }).catch((error) => console.warn(`${type}:`, error && error.message));
  }

  function clear() {
    seen.disconnect();
    if (shown) shown.element.remove();
    shown = null;
  }

  async function follow() {
    const { url } = shown.message;
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch (_) { /* not a web address: asked about like any other */ }
    if (!TRUSTED.test(host)) {
      const confirmed = await Dialog.confirm(I18n.t('links.open_message', { url }), {
        titleKey: 'links.open_title', okLabelKey: 'links.open_action',
      });
      if (!confirmed || !shown) return;
    }
    tell('click_sponsored_message');
    LinkNavigator.handle(url);
  }

  function explain() {
    const { sponsor_info: sponsor, additional_info: more } = shown.message;
    const text = [sponsor, more, I18n.t('standalone.sponsored.about')].filter(Boolean).join('\n\n');
    Dialog.alert(text, { title: I18n.t('standalone.sponsored.label') });
  }

  function build(message, inList) {
    const element = document.createElement('aside');
    element.className = `sponsored ${inList ? 'in-list' : 'in-bar'}`;
    element.innerHTML = `
      <div class="sponsored-head">
        <span class="sponsored-label"></span>
        <button type="button" class="sponsored-info" data-i18n="standalone.sponsored.info"></button>
      </div>
      <div class="sponsored-title"></div>
      <div class="sponsored-text"></div>
      <button type="button" class="btn btn-secondary sponsored-open"></button>`;
    I18n.setText(element.querySelector('.sponsored-label'),
      `standalone.sponsored.${message.recommended ? 'recommended' : 'label'}`);
    element.querySelector('.sponsored-title').textContent = message.title;
    element.querySelector('.sponsored-text').textContent = message.text;
    element.querySelector('.sponsored-open').textContent = message.button;
    I18n.translateTree(element);
    element.addEventListener('click', (event) => {
      event.stopPropagation();
      if (event.target.closest('.sponsored-info')) explain();
      else if (event.target.closest(inList ? '.sponsored-open, .sponsored-title' : '.sponsored')) follow();
    });
    return element;
  }

  document.addEventListener('account-changed', clear);
  document.addEventListener('dialog-changed', async (event) => {
    clear();
    turn += 1;
    const current = turn;
    const { dialogId, dialogData } = event.detail || {};
    const inList = !!dialogData && (dialogData.type === 'channel' || dialogData.broadcast === true);
    const inBar = !!dialogData && (dialogData.type === 'bot' || dialogData.bot === true);
    const account = MessengerApp.components.accounts.getCurrentAccount();
    if (!account || !account.session_id || !(inList || inBar)) return;
    try {
      const answer = await WebSocketManager.request('get_sponsored_messages', {
        session_id: account.session_id, target: dialogId,
      });
      const [message] = (answer.result || answer).messages || [];
      if (!message || current !== turn) return;     // another chat is open by now
      shown = { element: build(message, inList), message, sessionId: account.session_id, inList };
      if (inList) list.appendChild(shown.element);
      else header.after(shown.element);
      seen.observe(shown.element.querySelector('.sponsored-text'));
    } catch (error) {
      console.warn('Sponsored messages:', error && error.message);
    }
  });

  // The list is emptied when it is drawn anew; the message goes back under
  // the posts (its place at the end is set by `order` in the styles).
  new MutationObserver(() => {
    if (shown && shown.inList && !shown.element.isConnected) list.appendChild(shown.element);
  }).observe(list, { childList: true });
})();
