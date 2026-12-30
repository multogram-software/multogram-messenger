/**
 * Messenger - Comments Thread
 *
 * The comment section of a channel post, opened from the post's comment
 * bar. It slides over the chat column like Telegram's thread view: the
 * post heads the thread, the comments follow in the group-chat layout,
 * and a composer at the foot posts new ones — to the post itself or as
 * an answer to a specific comment.
 *
 * Data flow:
 *   - `get_discussion`  — thread root, counters and read marks, the
 *                         discussion group and the `access` verdict
 *                         (can this account comment here, and if not,
 *                         why). The footer is drawn from that verdict:
 *                         the composer, or a banner naming the reason
 *                         with a join action where joining helps.
 *   - `get_replies`     — pages of comments. The newest page loads
 *                         first; older pages follow on scroll-up, and
 *                         the post is mounted above the oldest comment
 *                         once the start of the thread is reached.
 *   - `send_comment`    — optimistic bubble, settled by the answer or by
 *                         the live echo, whichever lands first.
 *   - live updates      — comments, edits and deletions in the
 *                         discussion group reach members as updates; a
 *                         periodic sync covers non-members (who receive
 *                         none) and any update the socket missed.
 *   - `read_discussion` — once the newest comment has been on screen,
 *                         so the post's unread mark clears everywhere.
 *   Every change is mirrored onto the post's comment bar in the chat
 *   (`ChatManager.applyRepliesPatch`).
 *
 * Rendering reuses `MessageRenderer`, `VirtualScroller` and the media
 * pipeline exactly like `PopupChatPreview`: `ChatManager.currentDialog`
 * is swapped for the duration of a synchronous render, so comment
 * bubbles are stamped with the discussion group (media downloads,
 * group-style headers) and the head bubble with the channel.
 */
