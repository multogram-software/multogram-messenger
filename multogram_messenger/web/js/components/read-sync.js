/**
 * Messenger - Read Sync
 *
 * Tells Telegram how far the user has read each chat: `read_history` up to
 * the newest message actually seen — never further, as the official
 * clients do, so a message nobody looked at is never reported read to its
 * sender.
 *
 * The chat view reports what it shows (`markSeen`); this module owns the
 * conversation with the server:
 *
 *   - one state per account and chat, so a switch of chat or account never
 *     sends one chat's read mark to another;
 *   - the mark only moves forward (`seen` / `sent` are high-water marks),
 *     so answers crossing on the wire cannot take it back;
 *   - marks arriving close together fold into one request, and a chat has
 *     at most one request in flight;
 *   - a failed request is sent again after a pause (a FLOOD_WAIT is waited
 *     out), and whatever was seen meanwhile rides along.
 *
 * What the user sees is announced at once as `chat-seen`, every mark the
 * server confirmed as `chat-read` — both `{ accountId, dialogId, maxId,
 * remaining }`, `remaining` being the number of messages still unread
 * after it when the reporter knew it, `null` otherwise. The dialog list
 * follows `chat-seen` so a chat read on screen loses its badge the moment
 * it is read, not a round trip later, and `chat-read` settles it (the
 * server does not echo a session's own read marks back to it).
 *
 * Whether the user can see anything at all is `isWindowActive()`: the
 * window is shown and focused. The chat view checks it before reporting.
 */
const ReadSync = (function () {
  const FLUSH_DELAY = (CONSTANTS.READ && CONSTANTS.READ.FLUSH_DELAY) || 700;
  const RETRY_DELAYS = (CONSTANTS.READ && CONSTANTS.READ.RETRY_DELAYS) || [2000, 5000, 15000, 30000];

  // `${accountId}:${dialogId}` -> chat state (see `stateFor`).
  const chats = new Map();

  /** Whether the user can see the messenger right now. */
  function isWindowActive() {
    if (typeof document === 'undefined') return false;
    if (document.visibilityState !== 'visible') return false;
    return typeof document.hasFocus !== 'function' || document.hasFocus();
  }

  function stateFor(accountId, dialogId) {
    const key = `${accountId}:${dialogId}`;
    let state = chats.get(key);
    if (!state) {
      state = {
        key,
        accountId,
        dialogId,
        seen: 0, // newest message the user has seen
        sent: 0, // newest message the server has as read
        remaining: null,
        inFlight: false,
        timer: null,
        attempts: 0,
        stalled: 0, // mark given up on; retried once the user reads further
      };
      chats.set(key, state);
    }
    return state;
  }

  function positiveId(value) {
    const id = Number(value);
    return Number.isFinite(id) && id > 0 ? id : 0;
  }

  /**
   * The server already has `dialogId` read up to `maxId` — a dialog's read
   * marks, or a history load that read it. Nothing at or below it is sent
   * again.
   */
  function noteRead(accountId, dialogId, maxId) {
    const id = positiveId(maxId);
    if (!accountId || dialogId == null || !id) return;
    const state = stateFor(accountId, dialogId);
    state.sent = Math.max(state.sent, id);
    state.seen = Math.max(state.seen, id);
  }

  /**
   * The user has seen `dialogId` up to `messageId`. `options.remaining`
   * is how many messages are still unread after it, when known.
   */
  function markSeen(accountId, dialogId, messageId, options = {}) {
    const id = positiveId(messageId);
    if (!accountId || dialogId == null || !id) return;
    const state = stateFor(accountId, dialogId);
    if (id <= state.seen) return;
    state.seen = id;
    state.remaining = typeof options.remaining === 'number' ? options.remaining : null;
    document.dispatchEvent(new CustomEvent('chat-seen', {
      detail: { accountId, dialogId, maxId: id, remaining: state.remaining },
    }));
    schedule(state, FLUSH_DELAY);
  }

  function schedule(state, delay) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      flush(state);
    }, delay);
  }

  /** Seconds the server asked to wait before trying again, if it did. */
  function floodWaitOf(error) {
    if (typeof ErrorPresenter === 'undefined') return null;
    const info = ErrorPresenter.describe(error);
    return info.kind === ErrorPresenter.KINDS.RATE_LIMIT && info.retryAfter > 0 ? info.retryAfter : null;
  }

  async function flush(state) {
    if (state.inFlight || state.seen <= state.sent) return;
    const account =
      typeof AccountsComponent !== 'undefined' && AccountsComponent.getAccountByCatalogueId
        ? AccountsComponent.getAccountByCatalogueId(state.accountId)
        : null;
    // The account stopped meanwhile: its marks go with it.
    if (!account || !account.session_id) return;

    const maxId = state.seen;
    const remaining = state.remaining;
    state.inFlight = true;
    try {
      await WebSocketManager.readHistory(account.session_id, state.dialogId, maxId);
      state.sent = Math.max(state.sent, maxId);
      state.attempts = 0;
      state.stalled = 0;
      document.dispatchEvent(new CustomEvent('chat-read', {
        detail: {
          accountId: state.accountId,
          dialogId: state.dialogId,
          maxId,
          remaining: state.seen === maxId ? remaining : null,
        },
      }));
    } catch (error) {
      const wait = floodWaitOf(error);
      if (wait != null) {
        schedule(state, wait * 1000 + 500);
      } else if (state.attempts < RETRY_DELAYS.length) {
        schedule(state, RETRY_DELAYS[state.attempts]);
        state.attempts += 1;
      } else {
        // Given up until the user reads further — the next mark retries.
        state.attempts = 0;
        state.stalled = maxId;
        console.warn(`ReadSync: could not mark ${state.dialogId} read up to ${maxId}:`, error && error.message ? error.message : error);
      }
    } finally {
      state.inFlight = false;
      // Read further while the request was out: send the rest.
      if (state.seen > state.sent && state.seen !== state.stalled && !state.timer) {
        schedule(state, FLUSH_DELAY);
      }
    }
  }

  /** Newest message of `dialogId` the user has seen (0 when none). */
  function seenUpTo(accountId, dialogId) {
    const state = chats.get(`${accountId}:${dialogId}`);
    return state ? state.seen : 0;
  }

  return {
    isWindowActive,
    noteRead,
    markSeen,
    seenUpTo,
  };
})();

if (typeof window !== 'undefined') {
  window.ReadSync = ReadSync;
}
