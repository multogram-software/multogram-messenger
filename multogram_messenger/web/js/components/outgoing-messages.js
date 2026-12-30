/**
 * Messenger - Outgoing Messages
 *
 * The account's messages on their way out. Whatever sends one — the
 * composer, a bot keyboard button, an inline result, a forward — hands its
 * request to `track` together with what the message holds, and each step of
 * it is announced on `document` as `message-outgoing`:
 *
 *   { phase: 'sending', key, sessionId, dialogId, message }
 *   { phase: 'sent',    key, sessionId, dialogId, message, ids, date, peer }
 *   { phase: 'failed',  key, sessionId, dialogId }
 *
 * The dialog list follows them: the chat moves to the top the moment the
 * user sends, as in the official clients, instead of when the server echoes
 * the message back — for the sending session that echo comes with the next
 * difference poll at best, and a post to a channel may never come back.
 *
 *   - `key` ties the phases of one message together;
 *   - `dialogId` is the dialog as the list keys it. A send whose destination
 *     only the server's answer names (a forward to a typed-in username)
 *     announces no `sending`, and its `sent` carries the dialog of `peer`;
 *   - `message` is what the preview of the message is drawn from
 *     (`MessagePreview.extract`), marked `out` and dated when it was sent
 *     (`pending` while on its way);
 *   - `ids` are the ids the new messages got, ascending — empty when the
 *     answer names none (older servers answer a forward with the ids of the
 *     forwarded messages, which belong to another chat);
 *   - `date` is the server's date of the message, `0` when not given;
 *   - `peer` is the recipient as the answer describes it (`{type, id}`).
 *
 * Dates are server time, the ones minted here for a message in flight
 * included: the local clock is corrected by the offset the server's own
 * dates reveal (send answers, the updates state, live messages), so a
 * machine whose clock runs late still puts its fresh message first.
 */
const OutgoingMessages = (function () {
  const EVENT = 'message-outgoing';

  let counter = 0;
  // Server time minus local time, in seconds.
  let clockOffset = 0;

  function localNow() {
    return Math.floor(Date.now() / 1000);
  }

  /** The server's current time, in Unix seconds. */
  function serverNow() {
    return localNow() + clockOffset;
  }

  /** A date the server gave a message sent just now: its "now". */
  function syncClock(serverDate) {
    if (serverDate > 0) clockOffset = serverDate - localNow();
  }

  /**
   * A live message is never dated after the server's "now", so its date can
   * only raise the estimate — one replayed after a gap is simply older.
   */
  function observeServerDate(serverDate) {
    if (serverDate > 0) clockOffset = Math.max(clockOffset, serverDate - localNow());
  }

  /** The live id of `sessionId`, which may have been renewed meanwhile. */
  function liveSessionId(sessionId) {
    if (typeof WebSocketManager !== 'undefined' && typeof WebSocketManager.currentSessionId === 'function') {
      return WebSocketManager.currentSessionId(sessionId);
    }
    return sessionId;
  }

  /**
   * Read what a send action answered: the ids and date of the new message(s)
   * and the recipient. The send actions share the shape `{msg_id | msg_ids,
   * date, target}`; a forward answers `{dest, sent_ids, date}`, its
   * `msg_ids` naming the forwarded originals.
   */
  function readAnswer(response) {
    const payload = (response && response.result) || response || {};
    const forward = payload.dest != null;
    const raw = [];
    if (Array.isArray(payload.sent_ids)) raw.push(...payload.sent_ids);
    if (!forward) {
      if (Array.isArray(payload.msg_ids)) raw.push(...payload.msg_ids);
      if (payload.msg_id != null) raw.push(payload.msg_id);
    }
    const inline = payload.message && typeof payload.message === 'object' ? payload.message : null;
    if (inline && inline.id != null) raw.push(inline.id);

    const ids = Array.from(new Set(raw.map(Number).filter((id) => Number.isFinite(id) && id > 0)))
      .sort((a, b) => a - b);
    const date = Number(payload.date) || (inline && Number(inline.date)) || 0;
    const peer = forward ? payload.dest : payload.target;
    return {
      ids,
      date: date > 0 ? date : 0,
      peer: peer && typeof peer === 'object' && peer.id != null ? peer : null,
    };
  }

  function announce(detail) {
    document.dispatchEvent(new CustomEvent(EVENT, { detail }));
  }

  /**
   * Announce `request` — the promise of an action that sends a message — as
   * a message of the current account on its way out.
   *
   * @param {Object} outgoing
   * @param {number|string} [outgoing.dialogId] - The dialog the message goes
   *   to, as the dialog list keys it; omitted when only the answer names it.
   * @param {Object} [outgoing.message] - What the message holds, in any shape
   *   `MessagePreview` reads.
   * @param {string} [outgoing.sessionId] - The session sending it; the
   *   current account's by default.
   * @param {Promise} request - The send action.
   * @returns {Promise} `request` itself, to be awaited as before.
   */
  function track(outgoing, request) {
    if (!request || typeof request.then !== 'function') return request;
    const options = outgoing || {};
    let sessionId = options.sessionId;
    if (!sessionId && typeof AccountsComponent !== 'undefined') {
      const account = AccountsComponent.getCurrentAccount();
      sessionId = account && account.session_id;
    }
    if (!sessionId) return request;

    counter += 1;
    const key = `outgoing-${counter}`;
    const dialogId = options.dialogId != null && options.dialogId !== '' ? options.dialogId : null;
    const extracted = typeof MessagePreview !== 'undefined' && MessagePreview.extract
      ? MessagePreview.extract(options.message)
      : Object.assign({}, options.message);
    const message = Object.assign(extracted, { id: null, date: serverNow(), out: true });

    if (dialogId != null) {
      announce({ phase: 'sending', key, sessionId, dialogId, message: Object.assign({}, message, { pending: true }) });
    }

    request.then(
      (response) => {
        const answer = readAnswer(response);
        syncClock(answer.date);
        announce(Object.assign({ phase: 'sent', key, sessionId: liveSessionId(sessionId), dialogId, message }, answer));
      },
      () => {
        announce({ phase: 'failed', key, sessionId: liveSessionId(sessionId), dialogId });
      }
    );
    return request;
  }

  if (typeof WebSocketManager !== 'undefined' && typeof WebSocketManager.on === 'function') {
    WebSocketManager.on('update', (event) => {
      const detail = event && event.detail;
      if (!detail || (detail.update_type !== 'updateNewMessage' && detail.update_type !== 'updateNewChannelMessage')) {
        return;
      }
      const data = detail.data || {};
      observeServerDate(typeof data.date === 'number' ? data.date : 0);
    });
    // `updates.state` right after subscribing: the server's time when it was read.
    WebSocketManager.on('updates-state', (event) => {
      const state = (event && event.detail && event.detail.state) || {};
      observeServerDate(typeof state.date === 'number' ? state.date : 0);
    });
  }

  return {
    EVENT,
    track,
    serverNow,
  };
})();

if (typeof window !== 'undefined') {
  window.OutgoingMessages = OutgoingMessages;
}
