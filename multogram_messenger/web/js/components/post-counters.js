/**
 * Messenger - Post Counters
 *
 * The counters under the posts of the open channel — views, forwards and
 * comments — and the views the account itself adds to them. Both go
 * through `get_messages_views`.
 *
 * Reading. Telegram pushes no update when a post is viewed or commented,
 * so — like the official clients — the counters of the posts on screen
 * are re-read (`increment: false`) while a channel is open and the window
 * is visible: one request per interval, only for posts in the viewport,
 * never two at once. Answers go to `ChatManager.applyPostCounters`
 * (views / forwards) and `ChatManager.applyRepliesPatch` (comments).
 *
 * Counting. A post the user has actually seen — at least half of it (or
 * half the viewport, for a tall one) on screen for `VIEW_DWELL`, in the
 * active window — gets its view counted (`increment: true`), once per
 * account and post for the life of the page. Seen posts are gathered per
 * channel into one request (at most 100 ids, after `VIEW_FLUSH_DELAY`),
 * one request per channel at a time; a failure is retried after growing
 * pauses (a FLOOD_WAIT is waited out) and the posts are given up after
 * the last one. The answer carries the fresh counters, so the number on
 * screen includes the view just counted.
 */
const PostCounters = (function () {
  const POSTS = (typeof CONSTANTS !== 'undefined' && CONSTANTS.POSTS) || {};
  const REFRESH_INTERVAL = POSTS.COUNTERS_REFRESH_INTERVAL || 30000;
  const VIEW_DWELL = POSTS.VIEW_DWELL || 600;
  const SAMPLE_INTERVAL = POSTS.VIEW_SAMPLE_INTERVAL || 500;
  const FLUSH_DELAY = POSTS.VIEW_FLUSH_DELAY || 1000;
  const RETRY_DELAYS = POSTS.VIEW_RETRY_DELAYS || [2000, 8000, 30000];
  // Server cap on one `get_messages_views` call.
  const BATCH_LIMIT = 100;
  // Counted ids remembered per channel; the oldest are forgotten first.
  const COUNTED_LIMIT = 5000;

  let refreshTimer = null;
  let sampleTimer = null;
  let refreshInFlight = false;
  let initialized = false;

  // Post id -> moment it was first seen on screen, for the open channel.
  const onScreenSince = new Map();
  // `${accountId}:${channelId}` -> view counting state of that channel.
  const channels = new Map();

  function init() {
    if (initialized) return;
    initialized = true;
    document.addEventListener('dialog-changed', () => restart());
    document.addEventListener('account-changed', () => restart());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refresh();
      sample();
    });
    window.addEventListener('focus', () => sample());
    window.addEventListener('blur', () => onScreenSince.clear());
    restart();
  }

  function restart() {
    onScreenSince.clear();
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(refresh, REFRESH_INTERVAL);
    if (sampleTimer) clearInterval(sampleTimer);
    sampleTimer = setInterval(sample, SAMPLE_INTERVAL);
    bindScroll();
  }

  // The list element is created once; bind its scroll the first time it exists.
  let scrollBound = null;
  function bindScroll() {
    const list = messagesList();
    if (!list || scrollBound === list) return;
    scrollBound = list;
    let queued = false;
    list.addEventListener(
      'scroll',
      () => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          sample();
        });
      },
      { passive: true }
    );
  }

  function messagesList() {
    return typeof ChatManager !== 'undefined' && ChatManager.elements ? ChatManager.elements.messagesList : null;
  }

  function currentAccount() {
    return typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount
      ? AccountsComponent.getCurrentAccount()
      : null;
  }

  /**
   * The open dialog when it is a broadcast channel — the only kind whose
   * posts carry views and comment bars.
   */
  function activeChannel() {
    if (typeof ChatManager === 'undefined') return null;
    const dialog = ChatManager.currentDialog;
    if (!dialog || dialog.id == null) return null;
    const type = dialog.type || dialog.dialog_type || '';
    return type === 'channel' ? dialog : null;
  }

  /**
   * Whether the channel's posts are what the user is looking at: the
   * list exists, no comment thread covers it.
   */
  function channelOnScreen() {
    if (!messagesList()) return false;
    return !(typeof CommentsThread !== 'undefined' && CommentsThread.isOpen());
  }

  /**
   * Posts of the open channel inside the viewport, with how much of each
   * shows: `{ id, ratio, counters }` — `ratio` is the visible share of the
   * post, or of the viewport for a post taller than it; `counters` tells
   * whether the bubble shows views or a comment bar.
   */
  function postsInViewport() {
    const list = messagesList();
    if (!list) return [];
    const viewport = list.getBoundingClientRect();
    if (viewport.height <= 0) return [];
    const posts = [];
    const seen = new Set();
    list.querySelectorAll('.message-item[data-message-id]').forEach((item) => {
      const id = Number(item.dataset.messageId);
      if (!Number.isFinite(id) || id <= 0 || seen.has(id)) return;
      const hasViews = !!item.querySelector('.message-views');
      const hasComments = !!item.querySelector('.comment-button[data-post-id]');
      if (!hasViews && !hasComments) return;
      const rect = item.getBoundingClientRect();
      const visible = Math.min(rect.bottom, viewport.bottom) - Math.max(rect.top, viewport.top);
      if (visible <= 0) return;
      seen.add(id);
      posts.push({ id, ratio: visible / Math.min(rect.height, viewport.height), hasViews });
    });
    return posts;
  }

  // ---------------------------------------------------------------------
  // Reading the counters
  // ---------------------------------------------------------------------

  async function refresh() {
    if (refreshInFlight || document.hidden) return;
    const channel = activeChannel();
    if (!channel || !channelOnScreen()) return;
    const account = currentAccount();
    if (!account || !account.session_id) return;

    const ids = postsInViewport().map((post) => post.id).slice(0, BATCH_LIMIT);
    if (!ids.length) return;

    refreshInFlight = true;
    try {
      const response = await WebSocketManager.getMessagesViews(account.session_id, channel.id, ids);
      applyAnswer(channel, account, response);
    } catch (error) {
      console.warn('PostCounters: refresh failed', error && error.message ? error.message : error);
    } finally {
      refreshInFlight = false;
    }
  }

  /** Hand a `get_messages_views` answer to the chat view it belongs to. */
  function applyAnswer(channel, account, response) {
    // The answer is only good for the channel (and account) it was asked about.
    if (ChatManager.currentDialog == null || ChatManager.currentDialog.id !== channel.id) return;
    const current = currentAccount();
    if (!current || current.id !== account.id) return;
    const result = response && response.result ? response.result : response || {};
    (Array.isArray(result.views) ? result.views : []).forEach((entry) => {
      if (!entry || entry.id == null) return;
      ChatManager.applyPostCounters(entry.id, entry);
      if (entry.replies) ChatManager.applyRepliesPatch(entry.id, entry.replies);
    });
  }

  // ---------------------------------------------------------------------
  // Counting views
  // ---------------------------------------------------------------------

  /**
   * Note which posts are on screen now; a post that stayed there long
   * enough is queued for counting.
   */
  function sample() {
    const channel = activeChannel();
    if (!channel || !channelOnScreen() || typeof ReadSync === 'undefined' || !ReadSync.isWindowActive()) {
      onScreenSince.clear();
      return;
    }
    const account = currentAccount();
    if (!account || !account.id) return;

    const now = Date.now();
    const shown = new Set();
    postsInViewport().forEach((post) => {
      if (!post.hasViews || post.ratio < 0.5) return;
      shown.add(post.id);
      const since = onScreenSince.get(post.id);
      if (since == null) {
        onScreenSince.set(post.id, now);
      } else if (now - since >= VIEW_DWELL) {
        queueView(account, channel, post.id);
      }
    });
    // A post that left the screen starts over when it comes back.
    for (const id of [...onScreenSince.keys()]) {
      if (!shown.has(id)) onScreenSince.delete(id);
    }
  }

  function channelState(account, channel) {
    const key = `${account.id}:${channel.id}`;
    let state = channels.get(key);
    if (!state) {
      state = {
        accountId: account.id,
        channel,
        counted: new Set(),
        queue: new Set(),
        inFlight: false,
        timer: null,
        attempts: 0,
      };
      channels.set(key, state);
    }
    return state;
  }

  /**
   * Ids a seen bubble stands for: the post, and every member of an album
   * (each is a message of its own and has its own views).
   */
  function idsOfPost(postId) {
    const message = typeof ChatManager !== 'undefined' ? ChatManager.findMessageById(postId) : null;
    const ids = [postId];
    if (message && Array.isArray(message.grouped_message_ids)) {
      message.grouped_message_ids.forEach((id) => {
        const numeric = Number(id);
        if (Number.isFinite(numeric) && numeric > 0 && !ids.includes(numeric)) ids.push(numeric);
      });
    }
    return ids;
  }

  function queueView(account, channel, postId) {
    const state = channelState(account, channel);
    if (state.counted.has(postId) || state.queue.has(postId)) return;
    idsOfPost(postId).forEach((id) => {
      if (!state.counted.has(id)) state.queue.add(id);
    });
    if (!state.inFlight) schedule(state, state.queue.size >= BATCH_LIMIT ? 0 : FLUSH_DELAY);
  }

  function schedule(state, delay) {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      flush(state);
    }, delay);
  }

  function remember(state, postId) {
    state.counted.add(postId);
    if (state.counted.size > COUNTED_LIMIT) {
      state.counted.delete(state.counted.values().next().value);
    }
  }

  /** Seconds the server asked to wait before trying again, if it did. */
  function floodWaitOf(error) {
    if (typeof ErrorPresenter === 'undefined') return null;
    const info = ErrorPresenter.describe(error);
    return info.kind === ErrorPresenter.KINDS.RATE_LIMIT && info.retryAfter > 0 ? info.retryAfter : null;
  }

  async function flush(state) {
    if (state.inFlight || !state.queue.size) return;
    const account =
      typeof AccountsComponent !== 'undefined' && AccountsComponent.getAccountByCatalogueId
        ? AccountsComponent.getAccountByCatalogueId(state.accountId)
        : null;
    if (!account || !account.session_id) {
      // The account stopped: nothing it saw can be counted any more.
      state.queue.clear();
      return;
    }

    const ids = [...state.queue].slice(0, BATCH_LIMIT);
    state.inFlight = true;
    try {
      const response = await WebSocketManager.getMessagesViews(account.session_id, state.channel.id, ids, {
        increment: true,
      });
      ids.forEach((id) => {
        state.queue.delete(id);
        remember(state, id);
      });
      state.attempts = 0;
      applyAnswer(state.channel, account, response);
    } catch (error) {
      const wait = floodWaitOf(error);
      if (wait != null) {
        state.timer = setTimeout(() => {
          state.timer = null;
          flush(state);
        }, wait * 1000 + 500);
      } else if (state.attempts < RETRY_DELAYS.length) {
        state.timer = setTimeout(() => {
          state.timer = null;
          flush(state);
        }, RETRY_DELAYS[state.attempts]);
        state.attempts += 1;
      } else {
        // Given up for this session: remembered as counted so the same
        // posts do not send the channel into a loop of failing requests.
        ids.forEach((id) => {
          state.queue.delete(id);
          remember(state, id);
        });
        state.attempts = 0;
        console.warn(`PostCounters: views of ${ids.length} post(s) could not be counted:`, error && error.message ? error.message : error);
      }
    } finally {
      state.inFlight = false;
      // Seen meanwhile: count those too.
      if (state.queue.size && !state.timer) schedule(state, FLUSH_DELAY);
    }
  }

  return {
    init,
    refresh,
    sample,
  };
})();

if (typeof window !== 'undefined') {
  window.PostCounters = PostCounters;
}