(function (global) {
  'use strict';

  const CONFIG = (typeof CONSTANTS !== 'undefined' && CONSTANTS.COMMENTS) || {};
  const PAGE_LIMIT = CONFIG.PAGE_LIMIT || 50;
  const READ_MARK_DELAY = CONFIG.READ_MARK_DELAY || 600;
  const POLL_INTERVAL = CONFIG.THREAD_POLL_INTERVAL || 15000;
  const SYNC_INTERVAL = CONFIG.THREAD_SYNC_INTERVAL || 60000;
  const REPLIERS_LIMIT = CONFIG.RECENT_REPLIERS_LIMIT || 3;
  // Server cap on one `get_replies` page — the widest window a sync reads.
  const SYNC_WINDOW_LIMIT = 100;

  // Section id of the thread head (the post). Comment sections carry the
  // ids `ChatManager.groupMessagesByDate` assigns.
  const HEAD_SECTION_ID = 'comments-thread-head';
  // How many older pages a jump to a quoted comment may pull in.
  const JUMP_PAGE_BUDGET = 5;
  // Distance from the bottom that still counts as "at the newest comment".
  const BOTTOM_TOLERANCE_PX = 48;
  const INPUT_ID = 'comments-thread-input';

  const ICONS = {
    back:
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>',
    emoji:
      '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12,2C6.47,2 2,6.47 2,12C2,17.53 6.47,22 12,22A10,10 0 0,0 22,12C22,6.47 17.5,2 12,2M12,20A8,8 0 0,1 4,12A8,8 0 0,1 12,4A8,8 0 0,1 20,12A8,8 0 0,1 12,20M8.5,11A1.5,1.5 0 0,1 10,9.5A1.5,1.5 0 0,1 11.5,11A1.5,1.5 0 0,1 10,12.5A1.5,1.5 0 0,1 8.5,11M12.5,11A1.5,1.5 0 0,1 14,9.5A1.5,1.5 0 0,1 15.5,11A1.5,1.5 0 0,1 14,12.5A1.5,1.5 0 0,1 12.5,11M12,17.23C10.25,17.23 8.71,16.5 7.81,15.42L9.23,14C9.68,14.72 10.75,15.23 12,15.23C13.25,15.23 14.32,14.72 14.77,14L16.19,15.42C15.29,16.5 13.75,17.23 12,17.23Z"/></svg>',
    send:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2,21L23,12L2,3V10L17,12L2,14V21Z"/></svg>',
    scrollDown:
      '<svg class="scroll-down-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 9L12 15L18 9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    cancel:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
    join:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    empty:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M15.5 9.5c0-3.59-3.13-6.5-7-6.5S1.5 5.91 1.5 9.5c0 1.6.62 3.06 1.65 4.2L2.5 17l3.5-1.36c.8.24 1.64.36 2.5.36"/>' +
      '<path d="M22.5 15.25c0-2.9-2.69-5.25-6-5.25s-6 2.35-6 5.25 2.69 5.25 6 5.25c.7 0 1.37-.1 2-.3L21.5 21.5l-.55-2.85c.97-.93 1.55-2.13 1.55-3.4z"/></svg>',
  };

  // Footer banner per refusal reason: the message key and, where joining
  // lifts the refusal, the action.
  const ACCESS_BANNERS = {
    JOIN_DISCUSSION_REQUIRED: { messageKey: 'comments.join_required', actionKey: 'comments.join' },
    COMMENTS_RESTRICTED: { messageKey: 'comments.restricted' },
    WRITE_FORBIDDEN: { messageKey: 'comments.write_forbidden' },
    COMMENTS_DISABLED: { messageKey: 'comments.disabled' },
  };

  // Per-open state; `null` while closed. Rebuilt by `open`, dropped by
  // `teardown`. `token` tells a late answer from a previous open apart.
  let state = null;
  // DOM handles of the mounted panel; `null` while closed.
  let dom = null;
  let scroller = null;
  // Hover reaction strip of the comments (see QuickReactionPicker).
  let quickReactions = null;
  let mediaObserver = null;
  let liveListener = null;
  let syncTimer = null;
  let readTimer = null;
  let scrollFrame = 0;
  let generation = 0;
  let globalsBound = false;

  // -----------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------

  /**
   * Open the thread of `post`, a message of the channel `dialog`.
   * Re-opening the thread already on screen just focuses its composer.
   */
  function open({ dialog, post } = {}) {
    if (!dialog || !post || post.id == null) return;
    const account =
      typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount
        ? AccountsComponent.getCurrentAccount()
        : null;
    if (!account || !account.session_id) return;

    if (state && Number(state.channel.id) === Number(dialog.id) && Number(state.post.id) === Number(post.id)) {
      focusComposer();
      return;
    }
    if (state) close({ immediate: true });

    bindGlobals();
    state = createState(account.session_id, dialog, post);
    buildDom();
    renderHeader();
    renderFooter();
    mountScroller();
    attachLiveUpdates();
    showLoading(true);
    load();
  }

  /**
   * Close the thread. The post's comment bar receives the thread's final
   * counters first, so it is current the moment the chat is back.
   */
  function close({ immediate = false } = {}) {
    if (!state) return;
    syncPostCounters();
    const node = dom && dom.root;
    teardown();
    if (!node) return;

    const reducedMotion =
      typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (immediate || reducedMotion) {
      node.remove();
      return;
    }
    node.classList.add('is-closing');
    let removed = false;
    const finish = () => {
      if (removed) return;
      removed = true;
      node.remove();
    };
    node.addEventListener('transitionend', finish, { once: true });
    setTimeout(finish, 320);
  }

  function isOpen() {
    return !!state;
  }

  function createState(sessionId, channel, post) {
    const replies = (post && post.replies) || {};
    return {
      token: ++generation,
      sessionId,
      channel,
      post,
      discussion: null,
      discussionDialog: null,
      rootId: null,
      access: null,
      // `get_entity_info` of the discussion group: its reaction settings
      // and the account's rights there. `null` until it lands — no
      // reaction picker is offered before that.
      discussionInfo: null,
      thread: {},
      count: Number(replies.count) || 0,
      groups: [],
      headMounted: false,
      oldestId: null,
      newestId: null,
      hasMoreOlder: true,
      loaded: false,
      loadingOlder: false,
      syncing: false,
      replyTo: null,
      // tempId -> { text, replyToId, settledId, failed }
      pending: new Map(),
      readSent: Number(replies.read_max_id) || 0,
    };
  }

  function isCurrent(token) {
    return !!state && state.token === token;
  }

  /**
   * Drop every per-open resource: timers, listeners, observers, the
   * scroller and the state. The DOM node itself is removed by `close`
   * once its closing transition has run.
   */
  function teardown() {
    closeMenu();
    stopSync();
    clearTimeout(readTimer);
    readTimer = null;
    if (scrollFrame) cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    detachLiveUpdates();
    unbindMediaObserver();
    if (
      dom &&
      typeof EmojiProcessor !== 'undefined' &&
      EmojiProcessor.targetInput === dom.input &&
      typeof EmojiProcessor.hidePicker === 'function'
    ) {
      EmojiProcessor.hidePicker();
    }
    if (quickReactions) {
      quickReactions.destroy();
      quickReactions = null;
    }
    if (scroller) {
      scroller.destroy();
      scroller = null;
    }
    if (dom && dom.list) disarmMedia(dom.list);
    destroyComposer();
    state = null;
    dom = null;
  }

  // -----------------------------------------------------------------
  // DOM
  // -----------------------------------------------------------------

  /**
   * Build the panel inside the chat column. It reuses the chat's own
   * surface classes (header, message list, composer pill, banners) so the
   * thread reads as the same product, and adds `comments-thread-*` hooks
   * for its own layout. No ids except the composer's, which the emoji
   * picker addresses.
   */
  function buildDom() {
    const host = document.getElementById('right-panel') || document.body;

    const root = document.createElement('section');
    root.className = 'comments-thread is-mounting';
    root.setAttribute('role', 'region');
    // Focusable, so a click anywhere in the thread keeps keyboard focus
    // (and Escape) inside it.
    root.tabIndex = -1;
    setLabel(root, 'aria-label', 'comments.title');

    // Header
    const header = document.createElement('div');
    header.className = 'chat-header comments-thread-header';

    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'btn-icon comments-thread-back';
    back.innerHTML = ICONS.back;
    setLabel(back, 'aria-label', 'comments.back');
    setLabel(back, 'data-tooltip', 'comments.back');
    back.addEventListener('click', () => close());

    const avatar = document.createElement('div');
    avatar.className = 'chat-avatar comments-thread-avatar';

    const identity = document.createElement('div');
    identity.className = 'chat-info';
    const title = document.createElement('div');
    title.className = 'chat-title comments-thread-title';
    const subtitle = document.createElement('div');
    subtitle.className = 'chat-status comments-thread-subtitle';
    identity.append(title, subtitle);

    header.append(back, avatar, identity);

    // Body
    const body = document.createElement('div');
    body.className = 'messages-container comments-thread-body';

    const loading = document.createElement('div');
    loading.className = 'comments-thread-loading';
    loading.innerHTML = '<div class="spinner"></div>';

    const list = document.createElement('div');
    list.className = 'messages-list comments-thread-list';

    const scrollDown = document.createElement('div');
    scrollDown.className = 'scroll-down-button comments-thread-scroll-down invisible';
    scrollDown.setAttribute('role', 'button');
    scrollDown.tabIndex = 0;
    setLabel(scrollDown, 'aria-label', 'comments.jump_to_newest');
    scrollDown.innerHTML = `<div class="scroll-down-content">${ICONS.scrollDown}</div>`;
    scrollDown.addEventListener('click', () => scrollToNewest(true));

    body.append(loading, list, scrollDown);

    // Footer — filled by `renderFooter`.
    const footer = document.createElement('div');
    footer.className = 'message-input-container comments-thread-footer';

    root.append(header, body, footer);

    root.addEventListener('keydown', handleRootKeydown);
    // Bubbles in the thread are not the chat's: keep the chat's message
    // menu from claiming them, and offer the thread's own.
    root.addEventListener('contextmenu', handleContextMenu);
    list.addEventListener('click', handleListClick);
    list.addEventListener('scroll', handleListScroll, { passive: true });

    host.appendChild(root);
    requestAnimationFrame(() => root.classList.remove('is-mounting'));

    dom = {
      root,
      avatar,
      title,
      subtitle,
      body,
      loading,
      list,
      scrollDown,
      footer,
      input: null,
      sendButton: null,
      replyBar: null,
    };
  }

  /** Set a translated attribute that follows language switches. */
  function setLabel(element, attribute, key) {
    element.setAttribute(attribute, I18n.t(key));
    if (attribute === 'aria-label') element.setAttribute('data-i18n-aria-label', key);
    else if (attribute === 'data-tooltip') element.setAttribute('data-i18n-tooltip', key);
  }

  function showLoading(visible) {
    if (dom && dom.loading) dom.loading.style.display = visible ? '' : 'none';
  }

  function focusComposer() {
    if (!dom || !dom.input) return;
    const isMobile = typeof MessengerApp !== 'undefined' && MessengerApp.mobile && MessengerApp.mobile.isActive;
    if (!isMobile) dom.input.focus();
  }

  // -----------------------------------------------------------------
  // Header
  // -----------------------------------------------------------------

  function renderHeader() {
    if (!dom || !state) return;
    const channel = state.channel;

    I18n.setText(dom.title, 'comments.title');

    const channelName = channel.title || channel.name || '';
    const parts = [];
    if (state.count > 0) parts.push(CommentButton.labelFor(state.count));
    if (channelName) parts.push(channelName);
    dom.subtitle.textContent = parts.join(' · ');

    if (!dom.avatar.dataset.rendered) {
      dom.avatar.dataset.rendered = 'true';
      if (channel.photo && channel.has_photo) {
        const img = document.createElement('img');
        img.className = 'comments-thread-avatar-img';
        img.src = channel.photo;
        img.alt = '';
        dom.avatar.appendChild(img);
      } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
        dom.avatar.innerHTML = AvatarGenerator.generateHTML(
          { id: channel.id, name: channelName },
          'comments-thread-avatar-img'
        );
      }
    }
  }

  // -----------------------------------------------------------------
  // Footer: composer or access banner
  // -----------------------------------------------------------------

  /**
   * Draw the footer from the access verdict. Until `get_discussion`
   * answers the composer is shown (typing is never blocked by a round
   * trip); the send button stays off until the verdict allows it.
   */
  function renderFooter() {
    if (!dom || !state) return;
    const access = state.access;
    if (access && !access.can_comment) {
      renderAccessBanner(access);
      return;
    }
    renderComposer();
  }

  function renderComposer() {
    const footer = dom.footer;
    if (footer.querySelector(':scope > .comments-thread-composer')) {
      updateSendButton();
      return;
    }
    // The draft survives a re-render with its formatting.
    const draft = dom.composer ? dom.composer.getStyledText() : null;
    destroyComposer();
    footer.textContent = '';

    const replyBar = document.createElement('div');
    replyBar.className = 'reply-banner comments-thread-reply';
    replyBar.hidden = true;

    const composer = document.createElement('div');
    composer.className = 'input-area comments-thread-composer';

    // The same rich field as the chat's: formatting bar, shortcuts, and
    // Markdown / HTML converted on send under the shared markup mode.
    const input = document.createElement('div');
    input.className = 'message-input comments-thread-input';
    input.id = INPUT_ID;
    input.spellcheck = true;
    input.setAttribute('placeholder', I18n.t('comments.placeholder'));
    input.setAttribute('data-i18n-attr', 'placeholder:comments.placeholder');
    input.addEventListener('input', () => updateSendButton());

    const emoji = document.createElement('button');
    emoji.type = 'button';
    emoji.className = 'btn-icon emoji-btn';
    emoji.dataset.emojiTarget = INPUT_ID;
    emoji.innerHTML = ICONS.emoji;
    setLabel(emoji, 'aria-label', 'chat.emoji');
    setLabel(emoji, 'data-tooltip', 'chat.emoji');

    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'send-btn comments-thread-send';
    send.innerHTML = ICONS.send;
    setLabel(send, 'aria-label', 'comments.send');
    setLabel(send, 'data-tooltip', 'comments.send');
    send.addEventListener('click', () => submit());

    composer.append(input, emoji, send);
    footer.append(replyBar, composer);

    dom.input = input;
    dom.composer = RichComposer.create(input, {
      placeholder: I18n.t('comments.placeholder'),
      onSubmit: () => submit(),
    });
    if (dom.composer && draft && draft.length) dom.composer.setStyledText(draft);
    dom.sendButton = send;
    dom.replyBar = replyBar;
    if (dom.composer && typeof VoiceComposer !== 'undefined') {
      dom.voice = VoiceComposer.attach(composer, {
        sendButton: send,
        chat: () => (state ? VoiceTranscripts.chatOf(`${state.channel.id}/${state.post.id}`) : null),
        texts: () => Array.from(dom.list.querySelectorAll('.message-text')).slice(-40).map((node) => node.textContent),
        canSend: () => !!(state && state.loaded && state.access && state.access.can_comment) && voicesAllowed(),
        canType: () => true,
        isEmpty: () => !dom.composer || dom.composer.isEmpty(),
        insert: (text) => dom.composer.insertWords(text),
        send: (recording) => submitVoice(recording),
        focus: () => focusComposer(),
      });
    }
    renderReplyBar();
    updateSendButton();
    focusComposer();
  }

  /** Whether the discussion group lets this account send voice messages. */
  function voicesAllowed() {
    const permissions = state && state.discussionInfo && state.discussionInfo.permissions;
    return !permissions || permissions.can_send_voices !== false;
  }

  function destroyComposer() {
    if (dom && dom.voice) {
      dom.voice.destroy();
      dom.voice = null;
    }
    if (dom && dom.composer) {
      dom.composer.destroy();
      dom.composer = null;
    }
  }

  function renderAccessBanner(access) {
    const footer = dom.footer;
    destroyComposer();
    footer.textContent = '';
    dom.input = null;
    dom.sendButton = null;
    dom.replyBar = null;
    if (state) state.replyTo = null;

    const banner = ACCESS_BANNERS[access.reason] || ACCESS_BANNERS.COMMENTS_DISABLED;
    const root = document.createElement('div');
    root.className = 'restriction-banner comments-thread-access';
    root.dataset.reason = access.reason || '';

    const content = document.createElement('div');
    content.className = 'restriction-banner-content';

    const message = document.createElement('span');
    message.className = 'restriction-banner-message';
    const text = accessMessage(access);
    I18n.setText(message, text.key, text.params);
    content.appendChild(message);

    if (banner.actionKey && state && state.discussion) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'restriction-banner-btn';
      button.innerHTML = `<span class="restriction-banner-btn-icon" aria-hidden="true">${ICONS.join}</span>`;
      const label = document.createElement('span');
      label.className = 'restriction-banner-btn-text';
      I18n.setText(label, access.join_request ? 'comments.request_join' : banner.actionKey);
      button.appendChild(label);
      button.addEventListener('click', () => joinDiscussion(button, label));
      content.appendChild(button);
    }

    root.appendChild(content);
    footer.appendChild(root);
  }

  /** The banner / toast wording for a refusal: key plus params. */
  function accessMessage(access) {
    if (access.reason === 'JOIN_DISCUSSION_REQUIRED' && access.join_request) {
      return { key: 'comments.join_request_required', params: {} };
    }
    if (access.reason === 'COMMENTS_RESTRICTED' && access.until_date) {
      const date = I18n.formatDate(Number(access.until_date) * 1000, { dateStyle: 'medium', timeStyle: 'short' });
      return { key: 'comments.restricted_until', params: { date } };
    }
    const banner = ACCESS_BANNERS[access.reason] || ACCESS_BANNERS.COMMENTS_DISABLED;
    return { key: banner.messageKey, params: {} };
  }

  async function joinDiscussion(button, label) {
    if (!state || !state.discussion) return;
    const token = state.token;
    const needsApproval = !!(state.access && state.access.join_request);
    button.disabled = true;
    I18n.setText(label, 'comments.joining');

    try {
      await WebSocketManager.joinTarget(state.sessionId, state.discussion.id);
      if (!isCurrent(token)) return;
      if (needsApproval) {
        I18n.setText(label, 'comments.join_requested');
        Toast.success({ messageKey: 'comments.join_requested' });
        return;
      }
      // Membership changes the verdict (and the sync cadence): read it
      // again rather than assuming what the group allows its members.
      const fresh = unwrap(await WebSocketManager.getDiscussion(state.sessionId, state.channel.id, state.post.id));
      if (!isCurrent(token)) return;
      applyDiscussion(fresh);
      loadDiscussionInfo();
      startSync();
      Toast.success({ messageKey: 'comments.joined' });
    } catch (error) {
      if (!isCurrent(token)) return;
      button.disabled = false;
      I18n.setText(label, needsApproval ? 'comments.request_join' : 'comments.join');
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.JOIN_TARGET,
        titleKey: 'comments.join_failed',
      });
    }
  }

  function updateSendButton() {
    if (!dom || !dom.sendButton || !dom.input) return;
    const hasText = dom.input.value.trim().length > 0;
    const allowed = !!(state && state.loaded && state.access && state.access.can_comment);
    const disabled = !hasText || !allowed;
    dom.sendButton.disabled = disabled;
    dom.sendButton.classList.toggle('disabled', disabled);
    if (dom.voice) dom.voice.update();
  }

  // -----------------------------------------------------------------
  // Reply to a comment
  // -----------------------------------------------------------------

  function startReply(message) {
    if (!state || !message || !isServerId(message.id)) return;
    if (!state.access || !state.access.can_comment) return;
    state.replyTo = { id: Number(message.id), message };
    renderReplyBar();
    if (dom && dom.input) dom.input.focus();
  }

  function cancelReply() {
    if (!state || !state.replyTo) return;
    state.replyTo = null;
    renderReplyBar();
  }

  function renderReplyBar() {
    if (!dom || !dom.replyBar) return;
    const bar = dom.replyBar;
    const reply = state && state.replyTo;
    bar.textContent = '';
    bar.hidden = !reply;
    if (!reply) return;

    const message = reply.message;
    const sender = message.sender || {};
    const name = message.out ? I18n.t('messages.you') : sender.name || sender.username || I18n.t('status.unknown');

    const accent = document.createElement('div');
    accent.className = 'reply-banner-bar';

    const body = document.createElement('div');
    body.className = 'reply-banner-body';
    const who = document.createElement('div');
    who.className = 'reply-banner-sender';
    who.textContent = I18n.t('comments.replying_to', { name });
    const preview = document.createElement('div');
    preview.className = 'reply-banner-preview';
    preview.textContent = typeof MessagePreview !== 'undefined' ? MessagePreview.toText(message, 120) : message.text || '';
    body.append(who, preview);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'reply-banner-cancel';
    cancel.innerHTML = ICONS.cancel;
    setLabel(cancel, 'aria-label', 'comments.cancel_reply');
    cancel.addEventListener('click', () => {
      cancelReply();
      focusComposer();
    });

    bar.append(accent, body, cancel);
  }

  // -----------------------------------------------------------------
  // Loading
  // -----------------------------------------------------------------

  function unwrap(response) {
    if (!response || typeof response !== 'object') return {};
    return response.result && typeof response.result === 'object' ? response.result : response;
  }

  function rawMessagesOf(result) {
    return Array.isArray(result && result.messages) ? result.messages : [];
  }

  /**
   * First paint: the thread descriptor and the newest page are fetched
   * together — neither depends on the other.
   */
  async function load() {
    const token = state.token;
    const { sessionId, channel, post } = state;
    try {
      const [discussion, page] = await Promise.all([
        WebSocketManager.getDiscussion(sessionId, channel.id, post.id),
        WebSocketManager.getReplies(sessionId, channel.id, post.id, { limit: PAGE_LIMIT }),
      ]);
      if (!isCurrent(token)) return;
      applyDiscussion(unwrap(discussion));
      applyFirstPage(unwrap(page));
      loadDiscussionInfo();
    } catch (error) {
      if (!isCurrent(token)) return;
      showLoadError(error);
    } finally {
      if (isCurrent(token)) showLoading(false);
    }
  }

  function applyDiscussion(result) {
    if (!state) return;
    const thread = result.thread || {};
    state.thread = thread;
    state.rootId = Number(thread.root_id || (result.root && result.root.id)) || state.rootId;
    state.discussion = result.discussion || state.discussion;
    state.access = result.access || { can_comment: false, reason: 'COMMENTS_DISABLED' };

    const discussion = state.discussion || {};
    state.discussionDialog = {
      id: discussion.id,
      type: 'supergroup',
      peer_type: 'channel',
      title: discussion.name || '',
      name: discussion.name || '',
      username: discussion.username || null,
    };
    state.readSent = Math.max(state.readSent, Number(thread.read_inbox_max_id) || 0);

    renderHeader();
    renderFooter();
  }

  /**
   * Resolve the discussion group's reaction settings and the account's
   * rights there — the comments' reactions are the group's, not the
   * channel's. A hover already in progress is re-evaluated when they land.
   */
  async function loadDiscussionInfo() {
    if (!state || !state.discussion || state.discussion.id == null) return;
    const token = state.token;
    try {
      const response = await WebSocketManager.getEntityInfo(state.sessionId, state.discussion.id);
      if (!isCurrent(token)) return;
      state.discussionInfo = ChatManager.unwrapEntityInfo(response);
      // The group may not take voice messages.
      if (dom && dom.voice) dom.voice.update();
      if (quickReactions && quickReactions.activeItem) quickReactions.show(quickReactions.activeItem);
    } catch (error) {
      console.warn('CommentsThread: discussion info unavailable', error && error.message ? error.message : error);
    }
  }

  function applyFirstPage(result) {
    if (!state) return;
    if (!state.rootId && result.root_id) state.rootId = Number(result.root_id);

    const raw = rawMessagesOf(result);
    const comments = toComments(raw);
    state.count = Number.isFinite(Number(result.count)) ? Number(result.count) : comments.length;
    state.hasMoreOlder = raw.length >= PAGE_LIMIT && state.count > raw.length;
    state.groups = ChatManager.groupMessagesByDate(sortComments(comments));
    updateBounds();
    state.loaded = true;

    renderAll('bottom');
    renderHeader();
    updateSendButton();
    syncPostCounters();
    scheduleReadMark();
    startSync();
  }

  function showLoadError(error) {
    if (!dom || typeof StateView === 'undefined') return;
    if (scroller) scroller.clearAll();
    const code = error && error.code;
    if (code === 'COMMENTS_DISABLED') {
      state.access = { can_comment: false, reason: 'COMMENTS_DISABLED' };
      renderFooter();
      StateView.info(dom.list, {
        size: 'compact',
        icon: 'chat',
        titleKey: 'comments.disabled',
      });
      return;
    }
    StateView.fromError(dom.list, error, {
      size: 'compact',
      action: CONSTANTS.API_METHODS.GET_REPLIES,
      titleKey: 'comments.load_failed',
      onRetry: () => {
        if (!state) return;
        StateView.clear(dom.list);
        showLoading(true);
        load();
      },
    });
  }

  /**
   * Pull the page just before the oldest loaded comment. Reaching the
   * start of the thread mounts the post above it.
   */
  async function loadOlder() {
    if (!state || !state.loaded || state.loadingOlder || !state.hasMoreOlder) return false;
    if (!state.oldestId) {
      state.hasMoreOlder = false;
      mountHead();
      return false;
    }
    const token = state.token;
    state.loadingOlder = true;
    try {
      const response = await WebSocketManager.getReplies(state.sessionId, state.channel.id, state.post.id, {
        limit: PAGE_LIMIT,
        offset_id: state.oldestId,
      });
      if (!isCurrent(token)) return false;
      const result = unwrap(response);
      const raw = rawMessagesOf(result);
      if (Number.isFinite(Number(result.count))) state.count = Number(result.count);
      if (raw.length < PAGE_LIMIT) state.hasMoreOlder = false;

      const fresh = toComments(raw).filter((m) => !findComment(m.id));
      if (fresh.length) insertOlder(fresh);
      if (!state.hasMoreOlder) mountHead();
      renderHeader();
      return fresh.length > 0;
    } catch (error) {
      console.warn('CommentsThread: failed to load older comments', error);
      return false;
    } finally {
      if (isCurrent(token)) state.loadingOlder = false;
    }
  }

  // -----------------------------------------------------------------
  // Comment model
  // -----------------------------------------------------------------

  /**
   * Album-fold, normalise and filter a raw page into renderable comments.
   */
  function toComments(rawMessages) {
    const folded = ChatManager.coalesceAlbumMessages(rawMessages || []);
    return folded
      .map((raw) => normalizeComment(raw))
      .filter((m) => m && (typeof MessageProcessor === 'undefined' || MessageProcessor.shouldDisplayMessage(m)));
  }

  /**
   * Normalise one comment for the renderer. A comment answering the post
   * itself points at the thread root, which already heads the thread, so
   * its quote is dropped — only answers to other comments keep one. Own
   * comments up to the thread's outbox read mark show as read.
   */
  function normalizeComment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const message = Object.assign({}, raw);
    delete message.__normalized;
    if (state.rootId && Number(message.reply_to_msg_id) === Number(state.rootId)) {
      delete message.reply_to_msg_id;
      delete message.reply_to;
      delete message.reply_to_info;
    }
    const readOutbox = Number(state.thread && state.thread.read_outbox_max_id) || 0;
    if (message.out && isServerId(message.id) && Number(message.id) <= readOutbox) {
      message.read = true;
    }
    return ChatManager.normalizeMessage(message);
  }

  function isServerId(id) {
    const numeric = Number(id);
    return Number.isFinite(numeric) && numeric > 0;
  }

  function orderKey(message) {
    return isServerId(message.id) ? Number(message.id) : Number.MAX_SAFE_INTEGER;
  }

  function sortComments(list) {
    return list.slice().sort((a, b) => a.date - b.date || orderKey(a) - orderKey(b));
  }

  function allComments() {
    const out = [];
    for (const group of state.groups) out.push(...group.messages);
    return out;
  }

  function findComment(id) {
    if (!state || id == null) return null;
    const key = String(id);
    for (const group of state.groups) {
      for (const message of group.messages) {
        if (String(message.id) === key) return message;
        if (Array.isArray(message.grouped_message_ids) && message.grouped_message_ids.some((m) => String(m) === key)) {
          return message;
        }
      }
    }
    return null;
  }

  function locateComment(id) {
    const key = String(id);
    for (const group of state.groups) {
      const index = group.messages.findIndex((m) => String(m.id) === key);
      if (index !== -1) return { group, index };
    }
    return null;
  }

  function updateBounds() {
    let oldest = null;
    let newest = null;
    for (const message of allComments()) {
      if (!isServerId(message.id)) continue;
      const id = Number(message.id);
      if (oldest == null || id < oldest) oldest = id;
      if (newest == null || id > newest) newest = id;
    }
    state.oldestId = oldest;
    state.newestId = newest;
  }

  // -----------------------------------------------------------------
  // Rendering
  // -----------------------------------------------------------------

  function withDialog(dialog, fn) {
    const previous = ChatManager.currentDialog;
    ChatManager.currentDialog = dialog;
    try {
      return fn();
    } finally {
      ChatManager.currentDialog = previous;
    }
  }

  function mountScroller() {
    scroller = new VirtualScroller(dom.list, {
      bufferDistance: 2000,
      loadThreshold: 800,
    });
    scroller.createSectionElement = (section) => buildSection(section);
    scroller.onScrollToTop(() => loadOlder());
    bindMediaObserver();

    if (typeof QuickReactionPicker !== 'undefined') {
      quickReactions = new QuickReactionPicker({
        list: dom.list,
        // Comments only: the post heading the thread belongs to the channel.
        getPicks: (item) =>
          item.closest('.comments-thread-section') ? reactionPicksFor(findComment(item.dataset.messageId)) : [],
        onPick: (messageId, pick) => react(messageId, pick),
      });
    }
  }

  /**
   * Build one section. The head (the post) renders against the channel;
   * comment sections against the discussion group, with a day chip only
   * where the day changes — including against the post's day, so the
   * first comments of the post's day do not repeat its chip.
   */
  function buildSection(section) {
    if (section.id === HEAD_SECTION_ID) return buildHeadSection(section);
    const element = withDialog(state.discussionDialog, () =>
      MessageRenderer.createDateSection(section, separatorFor(section))
    );
    element.classList.add('comments-thread-section');
    return element;
  }

  function separatorFor(section) {
    const index = state.groups.findIndex((g) => g.id === section.id);
    let previous = index > 0 ? state.groups[index - 1].timestamp : null;
    if (index === 0 && state.headMounted) previous = headTimestamp();
    return previous !== section.timestamp;
  }

  function headTimestamp() {
    return ChatManager.getDateTimestamp(new Date((state.post.date || 0) * 1000));
  }

  function headSection() {
    // The head is the post as its readers see it: a post by the channel
    // (never "mine", even for the channel's admins), without its own
    // comment bar — the thread is already open.
    const channel = state.channel;
    const post = Object.assign({}, state.post, {
      out: false,
      replies: null,
      sender: {
        id: channel.id,
        name: channel.title || channel.name || '',
        username: channel.username || '',
        channel: true,
      },
    });
    return { id: HEAD_SECTION_ID, timestamp: headTimestamp(), messages: [post] };
  }

  function buildHeadSection(section) {
    const element = withDialog(state.channel, () => MessageRenderer.createDateSection(section, true));
    element.classList.add('comments-thread-head');
    // The post is shown for context; its reactions stay the channel's.
    element.querySelectorAll('.reaction-chip').forEach((chip) => {
      chip.setAttribute('disabled', 'disabled');
      chip.setAttribute('aria-disabled', 'true');
      chip.tabIndex = -1;
    });

    const marker = document.createElement('div');
    marker.className = 'date-separator comments-thread-start';
    marker.setAttribute('role', 'separator');
    const label = document.createElement('span');
    label.className = 'date-separator-text';
    I18n.setText(label, 'comments.discussion_started');
    marker.appendChild(label);
    element.appendChild(marker);

    if (!allComments().length) {
      const empty = document.createElement('div');
      empty.className = 'comments-thread-empty';
      const icon = document.createElement('div');
      icon.className = 'comments-thread-empty-icon';
      icon.innerHTML = ICONS.empty;
      const title = document.createElement('div');
      title.className = 'comments-thread-empty-title';
      I18n.setText(title, 'comments.empty_title');
      const description = document.createElement('div');
      description.className = 'comments-thread-empty-description';
      I18n.setText(description, 'comments.empty_description');
      empty.append(icon, title, description);
      element.appendChild(empty);
    }
    return element;
  }

  /**
   * Replace every section. `anchor` is `'bottom'` to pin the newest
   * comment, or `'keep'` to hold the distance from the bottom (deletions,
   * out-of-order inserts).
   */
  function renderAll(anchor) {
    if (!scroller) return;
    const list = dom.list;
    const fromBottom = list.scrollHeight - list.scrollTop;
    if (typeof StateView !== 'undefined') StateView.clear(list);

    state.headMounted = !state.hasMoreOlder;
    const sections = state.headMounted ? [headSection()].concat(state.groups) : state.groups.slice();
    scroller.setSections(sections);
    armMedia(list);

    requestAnimationFrame(() => {
      if (!scroller || !dom) return;
      if (anchor === 'keep') {
        list.scrollTop = list.scrollHeight - fromBottom;
      } else {
        scroller.scrollToBottom(false);
      }
      updateScrollDownButton();
    });
  }

  /**
   * Re-render one section in place — or its stored markup when the
   * scroller has virtualised it away.
   */
  function refreshSection(sectionId) {
    if (!scroller) return;
    const section =
      sectionId === HEAD_SECTION_ID ? headSection() : state.groups.find((g) => g.id === sectionId);
    if (!section) return;
    const fresh = buildSection(section);

    const buffered = scroller.bufferedSections.get(sectionId);
    if (buffered) {
      buffered.innerHTML = fresh.innerHTML;
      return;
    }
    const current = scroller.sectionElements.get(sectionId);
    if (!current || !current.parentNode) return;
    scroller.intersectionObserver.unobserve(current);
    scroller.resizeObserver.unobserve(current);
    current.parentNode.replaceChild(fresh, current);
    scroller.sectionElements.set(sectionId, fresh);
    scroller.intersectionObserver.observe(fresh);
    scroller.resizeObserver.observe(fresh);
    scroller.scheduleUpdate('comments-section-refresh');
  }

  /** `refreshSection` that keeps the content on screen where it was. */
  function refreshSectionAnchored(sectionId) {
    const list = dom.list;
    const before = list.scrollHeight;
    refreshSection(sectionId);
    const delta = list.scrollHeight - before;
    if (delta) list.scrollTop += delta;
  }

  function mountHead() {
    if (!state || state.headMounted || !scroller) return;
    state.headMounted = true;
    // The first comment section may share the post's day: its chip goes,
    // since the head now carries it.
    if (state.groups.length) refreshSectionAnchored(state.groups[0].id);
    scroller.prependSections([headSection()]);
  }

  function insertOlder(messages) {
    const older = ChatManager.groupMessagesByDate(sortComments(messages));
    const first = state.groups[0];
    if (first && older.length && older[older.length - 1].timestamp === first.timestamp) {
      const sameDay = older.pop();
      first.messages = sortComments(sameDay.messages.concat(first.messages));
      refreshSectionAnchored(first.id);
    }
    if (older.length) {
      state.groups = older.concat(state.groups);
      scroller.prependSections(older);
    }
    updateBounds();
  }

  /**
   * Add one comment. The common case — the newest comment of the latest
   * day — appends to the live section without rebuilding it, so media
   * already on screen keep their decoded frames.
   */
  function addComment(message, { reveal = false } = {}) {
    const stickToBottom = reveal || isAtBottom();
    const day = ChatManager.getDateTimestamp(new Date(message.date * 1000));
    const last = state.groups[state.groups.length - 1];
    const firstComment = !allComments().length;

    if (last && last.timestamp === day && isTailOf(last, message)) {
      last.messages.push(message);
      appendToSection(last, message);
    } else if (!last || day > last.timestamp) {
      const group = ChatManager.groupMessagesByDate([message])[0];
      state.groups.push(group);
      scroller.appendSections([group], false);
    } else {
      const group = state.groups.find((g) => g.timestamp === day);
      if (group) {
        group.messages = sortComments(group.messages.concat([message]));
        refreshSection(group.id);
      } else {
        state.groups = ChatManager.groupMessagesByDate(sortComments(allComments().concat([message])));
        renderAll('keep');
      }
    }

    if (firstComment && state.headMounted) refreshSection(HEAD_SECTION_ID);
    updateBounds();
    if (stickToBottom) requestAnimationFrame(() => scrollToNewest(true));
    else updateScrollDownButton();
  }

  function isTailOf(group, message) {
    const tail = group.messages[group.messages.length - 1];
    return !tail || (message.date - tail.date || orderKey(message) - orderKey(tail)) >= 0;
  }

  /** Mirror of `ChatManager.appendMessageToLiveSection` for the thread. */
  function appendToSection(group, message) {
    const element = scroller.sectionElements.get(group.id);
    if (!element || element.dataset.buffered === 'true' || scroller.bufferedSections.has(group.id)) {
      refreshSection(group.id);
      return;
    }

    withDialog(state.discussionDialog, () => {
      const lastChunk = element.querySelector(':scope > .bubbles-group:last-of-type');
      const previous = group.messages.length >= 2 ? group.messages[group.messages.length - 2] : null;
      const count = lastChunk ? parseInt(lastChunk.dataset.messageCount || '0', 10) || 0 : 0;
      const canJoin = !!(lastChunk && previous && ChatManager.canChunkWith(previous, message) && count < 20);

      if (canJoin) {
        const tail = lastChunk.querySelector(':scope > .message-item.message-last-in-group');
        if (tail) tail.classList.remove('message-last-in-group');
        const item = MessageRenderer.createMessageElement(
          message,
          count,
          count + 1,
          0,
          lastChunk.classList.contains('bubbles-group-last'),
          lastChunk.classList.contains('has-avatar')
        );
        item.classList.remove('message-first-in-group');
        item.classList.add('message-last-in-group');
        lastChunk.appendChild(item);
        lastChunk.dataset.messageCount = String(count + 1);
      } else {
        if (lastChunk) lastChunk.classList.remove('bubbles-group-last');
        const chunk = MessageRenderer.createBubblesGroup([message], 1, 2);
        chunk.classList.remove('bubbles-group-first');
        chunk.classList.add('bubbles-group-last');
        element.appendChild(chunk);
      }
    });

    element.dataset.messageCount = String(group.messages.length);
    scroller.resizeObserver.unobserve(element);
    scroller.resizeObserver.observe(element);
    scroller.scheduleUpdate('comments-appended');
  }

  /**
   * Swap one comment for an updated copy (id graduation, edit, delivery
   * state) and redraw just its bubble.
   */
  function replaceComment(id, next) {
    const located = locateComment(id);
    if (!located) return false;
    located.group.messages[located.index] = next;
    if (!replaceCommentNode(id, next)) refreshSection(located.group.id);
    return true;
  }

  function commentNode(id) {
    if (!dom) return null;
    return dom.list.querySelector(
      `.comments-thread-section .message-item[data-message-id="${CSS.escape(String(id))}"]`
    );
  }

  function replaceCommentNode(id, message) {
    const item = commentNode(id);
    if (!item) return false;
    const chunk = item.parentElement;
    const siblings = chunk ? Array.from(chunk.querySelectorAll(':scope > .message-item')) : [item];
    const replacement = withDialog(state.discussionDialog, () =>
      MessageRenderer.createMessageElement(
        message,
        Math.max(0, siblings.indexOf(item)),
        siblings.length || 1,
        0,
        !!(chunk && chunk.classList.contains('bubbles-group-last')),
        item.classList.contains('has-group-avatar')
      )
    );
    replacement.classList.toggle('message-first-in-group', item.classList.contains('message-first-in-group'));
    replacement.classList.toggle('message-last-in-group', item.classList.contains('message-last-in-group'));
    item.replaceWith(replacement);
    return true;
  }

  function removeComments(ids) {
    if (!state || !Array.isArray(ids) || !ids.length) return;
    const drop = new Set(ids.map(String));
    let removed = 0;
    const remaining = [];
    for (const group of state.groups) {
      const kept = group.messages.filter((message) => {
        const members = [message.id].concat(message.grouped_message_ids || []);
        return !members.some((m) => drop.has(String(m)));
      });
      removed += group.messages.length - kept.length;
      if (kept.length) {
        group.messages = kept;
        remaining.push(group);
      }
    }
    if (!removed) return;
    state.groups = remaining;
    state.count = Math.max(0, state.count - removed);
    updateBounds();
    renderAll('keep');
    afterThreadChange();
  }

  // -----------------------------------------------------------------
  // Media pipeline (same wiring as PopupChatPreview)
  // -----------------------------------------------------------------

  function armMedia(root) {
    if (!root) return;
    if (typeof MediaLoaderUI !== 'undefined') {
      if (MediaLoaderUI.setupTilesIn) MediaLoaderUI.setupTilesIn(root);
      if (MediaLoaderUI.setupInlinePlayersIn) MediaLoaderUI.setupInlinePlayersIn(root);
    }
    if (typeof StickerRenderer !== 'undefined' && StickerRenderer.setupIn) {
      StickerRenderer.setupIn(root);
    }
  }

  function disarmMedia(root) {
    if (!root) return;
    if (typeof MediaLoaderUI !== 'undefined') {
      if (MediaLoaderUI.teardownTilesIn) MediaLoaderUI.teardownTilesIn(root);
      if (MediaLoaderUI.teardownInlinePlayersIn) MediaLoaderUI.teardownInlinePlayersIn(root);
    }
    if (typeof StickerRenderer !== 'undefined' && StickerRenderer.teardownIn) {
      StickerRenderer.teardownIn(root);
    }
    if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.destroy && root.querySelectorAll) {
      root.querySelectorAll('.custom-emoji-host').forEach((host) => CustomEmojiRenderer.destroy(host));
    }
  }

  function bindMediaObserver() {
    if (mediaObserver || typeof MutationObserver === 'undefined' || !dom) return;
    mediaObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) armMedia(node);
        });
        mutation.removedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE && !node.isConnected) disarmMedia(node);
        });
      }
    });
    mediaObserver.observe(dom.list, { childList: true, subtree: true });
  }

  function unbindMediaObserver() {
    if (!mediaObserver) return;
    mediaObserver.disconnect();
    mediaObserver = null;
  }

  // -----------------------------------------------------------------
  // Sending
  // -----------------------------------------------------------------

  function submit() {
    if (!state || !dom || !dom.input) return;
    const draft = readDraft();
    if (!draft.text) return;
    if (!state.loaded) return;
    if (!state.access || !state.access.can_comment) {
      notifyAccess(state.access || { reason: 'COMMENTS_DISABLED' });
      return;
    }

    const replyTo = state.replyTo;
    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    state.pending.set(tempId, {
      // The plain text is what the live echo is matched by.
      text: draft.text,
      body: draft.formatted ? draft.html : draft.text,
      html: draft.formatted,
      replyToId: replyTo ? replyTo.id : 0,
      settledId: 0,
      failed: false,
    });

    if (dom.composer) dom.composer.clear();
    else dom.input.value = '';
    cancelReply();
    updateSendButton();

    addComment(buildPendingComment(tempId, draft, replyTo), { reveal: true });
    deliver(tempId);
  }

  /** Send a voice message recorded here (`VoiceComposer`) as a comment. */
  function submitVoice(recording) {
    if (!state || !state.access || !state.access.can_comment) return;
    const replyTo = state.replyTo;
    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    state.pending.set(tempId, {
      text: '',
      body: '',
      voice: recording,
      replyToId: replyTo ? replyTo.id : 0,
      settledId: 0,
      failed: false,
    });
    cancelReply();
    addComment(buildPendingComment(tempId, { text: '', voice: recording }, replyTo), { reveal: true });
    deliver(tempId);
  }

  /** The composer's content as it will be sent (see `Markup.render`). */
  function readDraft() {
    if (!dom.composer) {
      const text = dom.input.value.trim();
      return { text, html: '', formatted: false };
    }
    const mode = typeof MarkupMode !== 'undefined' ? MarkupMode.current() : Markup.MODES.AUTO;
    return Markup.render(dom.composer.getStyledText(), mode);
  }

  function buildPendingComment(tempId, draft, replyTo) {
    const temp = {
      id: tempId,
      text: draft.text,
      text_html: draft.html || undefined,
      date: typeof OutgoingMessages !== 'undefined' ? OutgoingMessages.serverNow() : Math.floor(Date.now() / 1000),
      out: true,
      pending: true,
      peer_id: state.discussion ? state.discussion.id : undefined,
    };
    if (draft.voice) {
      temp.media_type = 'voice';
      temp.media_details = {
        id: tempId,
        pending: true,
        duration: Math.round(draft.voice.seconds),
        waveform_hex: draft.voice.waveform,
      };
      temp.content = [{ media_type: temp.media_type, media_details: temp.media_details }];
    }
    if (replyTo) {
      const quoted = replyTo.message;
      temp.reply_to_msg_id = replyTo.id;
      temp.reply_to_info = {
        __normalized_reply: true,
        id: replyTo.id,
        text: quoted.text || '',
        sender: quoted.sender || null,
        media_type: quoted.media_type || null,
        not_available: false,
        is_deleted: false,
      };
    }
    return ChatManager.normalizeMessage(temp);
  }

  async function deliver(tempId) {
    if (!state) return;
    const entry = state.pending.get(tempId);
    if (!entry) return;
    const token = state.token;
    const { sessionId, channel, post } = state;
    let path = null;
    try {
      const options = { reply_to_msg_id: entry.replyToId || undefined, html: entry.html || undefined };
      if (entry.voice) {
        path = await LocalFiles.saveTemporary(entry.voice.blob, 'voice.ogg');
        if (!path) throw new Error('The recording could not be saved');
        options.content = { voices: [{ file: path, waveform: entry.voice.waveform }] };
      }
      const response = await WebSocketManager.sendComment(sessionId, channel.id, post.id, entry.body, options);
      if (!isCurrent(token)) return;
      const result = unwrap(response);
      const realId = Number(result.msg_id) || 0;
      confirmPending(tempId, realId, Number(result.date) || 0);
      // The media of the comment, playable, is in the server's copy.
      if (entry.voice && !entry.settledId) reloadComment(realId);
    } catch (error) {
      if (!isCurrent(token)) return;
      failPending(tempId);
      handleSendError(error);
    } finally {
      if (path) LocalFiles.removeTemporary(path);
    }
  }

  /**
   * The server accepted a pending comment. If its live echo already
   * replaced the bubble there is nothing left to do; otherwise the bubble
   * graduates to the real id.
   */
  function confirmPending(tempId, realId, date) {
    const entry = state.pending.get(tempId);
    state.pending.delete(tempId);
    if (entry && entry.settledId) return;

    const temp = findComment(tempId);
    if (!temp) return;
    if (realId && findComment(realId)) {
      removeLocal(tempId);
      return;
    }
    const settled = Object.assign({}, temp, {
      id: realId || temp.id,
      date: date || temp.date,
      pending: false,
      failed: false,
    });
    replaceComment(tempId, settled);
    if (realId) {
      state.count += 1;
      afterThreadChange();
    }
  }

  function failPending(tempId) {
    const entry = state.pending.get(tempId);
    if (entry) entry.failed = true;
    const temp = findComment(tempId);
    if (temp) replaceComment(tempId, Object.assign({}, temp, { pending: false, failed: true }));
  }

  function retryPending(tempId) {
    if (!state || !state.access || !state.access.can_comment) return;
    const entry = state.pending.get(tempId);
    const temp = findComment(tempId);
    if (!entry || !temp) return;
    entry.failed = false;
    replaceComment(tempId, Object.assign({}, temp, { pending: true, failed: false }));
    deliver(tempId);
  }

  /** Drop a local-only bubble (a pending comment superseded by its echo). */
  function removeLocal(id) {
    const located = locateComment(id);
    if (!located) return;
    located.group.messages.splice(located.index, 1);
    if (!located.group.messages.length) {
      state.groups = state.groups.filter((g) => g !== located.group);
      renderAll('keep');
      return;
    }
    refreshSection(located.group.id);
  }

  /**
   * A comment refused by the server says why: the verdict is updated and
   * the footer redrawn for refusals that hold (join first, restricted,
   * read-only); slow mode and transient failures are reported once.
   */
  function handleSendError(error) {
    const code = error && error.code;
    const info = (error && error.payload && error.payload.error) || {};
    if (ACCESS_BANNERS[code]) {
      state.access = Object.assign({}, state.access, {
        can_comment: false,
        reason: code,
        join_request: !!info.join_request,
        until_date: info.until_date || undefined,
      });
      renderFooter();
      notifyAccess(state.access);
      return;
    }
    if (code === 'SLOWMODE_ACTIVE' || /^SLOWMODE_WAIT/.test(String(info.rpc_error || code || ''))) {
      const wait = Number(info.retry_after) || Number((String(info.rpc_error || '').match(/_(\d+)$/) || [])[1]) || 0;
      Toast.show({ variant: 'info', messageKey: 'comments.slowmode', params: { seconds: wait } });
      return;
    }
    Toast.fromError(error, {
      action: CONSTANTS.API_METHODS.SEND_COMMENT,
      titleKey: 'comments.send_failed',
    });
  }

  function notifyAccess(access) {
    const text = accessMessage(access);
    Toast.show({ variant: 'warning', messageKey: text.key, params: text.params });
  }

  // -----------------------------------------------------------------
  // Live updates and sync
  // -----------------------------------------------------------------

  function attachLiveUpdates() {
    if (liveListener || typeof WebSocketManager === 'undefined') return;
    liveListener = (event) => handleLiveUpdate(event && event.detail);
    WebSocketManager.on('update', liveListener);
  }

  function detachLiveUpdates() {
    if (!liveListener) return;
    WebSocketManager.off('update', liveListener);
    liveListener = null;
  }

  function handleLiveUpdate(detail) {
    if (!state || !state.loaded || !detail || !detail.update_type) return;
    if (detail.session_id && detail.session_id !== state.sessionId) return;
    const data = detail.data || {};

    switch (detail.update_type) {
      case 'updateNewMessage':
      case 'updateNewChannelMessage':
        if (belongsToThread(data)) receiveComment(normalizeComment(data));
        break;
      case 'updateEditMessage':
      case 'updateEditChannelMessage':
        if (belongsToThread(data)) applyCommentEdit(data);
        else if (isPostUpdate(data)) applyPostEdit(data);
        break;
      case 'updateMessageReactions':
        // The frame names the message only; the counts are read back.
        if (state.discussion && Number(data.peer_id) === Number(state.discussion.id) && findComment(data.message_id)) {
          refreshCommentReactions(data.message_id);
        }
        break;
      case 'updateDeleteChannelMessages': {
        const ids = Array.isArray(data.message_ids) ? data.message_ids : [];
        if (state.discussion && Number(data.channel_id) === Number(state.discussion.id)) {
          removeComments(ids);
        } else if (Number(data.channel_id) === Number(state.channel.id) && ids.some((id) => Number(id) === Number(state.post.id))) {
          // The post is gone, and its thread with it.
          close();
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * A message of the discussion group belongs to this thread when it
   * answers the root directly or names it as its thread top.
   */
  function belongsToThread(data) {
    if (!state.discussion || !state.rootId) return false;
    if (Number(data.peer_id) !== Number(state.discussion.id)) return false;
    const root = Number(data.reply_to_top_id || data.reply_to_msg_id);
    return root === Number(state.rootId);
  }

  function isPostUpdate(data) {
    return Number(data.peer_id) === Number(state.channel.id) && Number(data.id) === Number(state.post.id);
  }

  /**
   * Take in a comment that arrived from the server (live update or sync).
   * An own comment matching a pending bubble settles that bubble instead
   * of adding a second one.
   */
  function receiveComment(message) {
    if (!state || !message) return;
    if (typeof MessageProcessor !== 'undefined' && !MessageProcessor.shouldDisplayMessage(message)) return;
    if (findComment(message.id)) return;

    if (message.out) {
      const tempId = matchPending(message);
      if (tempId) {
        state.pending.get(tempId).settledId = Number(message.id);
        replaceComment(tempId, message);
        state.count += 1;
        afterThreadChange();
        return;
      }
    }
    state.count += 1;
    addComment(message);
    afterThreadChange();
  }

  function matchPending(message) {
    const text = (message.text || '').trim();
    const replyToId = Number(message.reply_to_msg_id) || 0;
    for (const [tempId, entry] of state.pending) {
      if (entry.settledId || entry.failed) continue;
      if (entry.text === text && (entry.replyToId || 0) === replyToId) return tempId;
    }
    return null;
  }

  function applyCommentEdit(data) {
    const existing = findComment(data.id);
    if (!existing) return;
    const has = (key) => Object.prototype.hasOwnProperty.call(data, key);
    const merged = Object.assign({}, existing);
    delete merged.__normalized;
    ['text', 'text_html', 'entities', 'reactions', 'edit_date', 'edited', 'edit_hide', 'replies'].forEach((key) => {
      if (has(key)) merged[key] = data[key];
    });
    if (has('media')) {
      merged.media = data.media;
      delete merged.content;
      delete merged.media_type;
      delete merged.media_details;
    }
    const next = normalizeComment(merged);
    if (next) replaceComment(existing.id, next);
  }

  /** The server's copy of one comment, or null when the thread is gone. */
  async function readComment(numericId, token) {
    const response = await WebSocketManager.getReplies(state.sessionId, state.channel.id, state.post.id, {
      limit: 1,
      min_id: numericId - 1,
      max_id: numericId + 1,
      enrich_replies: false,
    });
    if (!isCurrent(token)) return null;
    return rawMessagesOf(unwrap(response)).find((m) => Number(m && m.id) === numericId) || null;
  }

  /** Put the server's copy of a comment in place of the one shown. */
  async function reloadComment(numericId) {
    if (!isServerId(numericId)) return;
    const token = state.token;
    // Just sent, it can take a moment to be readable.
    for (const delay of [0, 1500, 4000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (!isCurrent(token)) return;
      try {
        const fresh = await readComment(numericId, token);
        const next = fresh && normalizeComment(fresh);
        if (next) {
          replaceComment(numericId, next);
          return;
        }
      } catch (error) {
        console.warn('CommentsThread: comment reload failed', error && error.message ? error.message : error);
      }
    }
  }

  /** Re-read one comment and patch its reaction chips. */
  async function refreshCommentReactions(id) {
    const numericId = Number(id);
    if (!isServerId(numericId)) return;
    const token = state.token;
    try {
      const fresh = await readComment(numericId, token);
      if (fresh) setReactions(numericId, fresh.reactions || null);
    } catch (error) {
      console.warn('CommentsThread: reactions refresh failed', error && error.message ? error.message : error);
    }
  }

  function applyPostEdit(data) {
    const merged = Object.assign({}, state.post);
    delete merged.__normalized;
    ['text', 'text_html', 'entities', 'reactions', 'edit_date', 'edited', 'replies'].forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(data, key)) merged[key] = data[key];
    });
    state.post = ChatManager.normalizeMessage(merged) || state.post;
    if (state.headMounted) refreshSection(HEAD_SECTION_ID);
  }

  /**
   * Periodic reconciliation with the server. Telegram pushes comments,
   * edits, deletions and reactions of a discussion group only to its
   * members, and not reliably even then, so the open thread re-reads its
   * newest window: non-members often, members as a safety net.
   */
  function startSync() {
    stopSync();
    if (!state) return;
    const member = !!(state.discussion && state.discussion.is_member);
    syncTimer = setInterval(syncThread, member ? SYNC_INTERVAL : POLL_INTERVAL);
  }

  function stopSync() {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
  }

  /**
   * One request covers the loaded tail of the thread (up to the server's
   * page cap): comments missing locally are added, changed ones patched,
   * and loaded ones the server no longer returns are dropped.
   */
  async function syncThread() {
    if (!state || !state.loaded || state.syncing || document.hidden) return;
    const token = state.token;
    const loaded = allComments().filter((m) => isServerId(m.id)).length;
    const limit = Math.min(SYNC_WINDOW_LIMIT, Math.max(PAGE_LIMIT, loaded));
    // Comments that land while the request is in flight are newer than
    // this and must not be mistaken for deleted ones.
    const newestAtRequest = state.newestId || 0;
    state.syncing = true;
    try {
      const response = await WebSocketManager.getReplies(state.sessionId, state.channel.id, state.post.id, {
        limit,
      });
      if (!isCurrent(token)) return;
      const result = unwrap(response);
      const raw = rawMessagesOf(result);
      reconcile(raw, raw.length < limit, newestAtRequest);
      // The server's total is authoritative (it also counts what lies
      // beyond the loaded window).
      if (Number.isFinite(Number(result.count)) && Number(result.count) !== state.count) {
        state.count = Number(result.count);
        afterThreadChange();
      }
    } catch (error) {
      console.warn('CommentsThread: sync failed', error && error.message ? error.message : error);
    } finally {
      if (isCurrent(token)) state.syncing = false;
    }
  }

  /**
   * Bring the loaded comments in line with a fresh newest window.
   * `complete` means the window holds the whole thread, so every loaded
   * comment up to `newestAtRequest` must be in it; otherwise only those
   * the window reaches down to are judged.
   */
  function reconcile(raw, complete, newestAtRequest) {
    const present = new Set();
    let oldestFetched = Infinity;
    raw.forEach((message) => {
      if (!message) return;
      if (isServerId(message.id)) {
        present.add(String(message.id));
        oldestFetched = Math.min(oldestFetched, Number(message.id));
      }
      (message.album_msg_ids || []).forEach((id) => present.add(String(id)));
    });

    const gone = allComments()
      .filter((m) => isServerId(m.id) && Number(m.id) <= newestAtRequest)
      .filter((m) => complete || Number(m.id) >= oldestFetched)
      .filter((m) => !present.has(String(m.id)))
      .map((m) => m.id);
    if (gone.length) removeComments(gone);

    raw.forEach((message) => {
      const existing = message && findComment(message.id);
      if (existing && commentChanged(existing, message)) applyCommentEdit(message);
    });

    sortComments(toComments(raw).filter((m) => !findComment(m.id))).forEach((m) => receiveComment(m));
  }

  function commentChanged(existing, fresh) {
    return (
      (fresh.text || '') !== (existing.text || '') ||
      (Number(fresh.edit_date) || 0) !== (Number(existing.edit_date) || 0) ||
      JSON.stringify(fresh.reactions || null) !== JSON.stringify(existing.reactions || null)
    );
  }

  function afterThreadChange() {
    if (!state) return;
    updateBounds();
    renderHeader();
    syncPostCounters();
    scheduleReadMark();
  }

  // -----------------------------------------------------------------
  // Read marks and the post's counters
  // -----------------------------------------------------------------

  function scheduleReadMark() {
    if (!state || !state.loaded) return;
    clearTimeout(readTimer);
    readTimer = setTimeout(markRead, READ_MARK_DELAY);
  }

  async function markRead() {
    if (!state || !state.loaded || document.hidden || !isAtBottom()) return;
    const newest = state.newestId;
    const alreadyRead = Math.max(state.readSent, Number(state.thread.read_inbox_max_id) || 0);
    if (!newest || newest <= alreadyRead) return;

    const token = state.token;
    state.readSent = newest;
    try {
      await WebSocketManager.readDiscussion(state.sessionId, state.channel.id, state.post.id, newest);
      if (!isCurrent(token)) return;
      state.thread.read_inbox_max_id = Math.max(Number(state.thread.read_inbox_max_id) || 0, newest);
      syncPostCounters();
    } catch (error) {
      if (isCurrent(token)) state.readSent = alreadyRead;
      console.warn('CommentsThread: read mark failed', error && error.message ? error.message : error);
    }
  }

  /**
   * Mirror the thread onto the post's comment bar: total, newest comment,
   * read mark and the most recent commenters (newest first, distinct).
   */
  function syncPostCounters() {
    if (!state || !state.loaded || typeof ChatManager === 'undefined') return;
    const previous = state.post.replies || {};
    const replies = Object.assign({}, previous, { comments: true, count: Math.max(0, state.count) });

    if (state.newestId) replies.max_id = state.newestId;
    else delete replies.max_id;

    // Own comments are read by definition.
    const newestOwn = allComments()
      .filter((m) => m.out && isServerId(m.id))
      .reduce((max, m) => Math.max(max, Number(m.id)), 0);
    const readMax = Math.max(
      Number(previous.read_max_id) || 0,
      Number(state.thread.read_inbox_max_id) || 0,
      state.readSent || 0,
      newestOwn
    );
    if (readMax) replies.read_max_id = Math.min(readMax, replies.max_id || readMax);

    const repliers = recentRepliers();
    if (repliers.length) replies.recent_repliers = repliers;
    else if (!replies.count) delete replies.recent_repliers;

    state.post = Object.assign({}, state.post, { replies });
    const chatDialog = ChatManager.currentDialog;
    if (chatDialog && Number(chatDialog.id) === Number(state.channel.id)) {
      ChatManager.applyRepliesPatch(state.post.id, replies);
    }
  }

  function recentRepliers() {
    const seen = new Set();
    const out = [];
    const newestFirst = allComments()
      .filter((m) => isServerId(m.id))
      .sort((a, b) => Number(b.id) - Number(a.id));
    for (const message of newestFirst) {
      const sender = message.sender;
      if (!sender || sender.id == null) continue;
      const key = String(sender.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        type: sender.channel ? 'channel' : 'user',
        id: sender.id,
        name: sender.name || sender.username || '',
      });
      if (out.length >= REPLIERS_LIMIT) break;
    }
    return out;
  }

  // -----------------------------------------------------------------
  // Scrolling
  // -----------------------------------------------------------------

  function isAtBottom() {
    if (!dom || !dom.list) return false;
    const list = dom.list;
    return list.scrollHeight - list.scrollTop - list.clientHeight <= BOTTOM_TOLERANCE_PX;
  }

  function scrollToNewest(smooth) {
    if (!scroller) return;
    scroller.scrollToBottom(!!smooth);
    updateScrollDownButton();
    scheduleReadMark();
  }

  function updateScrollDownButton() {
    if (!dom || !dom.scrollDown) return;
    dom.scrollDown.classList.toggle('invisible', isAtBottom());
  }

  function handleListScroll() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (!state) return;
      closeMenu();
      updateScrollDownButton();
      if (isAtBottom()) scheduleReadMark();
    });
  }

  /**
   * Bring a quoted comment into view, pulling older pages in when it is
   * not loaded yet (bounded, so a quote of a long-gone comment cannot
   * page through the whole thread).
   */
  async function jumpToComment(id) {
    if (!state) return;
    let budget = JUMP_PAGE_BUDGET;
    while (!findComment(id) && state.hasMoreOlder && budget-- > 0) {
      const progressed = await loadOlder();
      if (!state || !progressed) break;
    }
    if (!state) return;
    const located = locateComment(id);
    if (!located) return;
    if (scroller.bufferedSections.has(located.group.id)) scroller.restoreSection(located.group.id);
    const node = commentNode(id);
    if (!node) return;
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    node.classList.add('message-flash');
    setTimeout(() => node.classList.remove('message-flash'), 1500);
  }

  // -----------------------------------------------------------------
  // Interaction
  // -----------------------------------------------------------------

  function handleListClick(event) {
    if (!state) return;
    const target = event.target;

    const failed = target.closest('.delivery-status.failed, [data-voice-retry]');
    if (failed) {
      const item = failed.closest('.message-item');
      if (item) {
        event.preventDefault();
        event.stopPropagation();
        retryPending(item.dataset.messageId);
      }
      return;
    }

    const reply = target.closest('.message-reply');
    if (reply && reply.dataset.replyToId) {
      event.preventDefault();
      event.stopPropagation();
      jumpToComment(reply.dataset.replyToId);
      return;
    }

    const chip = target.closest('.reaction-chip');
    if (chip) {
      event.preventDefault();
      event.stopPropagation();
      const item = chip.closest('.comments-thread-section .message-item');
      if (item && !chip.hasAttribute('disabled')) react(item.dataset.messageId, ChatManager.pickFromChip(chip));
      return;
    }

    // Peer links lead out of the thread into the chat; the thread steps
    // aside first so the chat it opens is not hidden behind it.
    const forwardedPeer = target.closest('.message-forwarded-peer');
    if (forwardedPeer && forwardedPeer.dataset.peerId) {
      event.preventDefault();
      event.stopPropagation();
      const peerId = forwardedPeer.dataset.peerId;
      close({ immediate: true });
      ChatManager.openPeer(peerId);
      return;
    }

    const spoiler = target.closest('.message-spoiler');
    if (spoiler) spoiler.classList.toggle('revealed');
  }

  /** The chat the comments' reactions are judged against: the discussion group. */
  function reactionContext() {
    return { entityInfo: state.discussionInfo, dialog: state.discussionDialog };
  }

  /**
   * Reactions a picker may offer on a comment — the chat's own rules
   * (`ChatManager.listReactionPickerEmojis`) applied to the discussion
   * group: allowed reactions, the account's right to react, the
   * per-message cap. Empty until the group's settings are known.
   */
  function reactionPicksFor(message) {
    if (!state || !state.discussionInfo || !message || !isServerId(message.id)) return [];
    return ChatManager.listReactionPickerEmojis(message, reactionContext());
  }

  /**
   * Set or clear the account's reaction on a comment, from a picker or a
   * chip. As in the chat, picking the reaction already chosen clears it
   * and any other replaces it. Applied optimistically and rolled back
   * when Telegram refuses.
   */
  async function react(messageId, pick) {
    if (!state || !state.discussion || !pick) return;
    const message = findComment(messageId);
    if (!message || !isServerId(message.id)) return;
    if (state.discussionInfo && !ChatManager.canSendReactions(reactionContext())) return;

    const token = state.token;
    const previous = message.reactions ? JSON.parse(JSON.stringify(message.reactions)) : null;
    const alreadyChosen = ChatManager.isReactionChosen(previous, pick);
    setReactions(message.id, ChatManager.toggleReactionLocally(previous, pick));
    try {
      await WebSocketManager.sendReaction(
        state.sessionId,
        state.discussion.id,
        Number(message.id),
        alreadyChosen || pick.type === 'custom_emoji' ? '' : pick.emoji,
        !alreadyChosen && pick.type === 'custom_emoji' ? { custom_emoji_id: pick.documentId } : {}
      );
    } catch (error) {
      if (!isCurrent(token)) return;
      setReactions(message.id, previous);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.SEND_REACTION,
        titleKey: 'notifications.reaction_failed',
        dedupeKey: 'reaction-fail',
      });
    }
  }

  /** Patch one comment's chip strip in place (see ChatManager.refreshMessageReactionsDom). */
  function setReactions(id, reactions) {
    const message = findComment(id);
    if (!message) return;
    const next = Object.assign({}, message, { reactions });
    const located = locateComment(message.id);
    if (!located) return;
    located.group.messages[located.index] = next;

    const node = commentNode(message.id);
    const body = node && node.querySelector('.message-bubble > .message-body');
    if (!body) {
      refreshSection(located.group.id);
      return;
    }
    patchReactionStrip(body, next);
    if (quickReactions) quickReactions.refresh(message.id);
  }

  function patchReactionStrip(body, message) {
    const existing = body.querySelector(':scope > .message-reactions');
    const entries = MessageRenderer.collectReactionEntries(message);
    if (!entries.length) {
      if (existing) {
        ReactionPicks.teardown(existing);
        existing.remove();
      }
      return;
    }
    if (existing) {
      MessageRenderer.patchReactionsStrip(existing, message);
      return;
    }
    const strip = MessageRenderer.createReactionsStrip(message);
    if (!strip) return;
    const meta = body.querySelector(':scope > .message-meta');
    body.insertBefore(strip, meta || null);
  }

  function handleRootKeydown(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // A viewer or dialog opened over the thread owns this Escape.
    if (isCovered()) return;
    if (typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.isOpen()) {
      // The menu closes itself on Escape; the thread stays.
      return;
    }
    if (state && state.replyTo) {
      cancelReply();
    } else {
      close();
    }
    event.preventDefault();
    event.stopPropagation();
  }

  /** Whether another surface (media viewer, modal) lies over the thread. */
  function isCovered() {
    if (!dom || !dom.body) return false;
    const rect = dom.body.getBoundingClientRect();
    const probe = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!probe && !dom.root.contains(probe);
  }

  // -----------------------------------------------------------------
  // Comment menu
  // -----------------------------------------------------------------

  /**
   * Right-click on a comment — or on the post heading the thread — opens
   * the app's context menu with the thread's rows: reactions, Reply, Copy
   * text, the link, and the IDs. Anywhere else in the panel the event is
   * left alone, so the composer keeps the app's editing menu.
   */
  function handleContextMenu(event) {
    if (!state || event.shiftKey) return;
    const item = event.target.closest('.message-item');
    if (!item) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof ContextMenuComponent === 'undefined' || !ContextMenuComponent.open) return;
    const inThread = item.closest('.comments-thread-section');
    const message = inThread ? findComment(item.dataset.messageId) : state.post;
    if (!message) return;
    if (quickReactions) quickReactions.hide();

    ContextMenuComponent.open(event, {
      items: inThread ? commentMenuItems(message) : postMenuItems(message),
      reactions: inThread ? reactionPicksFor(message) : [],
      onSelect: (action) => runMenuAction(action, message),
      onReact: (pick) => react(message.id, pick),
    });
  }

  function commentMenuItems(comment) {
    const items = [];
    const serverId = isServerId(comment.id);
    if (serverId && state.access && state.access.can_comment) {
      items.push({ action: 'reply', icon: 'reply', text: I18n.t('comments.reply') });
    }
    if (hasText(comment)) {
      items.push({ action: 'copy-text', icon: 'copy', text: I18n.t('comments.copy_text') });
    }
    if (serverId) {
      const sender = comment.sender && comment.sender.id != null ? comment.sender.id : comment.from_id;
      items.push(...ContextMenuComponent.messageCopyItems({
        link: MessageLinks.forComment(state.channel, state.post.id, comment.id),
        linkTextKey: 'context_menu.copy_comment_link',
        ids: [
          { textKey: 'context_menu.comment_id', value: comment.id },
          { textKey: 'context_menu.sender_id', value: sender },
          { textKey: 'context_menu.post_id', value: state.post.id },
          { textKey: 'context_menu.discussion_id', value: state.discussion ? state.discussion.id : null },
        ],
      }));
    }
    return items;
  }

  function postMenuItems(post) {
    const items = [];
    if (hasText(post)) {
      items.push({ action: 'copy-text', icon: 'copy', text: I18n.t('comments.copy_text') });
    }
    items.push(...ContextMenuComponent.messageCopyItems({
      link: MessageLinks.forMessage(state.channel, post.id),
      ids: [
        { textKey: 'context_menu.message_id', value: post.id },
        { textKey: 'context_menu.chat_id', value: state.channel.id },
      ],
    }));
    return items;
  }

  function hasText(message) {
    return typeof message.text === 'string' && message.text.trim().length > 0;
  }

  function runMenuAction(action, message) {
    if (!state) return;
    if (action === 'reply') startReply(message);
    else if (action === 'copy-text') FeedbackParts.copyText(message.text, { successKey: 'notifications.copied' });
  }

  /** Close the context menu when it is showing rows of this thread. */
  function closeMenu() {
    if (typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.isOpen()) {
      ContextMenuComponent.hideContextMenu();
    }
  }

  // -----------------------------------------------------------------
  // Global wiring (once)
  // -----------------------------------------------------------------

  function bindGlobals() {
    if (globalsBound) return;
    globalsBound = true;

    // The thread belongs to a post of the active account's open channel.
    document.addEventListener('account-changed', () => close({ immediate: true }));
    document.addEventListener('dialog-changed', () => close({ immediate: true }));
    // Same account, new session id (the server lost the old one): the
    // thread stays open and follows it.
    document.addEventListener('account-session-renewed', (e) => {
      const detail = e.detail || {};
      if (state && state.sessionId === detail.previous_session_id) state.sessionId = detail.session_id;
    });

    document.addEventListener('visibilitychange', () => {
      if (!state || document.hidden) return;
      syncThread();
      scheduleReadMark();
    });

    window.addEventListener('languageChanged', () => {
      if (!state || !dom) return;
      renderHeader();
      if (state.access && !state.access.can_comment) renderAccessBanner(state.access);
      renderReplyBar();
      CommentButton.relabel(dom.root);
    });
  }

  global.CommentsThread = {
    open,
    close,
    isOpen,
  };
})(typeof window !== 'undefined' ? window : this);
