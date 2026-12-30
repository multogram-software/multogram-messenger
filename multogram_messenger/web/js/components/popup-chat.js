/**
 * Messenger - Popup Chat Preview
 *
 * Read-only floating chat preview opened by a long-press on a
 * `.dialog-item`. Shows the same message rendering as the main
 * chat but never marks anything as read (no `mark_read` flag, no
 * `read_history` request) and never exposes an input area or the
 * hover quick-reaction trigger.
 *
 * Architecture notes:
 *   - Reuses `MessageRenderer.createDateSection`, `VirtualScroller`,
 *     `ChatManager.extractMessages`, `ChatManager.normalizeMessage`
 *     and `ChatManager.groupMessagesByDate` so the popup is bug-for-
 *     bug identical to the main chat for everything that is not
 *     specifically suppressed.
 *   - Live-update fan-out comes from the shared
 *     `WebSocketManager.on('update', ...)` event bus. The popup
 *     filters by its own dialog id, mirroring `ChatManager.handleLiveUpdate`.
 *   - `MessageRenderer` static helpers read `ChatManager.currentDialog`
 *     in a couple of places (gallery `parentTargetId`, dialog-type
 *     header rules, custom-emoji resolution). The popup briefly
 *     swaps `ChatManager.currentDialog` for the duration of a
 *     synchronous render pass and restores it on exit so bubbles
 *     are stamped with the popup's dialog rather than the active
 *     one.
 */
(function (global) {
  'use strict';

  const LONG_PRESS_MS = 350;
  const LONG_PRESS_MOVE_TOLERANCE_PX = 6;
  const PAGE_LIMIT = (typeof CONSTANTS !== 'undefined' && CONSTANTS.UI && CONSTANTS.UI.MESSAGE_LOAD_LIMIT) || 50;
  const DEFAULT_WIDTH = 420;
  const DEFAULT_HEIGHT = 560;
  const MIN_WIDTH = 320;
  const MIN_HEIGHT = 360;
  const VIEWPORT_MARGIN = 8;

  // Singleton state — only one popup window is shown at a time.
  let root = null;
  let body = null;
  let messagesList = null;
  let header = null;
  let titleEl = null;
  let avatarEl = null;
  let subtitleEl = null;
  let resizeHandle = null;
  let scroller = null;

  let currentDialog = null;
  let currentSessionId = null;
  let messageGroups = [];
  let oldestMessageId = null;
  let newestMessageId = null;
  let hasMoreOlder = true;
  let isInitialized = false;
  let isLoading = false;
  let activeRequestToken = 0;
  let liveUpdateListener = null;
  let documentListenerBound = false;
  let dragState = null;
  let resizeState = null;

  // Long-press tracking on `#dialogs-list`.
  let pressTimer = null;
  let pressedItem = null;
  let pressOriginX = 0;
  let pressOriginY = 0;
  let pressTriggered = false;

  // Local MutationObserver that arms the media pipeline (gallery
  // tiles, inline players, sticker hosts, custom emoji) for any
  // freshly inserted subtree inside the popup's messages-list.
  // Mirrors `MediaLoaderUI.attachMutationObserver` but bound to the
  // popup's own root so the singleton observer (which only watches
  // `#messages-list`) does not see popup DOM.
  let mediaObserver = null;

  // ResizeObserver that repaints voice-message waveforms when their
  // host bubble width changes. The reference player paints the SVG
  // bars at fixed pixel size; inside a resizable popup we want the
  // bar count to track the available width so the rail fills the
  // bubble like in the official Telegram client.
  let waveformObserver = null;
  // Per-element painter cache so we can debounce repaints with rAF
  // and avoid double-painting during rapid resize events.
  const waveformRepaintPending = new WeakSet();

  /**
   * Fetch the dialog data object for `dialogId` from the dialogs
   * cache. Falls back to `null` when the dialog is not in the cache
   * (the popup refuses to open in that case — opening with stub data
   * would mis-stamp avatars and titles).
   */
  function resolveDialog(dialogId) {
    if (typeof DialogsComponent === 'undefined') return null;
    if (typeof AccountsComponent === 'undefined') return null;
    const account = AccountsComponent.getCurrentAccount && AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return null;
    const cache =
      typeof DialogsComponent.getDialogCache === 'function'
        ? DialogsComponent.getDialogCache(account.session_id)
        : null;
    if (!cache) return null;
    const dialog = cache.get(dialogId) || cache.get(Number(dialogId));
    if (!dialog) return null;
    return { dialog, sessionId: account.session_id };
  }

  // -----------------------------------------------------------------
  // DOM construction
  // -----------------------------------------------------------------

  /**
   * Build the popup window DOM. Constructed on every `open` call and
   * removed from the document on `close` so the popup contributes
   * zero DOM cost when it isn't visible. The state captured by
   * outer-scope variables (`root`, `body`, `messagesList`, ...) is
   * always rebuilt to point at the freshly constructed nodes.
   */
  function buildRoot() {
    root = document.createElement('div');
    root.className = 'popup-chat is-mounting';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    root.setAttribute('aria-label', I18n.t('chat.preview_title'));
    root.style.width = DEFAULT_WIDTH + 'px';
    root.style.height = DEFAULT_HEIGHT + 'px';

    // Header (drag handle + identity + close button).
    header = document.createElement('div');
    header.className = 'popup-chat-header';

    avatarEl = document.createElement('div');
    avatarEl.className = 'popup-chat-avatar';

    const identity = document.createElement('div');
    identity.className = 'popup-chat-identity';

    titleEl = document.createElement('div');
    titleEl.className = 'popup-chat-title';

    subtitleEl = document.createElement('div');
    subtitleEl.className = 'popup-chat-subtitle';
    I18n.setText(subtitleEl, 'chat.preview_subtitle');

    identity.appendChild(titleEl);
    identity.appendChild(subtitleEl);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'popup-chat-close';
    closeBtn.setAttribute('aria-label', I18n.t('chat.preview_close'));
    closeBtn.setAttribute('data-i18n-aria-label', 'chat.preview_close');
    closeBtn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
      ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<line x1="18" y1="6" x2="6" y2="18"></line>' +
      '<line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', () => close());

    header.appendChild(avatarEl);
    header.appendChild(identity);
    header.appendChild(closeBtn);

    // Body — same DOM shape as the main chat for full CSS reuse.
    body = document.createElement('div');
    body.className = 'popup-chat-body messages-container';

    const loading = document.createElement('div');
    loading.className = 'popup-chat-loading';
    loading.innerHTML = '<div class="spinner"></div>';
    body.appendChild(loading);

    messagesList = document.createElement('div');
    messagesList.className = 'popup-chat-messages messages-list';
    body.appendChild(messagesList);

    // Resize handle (manual, bottom-right corner).
    resizeHandle = document.createElement('div');
    resizeHandle.className = 'popup-chat-resize';
    resizeHandle.setAttribute('aria-hidden', 'true');

    root.appendChild(header);
    root.appendChild(body);
    root.appendChild(resizeHandle);

    // Scope click and contextmenu inside the popup so the global
    // chat / dialogs delegated handlers do not pick up popup
    // bubbles. Replies and peer links inside the popup are handled
    // locally below.
    root.addEventListener('contextmenu', (e) => {
      e.stopPropagation();
    });

    messagesList.addEventListener('click', handleBodyClick);

    bindDrag();
    bindResize();

    document.body.appendChild(root);

    // Strip the mount-state class on the next frame so the open
    // animation runs (transform / opacity transition).
    requestAnimationFrame(() => {
      if (root) root.classList.remove('is-mounting');
    });

    return root;
  }

  /**
   * Drop every popup DOM node and reset the outer-scope handles.
   * Called from `close()` after the closing animation has played
   * out so the popup contributes nothing to layout / paint when
   * idle.
   */
  function destroyRoot() {
    if (!root) return;
    if (root.parentNode) root.parentNode.removeChild(root);
    root = null;
    body = null;
    messagesList = null;
    header = null;
    titleEl = null;
    avatarEl = null;
    subtitleEl = null;
    resizeHandle = null;
  }

  function handleBodyClick(event) {
    // Reply preview — jump only when the target is already in the
    // popup's own group cache; otherwise fetch a centered slice.
    const reply = event.target.closest('.message-reply');
    if (reply && reply.dataset.replyToId) {
      event.preventDefault();
      event.stopPropagation();
      jumpToMessage(Number(reply.dataset.replyToId));
      return;
    }
    // Forwarded peer link / spoiler / reaction chip / quote click —
    // these would otherwise fall through to the main chat's
    // delegated handlers and mutate singleton state. The popup is
    // strictly read-only, so swallow them here.
    const forwardedPeer = event.target.closest('.message-forwarded-peer');
    if (forwardedPeer) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const reactionChip = event.target.closest('.reaction-chip');
    if (reactionChip) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const spoiler = event.target.closest('.message-spoiler');
    if (spoiler) {
      spoiler.classList.toggle('revealed');
    }
  }

  // -----------------------------------------------------------------
  // Drag and resize
  // -----------------------------------------------------------------

  function bindDrag() {
    header.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      // The close button has its own click handler; do not start a
      // drag when the press lands on it.
      if (event.target.closest('.popup-chat-close')) return;

      const rect = root.getBoundingClientRect();
      dragState = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
      };
      try {
        header.setPointerCapture(event.pointerId);
      } catch (_) {
        // Capture is best-effort; the document-level listeners below
        // still get the move events.
      }
      root.classList.add('is-dragging');
      event.preventDefault();
    });

    header.addEventListener('pointermove', (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const x = event.clientX - dragState.offsetX;
      const y = event.clientY - dragState.offsetY;
      moveTo(x, y);
    });

    const finish = (event) => {
      if (!dragState) return;
      if (event.pointerId !== dragState.pointerId) return;
      try {
        header.releasePointerCapture(event.pointerId);
      } catch (_) { /* */ }
      dragState = null;
      root.classList.remove('is-dragging');
    };

    header.addEventListener('pointerup', finish);
    header.addEventListener('pointercancel', finish);
  }

  function bindResize() {
    resizeHandle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const rect = root.getBoundingClientRect();
      resizeState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startWidth: rect.width,
        startHeight: rect.height,
      };
      try {
        resizeHandle.setPointerCapture(event.pointerId);
      } catch (_) { /* */ }
      root.classList.add('is-resizing');
      event.preventDefault();
      event.stopPropagation();
    });

    resizeHandle.addEventListener('pointermove', (event) => {
      if (!resizeState || event.pointerId !== resizeState.pointerId) return;
      const dx = event.clientX - resizeState.startX;
      const dy = event.clientY - resizeState.startY;
      const width = Math.max(MIN_WIDTH, Math.min(window.innerWidth - 2 * VIEWPORT_MARGIN, resizeState.startWidth + dx));
      const height = Math.max(MIN_HEIGHT, Math.min(window.innerHeight - 2 * VIEWPORT_MARGIN, resizeState.startHeight + dy));
      root.style.width = width + 'px';
      root.style.height = height + 'px';
      if (scroller && scroller.scheduleUpdate) {
        scroller.scheduleUpdate('popup-resize');
      }
    });

    const finish = (event) => {
      if (!resizeState) return;
      if (event.pointerId !== resizeState.pointerId) return;
      try {
        resizeHandle.releasePointerCapture(event.pointerId);
      } catch (_) { /* */ }
      resizeState = null;
      root.classList.remove('is-resizing');
    };

    resizeHandle.addEventListener('pointerup', finish);
    resizeHandle.addEventListener('pointercancel', finish);
  }

  function bindKeyboard() {
    if (documentListenerBound) return;
    documentListenerBound = true;
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && isOpen()) {
        close();
      }
    });
    window.addEventListener('resize', () => {
      if (isOpen()) clampPosition();
    });
  }

  function moveTo(x, y) {
    const rect = root.getBoundingClientRect();
    const maxX = window.innerWidth - rect.width - VIEWPORT_MARGIN;
    const maxY = window.innerHeight - rect.height - VIEWPORT_MARGIN;
    const clampedX = Math.max(VIEWPORT_MARGIN, Math.min(maxX, x));
    const clampedY = Math.max(VIEWPORT_MARGIN, Math.min(maxY, y));
    root.style.left = clampedX + 'px';
    root.style.top = clampedY + 'px';
  }

  function clampPosition() {
    if (!root || root.classList.contains('hidden')) return;
    const rect = root.getBoundingClientRect();
    moveTo(rect.left, rect.top);
  }

  /**
   * Initial placement: roughly centered horizontally, anchored near
   * the dialog row that triggered the popup so the user keeps spatial
   * context. Falls back to viewport center when no anchor is given.
   */
  function placeNear(anchorRect) {
    const rect = root.getBoundingClientRect();
    const w = rect.width || DEFAULT_WIDTH;
    const h = rect.height || DEFAULT_HEIGHT;
    let x;
    let y;
    if (anchorRect) {
      // Open to the right of the dialog row so the row remains visible.
      x = anchorRect.right + 12;
      y = anchorRect.top - 24;
      if (x + w > window.innerWidth - VIEWPORT_MARGIN) {
        x = anchorRect.left - w - 12;
      }
      if (x < VIEWPORT_MARGIN) {
        x = (window.innerWidth - w) / 2;
      }
    } else {
      x = (window.innerWidth - w) / 2;
      y = (window.innerHeight - h) / 2;
    }
    moveTo(x, y);
  }

  // -----------------------------------------------------------------
  // Header rendering
  // -----------------------------------------------------------------

  function renderHeader(dialog) {
    const isSelf = ChatManager && typeof ChatManager.isSelfDialog === 'function'
      ? ChatManager.isSelfDialog(dialog)
      : false;

    const rawTitle = isSelf
      ? (typeof I18n !== 'undefined' ? I18n.t('dialogs.saved_messages') : 'Saved Messages')
      : dialog.title ||
        (typeof I18n !== 'undefined' ? I18n.t('messages.unknown_title') : 'Unknown');
    titleEl.innerHTML =
      typeof EmojiProcessor !== 'undefined' && EmojiProcessor.processTextForElement
        ? EmojiProcessor.processTextForElement(rawTitle, 'title')
        : rawTitle;

    if (isSelf) {
      avatarEl.innerHTML =
        '<div class="avatar-initial popup-chat-avatar-img avatar-saved" data-color="5">' +
        '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path d="M5 6.2C5 5.07989 5 4.51984 5.21799 4.09202C5.40973 3.71569 5.71569 3.40973 6.09202 3.21799C6.51984 3 7.07989 3 8.2 3H15.8C16.9201 3 17.4802 3 17.908 3.21799C18.2843 3.40973 18.5903 3.71569 18.782 4.09202C19 4.51984 19 5.07989 19 6.2V21L12 16L5 21V6.2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="currentColor"/>' +
        '</svg></div>';
    } else if (dialog.photo && dialog.has_photo) {
      avatarEl.innerHTML =
        '<img src="' + dialog.photo + '" alt="" class="popup-chat-avatar-img">';
    } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      avatarEl.innerHTML = AvatarGenerator.generateHTML(dialog, 'popup-chat-avatar-img');
    } else {
      const initial = (dialog.title || '?').charAt(0).toUpperCase();
      avatarEl.innerHTML = '<div class="popup-chat-avatar-img">' + initial + '</div>';
    }

    if (typeof I18n !== 'undefined' && I18n.t) {
      const label = I18n.t('messages.preview_readonly');
      // The catalogue may not yet ship the key — fall back to the
      // English default rather than rendering an opaque key.
      subtitleEl.textContent = label && label !== 'messages.preview_readonly'
        ? label
        : 'Preview · read-only';
    }
  }

  // -----------------------------------------------------------------
  // Render helpers — call into MessageRenderer with a temporary
  // currentDialog swap so the static helpers stamp the popup's
  // dialog rather than the active main-chat dialog.
  // -----------------------------------------------------------------

  /**
   * Run `fn` synchronously while `ChatManager.currentDialog` points
   * to the popup's dialog. Restores the previous value in a
   * `finally` so a thrown error inside the renderer cannot leave
   * the singleton in a stale state.
   */
  function withSwappedDialog(fn) {
    if (typeof ChatManager === 'undefined') return fn();
    const previous = ChatManager.currentDialog;
    ChatManager.currentDialog = currentDialog;
    try {
      return fn();
    } finally {
      ChatManager.currentDialog = previous;
    }
  }

  function buildSection(section, showSeparator) {
    return withSwappedDialog(() => MessageRenderer.createDateSection(section, showSeparator));
  }

  function setSections(sections) {
    if (!scroller) return;
    if (typeof StateView !== 'undefined') StateView.clear(messagesList);
    // Override the scroller's section factory so the popup-specific
    // dialog swap runs for both the initial load and any subsequent
    // prepend / append.
    scroller.createSectionElement = (section, showSeparator = true) => buildSection(section, showSeparator);
    withSwappedDialog(() => scroller.setSections(sections));
    armMedia(messagesList);
  }

  function prependSections(sections) {
    if (!scroller) return;
    withSwappedDialog(() => scroller.prependSections(sections));
    armMedia(messagesList);
  }

  function appendSection(section) {
    if (!scroller) return;
    withSwappedDialog(() => scroller.appendSections([section], true));
    armMedia(messagesList);
  }

  // -----------------------------------------------------------------
  // Media pipeline wiring — arm gallery tiles, inline players,
  // sticker hosts, and custom-emoji on any subtree inside the popup.
  // Reuses the existing public APIs without touching their singleton
  // state, so popup playback / downloads share the same MediaCache
  // and PlaybackController as the main chat.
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
    // Disable reaction chips inside the popup so the user cannot
    // (visibly or invisibly) toggle a reaction from a read-only view.
    // The chip tap still hits our own messages-list click delegate
    // which short-circuits before reaching `ChatManager`, but we
    // mark them up front so the affordance reads correctly to AT.
    if (root.querySelectorAll) {
      root.querySelectorAll('.reaction-chip').forEach((chip) => {
        chip.setAttribute('disabled', 'disabled');
        chip.setAttribute('aria-disabled', 'true');
        chip.tabIndex = -1;
      });
    }
    // Enrol every voice-message in the resize observer so its
    // waveform repaints when the bubble changes width.
    armWaveformsIn(root);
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

  /**
   * Watch the popup's messages-list for buffered-section restores
   * and other dynamic insertions so the media pipeline arms / tears
   * down in lockstep with `VirtualScroller`'s buffer cycle. Mirrors
   * `MediaLoaderUI.attachMutationObserver` exactly, but bound to a
   * different root.
   */
  function bindMediaObserver() {
    if (mediaObserver || typeof MutationObserver === 'undefined') return;
    mediaObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          armMedia(node);
        });
        mutation.removedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          // Skip nodes that were merely re-parented; the destination
          // arms them on insert.
          if (node.isConnected) return;
          disarmMedia(node);
        });
      }
    });
    mediaObserver.observe(messagesList, { childList: true, subtree: true });
  }

  function unbindMediaObserver() {
    if (!mediaObserver) return;
    mediaObserver.disconnect();
    mediaObserver = null;
  }

  // -----------------------------------------------------------------
  // Adaptive voice-message waveform.
  //
  // The reference voice-message player paints its SVG bars at a
  // fixed pixel size (240 px container, 48 bars × 3 px + 2 px gaps)
  // so the rail looks identical across desktop / mobile breakpoints.
  // Inside a resizable popup that fixed width clips the rail when
  // the bubble shrinks below the original 240 px reservation. The
  // resize observer below tracks each voice-message container's
  // actual width and repaints its bars at the matching bar count,
  // mirroring how the official Telegram client adapts the rail to
  // the available bubble width.
  // -----------------------------------------------------------------

  function ensureWaveformObserver() {
    if (waveformObserver || typeof ResizeObserver === 'undefined') return;
    waveformObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const container = entry.target;
        if (!container || !container.isConnected) continue;
        if (waveformRepaintPending.has(container)) continue;
        waveformRepaintPending.add(container);
        requestAnimationFrame(() => {
          waveformRepaintPending.delete(container);
          repaintWaveform(container);
        });
      }
    });
  }

  function bindWaveformObserver() {
    ensureWaveformObserver();
    if (messagesList) armWaveformsIn(messagesList);
  }

  function unbindWaveformObserver() {
    if (!waveformObserver) return;
    waveformObserver.disconnect();
    waveformObserver = null;
  }

  /**
   * Find every voice-message bar container inside `root` and start
   * observing its width. Idempotent — `ResizeObserver.observe` is a
   * no-op for an already-observed element. Marks each container so
   * the initial paint runs once even if the observer fires before
   * layout settles.
   */
  /**
   * Find every voice-message bar container inside `root` and start
   * observing its width. Idempotent — `ResizeObserver.observe` is a
   * no-op for an already-observed element. The actual paint runs
   * from the resize observer (sync calls before layout has settled
   * would read stale `clientWidth` and lock the rail to the wrong
   * bar count for the rest of the session).
   */
  function armWaveformsIn(root) {
    if (!root || !waveformObserver || !root.querySelectorAll) return;
    const containers = root.matches && root.matches('.audio-waveform-container')
      ? [root]
      : Array.from(root.querySelectorAll('.audio-waveform-container'));
    for (const container of containers) {
      waveformObserver.observe(container);
    }
  }

  /**
   * Repaint a single voice-message waveform at the current container
   * width. Reads the original 5-bit waveform off the host element's
   * `data-waveform` attribute, decodes it via `MediaViewer.waveform`
   * and re-runs the same paintBars routine the reference player
   * uses on init.
   *
   * Cache key: the painted SVG width vs. the natural width
   * we would compute for the current `barCount`. Reading the SVG's
   * own `width` attribute is the only source of truth that survives
   * VirtualScroller buffer / restore cycles — `dataset.barCount`
   * is preserved by the cached `innerHTML` while the live VoiceMessage
   * constructor always re-paints at the default 48 bars, so the two
   * caches diverge across a restore.
   */
  function repaintWaveform(container) {
    if (!container) return;
    if (typeof MediaViewer === 'undefined' || !MediaViewer.waveform) return;
    const wave = MediaViewer.waveform;
    const host = container.closest('voice-message');
    if (!host) return;
    const bgSvg = container.querySelector('.audio-waveform-background .audio-waveform-bars');
    const fakeSvg = container.querySelector('.audio-waveform-fake .audio-waveform-bars');
    if (!bgSvg && !fakeSvg) return;

    const width = container.clientWidth;
    if (!Number.isFinite(width) || width <= 0) return;

    // Bar geometry mirrors the reference player so the rail looks
    // identical when the bubble is at its native 240 px width.
    const barWidth = 3;
    const gap = 2;
    const minBars = 14;
    const maxBars = 96;
    const fitBars = Math.floor((width + gap) / (barWidth + gap));
    const barCount = Math.max(minBars, Math.min(maxBars, fitBars));
    const naturalWidth = barCount * barWidth + (barCount - 1) * gap;

    // Reading the painted natural width off the SVG attribute is
    // robust across the VirtualScroller restore cycle: if VoiceMessage
    // re-painted at 48 bars (`width="238"`) inside a 78-pixel container
    // the mismatch surfaces here even if `dataset.barCount` already
    // claims the small count from the cached `innerHTML`.
    const reference = bgSvg || fakeSvg;
    const paintedWidth = reference ? Number(reference.getAttribute('width')) : 0;
    if (paintedWidth === naturalWidth) return;

    const hex = host.getAttribute('data-waveform');
    const samples =
      (wave.decodeFromHex && wave.decodeFromHex(hex)) ||
      (wave.generateFallback && wave.generateFallback(barCount));
    if (!samples || !samples.length) return;

    const opts = { barCount, barWidth, gap };
    if (bgSvg && wave.paintBars) wave.paintBars(bgSvg, samples, opts);
    if (fakeSvg && wave.paintBars) wave.paintBars(fakeSvg, samples, opts);
    container.dataset.barCount = String(barCount);
  }

  // -----------------------------------------------------------------
  // Loading
  // -----------------------------------------------------------------

  function showLoading(visible) {
    if (!body) return;
    const indicator = body.querySelector('.popup-chat-loading');
    if (indicator) indicator.style.display = visible ? '' : 'none';
  }

  async function loadInitial() {
    if (!currentDialog || !currentSessionId) return;
    if (typeof WebSocketManager === 'undefined' || typeof ChatManager === 'undefined') return;

    isLoading = true;
    showLoading(true);
    const token = ++activeRequestToken;

    try {
      // No `mark_read` flag — the popup must not advance the
      // server-side inbox read pointer.
      const response = await WebSocketManager.parseMessages(currentSessionId, currentDialog.id, {
        limit: PAGE_LIMIT,
      });

      if (token !== activeRequestToken) return; // stale

      const messages = ChatManager.extractMessages(response);
      if (!messages.length) {
        showEmpty();
        return;
      }

      const sorted = messages.slice().sort(MessageProcessor.inOrder);
      oldestMessageId = sorted[0].id;
      newestMessageId = sorted[sorted.length - 1].id;
      hasMoreOlder = true;

      const groups = ChatManager.groupMessagesByDate(sorted);
      messageGroups = groups;
      isInitialized = true;

      setSections(groups);
      // Pin to the latest message — match the main chat's open
      // behavior. Done after the scroller has measured layout.
      requestAnimationFrame(() => {
        if (scroller) scroller.scrollToBottom(false);
      });
    } catch (error) {
      console.error('PopupChatPreview: failed to load history', error);
      showError(error);
    } finally {
      if (token === activeRequestToken) {
        isLoading = false;
        showLoading(false);
      }
    }
  }

  async function loadOlder() {
    if (!isInitialized || isLoading || !hasMoreOlder) return;
    if (!currentDialog || !currentSessionId) return;
    if (oldestMessageId == null) return;

    isLoading = true;
    showLoading(true);
    const token = activeRequestToken;
    const expectedDialogId = currentDialog.id;

    try {
      const response = await WebSocketManager.parseMessages(currentSessionId, expectedDialogId, {
        limit: PAGE_LIMIT,
        offset_id: oldestMessageId,
      });
      if (token !== activeRequestToken || !currentDialog || currentDialog.id !== expectedDialogId) {
        return;
      }

      const fetched = ChatManager.extractMessages(response);
      if (!fetched.length) {
        hasMoreOlder = false;
        return;
      }

      const known = new Set();
      for (const group of messageGroups) {
        for (const msg of group.messages) {
          if (msg && msg.id != null) known.add(msg.id);
          if (Array.isArray(msg.grouped_message_ids)) {
            for (const id of msg.grouped_message_ids) if (id != null) known.add(id);
          }
        }
      }

      const fresh = fetched.filter(
        (msg) =>
          !known.has(msg.id) &&
          (typeof MessageProcessor === 'undefined' ||
            !MessageProcessor.shouldDisplayMessage ||
            MessageProcessor.shouldDisplayMessage(msg))
      );

      if (!fresh.length) return;

      const sorted = fresh.sort(MessageProcessor.inOrder);
      oldestMessageId = sorted[0].id;

      const olderGroups = ChatManager.groupMessagesByDate(sorted);
      messageGroups = olderGroups.concat(messageGroups);
      prependSections(olderGroups);
    } catch (error) {
      console.warn('PopupChatPreview: failed to load older slice', error);
    } finally {
      if (token === activeRequestToken) {
        isLoading = false;
        showLoading(false);
      }
    }
  }

  /**
   * Placeholder states for the preview body. The compact size keeps the
   * same anatomy as the main chat's states inside a much narrower
   * surface, so the popup reads as the same product rather than a
   * stripped-down variant.
   */
  function showEmpty() {
    if (!messagesList || typeof StateView === 'undefined') return;
    StateView.empty(messagesList, {
      size: 'compact',
      icon: 'chat',
      titleKey: 'messages.no_messages',
    });
  }

  function showError(error) {
    if (!messagesList || typeof StateView === 'undefined') return;
    StateView.fromError(messagesList, error, {
      size: 'compact',
      action: CONSTANTS.API_METHODS.PARSE_MESSAGES,
      titleKey: 'messages.load_failed',
      onRetry: () => loadInitial(),
    });
  }

  // -----------------------------------------------------------------
  // Live updates — independent subscription, filtered by dialog id.
  // -----------------------------------------------------------------

  function attachLiveUpdates() {
    if (typeof WebSocketManager === 'undefined' || liveUpdateListener) return;
    liveUpdateListener = (event) => handleLiveUpdate(event && event.detail);
    WebSocketManager.on('update', liveUpdateListener);
  }

  function detachLiveUpdates() {
    if (typeof WebSocketManager === 'undefined' || !liveUpdateListener) return;
    WebSocketManager.off('update', liveUpdateListener);
    liveUpdateListener = null;
  }

  function handleLiveUpdate(detail) {
    if (!detail || !detail.update_type) return;
    if (!currentDialog) return;
    if (detail.session_id && detail.session_id !== currentSessionId) return;

    const data = detail.data || {};

    switch (detail.update_type) {
      case 'updateNewMessage':
      case 'updateNewChannelMessage':
        applyNewMessage(detail.container, data);
        break;
      case 'updateEditMessage':
      case 'updateEditChannelMessage':
        applyEditMessage(data);
        break;
      case 'updateDeleteMessages':
        if (Array.isArray(data.message_ids) && data.message_ids.length) {
          removeMessages(data.message_ids);
        }
        break;
      case 'updateDeleteChannelMessages':
        if (
          data.channel_id != null &&
          data.channel_id === currentDialog.id &&
          Array.isArray(data.message_ids) &&
          data.message_ids.length
        ) {
          removeMessages(data.message_ids);
        }
        break;
      default:
        break;
    }
  }

  function resolvePeerId(container, data) {
    if (data.peer_id != null) return data.peer_id;
    if (data.chat_id != null) return data.chat_id;
    if (data.user_id != null) return data.user_id;
    if (container === 'updateShortChatMessage') return data.chat_id;
    if (container === 'updateShortMessage') return data.user_id;
    return null;
  }

  function resolveMessageId(data) {
    if (!data) return null;
    if (data.id != null) return data.id;
    if (data.message_id != null) return data.message_id;
    return null;
  }

  function applyNewMessage(container, data) {
    if (!data) return;
    const peerId = resolvePeerId(container, data);
    if (peerId == null || peerId !== currentDialog.id) return;

    const messageId = resolveMessageId(data);
    if (messageId == null) return;

    // Diff-poll edits arrive as `updateNewMessage` for ids we may
    // already have rendered — route to the edit path.
    for (const group of messageGroups) {
      for (const msg of group.messages) {
        if (msg && msg.id === messageId) {
          applyEditMessage(data);
          return;
        }
      }
    }

    const normalised =
      ChatManager && ChatManager.normalizeMessage ? ChatManager.normalizeMessage(data) : data;
    if (
      !normalised ||
      (typeof MessageProcessor !== 'undefined' &&
        MessageProcessor.shouldDisplayMessage &&
        !MessageProcessor.shouldDisplayMessage(normalised))
    ) {
      return;
    }

    insertMessage(normalised);
  }

  function insertMessage(message) {
    if (!message) return;
    const dayTimestamp = ChatManager.getDateTimestamp(new Date(message.date * 1000));
    let group = null;
    for (const g of messageGroups) {
      if (g.timestamp === dayTimestamp) {
        group = g;
        break;
      }
    }

    if (group) {
      group.messages.push(message);
      group.messages.sort(MessageProcessor.inOrder);
      // Re-render the touched section in place by replacing it via
      // the scroller's section element map.
      const element = scroller && scroller.sectionElements
        ? scroller.sectionElements.get(group.id)
        : null;
      if (element && element.parentNode) {
        const replacement = buildSection(group, true);
        element.parentNode.replaceChild(replacement, element);
        scroller.sectionElements.set(group.id, replacement);
        scroller.intersectionObserver.observe(replacement);
        scroller.resizeObserver.observe(replacement);
        scroller.scheduleUpdate('popup-update');
      }
    } else {
      const newGroup = ChatManager.groupMessagesByDate([message])[0];
      messageGroups.push(newGroup);
      appendSection(newGroup);
    }

    if (newestMessageId == null || message.id > newestMessageId) {
      newestMessageId = message.id;
    }
    if (oldestMessageId == null || message.id < oldestMessageId) {
      oldestMessageId = message.id;
    }

    // Auto-scroll only when the user is already pinned to the bottom
    // — otherwise we would fight a deliberate scroll-up.
    if (scroller && scroller.isAtBottom) {
      requestAnimationFrame(() => scroller.scrollToBottom(true));
    }
  }

  function applyEditMessage(data) {
    if (!data) return;
    const peerId = data.peer_id != null ? data.peer_id : resolvePeerId(null, data);
    if (peerId != null && peerId !== currentDialog.id) return;
    const messageId = resolveMessageId(data);
    if (messageId == null) return;

    for (const group of messageGroups) {
      for (let i = 0; i < group.messages.length; i++) {
        const existing = group.messages[i];
        if (!existing || existing.id !== messageId) continue;
        const merged = Object.assign({}, existing, data);
        delete merged.__normalized;
        const renormalised = ChatManager.normalizeMessage(merged) || merged;
        group.messages[i] = renormalised;
        const element = scroller && scroller.sectionElements
          ? scroller.sectionElements.get(group.id)
          : null;
        if (element && element.parentNode) {
          const replacement = buildSection(group, true);
          element.parentNode.replaceChild(replacement, element);
          scroller.sectionElements.set(group.id, replacement);
          scroller.intersectionObserver.observe(replacement);
          scroller.resizeObserver.observe(replacement);
          scroller.scheduleUpdate('popup-edit');
        }
        return;
      }
    }
  }

  function removeMessages(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const drop = new Set(ids.map(Number));
    let touched = false;
    const remaining = [];
    for (const group of messageGroups) {
      const next = group.messages.filter((msg) => {
        if (!msg || msg.id == null) return true;
        if (drop.has(Number(msg.id))) {
          touched = true;
          return false;
        }
        if (Array.isArray(msg.grouped_message_ids)) {
          for (const memberId of msg.grouped_message_ids) {
            if (drop.has(Number(memberId))) {
              touched = true;
              return false;
            }
          }
        }
        return true;
      });
      if (next.length) {
        group.messages = next;
        remaining.push(group);
      } else {
        touched = true;
      }
    }
    if (!touched) return;
    messageGroups = remaining;
    setSections(messageGroups);
  }

  // -----------------------------------------------------------------
  // Jump within the popup. Strict in-popup variant — no centered
  // refetch (the popup is read-only and short-lived; centered jumps
  // would fight the user's review flow).
  // -----------------------------------------------------------------

  function jumpToMessage(messageId) {
    if (!Number.isFinite(messageId)) return;
    const node = messagesList.querySelector('.message-item[data-message-id="' + messageId + '"]');
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      node.classList.add('message-flash');
      setTimeout(() => node.classList.remove('message-flash'), 1500);
      return;
    }
    // Not in DOM but possibly in a virtualised section — restore.
    const group = messageGroups.find((g) => g.messages.some((m) => m.id === messageId));
    if (group && scroller && scroller.scrollToSection) {
      scroller.scrollToSection(group.id, 'auto');
      requestAnimationFrame(() => {
        const restored = messagesList.querySelector('.message-item[data-message-id="' + messageId + '"]');
        if (restored) {
          restored.classList.add('message-flash');
          setTimeout(() => restored.classList.remove('message-flash'), 1500);
        }
      });
    }
  }

  // -----------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------

  function open(dialogId, anchorRect) {
    const resolved = resolveDialog(dialogId);
    if (!resolved) {
      console.warn('PopupChatPreview: dialog not in cache', dialogId);
      return;
    }

    // Refuse to open the popup for the dialog that is already active
    // in the main chat panel — the popup would only mirror what the
    // user is already reading and a second instance of the same
    // chat creates ambiguity around live updates and read marks.
    if (
      typeof ChatManager !== 'undefined' &&
      ChatManager.currentDialog &&
      Number(ChatManager.currentDialog.id) === Number(resolved.dialog.id)
    ) {
      return;
    }

    // Reuse existing window when re-opening the same dialog — just
    // re-anchor it to the new dialog row position.
    if (
      root &&
      currentDialog &&
      Number(currentDialog.id) === Number(resolved.dialog.id)
    ) {
      placeNear(anchorRect);
      return;
    }

    // Different dialog (or first open): tear down the old DOM so the
    // popup contributes nothing while the new one is being built.
    teardownInternals();
    if (root) destroyRoot();

    buildRoot();

    currentDialog = resolved.dialog;
    currentSessionId = resolved.sessionId;

    renderHeader(currentDialog);

    // Spawn a fresh virtual scroller bound to the popup's container.
    scroller = new VirtualScroller(messagesList, {
      bufferDistance: 1500,
      loadThreshold: 600,
    });
    scroller.createSectionElement = (section, showSeparator = true) => buildSection(section, showSeparator);
    scroller.onScrollToTop(() => {
      if (!isInitialized || isLoading || !hasMoreOlder) return;
      loadOlder();
    });

    placeNear(anchorRect);
    bindMediaObserver();
    bindWaveformObserver();
    attachLiveUpdates();

    loadInitial();
  }

  /**
   * Reset every per-open piece of state (live-update listener, in-
   * flight requests, scroller, observers, message cache). Called
   * before the DOM is destroyed so a stale RPC response or mutation
   * cannot interact with the next mount.
   */
  function teardownInternals() {
    detachLiveUpdates();
    unbindMediaObserver();
    unbindWaveformObserver();
    activeRequestToken++;
    if (scroller) {
      scroller.destroy();
      scroller = null;
    }
    if (messagesList) {
      disarmMedia(messagesList);
    }
    currentDialog = null;
    currentSessionId = null;
    messageGroups = [];
    oldestMessageId = null;
    newestMessageId = null;
    isInitialized = false;
    isLoading = false;
    hasMoreOlder = true;
  }

  function close() {
    if (!root) return;

    // Drive the closing animation, then remove the DOM. Falls back
    // to an immediate destroy if the user has reduced-motion enabled
    // or if the transition does not fire (e.g. element is in
    // `display: none` ancestry).
    const node = root;
    teardownInternals();
    node.classList.add('is-closing');

    let removed = false;
    const finish = () => {
      if (removed) return;
      removed = true;
      node.removeEventListener('transitionend', finish);
      // `root` may have been re-assigned by a follow-up `open` while
      // the animation was in flight — only destroy when this node is
      // still the one we own.
      if (root === node) {
        destroyRoot();
      } else if (node.parentNode) {
        node.parentNode.removeChild(node);
      }
    };
    node.addEventListener('transitionend', finish);
    // Belt-and-braces fallback: enforce removal after the transition
    // budget so we never leak DOM if the event misfires.
    setTimeout(finish, 220);
  }

  function isOpen() {
    return !!(root && !root.classList.contains('is-closing'));
  }

  // -----------------------------------------------------------------
  // Long-press wiring on the dialogs list.
  // -----------------------------------------------------------------

  function bindLongPress() {
    const dialogsList = document.getElementById('dialogs-list');
    if (!dialogsList) return;

    dialogsList.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const item = event.target.closest('.dialog-item');
      if (!item) return;
      // Suppress when the press lands on a busy interactive child
      // (current implementation has none, but reserve the escape).
      if (event.target.closest('button, a, input, textarea, select')) return;
      // Skip the long-press arming for the dialog that is already
      // open in the main chat — `open()` would refuse it anyway, so
      // arming the timer would just produce a misleading press
      // animation with no follow-up.
      const id = parseInt(item.dataset.id, 10);
      if (
        typeof ChatManager !== 'undefined' &&
        ChatManager.currentDialog &&
        Number(ChatManager.currentDialog.id) === id
      ) {
        return;
      }

      pressedItem = item;
      pressOriginX = event.clientX;
      pressOriginY = event.clientY;
      pressTriggered = false;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        pressTriggered = true;
        if (Number.isFinite(id)) {
          item.classList.add('long-press-fired');
          setTimeout(() => item.classList.remove('long-press-fired'), 200);
          // Drop any active text selection started during the hold so
          // the popup opens cleanly over the dialog row.
          if (window.getSelection) {
            const sel = window.getSelection();
            if (sel && sel.removeAllRanges) sel.removeAllRanges();
          }
          open(id, item.getBoundingClientRect());
        }
      }, LONG_PRESS_MS);
    });

    dialogsList.addEventListener('pointermove', (event) => {
      if (!pressedItem) return;
      const dx = event.clientX - pressOriginX;
      const dy = event.clientY - pressOriginY;
      if (dx * dx + dy * dy > LONG_PRESS_MOVE_TOLERANCE_PX * LONG_PRESS_MOVE_TOLERANCE_PX) {
        clearTimeout(pressTimer);
        pressedItem = null;
      }
    });

    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressedItem = null;
    };
    dialogsList.addEventListener('pointerup', cancelPress);
    dialogsList.addEventListener('pointercancel', cancelPress);
    dialogsList.addEventListener('pointerleave', cancelPress);
    // Native scroll cancels the long-press, mirroring touch UX.
    dialogsList.addEventListener('scroll', cancelPress, { passive: true });

    // Suppress the synthetic click that follows the long-press so a
    // long-press on a non-active dialog does not also open the chat
    // in the right panel.
    dialogsList.addEventListener(
      'click',
      (event) => {
        if (pressTriggered) {
          pressTriggered = false;
          event.stopPropagation();
          event.stopImmediatePropagation();
          event.preventDefault();
        }
      },
      true /* capture so it runs before the per-item handler */
    );
  }

  // Close the popup when the active account changes — its messages
  // belong to the previous session and would be misleading to keep
  // around. Same for an explicit account-removed signal.
  function bindAccountListeners() {
    document.addEventListener('account-changed', () => {
      if (isOpen()) close();
    });
    // Same account, new session id (the server lost the old one): the
    // popup stays open and follows it.
    document.addEventListener('account-session-renewed', (e) => {
      const detail = e.detail || {};
      if (currentSessionId && currentSessionId === detail.previous_session_id) {
        currentSessionId = detail.session_id;
      }
    });
    // Close the popup whenever the main chat opens the same peer the
    // popup is showing. Two views of the same chat would split
    // attention, race on read marks (the main chat sends `mark_read`
    // and `read_history`; the popup explicitly does not) and would
    // confuse the user about which surface owns input. The dialogs
    // component dispatches `dialog-changed` on every open path
    // (sidebar click, search jump, deep-link navigation), so a single
    // listener covers them all.
    document.addEventListener('dialog-changed', (event) => {
      if (!isOpen() || !currentDialog) return;
      const detail = event && event.detail ? event.detail : {};
      const openedId = detail.dialogId != null ? detail.dialogId : null;
      if (openedId == null) return;
      if (Number(openedId) === Number(currentDialog.id)) {
        close();
      }
    });
  }

  function init() {
    bindLongPress();
    bindAccountListeners();
    bindKeyboard();
  }

  global.PopupChatPreview = {
    init,
    open,
    close,
    isOpen,
  };
})(typeof window !== 'undefined' ? window : this);
