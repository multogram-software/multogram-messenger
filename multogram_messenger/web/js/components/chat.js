/**
 * Messenger - Integrated Chat Manager
 * Combines virtual scrolling with WebSocket messaging
 */

/**
 * Virtual Scroller for chat messages
 * Based on Telegram Web K architecture with performance optimizations
 */
class VirtualScroller {
  constructor(container, options = {}) {
    this.container = container;

    // Configuration options. `loadThreshold` controls how close the
    // user has to be to either edge before older/newer paging fires.
    // It needs to be roughly one viewport tall: by the time the
    // user reaches that distance from the edge, the next slice
    // should already be on its way back, so they never run out of
    // content in mid-flick.
    this.options = {
      bufferDistance: 3000,
      loadThreshold: 1500,
      maxVisibleGroups: 15,
      restoreAnimationDuration: 200,
      rootMargin: '1000px 0px',
      intersectionThreshold: 0.01,
      ...options,
    };

    // Data and section state
    this.sections = [];
    this.visibleSections = new Map();
    this.bufferedSections = new Map();
    this.sectionPositions = new Map();
    this.sectionElements = new Map();

    // Scroll state. `isAtBottom` is the strict "pinned to the live
    // tail" flag (used by auto-scroll, mark-as-read, scroll-down
    // button visibility). `isNearBottom` is the looser proximity
    // flag that drives the newer-side paging callback so the next
    // slice starts loading before the user runs out of content.
    this.isAtBottom = true;
    this.isNearBottom = true;
    this.isAtTop = false;
    this.lastScrollTop = 0;
    this.scrollDirection = 'down';
    this.isScrolling = false;
    this.scrollTimeout = null;

    // Update state
    this.isUpdating = false;
    this.pendingUpdates = new Set();
    this.updateFrame = null;

    // Event callbacks
    this.callbacks = {
      onScrollToTop: null,
      onScrollToBottom: null,
      onUserScrollUp: null,
      onUserScrollDown: null,
    };

    // Debug and stats
    this.debugMode = false;
    this.stats = {
      visibleSections: 0,
      bufferedSections: 0,
      totalSections: 0,
      lastUpdate: 0,
    };

    this.init();
  }

  init() {
    this.setupContainer();
    this.setupIntersectionObserver();
    this.setupScrollHandler();
    this.setupResizeObserver();
  }

  setupContainer() {
    this.container.style.overflowY = 'auto';
    this.container.style.overscrollBehavior = 'contain';
    this.container.style.scrollBehavior = 'auto';
    this.container.style.position = 'relative';
  }

  setupIntersectionObserver() {
    this.intersectionObserver = new IntersectionObserver((entries) => this.handleIntersection(entries), {
      root: this.container,
      rootMargin: this.options.rootMargin,
      threshold: this.options.intersectionThreshold,
    });

    // Larger top/bottom margins so the sentinel fires well before the
    // user actually reaches the edge, giving the load a head start
    // and absorbing any layout jitter from prepended content. The
    // margin tracks `loadThreshold` so both edges have a consistent
    // "start paging when within ~one viewport" feel.
    const edgeMargin = `${this.options.loadThreshold}px 0px`;
    this.boundaryObserver = new IntersectionObserver((entries) => this.handleBoundaryIntersection(entries), {
      root: this.container,
      rootMargin: edgeMargin,
      threshold: 0,
    });
  }

  setupScrollHandler() {
    let lastScrollTime = 0;
    const throttleDelay = 16; // ~60fps

    this.container.addEventListener(
      'scroll',
      (e) => {
        const now = performance.now();
        if (now - lastScrollTime < throttleDelay) return;

        lastScrollTime = now;
        this.handleScroll();
      },
      { passive: true }
    );
  }

  setupResizeObserver() {
    this.resizeObserver = new ResizeObserver((entries) => {
      this.scheduleUpdate('resize');
    });
  }

  handleScroll() {
    const { scrollTop, scrollHeight, clientHeight } = this.container;
    const scrollDiff = scrollTop - this.lastScrollTop;

    if (Math.abs(scrollDiff) > 2) {
      this.scrollDirection = scrollDiff > 0 ? 'down' : 'up';
    }

    const wasAtBottom = this.isAtBottom;
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
    this.isAtBottom = distanceFromBottom < 20;
    this.isNearBottom = distanceFromBottom < this.options.loadThreshold;
    this.isAtTop = scrollTop < this.options.loadThreshold;

    this.triggerScrollCallbacks(scrollDiff, wasAtBottom);

    this.lastScrollTop = scrollTop;
    this.isScrolling = true;

    this.scheduleBufferUpdate();

    clearTimeout(this.scrollTimeout);
    this.scrollTimeout = setTimeout(() => {
      this.isScrolling = false;
      this.scheduleUpdate('scroll-end');
    }, 150);
  }

  triggerScrollCallbacks(scrollDiff, wasAtBottom) {
    // Direction is intentionally NOT required here. Trackpad inertia
    // and momentum-scrolls on touch surfaces produce flickering
    // direction values right around the edge — gating the callback
    // on `scrollDirection === 'up'` was the main reason scroll-to-
    // top failed to fire reliably across different chats. We rely on
    // `isAtTop` (proximity check) plus the load-side guards
    // (`isLoading`, `hasMoreMessages`) to suppress duplicates.
    if (this.isAtTop && this.callbacks.onScrollToTop) {
      this.callbacks.onScrollToTop();
    }

    // Use the looser proximity flag for newer-side paging — by the
    // time the user is within `loadThreshold` of the bottom and
    // still scrolling down, the next slice should already be on
    // its way back so they never hit a hard stop mid-flick.
    if (this.isNearBottom && this.scrollDirection === 'down' && this.callbacks.onScrollToBottom) {
      this.callbacks.onScrollToBottom();
    }

    if (!wasAtBottom && this.scrollDirection === 'up' && this.callbacks.onUserScrollUp) {
      this.callbacks.onUserScrollUp();
    }

    if (this.scrollDirection === 'down' && this.callbacks.onUserScrollDown) {
      this.callbacks.onUserScrollDown();
    }
  }

  handleIntersection(entries) {
    entries.forEach((entry) => {
      const sectionId = entry.target.dataset.sectionId;
      const isVisible = entry.isIntersecting;

      if (isVisible) {
        this.markSectionVisible(sectionId, entry.target);
      } else {
        this.markSectionHidden(sectionId);
      }
    });

    this.scheduleUpdate('intersection');
  }

  handleBoundaryIntersection(entries) {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;

      const element = entry.target;
      if (element.classList.contains('top-boundary')) {
        this.callbacks.onScrollToTop?.();
      } else if (element.classList.contains('bottom-boundary')) {
        this.callbacks.onScrollToBottom?.();
      }
    });
  }

  markSectionVisible(sectionId, element) {
    if (!this.visibleSections.has(sectionId)) {
      this.visibleSections.set(sectionId, element);
    }
  }

  markSectionHidden(sectionId) {
    if (this.visibleSections.has(sectionId)) {
      this.visibleSections.delete(sectionId);
    }
  }

  scheduleBufferUpdate() {
    if (this.updateFrame) return;

    this.updateFrame = requestAnimationFrame(() => {
      this.updateBuffering();
      this.updateFrame = null;
    });
  }

  scheduleUpdate(reason) {
    this.pendingUpdates.add(reason);

    if (this.isUpdating) return;

    requestAnimationFrame(() => {
      if (this.pendingUpdates.size > 0) {
        this.performUpdate([...this.pendingUpdates]);
        this.pendingUpdates.clear();
      }
    });
  }

  /**
   * Update which date separators show after the DOM changed
   */
  updateDateSeparatorVisibility() {
    const seenTimestamps = new Set();

    // Sort the sections by their actual order in the DOM
    const sortedSections = this.sections.slice().sort((a, b) => {
      const elementA = this.sectionElements.get(a.id);
      const elementB = this.sectionElements.get(b.id);

      if (!elementA || !elementB) return 0;

      // Compare the positions in the DOM
      const comparison = elementA.compareDocumentPosition(elementB);
      return comparison & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

    sortedSections.forEach((section) => {
      const element = this.sectionElements.get(section.id);
      if (!element) return;

      const separator = element.querySelector('.date-separator[data-is-date-separator="true"]');
      if (!separator) return;

      const timestamp = section.timestamp;

      if (seenTimestamps.has(timestamp)) {
        // Hide repeated separators
        separator.style.display = 'none';
        separator.setAttribute('aria-hidden', 'true');
      } else {
        // Show the first separator of each date
        separator.style.display = '';
        separator.removeAttribute('aria-hidden');
        seenTimestamps.add(timestamp);
      }
    });
  }

  /**
   * Run the update, date separators included
   * @param {Array} reasons - Why the update runs
   */
  performUpdate(reasons) {
    if (this.isUpdating) return;

    this.isUpdating = true;
    this.stats.lastUpdate = performance.now();

    try {
      this.updateSectionPositions();
      this.updateDateSeparatorVisibility(); // which separators show
      this.updateStats();
    } finally {
      this.isUpdating = false;
    }
  }

  updateBuffering() {
    if (this.sections.length === 0) return;

    const scrollTop = this.container.scrollTop;
    const viewportHeight = this.container.clientHeight;

    const bufferTop = scrollTop - this.options.bufferDistance;
    const bufferBottom = scrollTop + viewportHeight + this.options.bufferDistance;

    let bufferedCount = 0;
    let restoredCount = 0;

    this.sections.forEach((section) => {
      const element = this.sectionElements.get(section.id);
      if (!element) return;

      const position = this.sectionPositions.get(section.id);
      const shouldBuffer = this.shouldBufferSection(section, position, bufferTop, bufferBottom);

      if (shouldBuffer && !this.bufferedSections.has(section.id)) {
        this.bufferSection(section.id, element);
        bufferedCount++;
      } else if (!shouldBuffer && this.bufferedSections.has(section.id)) {
        this.restoreSection(section.id);
        restoredCount++;
      }
    });
  }

  shouldBufferSection(section, position, bufferTop, bufferBottom) {
    if (!position) return false;

    const sectionTop = position.top;
    const sectionBottom = position.top + position.height;

    return sectionBottom < bufferTop || sectionTop > bufferBottom;
  }

  bufferSection(sectionId, element) {
    if (this.bufferedSections.has(sectionId)) return;

    // Take the position of the element BEFORE it is removed
    const elementRect = element.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();
    const relativeTop = elementRect.top - containerRect.top + this.container.scrollTop;

    // Keep the data of the section
    const sectionData = {
      innerHTML: element.innerHTML,
      height: element.offsetHeight,
      className: element.className,
      dataset: { ...element.dataset },
      position: relativeTop,
    };

    this.bufferedSections.set(sectionId, sectionData);

    // Create the placeholder
    const placeholder = this.createPlaceholder(sectionData.height);
    placeholder.dataset.sectionId = sectionId;
    placeholder.dataset.buffered = 'true';

    // IMPORTANT: replace the element IN PLACE
    element.parentNode.replaceChild(placeholder, element);
    this.sectionElements.set(sectionId, placeholder);

    // Stop observing
    this.intersectionObserver.unobserve(element);
    this.resizeObserver.unobserve(element);

    console.log(`📦 Buffered section ${sectionId} (height: ${sectionData.height}px, position: ${relativeTop}px)`);
  }

  /**
   * Restore a section from its placeholder
   */
  restoreSection(sectionId) {
    const sectionData = this.bufferedSections.get(sectionId);
    const placeholder = this.sectionElements.get(sectionId);

    if (!sectionData || !placeholder) return;

    // Create the full element
    const element = document.createElement('section');
    element.className = sectionData.className;
    element.innerHTML = sectionData.innerHTML;

    // Restore the dataset
    Object.assign(element.dataset, sectionData.dataset);

    // IMPORTANT: replace the placeholder IN PLACE
    placeholder.parentNode.replaceChild(element, placeholder);
    this.sectionElements.set(sectionId, element);

    // Start observing
    this.intersectionObserver.observe(element);
    this.resizeObserver.observe(element);

    // Remove from the buffer
    this.bufferedSections.delete(sectionId);

    // Fade in
    this.animateRestore(element);

    console.log(`📦 Restored section ${sectionId}`);
  }

  createPlaceholder(height) {
    const placeholder = document.createElement('div');
    placeholder.className = 'section-placeholder';
    placeholder.style.height = `${height}px`;
    placeholder.style.minHeight = `${height}px`;
    placeholder.style.background = 'transparent';
    placeholder.style.position = 'relative';

    return placeholder;
  }

  animateRestore(element) {
    if (!this.options.restoreAnimationDuration) return;

    element.style.opacity = '0';
    element.style.transition = `opacity ${this.options.restoreAnimationDuration}ms ease-out`;

    requestAnimationFrame(() => {
      element.style.opacity = '1';

      setTimeout(() => {
        element.style.transition = '';
      }, this.options.restoreAnimationDuration);
    });
  }

  updateSectionPositions() {
    let currentTop = 0;

    // Sort the sections by their actual order in the DOM
    const sortedSections = this.sections.slice().sort((a, b) => {
      const elementA = this.sectionElements.get(a.id);
      const elementB = this.sectionElements.get(b.id);

      if (!elementA || !elementB) return 0;

      // Positions of the elements in the DOM
      const rectA = elementA.getBoundingClientRect();
      const rectB = elementB.getBoundingClientRect();

      return rectA.top - rectB.top;
    });

    sortedSections.forEach((section) => {
      const element = this.sectionElements.get(section.id);
      if (!element) return;

      let height = 0;

      // A placeholder uses the height that was kept
      if (element.dataset.buffered === 'true') {
        const sectionData = this.bufferedSections.get(section.id);
        height = sectionData ? sectionData.height : element.offsetHeight;
      } else {
        height = element.offsetHeight || 0;
      }

      this.sectionPositions.set(section.id, {
        top: currentTop,
        height: height,
      });

      currentTop += height;
    });
  }

  updateStats() {
    this.stats = {
      visibleSections: this.visibleSections.size,
      bufferedSections: this.bufferedSections.size,
      totalSections: this.sections.length,
      lastUpdate: performance.now(),
    };
  }

  /**
   * Create the element of a section, with or without its date separator
   * @param {Object} section - The section
   * @param {boolean} showDateSeparator - Whether to show the date separator
   * @returns {HTMLElement} The element of the section
   */
  createSectionElement(section, showDateSeparator = true) {
    return MessageRenderer.createDateSection(section, showDateSeparator);
  }

  setSections(sections) {
    this.clearAll();
    this.sections = [...sections];

    this.sections.forEach((section) => {
      const element = this.createSectionElement(section);
      this.sectionElements.set(section.id, element);
      this.container.appendChild(element);

      this.intersectionObserver.observe(element);
      this.resizeObserver.observe(element);
    });

    this.addBoundaryElements();

    setTimeout(() => {
      this.scheduleUpdate('initial-load');
      this.scheduleBufferUpdate();
    }, 100);
  }

  /**
   * Add sections at the start of the list, scroll position kept
   * @param {Array} newSections - New sections
   */
  prependSections(newSections) {
    if (!newSections.length) return;

    // Remember where the scroll is
    const scrollTop = this.container.scrollTop;
    const scrollHeight = this.container.scrollHeight;

    // Dates that are already shown, so separators do not repeat
    const existingTimestamps = new Set();
    this.sections.forEach((section) => {
      if (section.timestamp) {
        existingTimestamps.add(section.timestamp);
      }
    });

    // Add the new sections at the start
    this.sections.unshift(...newSections);

    // One DocumentFragment, one insertion
    const fragment = document.createDocumentFragment();
    const elementsToInsert = [];

    newSections.forEach((section) => {
      // Whether this section needs a separator
      // Only the first section of a date shows one
      const showSeparator = !existingTimestamps.has(section.timestamp);

      const element = this.createSectionElement(section, showSeparator);
      this.sectionElements.set(section.id, element);
      elementsToInsert.push(element);
      fragment.appendChild(element);

      this.intersectionObserver.observe(element);
      this.resizeObserver.observe(element);

      // The date is shown from now on
      if (section.timestamp) {
        existingTimestamps.add(section.timestamp);
      }
    });

    // Insert all elements at once
    const firstChild = this.container.firstChild;
    this.container.insertBefore(fragment, firstChild);

    // Correct scrollTop so the view does not jump
    requestAnimationFrame(() => {
      const newScrollHeight = this.container.scrollHeight;
      const heightDiff = newScrollHeight - scrollHeight;

      if (heightDiff > 0) {
        const newScrollTop = scrollTop + heightDiff;
        this.container.scrollTop = newScrollTop;
        console.log(`📐 Adjusted scrollTop by ${heightDiff}px to maintain position`);
      }
    });

    this.scheduleUpdate('prepend-complete');
  }

  /**
   * Add sections at the end of the list
   * @param {Array} newSections - New sections
   * @param {boolean} autoScroll - Scroll to the bottom
   */
  appendSections(newSections, autoScroll = false) {
    if (!newSections.length) return;

    const wasAtBottom = this.isAtBottom;

    // Dates that are already shown
    const existingTimestamps = new Set();
    this.sections.forEach((section) => {
      if (section.timestamp) {
        existingTimestamps.add(section.timestamp);
      }
    });

    this.sections.push(...newSections);

    newSections.forEach((section) => {
      // A new date at the end always shows its separator
      const showSeparator = !existingTimestamps.has(section.timestamp);

      const element = this.createSectionElement(section, showSeparator);
      this.sectionElements.set(section.id, element);

      const bottomBoundary = this.container.querySelector('.bottom-boundary');
      if (bottomBoundary) {
        this.container.insertBefore(element, bottomBoundary);
      } else {
        this.container.appendChild(element);
      }

      this.intersectionObserver.observe(element);
      this.resizeObserver.observe(element);

      // The date is shown from now on
      if (section.timestamp) {
        existingTimestamps.add(section.timestamp);
      }
    });

    // Auto-scroll is opt-in only. The previous "scroll if currently at
    // bottom" behavior conflicted with newer-side gap fills (jump
    // context expansion) where the scroll position must stay anchored
    // around the target message even though the slice grew downward.
    if (autoScroll && (wasAtBottom || this.isAtBottom)) {
      setTimeout(() => this.scrollToBottom(true), 50);
    }

    this.scheduleUpdate('append-complete');
  }

  addBoundaryElements() {
    const topBoundary = document.createElement('div');
    topBoundary.className = 'top-boundary';
    topBoundary.style.cssText = 'height: 1px; position: absolute; top: 0; left: 0; width: 100%;';

    const bottomBoundary = document.createElement('div');
    bottomBoundary.className = 'bottom-boundary';
    bottomBoundary.style.cssText = 'height: 1px; width: 100%;';

    this.container.insertBefore(topBoundary, this.container.firstChild);
    this.container.appendChild(bottomBoundary);

    this.boundaryObserver.observe(topBoundary);
    this.boundaryObserver.observe(bottomBoundary);
  }

  scrollToBottom(smooth = false) {
    this.container.scrollTo({
      top: this.container.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  scrollToTop(smooth = false) {
    this.container.scrollTo({
      top: 0,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  scrollToSection(sectionId, behavior = 'smooth') {
    if (this.bufferedSections.has(sectionId)) {
      this.restoreSection(sectionId);
    }

    const element = this.sectionElements.get(sectionId);
    if (element) {
      element.scrollIntoView({ behavior, block: 'start' });
    }
  }

  clearAll() {
    this.visibleSections.clear();
    this.bufferedSections.clear();
    this.sectionPositions.clear();

    this.sectionElements.forEach((element) => {
      this.intersectionObserver.unobserve(element);
      this.resizeObserver.unobserve(element);
    });

    this.sectionElements.clear();
    this.sections = [];

    this.container.innerHTML = '';
  }

  getStats() {
    return {
      ...this.stats,
      isAtBottom: this.isAtBottom,
      isAtTop: this.isAtTop,
      scrollDirection: this.scrollDirection,
      isScrolling: this.isScrolling,
      isUpdating: this.isUpdating,
    };
  }

  getDebugInfo() {
    return {
      sections: this.sections.length,
      visible: this.visibleSections.size,
      buffered: this.bufferedSections.size,
      scrollTop: this.container.scrollTop,
      scrollHeight: this.container.scrollHeight,
      clientHeight: this.container.clientHeight,
      flags: {
        isAtTop: this.isAtTop,
        isAtBottom: this.isAtBottom,
        isScrolling: this.isScrolling,
        isUpdating: this.isUpdating,
      },
    };
  }

  enableDebug() {
    this.debugMode = true;
  }

  disableDebug() {
    this.debugMode = false;
  }

  onScrollToTop(callback) {
    this.callbacks.onScrollToTop = callback;
  }

  onScrollToBottom(callback) {
    this.callbacks.onScrollToBottom = callback;
  }

  onUserScrollUp(callback) {
    this.callbacks.onUserScrollUp = callback;
  }

  onUserScrollDown(callback) {
    this.callbacks.onUserScrollDown = callback;
  }

  destroy() {
    this.intersectionObserver.disconnect();
    this.boundaryObserver.disconnect();
    this.resizeObserver.disconnect();

    clearTimeout(this.scrollTimeout);
    if (this.updateFrame) {
      cancelAnimationFrame(this.updateFrame);
    }

    this.clearAll();
  }
}

/**
 * Message Renderer for chat interface
 * Creates DOM structure for messages and media content
 */
class MessageRenderer {
  static domElementCounter = 1;

  // Media types that render as inline bubble-body players rather than
  // mosaic gallery tiles. Used by `collectInlineMediaItems` to fold an
  // album's `content[]` down to the items that need their own custom
  // element. Kept here so the photo / video / gif gallery filter and
  // this set live next to each other.
  static INLINE_MEDIA_TYPES = new Set([
    'voice',
    'audio',
    'video_note',
    'video-round',
    'document',
    'sticker',
  ]);

  static generateDOMElementId() {
    return `dom-element-${Date.now()}-${this.domElementCounter++}`;
  }

  /**
   * Create the element of a message, the avatar in its place
   */
  static createMessageElement(
    message,
    messageIndex = 0,
    totalInGroup = 1,
    chunkIndex = 0,
    isLastChunk = false,
    hasGroupAvatar = false
  ) {
    const messageItem = document.createElement('div');
    const own = this.isOwnMessage(message);
    // `out` puts the row on the right and mirrors its bubble (see chat.css).
    messageItem.className = own ? 'message-item out' : 'message-item';
    messageItem.dataset.itemId = this.generateDOMElementId();
    messageItem.dataset.messageId = message.id;
    messageItem.dataset.userId = message.sender ? message.sender.id : message.out ? 'self' : 'unknown';
    messageItem.dataset.timestamp = message.date * 1000;

    // Classes for the position within the group
    if (messageIndex === 0) {
      messageItem.classList.add('message-first-in-group');
    }
    if (messageIndex === totalInGroup - 1) {
      messageItem.classList.add('message-last-in-group');
    }

    // Leave room for the avatar of the group
    if (hasGroupAvatar) {
      messageItem.classList.add('has-group-avatar');
    }

    const messageContent = document.createElement('div');
    messageContent.className = 'message-content';

    const messageBubble = document.createElement('div');
    messageBubble.className = `message-bubble ${own ? 'outgoing' : 'incoming'}`;
    messageBubble.dataset.messageType = own ? 'outgoing' : 'incoming';
    // Optimistic-send markers: `.is-pending` covers the in-flight
    // upload (spinner + dimmed shimmer), `.awaiting-media` is the
    // shorter post-ack window before the server-side echo replaces
    // the gallery with the real media. CSS uses these to dial back
    // animation between the two states.
    if (message.pending === true) {
      messageBubble.classList.add('is-pending');
      messageItem.classList.add('is-pending');
    } else if (message.awaiting_media === true) {
      messageBubble.classList.add('awaiting-media');
    }

    // Resolve dialog kind so header rules follow Telegram exactly.
    // Broadcast channels (`peer.type === 'channel'`, broadcast flag
    // set) are normalised to `'channel'` by the dialogs component;
    // megagroups arrive as `'supergroup'`. The author header rules:
    //   - 1-on-1 user / bot dialogs: never show the author header —
    //     the chat header already names the only counterpart.
    //   - broadcast channel: show the channel-name header on every
    //     post, one's own included (all posts are from the same channel; the
    //     grouping CSS rule that hides repeats is opted out via the
    //     `broadcast-channel` class on the bubbles-group).
    //   - group / supergroup: show only on the first bubble of a
    //     same-author run (`isFirstInGroup`).
    //   - any outgoing bubble: never show — Telegram never labels
    //     the current account's own messages.
    const dialogType = this.getDialogType();
    const isPersonalChat = dialogType === 'user' || dialogType === 'private' || dialogType === 'bot';
    const isBroadcastChannel = dialogType === 'channel';
    const isFirstInGroup = messageIndex === 0;
    const isForwarded = !!message.forwarded;

    const showSenderHeader =
      !own
      && !isPersonalChat
      && message.sender
      && (isBroadcastChannel || isFirstInGroup);

    if (showSenderHeader) {
      const messageHeader = this.createMessageHeader(message);
      if (messageHeader) messageBubble.appendChild(messageHeader);
    }

    // Forwarded indicator is independent of the author header — it
    // appears on every forwarded message in every chat kind (incl.
    // 1-on-1 and on the current account's own outgoing forwards),
    // matching the official client. Always rendered as a sibling of
    // the author header so both can coexist in groups.
    if (isForwarded) {
      const forwardedHeader = this.createForwardedHeader(message);
      if (forwardedHeader) messageBubble.appendChild(forwardedHeader);
    }

    // "via @bot" — the message was sent through an inline bot.
    const viaBot = this.createViaBotHeader(message);
    if (viaBot) messageBubble.appendChild(viaBot);

    // The reply, when there is one
    const replyInfo =
      message.reply_to_info ||
      (message.reply_to ? ChatManager.normalizeReply(message.reply_to, message.reply_to_msg_id) : null) ||
      (message.reply_to_msg_id ? { id: message.reply_to_msg_id, not_available: true } : null);
    if (replyInfo) {
      const replyElement = this.createReplyElement(replyInfo);
      messageBubble.appendChild(replyElement);
    }

    // The media gallery
    const mediaGallery = this.createMediaGallery(message);
    if (mediaGallery) {
      messageBubble.appendChild(mediaGallery);

      // Single-media bubbles (`image-gallery.layout-1.sized`) ship
      // pre-computed display dimensions in `--gallery-w` / `--gallery-h`.
      // Bubble width otherwise tracks `fit-content` of the widest
      // child — for a portrait gallery (e.g. 270×480) the caption
      // wraps to the bubble's natural text width and the gallery
      // sits flush-left with empty space to its right. Lifting the
      // gallery's width onto the bubble forces the caption to wrap
      // to the same line length, matching Telegram's layout exactly
      // and removing the empty side strip.
      if (mediaGallery.classList.contains('sized')) {
        const w = mediaGallery.style.getPropertyValue('--gallery-w');
        const h = mediaGallery.style.getPropertyValue('--gallery-h');
        if (w) messageBubble.style.setProperty('--gallery-w', w);
        if (h) messageBubble.style.setProperty('--gallery-h', h);
        messageBubble.classList.add('has-sized-media');
      }
    }

    const messageBody = this.createMessageBody(message);
    // Media-only mode: when the bubble holds nothing but a gallery
    // (no caption text, no voice, no video round, no reactions), the
    // bubble background is hidden and the meta floats as a glassy
    // pill in the bottom-right corner of the gallery — matching
    // Telegram. A reactions strip pulls the bubble out of media-only
    // so the chips have a backdrop and the time meta keeps its
    // natural bottom-right slot below the chips.
    const hasReactions =
      message && message.reactions && Array.isArray(message.reactions.results) && message.reactions.results.length;
    if (
      mediaGallery
      && !hasReactions
      && !messageBody.querySelector('.message-text, voice-message, audio-message, video-round, file-card')
    ) {
      messageBubble.classList.add('media-only');
    }
    // Round videos render bare (no bubble background) — matches Telegram,
    // where a video note sits floating without the usual chat-bubble
    // backdrop. Reactions are allowed: they flow below the round and
    // the time chip floats absolutely over the round's bottom-right
    // corner instead of sitting in the bubble's meta row.
    if (
      !mediaGallery
      && messageBody.querySelector('video-round, .media-pending-video_note')
      && !messageBody.querySelector('.message-text')
    ) {
      messageBubble.classList.add('round-only');
    }
    // Stickers also render without the bubble backdrop. Same rule as
    // round videos — caption / reactions still get a backdrop because
    // they need the contrast against the chat surface, but a sticker
    // bubble with no caption sits flush on the chat background like
    // the official client.
    if (
      !mediaGallery
      && messageBody.querySelector('.sticker-message')
      && !messageBody.querySelector('.message-text')
    ) {
      messageBubble.classList.add('sticker-only');
    }
    messageBubble.appendChild(messageBody);

    // Comment bar under a channel post with a discussion group. It spans
    // the full bubble width below the body, like the gallery above it.
    if (typeof CommentButton !== 'undefined' && CommentButton.isAvailable(message)) {
      messageBubble.appendChild(CommentButton.create(message));
      messageBubble.classList.add('has-comment-button');
    }

    messageContent.appendChild(messageBubble);

    // A bot's inline keyboard hangs under the bubble, as wide as it.
    const inlineKeyboard = typeof BotKeyboard !== 'undefined' ? BotKeyboard.createInline(message) : null;
    if (inlineKeyboard) {
      messageContent.appendChild(inlineKeyboard);
      messageItem.classList.add('has-inline-keyboard');
      this.fitKeyboardToMedia(messageContent, messageBubble);
    }

    messageItem.appendChild(messageContent);

    return messageItem;
  }

  /**
   * A bubble sized by its single photo / video sets the width of the
   * keyboard under it (see `.is-media-width` in bots.css).
   */
  static fitKeyboardToMedia(messageContent, messageBubble) {
    const sized = messageBubble && messageBubble.classList.contains('has-sized-media');
    messageContent.classList.toggle('is-media-width', !!sized);
    if (sized) {
      messageContent.style.setProperty('--gallery-w', messageBubble.style.getPropertyValue('--gallery-w'));
    } else {
      messageContent.style.removeProperty('--gallery-w');
    }
  }

  /**
   * The "via @bot" line of a message sent through an inline bot; clicking
   * the name puts `@bot ` into the composer, as in the official apps.
   */
  static createViaBotHeader(message) {
    const via = message && message.via_bot;
    if (!via || !via.username) return null;
    const container = document.createElement('div');
    container.className = 'message-via-bot';
    const label = document.createElement('span');
    label.className = 'message-via-bot-label';
    label.textContent = I18n.t('bots.via');
    const name = document.createElement('button');
    name.type = 'button';
    name.className = 'message-via-bot-name';
    name.dataset.botUsername = via.username;
    name.textContent = `@${via.username}`;
    container.append(label, name);
    return container;
  }

  static createMessageAvatar(sender) {
    const avatarContainer = document.createElement('div');
    avatarContainer.className = 'message-avatar';

    if (sender.has_photo && sender.photo) {
      const avatarImg = document.createElement('img');
      avatarImg.className = 'message-avatar-img';
      avatarImg.src = sender.photo;
      avatarImg.alt = sender.name || sender.username || I18n.t('messages.user_default');
      avatarContainer.appendChild(avatarImg);
    } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      avatarContainer.innerHTML = AvatarGenerator.generateHTML(sender, 'message-avatar-img');
    } else {
      // Fall back to a plain avatar with initials
      const avatarText = document.createElement('div');
      avatarText.className = 'message-avatar-img message-avatar-text';

      // The initials
      let initials = '?';
      if (sender.name) {
        const words = sender.name.trim().split(/\s+/);
        if (words.length >= 2) {
          initials = words[0].charAt(0) + words[words.length - 1].charAt(0);
        } else {
          initials = words[0].substring(0, 2);
        }
        initials = initials.toUpperCase();
      } else if (sender.username) {
        initials = sender.username.substring(0, 2).toUpperCase();
      }

      avatarText.textContent = initials;

      // Use Utils for consistent color calculation
      let colorIndex = 0;
      if (sender.id) {
        if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
          colorIndex = Utils.getColorFromId(sender.id);
        } else {
          // Fallback
          colorIndex = Math.abs(sender.id) % 7;
        }
      }

      avatarText.dataset.color = colorIndex;
      avatarContainer.appendChild(avatarText);
    }

    return avatarContainer;
  }

  static createMessageHeader(message) {
    const messageHeader = document.createElement('div');
    messageHeader.className = 'message-header';

    const senderName = document.createElement('span');
    senderName.className = 'sender-name';

    const senderId = message.sender ? message.sender.id : null;
    const colorIndex =
      senderId != null && typeof Utils !== 'undefined' && Utils.getColorFromId ? Utils.getColorFromId(senderId) : 0;

    // The colour palette is defined for `.message-header[data-color]`
    // (and reused by `.sender-name[data-color]`) — keep both attrs in
    // sync so styling works whichever selector wins.
    messageHeader.dataset.color = colorIndex;
    if (senderId != null) messageHeader.dataset.userId = senderId;

    senderName.dataset.color = colorIndex;
    senderName.dataset.userId = senderId != null ? senderId : '';
    senderName.textContent = message.sender.name || message.sender.username || I18n.t('status.unknown');

    messageHeader.appendChild(senderName);
    return messageHeader;
  }

  /**
   * Resolve the original sender of a forwarded message into a flat
   * `{id, name, username, isChannel, postAuthor, channelPost}` shape
   * for the renderer. The backend ships the forwarded block in a few
   * variants:
   *   - `{from_id, date, channel_post}` — minimal: peer id only;
   *     we probe the per-account dialogs cache (cross-dialog) and
   *     the active dialog's sender cache to recover the name.
   *   - `{from: {id, type, name, username}, ...}` — entity resolved
   *     by the backend, same shape as the regular `message.from`.
   *   - `{from_name}` — anonymous / hidden forward (the user has
   *     disabled forwarded-name linking); displayed verbatim.
   *   - `{post_author}` — signed broadcast-channel post; appended
   *     to the channel name as `Channel · Author`.
   * Returns `null` when there's no forwarded block at all.
   */
  static resolveForwardedSource(message) {
    const fwd = message && message.forwarded;
    if (!fwd || typeof fwd !== 'object') return null;

    const fromDesc = fwd.from && typeof fwd.from === 'object' ? fwd.from : null;
    const peerDesc = fwd.peer && typeof fwd.peer === 'object' ? fwd.peer : null;

    let id = null;
    let name = '';
    let username = '';
    let photo = null;
    let avatar = null;
    let isChannel = false;

    if (fromDesc) {
      id = fromDesc.id != null ? fromDesc.id : fwd.from_id;
      name = fromDesc.name || fromDesc.first_name || fromDesc.title || '';
      username = fromDesc.username || '';
      photo = fromDesc.photo || null;
      avatar = fromDesc.avatar || null;
      isChannel = fromDesc.type === 'channel' || fromDesc.type === 'chat';
    } else if (peerDesc) {
      id = peerDesc.id != null ? peerDesc.id : fwd.from_id;
      name = peerDesc.name || peerDesc.title || '';
      username = peerDesc.username || '';
      photo = peerDesc.photo || null;
      avatar = peerDesc.avatar || null;
      isChannel = peerDesc.type === 'channel';
    } else if (fwd.from_id != null) {
      id = fwd.from_id;
      const cached = ChatManager.lookupPeerProfile(id);
      if (cached) {
        name = cached.name || cached.title || '';
        username = cached.username || '';
        photo = cached.photo || null;
        isChannel = cached.isChannel === true;
      }
    }

    // Anonymous forward — backend keeps the original sender hidden
    // and surfaces a free-text label instead. Take that verbatim.
    if (!name && typeof fwd.from_name === 'string' && fwd.from_name.trim()) {
      name = fwd.from_name.trim();
    }

    const postAuthor =
      typeof fwd.post_author === 'string' && fwd.post_author.trim()
        ? fwd.post_author.trim()
        : '';

    // `channel_post` is the message id inside the original broadcast
    // channel — a strong signal the source is a channel even if the
    // entity descriptor itself is missing.
    if (fwd.channel_post != null) isChannel = true;

    return {
      id: id != null ? id : null,
      name,
      username,
      photo,
      avatar,
      isChannel,
      postAuthor,
      channelPost: fwd.channel_post != null ? fwd.channel_post : null,
    };
  }

  /**
   * Build the `Forwarded from [avatar] {peer}` line that sits above
   * the message body for forwarded messages. Three slots in order:
   *   - `.message-forwarded-label` — the localized "Forwarded from"
   *     prefix
   *   - `.message-forwarded-avatar` — a small peer avatar (photo
   *     when known, otherwise initials with the palette colour, same
   *     visuals as `.dialog-avatar-img` / `.avatar-initial`)
   *   - `.message-forwarded-name` — the peer name in regular body
   *     colour (no per-peer accent — that's carried by the avatar)
   * Channel posts that ship a `post_author` append `· {Author}` after
   * the name so signed forwards read as `Channel · Author`.
   */
  static createForwardedHeader(message) {
    const source = this.resolveForwardedSource(message);
    if (!source) return null;

    const container = document.createElement('div');
    container.className = 'message-forwarded';
    if (source.id != null) container.dataset.peerId = source.id;
    if (source.isChannel) container.dataset.channel = 'true';

    const label = document.createElement('span');
    label.className = 'message-forwarded-label';
    label.textContent = I18n.t('messages.forwarded_from');

    let displayName = source.name || source.username || '';
    if (!displayName) {
      displayName = I18n.t('messages.forwarded_hidden');
    }

    // Avatar + name are wrapped in a single clickable peer link.
    // Delegated `messages-list` click handler reads `data-peer-id`
    // off this node and routes through `ChatManager.openPeer` for
    // the actual navigation. We only attach the link when the peer
    // id is known; anonymous / `from_name`-only forwards render as
    // inert text since there's no target to navigate to.
    const hasPeerTarget = source.id != null;
    const link = document.createElement(hasPeerTarget ? 'button' : 'span');
    link.className = 'message-forwarded-peer';
    if (hasPeerTarget) {
      link.type = 'button';
      link.dataset.peerId = source.id;
      link.setAttribute(
        'aria-label',
        I18n.t('messages.forwarded_from_name', { name: displayName })
      );
    }

    const avatar = document.createElement('span');
    avatar.className = 'message-forwarded-avatar';
    if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      // Pass through the resolver output as an entity descriptor so
      // the generator can pick its photo / initials / colour. `photo`
      // is only available when the dialogs cache hit carried one;
      // otherwise the helper falls back to colour + initials.
      avatar.innerHTML = AvatarGenerator.generateHTML(
        {
          id: source.id,
          name: displayName,
          username: source.username,
          photo: source.photo || null,
          avatar: source.avatar || null,
        },
        'dialog-avatar-img'
      );
    } else {
      // Fallback: replicate the generator's initials shape so the
      // CSS palette (`avatar-initial[data-color]`) still applies.
      const initialsRoot = document.createElement('div');
      initialsRoot.className = 'avatar-initial dialog-avatar-img';
      const colorIndex =
        source.id != null && typeof Utils !== 'undefined' && Utils.getColorFromId
          ? Utils.getColorFromId(source.id)
          : 0;
      initialsRoot.dataset.color = colorIndex;
      const initialsSpan = document.createElement('span');
      initialsSpan.textContent = displayName ? displayName.trim().charAt(0).toUpperCase() : '?';
      initialsRoot.appendChild(initialsSpan);
      avatar.appendChild(initialsRoot);
    }

    const name = document.createElement('span');
    name.className = 'message-forwarded-name';
    name.textContent = displayName;

    link.appendChild(avatar);
    link.appendChild(name);

    container.appendChild(label);
    container.appendChild(link);

    if (source.postAuthor) {
      const author = document.createElement('span');
      author.className = 'message-forwarded-author';
      author.textContent = source.postAuthor;
      container.appendChild(document.createTextNode(' · '));
      container.appendChild(author);
    }

    return container;
  }

  static createReplyElement(replyToInfo) {
    const replyContainer = document.createElement('div');
    replyContainer.className = 'message-reply';
    replyContainer.dataset.replyToId = replyToInfo.id;

    const replyContent = document.createElement('div');
    replyContent.className = 'reply-content';

    // Header of the reply (who sent it)
    const replyHeader = document.createElement('div');
    replyHeader.className = 'reply-header';

    // Calculate color index for consistent coloring
    let colorIndex = 0;

    // Whether the message was deleted
    if (replyToInfo.is_deleted) {
      // A deleted message shows its header only
      replyHeader.textContent = I18n.t('status.deleted_message');
      replyHeader.dataset.color = 2;
      replyHeader.dataset.userId = 0;
      replyContainer.dataset.color = 2;

      replyContent.appendChild(replyHeader);
      replyContainer.appendChild(replyContent);
      // Click is handled by `ChatManager`'s delegated listener via
      // `data-reply-to-id`. Deleted replies fall through to the
      // fetch-window path, where the backend may still resolve them.

      return replyContainer;
    }

    // The ordinary case
    if (replyToInfo.sender) {
      replyHeader.textContent = replyToInfo.sender.name || replyToInfo.sender.username || I18n.t('status.unknown');

      // Use Utils for consistent color calculation
      if (replyToInfo.sender.id) {
        if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
          colorIndex = Utils.getColorFromId(replyToInfo.sender.id);
        } else {
          colorIndex = Math.abs(replyToInfo.sender.id) % 7;
        }
      }

      replyHeader.dataset.color = colorIndex;
      replyHeader.dataset.userId = replyToInfo.sender.id || '';
    } else if (replyToInfo.not_available) {
      // No payload at all — we only know the message id, surface that.
      replyHeader.textContent = I18n.t('status.reply');
      replyHeader.dataset.color = 0;
      colorIndex = 0;
    } else {
      replyHeader.textContent = I18n.t('status.unknown');
      replyHeader.dataset.color = 0;
      colorIndex = 0;
    }

    // Set data-color for the reply container as well
    replyContainer.dataset.color = colorIndex;

    // Text of the reply
    const replyText = document.createElement('div');
    replyText.className = 'reply-text';

    if (replyToInfo.not_available) {
      replyText.textContent = I18n.t('status.message_not_available');
      replyText.classList.add('reply-not-available');
    } else {
      // One resolver for every shape a reply target can take — media
      // with or without a caption, a service event, a plain body.
      replyText.textContent = MessagePreview.toText(replyToInfo);
    }

    replyContent.appendChild(replyHeader);
    replyContent.appendChild(replyText);

    replyContainer.appendChild(replyContent);
    // Click is handled by `ChatManager`'s delegated listener via
    // `data-reply-to-id` so we don't bind per-element handlers.

    return replyContainer;
  }

  static createMediaGallery(message, mediaItems = null) {
    let mediaToRender = mediaItems;

    // Photos, regular videos and GIFs share the same mosaic gallery.
    // Voice / audio / video-note are inline players rendered by
    // `createMessageBody` and never enter the gallery.
    const GALLERY_TYPES = ['photo', 'video', 'gif'];
    if (!mediaToRender) {
      if (Array.isArray(message.content) && message.content.length) {
        mediaToRender = message.content.filter(
          (item) => item && item.media_type && GALLERY_TYPES.includes(item.media_type)
        );
      } else if (message.media_type && GALLERY_TYPES.includes(message.media_type)) {
        mediaToRender = [
          {
            media_type: message.media_type,
            media_details: message.media_details || { id: message.id },
          },
        ];
      }
    }

    if (!mediaToRender || mediaToRender.length === 0) {
      return null;
    }

    const count = mediaToRender.length;
    const imageGallery = document.createElement('div');
    // `layout-N` (N in 1..10) selects one of the predefined Telegram-style
    // mosaic grids — 10 is Telegram's per-message album cap so we map each
    // count explicitly; anything above falls back to a generic 3-column
    // flow (`layout-many`) for forward-compat with older message history.
    const layoutClass = count <= 10 ? `layout-${count}` : 'layout-many';
    imageGallery.className = `image-gallery ${layoutClass}`;
    imageGallery.dataset.messageId = message.id;
    imageGallery.dataset.count = count;
    imageGallery.dataset.galleryId = this.generateDOMElementId();

    // Single-media bubbles are sized from the source's natural aspect
    // ratio — Telegram-style. Albums (count > 1) keep the predefined
    // mosaic grids; their cells use `object-fit: cover` and the bubble
    // takes the full 30rem max-width.
    let sizing = null;
    if (count === 1) {
      const details = mediaToRender[0].media_details || {};
      const dims = MessageRenderer._resolveMediaDimensions(details);
      sizing = MessageRenderer.computeSingleMediaSize(dims.width, dims.height);
      imageGallery.classList.add('sized');
      // Unitless — `aspect-ratio` wants a ratio of numbers and `width`
      // multiplies the unitless value by `1px` via `calc()` in CSS.
      imageGallery.style.setProperty('--gallery-w', sizing.w);
      imageGallery.style.setProperty('--gallery-h', sizing.h);
    }

    mediaToRender.forEach((media, index) => {
      const galleryItem = this.createGalleryItem(media, index, message.id);
      if (sizing && sizing.letterbox) {
        // Extreme aspect ratio — keep the inline thumb as a blurred
        // backdrop and `object-fit: contain` the loaded image so the
        // source isn't stretched out of shape. CSS picks up the class.
        galleryItem.classList.add('letterbox');
      }
      imageGallery.appendChild(galleryItem);
    });

    return imageGallery;
  }

  /**
   * Compute the display dimensions of a single-media bubble.
   *
   * Telegram's web client sizes single-photo / single-video messages
   * from the source's natural aspect ratio: a tiny image stays tiny,
   * a wide one fills the bubble width, a tall one fills the bubble
   * height. We never upscale — small media keeps its native size so
   * the bubble shrink-wraps to it (matches the official client's
   * "don't blow up tiny memes" behaviour).
   *
   * Returns `{ w, h, letterbox }`. The `letterbox` flag is true for
   * extreme aspect ratios (panoramas, very tall portraits): the cell
   * grows to a sensible minimum and the renderer falls back to a
   * blurred backdrop + contained image so the source isn't distorted.
   *
   * Bounds:
   *   - `MAX_W` / `MAX_H` cap the cell so the bubble can't exceed the
   *     chat surface budget.
   *   - `MIN_AR` / `MAX_AR` define the aspect window where we still
   *     trust the natural dimensions; outside this window the cell is
   *     letterboxed to keep the bubble visually balanced.
   */
  static computeSingleMediaSize(natW, natH) {
    const MAX_W = 480;
    const MAX_H = 480;
    const MIN_AR = 0.4;   // narrower than this → letterbox vertically
    const MAX_AR = 2.5;   // wider than this → letterbox horizontally

    if (!natW || !natH || natW <= 0 || natH <= 0) {
      return { w: 320, h: 240, letterbox: false };
    }

    const ar = natW / natH;

    if (ar > MAX_AR) {
      const w = MAX_W;
      const h = Math.round(w / MAX_AR);
      return { w, h, letterbox: true };
    }
    if (ar < MIN_AR) {
      const h = MAX_H;
      const w = Math.round(h * MIN_AR);
      return { w, h, letterbox: true };
    }

    let w = natW;
    let h = natH;
    if (w > MAX_W) { w = MAX_W; h = Math.round(w / ar); }
    if (h > MAX_H) { h = MAX_H; w = Math.round(h * ar); }
    return { w, h, letterbox: false };
  }

  /**
   * Create gallery item for media viewer.
   *
   * The dataset on the resulting tile is the contract between the
   * renderer and `MediaLoaderUI` / the context menu — every field
   * the loader might need to call `download_media` (or the
   * `Save As…` action) is embedded here. The numeric fields that
   * exceed JS's safe integer range (`access_hash`) are serialised
   * as decimal strings; the loader parses them back via `Number()`,
   * which is fine for IDs already coming out of the JSON payload.
   */
  static createGalleryItem(media, index, messageId) {
    const details = media.media_details || {};
    const mediaId = details.id || media.id;
    const mediaType = media.media_type;
    const isPending = details.pending === true;

    const galleryItem = document.createElement('div');
    galleryItem.className = 'image-gallery-item';
    if (isPending) {
      // The pending branch short-circuits the normal load contract:
      // there is no media_id / access_hash to resolve and `MediaLoaderUI`
      // skips the tile (see media-loader.js). The preview is the
      // first-frame JPEG FileAttach drew (`generatePreview`). When the
      // server copy of the message lands, the bubble is replaced and
      // the tile takes the regular server-driven path.
      galleryItem.classList.add('pending');
      galleryItem.dataset.pending = '1';
    }
    galleryItem.dataset.itemId = this.generateDOMElementId();
    galleryItem.dataset.mediaId = mediaId;
    galleryItem.dataset.mediaType = mediaType;
    galleryItem.dataset.index = index;
    galleryItem.dataset.parentMessageId = messageId;
    galleryItem.dataset.type = mediaType;
    // `id` repeats across all items of an album (same photo doc id),
    // so the loader needs `access_hash` + `file_reference` to resolve
    // each individual frame on the backend.
    if (details.access_hash != null) galleryItem.dataset.accessHash = String(details.access_hash);
    if (details.file_reference) galleryItem.dataset.fileReference = details.file_reference;
    if (details.dc_id != null) galleryItem.dataset.dcId = String(details.dc_id);
    if (details.mime_type) galleryItem.dataset.mime = details.mime_type;
    if (typeof details.size === 'number') galleryItem.dataset.size = String(details.size);
    // Document-level `width` / `height` aren't always populated by the
    // backend for video files (the wire payload often only carries
    // dimensions inside `thumbs[].w/h`). Fall back to the largest
    // concrete photo entry so the lightbox can size the loading frame
    // to the right aspect ratio — without a known aspect the wrap
    // collapses to height 0 and the user sees nothing at all.
    const dims = MessageRenderer._resolveMediaDimensions(details);
    if (dims.width > 0) galleryItem.dataset.width = String(dims.width);
    if (dims.height > 0) galleryItem.dataset.height = String(dims.height);
    if (typeof details.duration === 'number') galleryItem.dataset.duration = String(details.duration);
    if (details.filename) galleryItem.dataset.fileName = details.filename;
    if (details.inline_thumb_hex) galleryItem.dataset.inlineThumb = details.inline_thumb_hex;
    if (Array.isArray(details.sizes) && details.sizes.length) {
      try {
        galleryItem.dataset.sizes = JSON.stringify(details.sizes);
      } catch (_) {
        // Ignore non-serialisable size descriptors.
      }
    }
    // `thumbs` / `video_thumbs` carry the document-side thumbnail
    // catalogue that lets the backend resolve `thumb_size: 'preview'` /
    // `'small'` to a real ~100-300 px JPEG instead of falling back
    // to the original (multi-MB) file. Without this round-trip the
    // chat list ends up downloading the whole video on every tile.
    if (Array.isArray(details.thumbs) && details.thumbs.length) {
      try {
        galleryItem.dataset.thumbs = JSON.stringify(details.thumbs);
      } catch (_) {
        // Ignore non-serialisable thumb descriptors.
      }
    }
    if (Array.isArray(details.video_thumbs) && details.video_thumbs.length) {
      try {
        galleryItem.dataset.videoThumbs = JSON.stringify(details.video_thumbs);
      } catch (_) {
        // Ignore non-serialisable video-thumb descriptors.
      }
    }
    if (details.spoiler) galleryItem.dataset.spoiler = '1';

    // Resolve the chat target as a backend-friendly identifier so
    // tiles whose `media_id` is missing (rare, but possible for
    // server-side stripped messages) can still fall back to the
    // `target + msg_id + media_index` triple.
    const dialog = ChatManager && ChatManager.currentDialog;
    if (dialog) {
      const targetHint = dialog.username ? `@${dialog.username}` : dialog.id;
      if (targetHint != null) {
        galleryItem.dataset.parentTargetId = String(targetHint);
      }
    }

    // Auto-load mode skips the manual download affordance entirely.
    // The intersection observer in `MediaLoaderUI` arms the download
    // the moment the tile enters the viewport, so a "tap to load"
    // button would only flash before the shimmer replaces it. The
    // pending branch still needs an in-flight spinner regardless.
    const autoLoadEnabled = typeof MediaLoaderUI !== 'undefined'
      && MediaLoaderUI.config
      && MediaLoaderUI.config.autoLoadMedia === true;
    const placeholder = (isPending || !autoLoadEnabled)
      ? document.createElement('div')
      : null;

    if (placeholder) {
      placeholder.className = 'media-placeholder';
      placeholder.appendChild(MessageRenderer.createMediaPlaceholderIcon(mediaType));

      if (isPending) {
        // Pending tile: no manual download path — the source file is
        // local. Surface a spinning indicator so the user perceives
        // the upload as in-flight instead of a tile waiting on a tap.
        const spinner = document.createElement('div');
        spinner.className = 'media-pending-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        placeholder.appendChild(spinner);
      } else {
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'media-load-btn';
        loadBtn.dataset.mediaId = mediaId;
        loadBtn.setAttribute('aria-label', I18n.t('media_controls.load_type', { type: mediaType }));
        loadBtn.appendChild(MessageRenderer.createDownloadIcon());
        if (typeof details.size === 'number' && details.size > 0) {
          const sizeLabel = document.createElement('span');
          sizeLabel.className = 'media-load-size';
          sizeLabel.textContent = Utils.formatFileSize(details.size);
          loadBtn.appendChild(sizeLabel);
        }
        placeholder.appendChild(loadBtn);
      }
    }

    const shimmer = document.createElement('div');
    shimmer.className = 'media-shimmer';
    shimmer.setAttribute('aria-hidden', 'true');

    const overlay = document.createElement('div');
    overlay.className = `media-overlay ${mediaType}-overlay`;
    overlay.dataset.mediaId = mediaId;

    if (mediaType === 'video') {
      // Video tiles get a centred play indicator. CSS keeps it
      // hidden until `.loaded` is set on the tile — before that the
      // load button + shimmer own the centre.
      const playButton = document.createElement('div');
      playButton.className = 'play-button';
      playButton.appendChild(MessageRenderer.createPlayIcon());
      overlay.appendChild(playButton);
    } else if (mediaType === 'gif') {
      // GIFs autoplay inline — instead of a play button we just pin a
      // small "GIF" badge in the corner so the user can still tell
      // it's an animated image and not a still photo.
      overlay.classList.add('gif-overlay');
      const badge = document.createElement('span');
      badge.className = 'gif-badge';
      badge.textContent = 'GIF';
      overlay.appendChild(badge);
    } else {
      // Photo overlays carry no glyph — keep them hidden so the
      // tile's tinted shroud doesn't dim the loaded image.
      overlay.style.display = 'none';
    }

    if (isPending && details.preview_url) {
      // Paint the local preview ahead of the shimmer / overlay so the
      // tile never reads as empty. The image is the canvas-derived
      // 80×80 first frame — small but instant; `object-fit: cover`
      // scales it into the mosaic cell with a slight blur via CSS.
      const previewImg = document.createElement('img');
      previewImg.className = 'inline-thumb';
      previewImg.src = details.preview_url;
      previewImg.alt = '';
      previewImg.draggable = false;
      previewImg.setAttribute('aria-hidden', 'true');
      galleryItem.appendChild(previewImg);
    }

    galleryItem.appendChild(shimmer);
    if (placeholder) galleryItem.appendChild(placeholder);
    galleryItem.appendChild(overlay);

    return galleryItem;
  }

  /**
   * Find the natural pixel dimensions for a media descriptor.
   *
   * Photos always carry `width`/`height` at the document level, but
   * videos / GIFs / documents frequently don't — the wire payload
   * only exposes them inside `thumbs[].w/h` (Telegram document-side
   * thumbnails) or `sizes[].w/h` (photo-style variant catalogue).
   * The lightbox uses the result to set `aspect-ratio` on the
   * loading frame; without a value the frame collapses to height 0
   * and nothing renders.
   *
   * Picks the largest photo-kind entry — that's the one that matches
   * the original media's aspect ratio most accurately. Stripped
   * thumbs are skipped (they ship at a fixed ~22 × 22 px regardless
   * of the source aspect).
   */
  static _resolveMediaDimensions(details) {
    const out = { width: 0, height: 0 };
    if (!details) return out;
    if (typeof details.width === 'number' && details.width > 0) out.width = details.width;
    if (typeof details.height === 'number' && details.height > 0) out.height = details.height;
    if (out.width > 0 && out.height > 0) return out;

    const candidates = [];
    if (Array.isArray(details.thumbs)) {
      details.thumbs.forEach((t) => {
        if (!t || t.kind === 'stripped') return;
        if (typeof t.w === 'number' && typeof t.h === 'number' && t.w > 0 && t.h > 0) {
          candidates.push({ w: t.w, h: t.h });
        }
      });
    }
    if (Array.isArray(details.sizes)) {
      details.sizes.forEach((s) => {
        if (!s || s.kind === 'stripped') return;
        if (typeof s.w === 'number' && typeof s.h === 'number' && s.w > 0 && s.h > 0) {
          candidates.push({ w: s.w, h: s.h });
        }
      });
    }
    if (!candidates.length) return out;
    const biggest = candidates.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
    if (out.width <= 0) out.width = biggest.w;
    if (out.height <= 0) out.height = biggest.h;
    return out;
  }

  /**
   * Build the small SVG type badge pinned to the top-right corner of
   * an unloaded media tile. Kept minimal — a 12px glyph in a blurred
   * pill — so it doesn't compete with the centred load button.
   */
  static createMediaPlaceholderIcon(mediaType) {
    const wrapper = document.createElement('span');
    wrapper.className = 'media-icon';
    wrapper.setAttribute('aria-hidden', 'true');
    if (mediaType === 'video') {
      wrapper.innerHTML =
        '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">' +
        '<path d="M8 5v14l11-7z"/>' +
        '</svg>';
    } else {
      wrapper.innerHTML =
        '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor">' +
        '<path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5l3.5-4.5z"/>' +
        '</svg>';
    }
    return wrapper;
  }

  /**
   * Inline SVG download glyph used inside `.media-load-btn`. The
   * outer button paints the circular accent background.
   */
  static createDownloadIcon() {
    const wrapper = document.createElement('span');
    wrapper.className = 'media-load-icon';
    wrapper.setAttribute('aria-hidden', 'true');
    wrapper.innerHTML =
      '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M12 4v12"/>' +
      '<path d="M6 12l6 6 6-6"/>' +
      '<path d="M5 20h14"/>' +
      '</svg>';
    return wrapper;
  }

  /**
   * Inline SVG play triangle used as the centre glyph for loaded
   * video gallery items. The triangle has rounded corners and a
   * slight inset from the surrounding circle so it reads cleanly at
   * small sizes — matches the rest of the player UI in the lightbox.
   */
  static createPlayIcon() {
    const wrapper = document.createElement('span');
    wrapper.className = 'media-play-icon';
    wrapper.setAttribute('aria-hidden', 'true');
    wrapper.innerHTML =
      '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">' +
      '<path d="M9.55 6.04 17.93 11.1a1.05 1.05 0 0 1 0 1.8l-8.38 5.06A1.05 1.05 0 0 1 8 17.06V6.94a1.05 1.05 0 0 1 1.55-.9z" stroke="currentColor" stroke-width="0.6" stroke-linejoin="round"/>' +
      '</svg>';
    return wrapper;
  }

  static createMediaItem(media, index, messageId) {
    const galleryItem = document.createElement('div');
    galleryItem.className = 'image-gallery-item';
    galleryItem.dataset.itemId = this.generateDOMElementId();
    galleryItem.dataset.mediaId = media.id;
    galleryItem.dataset.mediaType = media.media_type;
    galleryItem.dataset.index = index;
    galleryItem.dataset.parentMessageId = messageId;

    if (media.file_size) {
      galleryItem.dataset.size = media.file_size;
    }

    const placeholder = this.createMediaPlaceholder(media);
    const overlay = this.createMediaOverlay(media);

    galleryItem.appendChild(placeholder);
    galleryItem.appendChild(overlay);

    return galleryItem;
  }

  static createMediaPlaceholder(media) {
    const placeholder = document.createElement('div');
    placeholder.className = 'media-placeholder';

    const icon = document.createElement('div');
    icon.className = 'media-icon';
    icon.textContent = media.media_type === 'video' ? '🎥' : '📷';

    const loadBtn = document.createElement('button');
    loadBtn.className = 'media-load-btn';
    loadBtn.dataset.mediaId = media.id;
    loadBtn.dataset.mediaType = media.media_type;

    if (media.file_size) {
      const sizeInfo = document.createElement('span');
      sizeInfo.className = 'media-size-info';
      sizeInfo.textContent = Utils.formatFileSize(media.file_size);
      loadBtn.appendChild(sizeInfo);
    }

    const loadIcon = document.createElement('span');
    loadIcon.className = 'load-icon';
    loadIcon.textContent = '⬇️';

    const loadText = document.createElement('span');
    loadText.className = 'load-text';
    loadText.textContent = `${I18n.t('media_controls.load')} ${media.media_type}`;

    loadBtn.appendChild(loadIcon);
    loadBtn.appendChild(loadText);
    placeholder.appendChild(icon);
    placeholder.appendChild(loadBtn);

    return placeholder;
  }

  static createMediaOverlay(media) {
    const overlay = document.createElement('div');
    overlay.className = `media-overlay ${media.media_type === 'video' ? 'video-overlay' : 'photo-overlay'}`;
    overlay.style.display = 'none';
    overlay.dataset.mediaId = media.id;

    if (media.media_type === 'video') {
      const playButton = document.createElement('div');
      playButton.className = 'play-button';
      playButton.textContent = '▶';
      playButton.dataset.action = 'play';
      playButton.dataset.mediaId = media.id;
      overlay.appendChild(playButton);
    }

    return overlay;
  }

  /**
   * Apply the full set of media-descriptor data attributes onto an
   * inline player root. The MediaLoaderUI / MediaCache pipeline reads
   * the same dataset keys as the gallery tiles do — keeping the field
   * names identical means voice / audio / video-note players plug
   * straight into the existing download workers, no parallel code
   * path required.
   */
  static applyMediaDataset(element, message) {
    const details = message.media_details || {};
    const ds = element.dataset;
    // `mediaType` mirrors the gallery-tile contract — every save /
    // download surface (file card, inline player, gallery item) reads
    // this key to build the `type` field of the backend descriptor.
    if (message && message.media_type) ds.mediaType = message.media_type;
    if (details.id != null) ds.mediaId = String(details.id);
    if (details.access_hash != null) ds.accessHash = String(details.access_hash);
    if (details.file_reference) ds.fileReference = details.file_reference;
    if (details.dc_id != null) ds.dcId = String(details.dc_id);
    if (details.mime_type) ds.mime = details.mime_type;
    if (typeof details.size === 'number') ds.size = String(details.size);
    if (typeof details.duration === 'number') ds.duration = String(details.duration);
    if (typeof details.width === 'number') ds.width = String(details.width);
    if (typeof details.height === 'number') ds.height = String(details.height);
    if (details.filename) ds.fileName = details.filename;
    if (details.inline_thumb_hex) ds.inlineThumb = details.inline_thumb_hex;
    if (Array.isArray(details.thumbs) && details.thumbs.length) {
      try { ds.thumbs = JSON.stringify(details.thumbs); } catch (_) { /* */ }
    }
    if (Array.isArray(details.sizes) && details.sizes.length) {
      try { ds.sizes = JSON.stringify(details.sizes); } catch (_) { /* */ }
    }
    if (details.title) ds.title = details.title;
    if (details.performer) ds.performer = details.performer;
    if (details.waveform_hex) ds.waveform = details.waveform_hex;
    if (Array.isArray(details.display_events) && details.display_events.length) {
      ds.display = JSON.stringify(details.display_events);
    }

    const dialog = ChatManager && ChatManager.currentDialog;
    if (dialog) {
      const targetHint = dialog.username ? `@${dialog.username}` : dialog.id;
      if (targetHint != null) ds.parentTargetId = String(targetHint);
      // Numeric dialog id — used by `PlaybackController.revealActiveMessage`
      // to look the dialog up in the dialogs cache (keyed by numeric
      // id, so the `@username` form of `parentTargetId` would miss).
      if (dialog.id != null) ds.dialogId = String(dialog.id);
    }
    if (message && message.id != null) ds.parentMessageId = String(message.id);
    // Friendly name read by `PlaybackController` for the header chip.
    // Falls back to the dialog title for 1:1 chats where the message
    // header itself is hidden, and to a generic placeholder otherwise.
    let senderLabel = '';
    if (message && message.sender) {
      senderLabel = message.sender.name || message.sender.username || '';
    }
    if (!senderLabel && dialog) {
      senderLabel = dialog.name || dialog.title || dialog.username || '';
    }
    if (senderLabel) ds.senderName = senderLabel;
  }

  /**
   * Render a placeholder for non-visual media (voice / audio /
   * video-note / document) that is still uploading. The inline player
   * custom elements (`<voice-message>` etc.) self-resolve their
   * sources through `MediaCache`; a pending tile has no resolvable
   * id, so we substitute a static block until the server-side echo
   * replaces the bubble with the real player.
   */
  static createPendingMediaPlaceholder(message) {
    const details = (message && message.media_details) || {};
    const mediaType = message && message.media_type ? message.media_type : 'file';

    // Video notes ship a first-frame JPEG (`preview_url`) the moment
    // FileAttach finishes the local thumbnailer. Render the pending
    // round with the same blur-then-sharpen layout the loaded
    // `<video-round>` uses (thumb + ring + play overlay + spinner) so
    // the visual handoff from "uploading" to "uploaded" is seamless.
    if (mediaType === 'video_note' || mediaType === 'video-round') {
      return MessageRenderer.createPendingVideoRound(message, details);
    }
    // One recorded here: its waveform is known before it is sent.
    if (mediaType === 'voice' && details.waveform_hex) {
      return MessageRenderer.createPendingVoice(message, details);
    }

    const block = document.createElement('div');
    block.className = `media-pending media-pending-${mediaType}`;
    block.setAttribute('aria-label', I18n.t('messages.uploading_type', { type: mediaType }));

    const spinner = document.createElement('div');
    spinner.className = 'media-pending-spinner';
    spinner.setAttribute('aria-hidden', 'true');

    const info = document.createElement('div');
    info.className = 'media-pending-info';

    const title = document.createElement('div');
    title.className = 'media-pending-title';
    title.textContent = details.filename || I18n.t('messages.sending_type', { type: mediaType.replace('_', ' ') });
    info.appendChild(title);

    const sub = document.createElement('div');
    sub.className = 'media-pending-sub';
    const parts = [];
    if (typeof details.size === 'number' && details.size > 0 && typeof Utils !== 'undefined' && Utils.formatFileSize) {
      parts.push(Utils.formatFileSize(details.size));
    }
    if (typeof details.duration === 'number' && details.duration > 0) {
      parts.push(MessageRenderer.formatDuration(details.duration));
    }
    sub.textContent = parts.length ? parts.join(' · ') : I18n.t('messages.uploading');
    info.appendChild(sub);

    block.appendChild(spinner);
    block.appendChild(info);
    return block;
  }

  /**
   * Pending round-video bubble — visually identical to a loaded
   * `<video-round>` (blurred thumb backdrop, idle progress ring, time
   * chip, centred play button) plus a small spinner overlay that
   * communicates the in-flight upload. Replaced by the real
   * `<video-round>` once the server-side echo lands. One recorded here
   * and not sent offers to try again in the spinner's place.
   */
  static createPendingVideoRound(message, details) {
    const failed = message.failed && details.recorded;
    const duration = typeof details.duration === 'number' && details.duration > 0
      ? details.duration
      : 0;
    const preview = details.preview_url || '';
    const block = document.createElement('div');
    block.className = 'media-pending media-pending-video_note';
    block.setAttribute('aria-label', I18n.t(failed ? 'video_message.send_failed' : 'chat.uploading_round_video'));
    VideoFace.dress(block, details);
    block.innerHTML = `
      <img class="video-round-thumb" alt="" aria-hidden="true" draggable="false"${preview ? ` src="${preview}"` : ''}>
      ${VideoFace.markup(details)}
      <span class="video-time">${MessageRenderer.formatDuration(duration)}</span>
      ${failed ? `
      <button type="button" class="video-round-play-btn is-retry" data-recording-retry="${message.id}"
              data-tooltip="${I18n.t('voice.send_again')}" aria-label="${I18n.t('voice.send_again')}">
        ${MessageRenderer.retryIcon(24)}
      </button>` : `
      <span class="video-round-play-btn" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
          <path d="M9.55 6.04 17.93 11.1a1.05 1.05 0 0 1 0 1.8l-8.38 5.06A1.05 1.05 0 0 1 8 17.06V6.94a1.05 1.05 0 0 1 1.55-.9z"/>
        </svg>
      </span>
      <div class="media-pending-spinner" aria-hidden="true"></div>`}
    `;
    return block;
  }

  static retryIcon(size) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.7"/><path d="M20 5v6h-6"/></svg>`;
  }

  /**
   * Pending voice message — the player it is about to become, with a ring
   * around the button instead of a sound to play. One that was not sent
   * offers to try again: what was said cannot be typed again.
   */
  static createPendingVoice(message, details) {
    const block = document.createElement('div');
    block.className = 'voice-pending';
    block.setAttribute('aria-label', I18n.t(message.failed ? 'voice.send_failed' : 'voice.sending'));
    const retry = I18n.t('voice.send_again');
    block.innerHTML = `
      ${message.failed
    ? `<button type="button" class="audio-toggle" data-recording-retry="${message.id}" data-tooltip="${retry}" aria-label="${retry}">
          ${MessageRenderer.retryIcon(20)}
        </button>`
    : '<span class="audio-toggle" aria-hidden="true"><span class="media-pending-spinner"></span></span>'}
      <div class="voice-message-content">
        <div class="audio-waveform-container">
          <div class="audio-waveform audio-waveform-background"><svg class="audio-waveform-bars" aria-hidden="true"></svg></div>
        </div>
        <div class="audio-time">${MessageRenderer.formatDuration(details.duration)}</div>
      </div>
    `;
    const { waveform } = MediaViewer;
    const samples = waveform.decodeFromHex(details.waveform_hex);
    if (samples) waveform.paintBars(block.querySelector('.audio-waveform-bars'), samples);
    return block;
  }

  /**
   * Voice message — Telegram-style waveform player rendered inline in
   * the bubble. The actual playback (audio fetch, waveform decoding,
   * seek + progress) is handled by the `VoiceMessage` component in
   * `media-viewer.js`, which discovers the element by tag name.
   */
  static createVoiceMessage(message) {
    if (message.media_type !== 'voice') return null;
    if (message.media_details && message.media_details.pending === true) {
      return MessageRenderer.createPendingMediaPlaceholder(message);
    }

    const duration = (message.media_details && message.media_details.duration) || 0;
    const voiceElement = document.createElement('voice-message');
    voiceElement.className = 'audio is-voice';
    this.applyMediaDataset(voiceElement, message);

    voiceElement.innerHTML = `
      <div class="voice-message-top">
        <button class="audio-toggle" type="button" aria-label="${I18n.t('media_controls.play_voice')}">
          <span class="audio-play-icon" aria-hidden="true"></span>
        </button>
        <div class="voice-message-content">
          <div class="audio-waveform-container" role="slider" aria-label="${I18n.t('media_controls.seek_voice')}">
            <div class="audio-waveform audio-waveform-background">
              <svg class="audio-waveform-bars" aria-hidden="true"></svg>
            </div>
            <div class="audio-waveform audio-waveform-fake" style="width: 0%;">
              <svg class="audio-waveform-bars" aria-hidden="true"></svg>
            </div>
          </div>
          <div class="audio-time">${this.formatDuration(duration)}</div>
        </div>
      </div>
    `;

    return voiceElement;
  }

  /**
   * Audio (music) message — Telegram-style card with title, performer,
   * play button and a thin progress line. The card lives in the
   * bubble alongside any caption text. The `AudioMessage` component
   * in `media-viewer.js` drives playback.
   */
  static createAudioMessage(message) {
    if (message.media_type !== 'audio') return null;
    if (message.media_details && message.media_details.pending === true) {
      return MessageRenderer.createPendingMediaPlaceholder(message);
    }

    const details = message.media_details || {};
    const duration = details.duration || 0;
    const title = details.title || details.filename || I18n.t('messages.audio_default_title');
    const performer = details.performer || '';

    const audioElement = document.createElement('audio-message');
    audioElement.className = 'audio-card';
    this.applyMediaDataset(audioElement, message);

    audioElement.innerHTML = `
      <button class="audio-toggle" type="button" aria-label="${I18n.t('media_controls.play_audio')}">
        <span class="audio-play-icon" aria-hidden="true"></span>
      </button>
      <div class="audio-card-content">
        <div class="audio-card-title"></div>
        <div class="audio-card-performer"></div>
        <div class="audio-progress" role="slider" aria-label="${I18n.t('media_controls.seek_audio')}">
          <div class="audio-progress-track"></div>
          <div class="audio-progress-fill" style="width: 0%;"></div>
        </div>
        <div class="audio-card-time">
          <span class="audio-card-time-current">0:00</span>
          <span class="audio-card-time-sep">/</span>
          <span class="audio-card-time-total">${this.formatDuration(duration)}</span>
        </div>
      </div>
    `;

    audioElement.querySelector('.audio-card-title').textContent = title;
    audioElement.querySelector('.audio-card-performer').textContent = performer || I18n.t('messages.audio_default_title');
    return audioElement;
  }

  /**
   * Video note (round message) — circular inline player that streams
   * the underlying MP4. The `VideoRound` component in
   * `media-viewer.js` drives playback. The element accepts both the
   * legacy `video-round` media-type and the wire-canonical
   * `video_note` value.
   */
  static createVideoRound(message) {
    if (message.media_type !== 'video_note' && message.media_type !== 'video-round') return null;
    if (message.media_details && message.media_details.pending === true) {
      return MessageRenderer.createPendingMediaPlaceholder(message);
    }

    const details = message.media_details || {};
    const duration = details.duration || 0;
    const videoElement = document.createElement('video-round');
    videoElement.className = 'media-round is-paused';
    this.applyMediaDataset(videoElement, message);

    videoElement.innerHTML = `
      <img class="video-round-thumb" alt="" aria-hidden="true" draggable="false">
      <video class="media-video" muted playsinline preload="none"></video>
      ${VideoFace.markup(details)}
      <span class="video-time">${this.formatDuration(duration)}</span>
      <button class="video-round-play-btn" type="button" aria-label="${I18n.t('media_controls.play_round_video')}">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
          <path d="M9.55 6.04 17.93 11.1a1.05 1.05 0 0 1 0 1.8l-8.38 5.06A1.05 1.05 0 0 1 8 17.06V6.94a1.05 1.05 0 0 1 1.55-.9z"/>
        </svg>
      </button>
    `;

    return videoElement;
  }

  /**
   * Document (file) card — Telegram-style row with a circular
   * download button, filename and a size · type subtitle. The
   * `FileCard` controller in `media-viewer.js` resolves the document
   * through `MediaCache` on click and triggers a browser save. The
   * card lives in the bubble body, so multi-document albums stack
   * naturally inside one bubble.
   */
  static createFileCard(message) {
    if (message.media_type !== 'document') return null;
    if (message.media_details && message.media_details.pending === true) {
      return MessageRenderer.createPendingMediaPlaceholder(message);
    }

    const details = message.media_details || {};
    const fileName = details.filename || I18n.t('messages.file_default_name');
    const sizeText = (typeof details.size === 'number' && details.size > 0
      && typeof Utils !== 'undefined' && Utils.formatFileSize)
      ? Utils.formatFileSize(details.size)
      : '';
    const mime = details.mime_type || '';
    const ext = MessageRenderer.fileExtensionFor(fileName, mime);
    const subtitleParts = [];
    if (sizeText) subtitleParts.push(sizeText);
    if (ext) subtitleParts.push(ext.toUpperCase());
    const subtitle = subtitleParts.length ? subtitleParts.join(' · ') : (mime || I18n.t('messages.file_default_name'));

    const card = document.createElement('file-card');
    card.className = 'file-card is-idle';
    this.applyMediaDataset(card, message);

    card.innerHTML = `
      <button class="file-card-action" type="button" aria-label="${I18n.t('media_controls.download_file')}">
        <span class="file-card-icon-glyph file-card-icon-download" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">
            <path d="M12 4v12m0 0l-5-5m5 5l5-5M5 20h14" stroke="currentColor" stroke-width="2"
              stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
        <span class="file-card-icon-glyph file-card-icon-spinner" aria-hidden="true">
          <span class="file-card-spinner-ring"></span>
        </span>
        <span class="file-card-icon-glyph file-card-icon-done" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">
            <path d="M5 12.5L10 17.5L19 7.5" stroke="currentColor" stroke-width="2"
              stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
        <span class="file-card-icon-glyph file-card-icon-error" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">
            <path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="2"
              stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
      </button>
      <div class="file-card-content">
        <div class="file-card-title"></div>
        <div class="file-card-meta"></div>
      </div>
    `;

    card.querySelector('.file-card-title').textContent = fileName;
    card.querySelector('.file-card-meta').textContent = subtitle;
    return card;
  }

  /**
   * Resolve a sensible short extension label for a file card. Prefers
   * the literal extension on the filename; falls back to the MIME
   * subtype with the `x-` prefix stripped (e.g. `application/x-rar` →
   * `rar`). Capped at five characters so the icon-row label never
   * wraps the circular badge.
   */
  static fileExtensionFor(fileName, mime) {
    const m = /\.([a-z0-9]{1,5})$/i.exec(fileName || '');
    if (m) return m[1].toLowerCase();
    if (mime && mime.includes('/')) {
      const sub = (mime.split('/')[1] || '').replace(/^x-/, '');
      // MIME subtypes like `vnd.rar` / `vnd.openxmlformats-officedocument…`
      // carry the meaningful tail after the last dot. Split on
      // non-alphanumeric runs and keep the trailing token so the badge
      // shows `rar` / `xlsx`, not `vnd`.
      const tail = sub.split(/[^a-z0-9]/i).filter(Boolean).pop();
      return (tail || '').slice(0, 5).toLowerCase();
    }
    return '';
  }

  /**
   * Pull every inline-media item out of a (potentially album-folded)
   * message. The renderer treats voice / audio / video-note / document
   * as bubble-body players (one DOM node per item), so iterating
   * `content[]` lets a single message surface every member of an
   * audio or document album. Single-media messages fall back to the
   * top-level `media_type` / `media_details` fields.
   */
  static collectInlineMediaItems(message) {
    const INLINE = MessageRenderer.INLINE_MEDIA_TYPES;
    if (Array.isArray(message.content) && message.content.length) {
      return message.content.filter((item) => item && INLINE.has(item.media_type));
    }
    if (message.media_type && INLINE.has(message.media_type)) {
      return [{ media_type: message.media_type, media_details: message.media_details || {} }];
    }
    return [];
  }

  /**
   * Build a per-item message view used to call the inline-player
   * factories. The clone keeps the parent's id / sender / timestamps
   * so the rendered element inherits the same `data-parent-message-id`
   * / `data-parent-target-id` keys MediaLoaderUI expects, while the
   * `media_type` / `media_details` fields are swapped for the album
   * member's own descriptor.
   */
  static wrapAlbumItem(message, item) {
    return Object.assign({}, message, {
      media_type: item.media_type,
      media_details: item.media_details || {},
    });
  }

  /**
   * Format duration helper
   */
  static formatDuration(seconds) {
    if (!seconds || seconds === 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  static createMessageBody(message) {
    const messageBody = document.createElement('div');
    messageBody.className = 'message-body';

    // Inline media — voice / audio / video-note / document never enter
    // the mosaic gallery. They render inside the bubble body alongside
    // any caption text, reactions strip and meta line. Albums coalesce
    // their members into `message.content[]`, so iterate every entry
    // and render one player per item (N audios in an album, N file
    // cards in a document batch, etc.). Single-media messages collapse
    // onto the same path through `collectInlineMediaItems`.
    const inlineItems = MessageRenderer.collectInlineMediaItems(message);
    inlineItems.forEach((item) => {
      const itemMessage = MessageRenderer.wrapAlbumItem(message, item);
      let player = null;
      switch (item.media_type) {
        case 'voice':
          player = this.createVoiceMessage(itemMessage);
          break;
        case 'audio':
          player = this.createAudioMessage(itemMessage);
          break;
        case 'video_note':
        case 'video-round':
          player = this.createVideoRound(itemMessage);
          break;
        case 'document':
          player = this.createFileCard(itemMessage);
          break;
        case 'sticker':
          // Stickers ride the dedicated Lottie / placeholder
          // pipeline — see `StickerRenderer`. The bubble drops the
          // chat background tint via `.has-sticker` so the sticker
          // sits on the chat surface like the official client.
          if (typeof StickerRenderer !== 'undefined' && StickerRenderer.create) {
            player = StickerRenderer.create(itemMessage);
          }
          break;
        default:
          break;
      }
      if (player) messageBody.appendChild(player);
    });

    // The image/video gallery is attached as a direct child of
    // `.message-bubble` by `createMessageElement` so it stretches
    // edge-to-edge under the rounded corners. Don't re-attach it here.

    // Add text content. We prefer the backend-provided `text_html`
    // (entities already applied) over the raw `text` so formatting
    // matches Telegram exactly. The processor sanitises the HTML
    // against an allowlist before injection.
    const hasHtml = typeof message.text_html === 'string' && message.text_html.trim().length > 0;
    const hasText = typeof message.text === 'string' && message.text.trim().length > 0;
    if (hasHtml || hasText) {
      const messageText = document.createElement('div');
      messageText.className = 'message-text';

      if (typeof MessageProcessor !== 'undefined') {
        const processed = hasHtml
          ? MessageProcessor.processHtml(message.text_html)
          : MessageProcessor.processMessage(message.text);
        messageText.innerHTML = processed.html;
      } else {
        messageText.textContent = message.text || '';
      }

      messageBody.appendChild(messageText);
    }

    const reactionsStrip = this.createReactionsStrip(message);
    if (reactionsStrip) {
      messageBody.appendChild(reactionsStrip);
    }

    const messageMeta = this.createMessageMeta(message);
    messageBody.appendChild(messageMeta);

    // The text's last line leaves room for the views counter too.
    const views = this.viewsOf(message);
    if (views != null) {
      messageBody.style.setProperty('--meta-extra-w', this.viewsReserveWidth(views) + 'px');
    }

    return messageBody;
  }

  /**
   * Build the chip strip rendered under a message body when the
   * server attached a `reactions` block. Each chip carries the reaction emoji (Unicode via
   * EmojiProcessor, or a custom-emoji document upgraded to a Lottie
   * animation by `CustomEmojiRenderer`), the aggregated count and a
   * `chosen` highlight when the current account is among the
   * reactors. Clicks are handled by a delegated listener on the
   * messages list, which routes through `WebSocketManager.sendReaction`
   * and patches the count optimistically.
   */
  static createReactionsStrip(message) {
    const entries = MessageRenderer.collectReactionEntries(message);
    if (!entries.length) return null;

    const strip = document.createElement('div');
    strip.className = 'message-reactions';
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', I18n.t('messages.reactions'));

    entries.forEach((entry) => {
      strip.appendChild(MessageRenderer.buildReactionChip(entry));
    });

    return strip;
  }

  /**
   * Patch an existing `.message-reactions` strip in place to match
   * the latest `message.reactions` block. Chips that already exist
   * keep their DOM node — only the count text and `chosen` modifier
   * are updated — so the Unicode emoji `<img>` / custom-emoji Lottie
   * mount inside never re-loads. New chips are appended; cleared
   * ones are removed; order is reconciled to match `entries`. The
   * key combines reaction type + identifier so a custom-emoji chip
   * never collides with a Unicode chip that happens to share the
   * `alt` glyph.
   */
  static patchReactionsStrip(strip, message) {
    const entries = MessageRenderer.collectReactionEntries(message);
    const seen = new Set();

    entries.forEach((entry, index) => {
      const key = MessageRenderer.reactionEntryKey(entry);
      seen.add(key);
      let chip = strip.querySelector(`:scope > .reaction-chip[data-reaction-key="${CSS.escape(key)}"]`);
      if (!chip) {
        chip = MessageRenderer.buildReactionChip(entry);
      } else {
        MessageRenderer.updateReactionChip(chip, entry);
      }
      if (strip.children[index] !== chip) {
        strip.insertBefore(chip, strip.children[index] || null);
      }
    });

    Array.from(strip.children).forEach((chip) => {
      const key = chip.dataset && chip.dataset.reactionKey;
      if (!key || !seen.has(key)) {
        if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.destroy) {
          const host = chip.querySelector('.custom-emoji-host');
          if (host) CustomEmojiRenderer.destroy(host);
        }
        chip.remove();
      }
    });
  }

  /**
   * Filter `message.reactions.results` down to the renderable
   * entries. Both Unicode (`type: 'emoji'`) and custom-emoji
   * reactions are surfaced; the `paid` type is filtered out because
   * it has no client-side picker today (Telegram routes star
   * payments through a dedicated dialog the web client doesn't host).
   */
  static collectReactionEntries(message) {
    const reactions = message && message.reactions;
    const results = reactions && Array.isArray(reactions.results) ? reactions.results : null;
    if (!results || !results.length) return [];
    return results.filter((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const type = entry.type || 'emoji';
      if (type !== 'emoji' && type !== 'custom_emoji') return false;
      if (type === 'emoji' && !entry.reaction) return false;
      if (type === 'custom_emoji' && !entry.document_id) return false;
      return (entry.count || 0) > 0;
    });
  }

  /**
   * Stable identity key for a reaction results-entry. Mixes type +
   * payload so a custom-emoji and a Unicode reaction with the same
   * alt glyph never collide in the chip strip. Document ids run
   * through `normalizeDocumentId` so the key matches whether the
   * upstream value was the precision-preserved string or the
   * JS-rounded number form.
   */
  static reactionEntryKey(entry) {
    if (!entry) return '';
    const type = entry.type || 'emoji';
    if (type === 'custom_emoji') return 'c:' + MessageRenderer.normalizeDocumentId(entry.document_id);
    return 'e:' + (entry.reaction || '');
  }

  /**
   * Normalise a custom-emoji `document_id` to a comparison-safe form.
   *
   * Telegram int64 document ids routinely exceed JavaScript's
   * `Number.MAX_SAFE_INTEGER` (≈ 9·10¹⁵). The backend therefore emits
   * them as decimal strings inside `available_reactions[].document_id`
   * to preserve every bit. But inside a message's `reactions.results`
   * vector the same id arrives as a JSON number, which `JSON.parse`
   * silently rounds (so `5300000000000000123` lands in JS as
   * `5300000000000000000`). A plain string comparison between the two
   * forms therefore never matches — and the chip is rendered without
   * its document descriptor, leaving the placeholder empty.
   *
   * Round both sides through `Number()` so the lossy form becomes the
   * canonical comparison key. Note: the precision-preserved string
   * is still the one we feed back into `download_media` /
   * `send_reaction`; the canonical key is only used for **lookups**
   * against the in-memory cache.
   */
  static normalizeDocumentId(documentId) {
    if (documentId == null || documentId === '') return '';
    const num = Number(documentId);
    return Number.isFinite(num) ? String(num) : String(documentId);
  }

  /**
   * Resolve the custom-emoji document descriptor for a reaction
   * entry. Custom-emoji reaction results carry only the document id
   * on the wire — the richer document blob (mime, thumbs, alt) is
   * cached on `entity_info.available_reactions[].document`. Pull
   * from there when available so the chip can render the Lottie /
   * placeholder without an extra round-trip. Matching goes through
   * `normalizeDocumentId` to bridge the precision-preserved string
   * (entity-info) and the JS-rounded number (message reactions).
   */
  static resolveCustomEmojiDocument(documentId) {
    if (!documentId || typeof ChatManager === 'undefined') return null;
    const block = ChatManager.getAvailableReactions && ChatManager.getAvailableReactions();
    if (!block || block.type !== 'some' || !Array.isArray(block.reactions)) return null;
    const idKey = MessageRenderer.normalizeDocumentId(documentId);
    const match = block.reactions.find(
      (r) => r && r.type === 'custom_emoji'
        && MessageRenderer.normalizeDocumentId(r.document_id) === idKey
    );
    return match && match.document ? match.document : null;
  }

  static buildReactionChip(entry) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'reaction-chip';
    if (entry.chosen) chip.classList.add('chosen');
    const type = entry.type || 'emoji';
    chip.dataset.reactionType = type;
    chip.dataset.reactionKey = MessageRenderer.reactionEntryKey(entry);
    let labelText = '';
    if (type === 'custom_emoji') {
      const doc = MessageRenderer.resolveCustomEmojiDocument(entry.document_id);
      // Prefer the precision-preserved document id from
      // `available_reactions[].document` over the lossy form from the
      // message reactions block — `send_reaction` round-trips this id
      // back to the backend, where a truncated int64 would not match
      // any known custom emoji.
      chip.dataset.documentId = doc && doc.id ? String(doc.id) : String(entry.document_id || '');
      const alt = (doc && (doc.alt || (Array.isArray(doc.attributes)
        ? (doc.attributes.find((a) => a && a.type === 'custom_emoji') || {}).alt
        : null))) || '';
      labelText = alt || '🙂';
      const emojiNode = document.createElement('span');
      emojiNode.className = 'reaction-emoji custom';
      if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.create) {
        emojiNode.appendChild(CustomEmojiRenderer.create({
          document_id: doc && doc.id ? doc.id : entry.document_id,
          document: doc,
        }, { size: 18, hostClass: 'in-reaction' }));
      } else {
        emojiNode.textContent = labelText;
      }
      chip.appendChild(emojiNode);
    } else {
      chip.dataset.reaction = entry.reaction;
      labelText = entry.reaction;
      const emojiNode = document.createElement('span');
      emojiNode.className = 'reaction-emoji';
      if (typeof EmojiProcessor !== 'undefined' && EmojiProcessor.getEmojiHTML) {
        emojiNode.innerHTML = EmojiProcessor.getEmojiHTML(entry.reaction);
      } else {
        emojiNode.textContent = entry.reaction;
      }
      chip.appendChild(emojiNode);
    }
    chip.setAttribute(
      'aria-label',
      I18n.t(
        entry.chosen ? 'messages.reaction_chip_label_selected' : 'messages.reaction_chip_label',
        { emoji: labelText, count: entry.count || 0 }
      )
    );

    const countNode = document.createElement('span');
    countNode.className = 'reaction-count';
    countNode.textContent = String(entry.count || 0);
    chip.appendChild(countNode);

    return chip;
  }

  static updateReactionChip(chip, entry) {
    const chosen = !!entry.chosen;
    if (chip.classList.contains('chosen') !== chosen) {
      chip.classList.toggle('chosen', chosen);
    }
    const countNode = chip.querySelector(':scope > .reaction-count');
    const countText = String(entry.count || 0);
    if (countNode && countNode.textContent !== countText) {
      countNode.textContent = countText;
    }
    const type = entry.type || 'emoji';
    let labelText = '';
    if (type === 'custom_emoji') {
      const doc = MessageRenderer.resolveCustomEmojiDocument(entry.document_id);
      labelText = (doc && doc.alt) || '🙂';
      // Late-binding upgrade: if the chip's existing custom-emoji host
      // was built before the entity-info round-trip resolved (no
      // `document` descriptor was available then), swap it for a
      // freshly-created host now that we have the full document. The
      // placeholder → Lottie pipeline picks up from there.
      const existingHost = chip.querySelector('.custom-emoji-host');
      const previousDoc = existingHost && existingHost._customEmojiDescriptor
        ? existingHost._customEmojiDescriptor.document
        : null;
      if (doc && !previousDoc && typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.create) {
        const emojiSlot = chip.querySelector('.reaction-emoji.custom');
        if (emojiSlot) {
          if (existingHost) CustomEmojiRenderer.destroy(existingHost);
          emojiSlot.textContent = '';
          emojiSlot.appendChild(CustomEmojiRenderer.create(
            { document_id: doc.id || entry.document_id, document: doc },
            { size: 18, hostClass: 'in-reaction' }
          ));
        }
        // Now that the precision-preserved document id is known, lift
        // it onto the chip so subsequent clicks send the correct id
        // (the wire-rounded `entry.document_id` would not match any
        // known custom emoji server-side).
        if (doc.id) chip.dataset.documentId = String(doc.id);
      }
    } else {
      labelText = entry.reaction || '';
    }
    const label = I18n.t(
      chosen ? 'messages.reaction_chip_label_selected' : 'messages.reaction_chip_label',
      { emoji: labelText, count: entry.count || 0 }
    );
    if (chip.getAttribute('aria-label') !== label) {
      chip.setAttribute('aria-label', label);
    }
  }

  static createMessageMeta(message) {
    const messageMeta = document.createElement('div');
    messageMeta.className = 'message-meta';

    // A post's reach leads the meta, as in Telegram: "👁 1.2K 12:30".
    const views = MessageRenderer.viewsOf(message);
    if (views != null) {
      messageMeta.appendChild(MessageRenderer.createViewsCounter(views));
    }

    const messageTime = document.createElement('span');
    messageTime.className = 'message-time';

    // The bubble meta only ever shows the clock (`HH:MM`). Date
    // context lives in the `.date-separator` rendered above each
    // group of messages, so showing `Apr 17, 2026` in the meta
    // would be redundant — the absolute date goes to the hover title.
    DateFormatter.bind(messageTime, message.date, 'clock', { title: 'full' });

    messageMeta.appendChild(messageTime);

    const state = MessageRenderer.deliveryStateOf(message);
    if (state) {
      messageMeta.appendChild(MessageRenderer.createDeliveryStatus(state));
    }

    return messageMeta;
  }

  static createDeliveryStatus(state) {
    const deliveryStatus = document.createElement('span');
    deliveryStatus.className = 'delivery-status';
    deliveryStatus.classList.add(state);
    deliveryStatus.dataset.state = state;
    deliveryStatus.title = I18n.t(`status.${state}`);
    deliveryStatus.setAttribute('aria-label', deliveryStatus.title);
    deliveryStatus.innerHTML = MessageRenderer.deliveryStatusIcon(state);
    return deliveryStatus;
  }

  /**
   * The delivery indicator an outgoing message shows — `pending`,
   * `failed`, `delivered` (✓) or `read` (✓✓, the peer read up to it) —
   * or `null` for none. A channel post has no recipient to deliver to or
   * to read it: once on the server its views stand in for the ticks.
   */
  static deliveryStateOf(message) {
    if (!message || !message.out) return null;
    if (message.failed) return 'failed';
    if (message.pending) return 'pending';
    if (MessageRenderer.isChannelPost(message)) return null;
    return message.read ? 'read' : 'delivered';
  }

  /**
   * Whether `message` is a post of a broadcast channel — Telegram flags it
   * (`post`); a message not yet echoed by the server (no flag) belongs to
   * the dialog it is sent into.
   */
  static isChannelPost(message) {
    if (!message) return false;
    if (typeof message.post === 'boolean') return message.post;
    return MessageRenderer.getDialogType() === 'channel';
  }

  /**
   * Whether the message is drawn as the account's own: on the right, in the
   * brand colour. A channel post never is — whoever wrote it, it speaks for
   * the channel, as in the official apps.
   */
  static isOwnMessage(message) {
    return !!message && !!message.out && !MessageRenderer.isChannelPost(message);
  }

  /** The view count a message carries, or `null` when it has none. */
  static viewsOf(message) {
    if (!message || message.views == null || message.pending || message.failed) return null;
    const views = Number(message.views);
    return Number.isFinite(views) && views >= 0 ? Math.trunc(views) : null;
  }

  static createViewsCounter(views) {
    const node = document.createElement('span');
    node.className = 'message-views';
    node.innerHTML =
      '<svg class="message-views-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M1.6 8C3 5.35 5.25 3.9 8 3.9S13 5.35 14.4 8C13 10.65 10.75 12.1 8 12.1S3 10.65 1.6 8Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>' +
      '<circle cx="8" cy="8" r="2.1" fill="currentColor"/>' +
      '</svg>' +
      '<span class="message-views-count"></span>';
    MessageRenderer.patchViewsCounter(node, views);
    return node;
  }

  /**
   * Bring a `.message-views` node to `views`: the short form on screen
   * (`12.3K`), the exact count in the hover title and the accessible name.
   */
  static patchViewsCounter(node, views) {
    if (!node) return;
    const short = I18n.formatShortCount(views);
    const count = node.querySelector('.message-views-count');
    if (count && count.textContent !== short) count.textContent = short;
    node.dataset.views = String(views);
    const label = I18n.t(I18n.pluralKey(views, 'messages.views'), { count: I18n.formatNumber(views) });
    if (node.getAttribute('title') !== label) {
      node.setAttribute('title', label);
      node.setAttribute('aria-label', label);
    }
  }

  /**
   * Width the last text line keeps free for the views counter on top of
   * the time (see `--meta-extra-w` in chat.css): the eye, the gaps and
   * the digits of the short form.
   */
  static viewsReserveWidth(views) {
    return 24 + I18n.formatShortCount(views).length * 7;
  }

  /**
   * Inline SVG icons for the outgoing-message delivery indicator.
   * All icons share the same 16x16 viewBox so they slot into
   * `.delivery-status` without per-state size tweaks. They use
   * `currentColor` so the per-state CSS (read = accent, failed =
   * red, pending = dimmed) controls the colour.
   */
  static deliveryStatusIcon(state) {
    switch (state) {
      case 'pending':
        return (
          '<svg class="delivery-status-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5" fill="none"/>' +
          '<path d="M8 4.5V8L10.25 9.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
          '</svg>'
        );
      case 'read':
        return (
          '<svg class="delivery-status-icon" width="18" height="16" viewBox="0 0 18 16" fill="none" aria-hidden="true">' +
          '<path d="M1.5 8.5L4.5 11.5L10.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
          '<path d="M7 11.5L8 12.5L16.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
          '</svg>'
        );
      case 'failed':
        return (
          '<svg class="delivery-status-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
          '<circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5" fill="none"/>' +
          '<path d="M8 4.75V9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
          '<circle cx="8" cy="11.25" r="0.9" fill="currentColor"/>' +
          '</svg>'
        );
      case 'delivered':
      default:
        return (
          '<svg class="delivery-status-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
          '<path d="M2.5 8.5L6 12L13.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>' +
          '</svg>'
        );
    }
  }

  /**
   * Create the section with the messages of a date
   * @param {Object} dateGroup - Messages of one date
   * @param {boolean} showDateSeparator - Whether to show the date separator
   * @returns {HTMLElement} The element of the section
   */
  static createDateSection(dateGroup, showDateSeparator = true) {
    const timestamp = ChatManager.resolveGroupTimestamp(dateGroup);

    const section = document.createElement('section');
    section.className = 'bubbles-date-group';
    section.dataset.sectionId = dateGroup.id;
    section.dataset.messageCount = dateGroup.messages.length;
    // `data-date-timestamp` identifies the day this section holds, in
    // the same milliseconds the group objects use. The accessible name
    // is derived from it rather than stored alongside it, so a language
    // switch repaints the label with no stale copy left behind.
    if (timestamp) {
      section.dataset.dateTimestamp = timestamp;
    }
    DateFormatter.bind(section, timestamp, null, { labelKey: 'messages.messages_for_date' });

    // The date separator, when it is wanted
    if (showDateSeparator) {
      const dateSeparator = this.createDateSeparator(timestamp);
      dateSeparator.dataset.isDateSeparator = 'true';
      section.appendChild(dateSeparator);
    }

    const messageChunks = this.groupConsecutiveMessages(dateGroup.messages);

    messageChunks.forEach((chunk, chunkIndex) => {
      const bubblesGroup = this.createBubblesGroup(chunk, chunkIndex, messageChunks.length);
      section.appendChild(bubblesGroup);
    });

    return section;
  }

  /**
   * Create a date separator
   *
   * Both the visible label and the accessible name are derived from
   * the timestamp through `DateFormatter`, which also marks them for
   * re-rendering — a language switch repaints `Today` / `Yesterday`
   * and the absolute date without rebuilding the message list.
   *
   * @param {number} timestamp - Day-start timestamp of the group
   * @returns {HTMLElement} The element of the separator
   */
  static createDateSeparator(timestamp) {
    const separator = document.createElement('div');
    separator.className = 'date-separator';
    separator.setAttribute('role', 'separator');
    separator.dataset.dateTimestamp = timestamp;
    DateFormatter.bind(separator, timestamp, null, { labelKey: 'messages.messages_for_date' });

    const span = document.createElement('span');
    span.className = 'date-separator-text';
    DateFormatter.bind(span, timestamp, 'day');

    separator.appendChild(span);
    return separator;
  }

  /**
   * A stable key identifying the original source of a forwarded
   * message — used by `groupConsecutiveMessages` to keep forwards
   * from different sources in their own chunks. Non-forwarded
   * messages share the empty-string key, so a forwarded message
   * never groups with a non-forwarded one.
   */
  static forwardedGroupKey(message) {
    const fwd = message && message.forwarded;
    if (!fwd) return '';
    const id = fwd.from_id != null ? fwd.from_id : '';
    const name = typeof fwd.from_name === 'string' ? fwd.from_name : '';
    const author = typeof fwd.post_author === 'string' ? fwd.post_author : '';
    return `${id}|${name}|${author}`;
  }

  static groupConsecutiveMessages(messages) {
    if (!messages.length) return [];

    const chunks = [];
    let currentChunk = [messages[0]];
    let lastUserId = messages[0].sender ? messages[0].sender.id : messages[0].out ? 'self' : 'unknown';
    let lastFwdKey = this.forwardedGroupKey(messages[0]);
    let lastTime = new Date(messages[0].date * 1000);

    for (let i = 1; i < messages.length; i++) {
      const message = messages[i];
      const messageTime = new Date(message.date * 1000);
      const timeDiff = (messageTime - lastTime) / 1000 / 60; // minutes
      const userId = message.sender ? message.sender.id : message.out ? 'self' : 'unknown';
      const fwdKey = this.forwardedGroupKey(message);

      // Grouping rules (mirror Telegram):
      //   1. same author
      //   2. within 5 minutes of the previous bubble in the chunk
      //   3. chunk capped at 20 bubbles
      //   4. same forwarded origin — a forward never groups with a
      //      non-forward, and two forwards from different sources
      //      stay in separate chunks so each gets its own "Forwarded
      //      from {peer}" header.
      const shouldGroup =
        userId === lastUserId
        && timeDiff <= 5
        && currentChunk.length < 20
        && fwdKey === lastFwdKey;

      if (shouldGroup) {
        currentChunk.push(message);
      } else {
        chunks.push(currentChunk);
        currentChunk = [message];
        lastUserId = userId;
        lastFwdKey = fwdKey;
      }

      lastTime = messageTime;
    }

    chunks.push(currentChunk);
    return chunks;
  }

  static createGroupAvatar(sender) {
    const avatarElement = document.createElement('div');
    avatarElement.className = 'bubbles-group-avatar';

    if (sender.has_photo && sender.photo) {
      const avatarImg = document.createElement('img');
      avatarImg.className = 'bubbles-group-avatar-img';
      avatarImg.src = sender.photo;
      avatarImg.alt = sender.name || sender.username || I18n.t('messages.user_default');
      avatarElement.appendChild(avatarImg);
    } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      avatarElement.innerHTML = AvatarGenerator.generateHTML(sender, 'bubbles-group-avatar-img');
    } else {
      // Fall back to a plain avatar with initials
      const avatarText = document.createElement('div');
      avatarText.className = 'bubbles-group-avatar-img avatar-initial';

      // The initials
      let initials = '?';
      if (sender.name) {
        const words = sender.name.trim().split(/\s+/);
        if (words.length >= 2) {
          initials = words[0].charAt(0) + words[words.length - 1].charAt(0);
        } else {
          initials = words[0].substring(0, 2);
        }
        initials = initials.toUpperCase();
      } else if (sender.username) {
        initials = sender.username.substring(0, 2).toUpperCase();
      }

      const initialsSpan = document.createElement('span');
      initialsSpan.textContent = initials;
      avatarText.appendChild(initialsSpan);

      // Use Utils for consistent color calculation
      let colorIndex = 0;
      if (sender.id) {
        if (typeof Utils !== 'undefined' && Utils.getColorFromId) {
          colorIndex = Utils.getColorFromId(sender.id);
        } else {
          // Fallback
          colorIndex = Math.abs(sender.id) % 7;
        }
      }

      avatarText.dataset.color = colorIndex;
      avatarElement.appendChild(avatarText);
    }

    return avatarElement;
  }

  static createBubblesGroup(messages, chunkIndex, totalChunks) {
    const group = document.createElement('div');
    group.className = 'bubbles-group';
    group.dataset.groupId = this.generateDOMElementId();

    const firstMessage = messages[0];
    const userId = firstMessage.sender ? firstMessage.sender.id : firstMessage.out ? 'self' : 'unknown';
    group.dataset.userId = userId;
    group.dataset.messageCount = messages.length;

    if (chunkIndex === 0) {
      group.classList.add('bubbles-group-first');
    }
    if (chunkIndex === totalChunks - 1) {
      group.classList.add('bubbles-group-last');
    }

    // Whether this group shows an avatar
    const dialogType = this.getDialogType();
    const isPersonalChat = dialogType === 'user' || dialogType === 'private' || dialogType === 'bot';
    const isChannel = dialogType === 'channel';
    const shouldShowAvatar = !this.isOwnMessage(firstMessage) && !isPersonalChat && !isChannel && firstMessage.sender;

    // Mark broadcast channel groups so the CSS rule that hides the
    // author header on non-first bubbles is opted out — broadcast
    // posts always show the channel-name header on every message.
    if (isChannel) group.classList.add('broadcast-channel');

    // The box of the avatar (when there is one)
    if (shouldShowAvatar) {
      const avatarContainer = document.createElement('div');
      avatarContainer.className = 'bubbles-group-avatar-container';

      const avatarElement = this.createGroupAvatar(firstMessage.sender);
      avatarContainer.appendChild(avatarElement);

      group.appendChild(avatarContainer);

      // A group with an avatar has its own class
      group.classList.add('has-avatar');
    }

    // Create the messages
    messages.forEach((message, messageIndex) => {
      const messageElement = this.createMessageElement(
        message,
        messageIndex,
        messages.length,
        chunkIndex,
        chunkIndex === totalChunks - 1,
        shouldShowAvatar // whether there is an avatar
      );

      group.appendChild(messageElement);
    });

    return group;
  }
  static getDialogType() {
    if (!ChatManager.currentDialog) return 'user';

    // The type of a dialog comes in several spellings
    return (
      ChatManager.currentDialog.type ||
      ChatManager.currentDialog.dialog_type ||
      ChatManager.currentDialog.peer_type ||
      'user'
    );
  }
}

/**
 * Integrated Chat Manager
 * Combines virtual scrolling with WebSocket messaging
 */
const ChatManager = {
  // Configuration
  config: {
    messageLoadBatchSize: 50,
    maxMessagesInMemory: 1000,
    bufferDistance: 3000,
    loadThreshold: 500,
    maxVisibleGroups: 15,
  },

  // State
  currentDialog: null,
  // Full profile + capability bits resolved via `get_entity_info`
  // shortly after a dialog is opened. Drives the context-menu
  // visibility (admin / banned rights, `noforwards`, ...) and the
  // reaction picker (`available_reactions`). `null` until the
  // response lands — callers must guard against absence.
  currentEntityInfo: null,
  // Latest `resolveChatPermissions` verdict for the active dialog.
  // Refreshed on every `updateParticipationUI` pass — the send path
  // and any UI that needs to gate on capabilities reads from here
  // rather than recomputing.
  currentPermissions: null,
  currentAccount: null,
  messageGroups: [],
  // The microphone and the camera of the message field (VoiceComposer) and
  // the recordings on their way: temporary id → what `deliverRecording` takes.
  voice: null,
  unsentRecordings: new Map(),
  isLoading: false,
  isInitialized: false,
  // `hasMoreMessages` tracks whether older history (above the current
  // top) is still reachable. `hasMoreNewerMessages` is the symmetric
  // flag for newer messages below the current bottom — only set after
  // a centered jump fetches a slice that doesn't reach the dialog tail.
  hasMoreMessages: true,
  hasMoreNewerMessages: false,
  oldestMessageId: null,
  newestMessageId: null,

  // Track visible messages for unread count management
  visibleUnreadMessages: new Set(),
  unreadMessageObserver: null,

  // `Map<from_id, senderProfile>` populated by `normalizeMessage`
  // every time a message arrives with a fully-resolved `from` block
  // (typical for `parse_messages` and the rich `updateNewMessage`
  // payloads). Live-updates that ship `from_id` without a profile
  // fall back to this cache so the bubble doesn't render as
  // "Unknown sender" for an author the user has already seen.
  senderProfileCache: new Map(),

  /**
   * Resolve a peer id into a flat `{id, name, username, isChannel}`
   * shape by probing the available client-side caches — used by the
   * forwarded-header renderer to recover the original sender's name
   * when the backend ships only `forwarded.from_id` (the minimal
   * shape on `parse_messages`).
   *
   * Lookup order:
   *   1. The per-chat sender cache (`senderProfileCache`) — covers
   *      any user / channel previously seen as the author of a
   *      message in the active dialog.
   *   2. The account-wide dialogs cache (`DialogsComponent`) —
   *      covers any peer the user has dialogs with. Telegram peer
   *      ids surface in three encodings (raw / negative / bot-API
   *      `-100<id>`) depending on the source RPC, so every flavour
   *      is probed.
   *
   * Returns `null` when nothing matched — the caller falls back to
   * `from_name` (anonymous-forward label) or a generic placeholder.
   */
  lookupPeerProfile(id) {
    if (id == null) return null;

    const senderHit = this.senderProfileCache.get(id);
    if (senderHit) {
      return {
        id,
        name: senderHit.name || '',
        username: senderHit.username || '',
        isChannel: senderHit.channel === true,
      };
    }

    if (typeof DialogsComponent === 'undefined' || typeof DialogsComponent.getDialogCache !== 'function') {
      return null;
    }
    const account =
      typeof AccountsComponent !== 'undefined' && typeof AccountsComponent.getCurrentAccount === 'function'
        ? AccountsComponent.getCurrentAccount()
        : null;
    if (!account || !account.session_id) return null;

    const cache = DialogsComponent.getDialogCache(account.session_id);
    if (!cache || cache.size === 0) return null;

    const raw = Number(id);
    if (!Number.isFinite(raw)) return null;

    const candidates = new Set([raw, -raw]);
    if (raw > 0) candidates.add(Number(`-100${raw}`));
    if (raw < 0 && String(raw).startsWith('-100')) {
      candidates.add(Number(String(raw).slice(4)));
    }

    for (const candidate of candidates) {
      if (!cache.has(candidate)) continue;
      const dialog = cache.get(candidate);
      const type = dialog.type || dialog.peer_type || '';
      return {
        id,
        name: dialog.title || dialog.name || '',
        username: dialog.username || '',
        photo: dialog.has_photo && dialog.photo ? dialog.photo : null,
        isChannel: type === 'channel' || type === 'supergroup' || dialog.peer_type === 'channel',
      };
    }

    return null;
  },

  /**
   * Navigate to the dialog backing `peerId` — used by the forwarded
   * header click. Two-stage lookup:
   *   1. Probe the dialogs cache with every Telegram peer-id
   *      encoding (raw / negative / bot-API `-100<id>`); when one
   *      hits, hand control to `DialogsComponent.setCurrentDialog`.
   *   2. On a miss, resolve the peer via `get_entity_info`, refresh
   *      the dialogs list so the entity surfaces in the cache, and
   *      retry. Genuine misses (peer is not one of the account's
   *      dialogs and the backend rejects the lookup) toast an error
   *      instead of leaving the click silently dead.
   */
  async openPeer(peerId) {
    const numericId = Number(peerId);
    if (!Number.isFinite(numericId)) return;
    if (typeof DialogsComponent === 'undefined' || typeof DialogsComponent.setCurrentDialog !== 'function') return;

    const account =
      typeof AccountsComponent !== 'undefined' && typeof AccountsComponent.getCurrentAccount === 'function'
        ? AccountsComponent.getCurrentAccount()
        : null;
    if (!account || !account.session_id) return;

    // Saved Messages open whether they are in the dialog list or not.
    if (account.tg_id != null && numericId === Number(account.tg_id)) {
      DialogsComponent.openSavedMessages();
      return;
    }

    const candidatesFor = (raw) => {
      const set = new Set();
      if (!Number.isFinite(raw)) return set;
      set.add(raw);
      set.add(-raw);
      if (raw > 0) set.add(Number(`-100${raw}`));
      if (raw < 0 && String(raw).startsWith('-100')) {
        set.add(Number(String(raw).slice(4)));
      }
      return set;
    };

    const probeCache = (raw) => {
      const cache =
        typeof DialogsComponent.getDialogCache === 'function'
          ? DialogsComponent.getDialogCache(account.session_id)
          : null;
      if (!cache || cache.size === 0) return null;
      for (const cand of candidatesFor(raw)) {
        if (cache.has(cand)) return cand;
      }
      return null;
    };

    const cached = probeCache(numericId);
    if (cached != null) {
      DialogsComponent.setCurrentDialog(cached);
      return;
    }

    if (typeof WebSocketManager === 'undefined' || typeof WebSocketManager.getEntityInfo !== 'function') {
      if (typeof Toast !== 'undefined') Toast.error({ messageKey: 'notifications.could_not_open_chat' });
      return;
    }

    try {
      const response = await WebSocketManager.getEntityInfo(account.session_id, numericId);
      const info = ChatManager.unwrapEntityInfo(response);
      if (!info || info.id == null) {
        if (typeof Toast !== 'undefined') Toast.error({ messageKey: 'notifications.could_not_open_chat' });
        return;
      }
      if (typeof DialogsComponent.refresh === 'function') {
        try {
          await DialogsComponent.refresh();
        } catch (_) {
          // Non-fatal — fall through to the second cache probe.
        }
      }
      const resolved = probeCache(Number(info.id));
      if (resolved != null) {
        DialogsComponent.setCurrentDialog(resolved);
        return;
      }
      if (typeof Toast !== 'undefined') Toast.error({ messageKey: 'notifications.could_not_open_chat' });
    } catch (error) {
      console.warn('openPeer failed:', peerId, error && error.message ? error.message : error);
      if (typeof Toast !== 'undefined') {
        Toast.fromError(error, {
          action: CONSTANTS.API_METHODS.GET_ENTITY_INFO,
          titleKey: 'notifications.could_not_open_chat',
        });
      }
    }
  },

  // Scroll and UI state
  unreadCount: 0,
  isAtBottom: true,
  scroller: null,

  // DOM elements
  elements: {
    chatInterface: null,
    noChatState: null,
    chatHeader: null,
    chatAvatar: null,
    chatTitle: null,
    chatStatus: null,
    messagesContainer: null,
    messagesList: null,
    messageInput: null,
    sendBtn: null,
    typingIndicator: null,
    loadingIndicator: null,
    scrollDownBtn: null,
    unreadBadge: null,
  },

  // Bound methods
  boundHandlers: {},

  // How far the peer of the open dialog has read our messages: every
  // outgoing message up to it shows ✓✓. Seeded from the dialog, raised by
  // the read marks of each loaded slice and by live outbox read updates —
  // never lowered.
  readOutboxMaxId: 0,

  // Bumped whenever the chat view moves to another conversation — opened,
  // closed, or held across an account switch. An answer that comes back
  // for an older view is dropped even when the dialog id is the same: one
  // channel open on two accounts is two different views.
  viewToken: 0,

  // Set while the view waits for the new account to be checked for the
  // chat that was open (see `holdForAccountSwitch`): `{ token, entity }`.
  accountSwitchHold: null,

  // The message field (`RichComposer`) and its markup mode control.
  composer: null,
  markupControl: null,

  // Set while the composer edits a sent message (see `beginEdit`):
  // `{ message, target, draft }` — `draft` is what the composer held before.
  editContext: null,

  // Messages that arrived (or were sent) while the open dialog's first
  // slice was still loading; they join the timeline once it is drawn.
  pendingArrivals: [],

  // Sent messages whose server copy is being fetched (`reconcileSent`),
  // by temp id.
  reconciling: new Map(),

  /**
   * Initialize chat manager
   */
  init() {
    this.findElements();
    this.setupVirtualScroller();
    this.setupBottomPin();
    this.bindEvents();
    this.setupMessageInput();
    this.createScrollDownButton();
    this.setupQuickReactions();
    this.attachLiveUpdateListener();
    this.attachLanguageListener();
    this.attachWindowActivityListener();
    this.attachStoriesListener();

    if (CONSTANTS.APP.DEBUG) {
      console.log('💬 Integrated Chat Manager initialized');
    }
  },

  /**
   * Keep the conversation on its newest message while the area beneath it
   * changes height — a bot keyboard opening, the START bar, a draft growing
   * to several lines. Only a list that was at its end follows; one the
   * user scrolled up stays where it is.
   */
  setupBottomPin() {
    const list = this.elements.messagesList;
    if (!list || typeof ResizeObserver === 'undefined') return;
    let height = list.clientHeight;
    new ResizeObserver(() => {
      const next = list.clientHeight;
      if (next === height) return;
      height = next;
      if (this.scroller && this.scroller.isAtBottom) list.scrollTop = list.scrollHeight;
    }).observe(list);
  },

  /**
   * The header avatar follows the open peer's stories (ring, click opens
   * them) and the profile photo mode.
   */
  attachStoriesListener() {
    const refresh = () => {
      if (this.currentDialog) this.updateChatAvatar(this.currentDialog, this.isSelfDialog(this.currentDialog));
    };
    document.addEventListener('stories-changed', refresh);
    document.addEventListener('avatar-mode-changed', refresh);
    if (this.elements.chatAvatar) {
      this.elements.chatAvatar.addEventListener('click', () => {
        const dialog = this.currentDialog;
        if (!dialog || !this.elements.chatAvatar.classList.contains('story-ring')) return;
        if (typeof StoriesComponent !== 'undefined') StoriesComponent.open(dialog.peer_type, dialog.id);
      });
    }
  },

  /**
   * Messages that arrived while the window was hidden or unfocused stay
   * unread (nobody saw them); once the user is back, the ones on screen
   * are read.
   */
  attachWindowActivityListener() {
    const resume = () => {
      if (ReadSync.isWindowActive()) this.checkVisibleUnreadMessages();
    };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
  },

  /**
   * Re-render i18n-driven header bits when the user switches language.
   * `data-i18n` on the chat-status span re-translates automatically via
   * `I18n.applyLanguage`, but interpolated params (the relative-time
   * string for "last seen", member counts) need a fresh recompute —
   * we just re-fire `updateChatStatus` against the cached dialog.
   */
  attachLanguageListener() {
    window.addEventListener('languageChanged', () => {
      if (this.currentDialog) {
        const isSelf = !!(this.currentDialog && this.currentDialog.is_self);
        this.updateChatStatus(this.currentDialog, isSelf);
        // The restriction banner and the input placeholder are both
        // i18n-driven through `data-*` attributes — re-run the
        // participation pass so they re-translate against the active
        // locale.
        this.updateParticipationUI(this.currentDialog);
      } else if (this.elements && this.elements.messageInput && typeof I18n !== 'undefined') {
        // No active dialog — just refresh the global placeholder.
        this.elements.messageInput.setAttribute('placeholder', I18n.t('messages.type_message'));
      }
      this.relabelMessageMeta();
    });
  },

  /**
   * Re-word the hover titles of the meta rows on screen (views counts,
   * delivery states) in the active language.
   */
  relabelMessageMeta() {
    const root = this.elements && this.elements.messagesList;
    if (!root) return;
    root.querySelectorAll('.message-views[data-views]').forEach((node) => {
      node.removeAttribute('title');
      MessageRenderer.patchViewsCounter(node, Number(node.dataset.views) || 0);
    });
    root.querySelectorAll('.delivery-status[data-state]').forEach((node) => {
      const label = I18n.t(`status.${node.dataset.state}`);
      node.title = label;
      node.setAttribute('aria-label', label);
    });
  },

  /**
   * Subscribe to the parsed live-update stream emitted by
   * `WebSocketManager.dispatchUpdate`. The handler filters by active
   * dialog and applies type-specific patches (new messages via the
   * synthesised `updateShort*` envelopes, deletions via
   * `updateDeleteChannelMessages`, read marks via the inbox/outbox
   * read updates) and falls back to a debounced `parse_messages`
   * delta whenever the parsed envelope is too thin to apply
   * directly. The single listener is attached once at init — no
   * teardown is required between dialog opens because the message
   * targeting is re-evaluated against `this.currentDialog` on every
   * event.
   */
  attachLiveUpdateListener() {
    WebSocketManager.on('update', (e) => {
      this.handleLiveUpdate(e.detail);
    });
  },

  /**
   * Pull a list of messages from a parse_messages response. Album
   * items (messages sharing a `grouped_id`) are coalesced into a
   * single record before normalisation so the renderer sees one
   * bubble per album instead of N adjacent ones.
   */
  extractMessages(response) {
    const raw = ChatManager.unwrapMessages(response);
    const coalesced = ChatManager.coalesceAlbumMessages(raw);
    return coalesced.map((msg) => ChatManager.normalizeMessage(msg)).filter(Boolean);
  },

  /**
   * Fold a flat `parse_messages` slice into one record per album.
   *
   * Each photo / video in a Telegram album rides as a separate
   * message on the wire, all sharing a `grouped_id`. The renderer
   * already treats `message.media[]` as a multi-item gallery, so we
   * pick the first arriving member as the anchor (its `id` becomes
   * the bubble id) and append every other member's `media` to its
   * array. The caption (`text`, `text_html`, `entities`) is taken
   * from the first member that has one — Telegram puts the album
   * caption on a single message, typically the last one.
   *
   * `grouped_message_ids` retains every folded-in id so deletions
   * targeting any album member tear the whole bubble down.
   */
  coalesceAlbumMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return messages || [];
    const out = [];
    const indexByGroup = new Map();
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') {
        out.push(msg);
        continue;
      }
      const groupedId = msg.grouped_id;
      if (groupedId == null || groupedId === '') {
        out.push(msg);
        continue;
      }
      const key = String(groupedId);
      const existingIdx = indexByGroup.get(key);
      if (existingIdx == null) {
        const merged = Object.assign({}, msg);
        if (merged.media != null && !Array.isArray(merged.media)) {
          merged.media = [merged.media];
        } else if (merged.media == null) {
          merged.media = [];
        } else {
          merged.media = merged.media.slice();
        }
        // Prefer the server-supplied `album_msg_ids` (it lists every
        // album member id, including the ones whose `media` is folded
        // under the anchor) so downstream dedup and fragment
        // consolidation can match any member id, not just the anchor.
        if (Array.isArray(msg.album_msg_ids) && msg.album_msg_ids.length) {
          merged.grouped_message_ids = msg.album_msg_ids
            .filter((id) => id != null)
            .slice();
          if (msg.id != null && !merged.grouped_message_ids.includes(msg.id)) {
            merged.grouped_message_ids.push(msg.id);
          }
        } else {
          merged.grouped_message_ids = msg.id != null ? [msg.id] : [];
        }
        indexByGroup.set(key, out.length);
        out.push(merged);
      } else {
        const target = out[existingIdx];
        if (msg.media != null) {
          const incoming = Array.isArray(msg.media) ? msg.media : [msg.media];
          // Dedup by media id so the same album member surfacing twice
          // (cross-batch echo, server-side replay) doesn't append a
          // duplicate tile to the gallery.
          const seen = new Set();
          for (const item of target.media) {
            if (item && item.id != null) seen.add(String(item.id));
          }
          for (const item of incoming) {
            if (!item) continue;
            const key = item.id != null ? String(item.id) : null;
            if (key && seen.has(key)) continue;
            target.media.push(item);
            if (key) seen.add(key);
          }
        }
        const hasCaption =
          (typeof target.text === 'string' && target.text.length > 0) ||
          (typeof target.text_html === 'string' && target.text_html.length > 0);
        const incomingHasCaption =
          (typeof msg.text === 'string' && msg.text.length > 0) ||
          (typeof msg.text_html === 'string' && msg.text_html.length > 0);
        if (!hasCaption && incomingHasCaption) {
          target.text = msg.text;
          target.text_html = msg.text_html;
          target.entities = msg.entities;
        }
        if (!target.replies && msg.replies) {
          target.replies = msg.replies;
        }
        if (msg.id != null && !target.grouped_message_ids.includes(msg.id)) {
          target.grouped_message_ids.push(msg.id);
        }
        if (Array.isArray(msg.album_msg_ids)) {
          for (const id of msg.album_msg_ids) {
            if (id != null && !target.grouped_message_ids.includes(id)) {
              target.grouped_message_ids.push(id);
            }
          }
        }
      }
    }
    return out;
  },

  /**
   * Pull the raw `messages[]` array out of any of the known response
   * envelopes (legacy flat / `result.messages` / `data.result.messages`).
   */
  unwrapMessages(response) {
    if (!response) return [];
    if (Array.isArray(response)) return response;
    if (Array.isArray(response.messages)) return response.messages;
    if (response.result) {
      if (Array.isArray(response.result)) return response.result;
      if (Array.isArray(response.result.messages)) return response.result.messages;
    }
    if (response.data) {
      if (Array.isArray(response.data.messages)) return response.data.messages;
      if (response.data.result && Array.isArray(response.data.result.messages)) {
        return response.data.result.messages;
      }
    }
    return [];
  },

  /**
   * Translate a FileAttach pending list into the `content[]` shape
   * the message renderer consumes. Each entry carries `pending: true`
   * and a `preview_url` (the canvas-derived first-frame JPEG, or
   * `null` for non-visual families) so the gallery / inline players
   * can show an instant placeholder while the upload is in flight.
   *
   * The synthetic `id` is keyed off the FileAttach item id so a
   * subsequent edit (e.g. retry) can find the same tile.
   */
  pendingContentFromAttachments(attachments) {
    if (!Array.isArray(attachments) || attachments.length === 0) return null;
    return attachments.map((item) => ({
      // Sent as files, a photo is a document too (`FileAttach.mediaTypeOf`).
      media_type: FileAttach.mediaTypeOf(item),
      media_details: {
        id: `pending-${item.id}`,
        pending: true,
        preview_url: item.preview || item.thumb || null,
        filename: item.name || '',
        size: typeof item.size === 'number' ? item.size : undefined,
        width: typeof item.width === 'number' && item.width > 0 ? item.width : undefined,
        height: typeof item.height === 'number' && item.height > 0 ? item.height : undefined,
        duration: typeof item.duration === 'number' && item.duration > 0 ? item.duration : 0,
        display_events: FileAttach.displayEvents(item),
        spoiler: false,
      },
    }));
  },

  /**
   * Adapt a raw `parse_messages` / `search_entities` message payload
   * to the canonical shape consumed by the renderers. The new API
   * exposes peer/sender info via `peer`, `from_id` and `reply_to`,
   * but the existing rendering code reads `message.sender` and
   * `message.reply_to_info`. The mapping below preserves all
   * original fields and fills in the derived ones — it is
   * idempotent so it can be re-applied safely.
   */
  normalizeMessage(message) {
    if (!message || typeof message !== 'object') return null;
    if (message.__normalized) return message;
    // Drop service messages (`chat_add_user`, `pinned_message`,
    // `chat_create`, ...). They surface activity already visible
    // elsewhere (membership banner, header, dialog list) and would
    // otherwise render as bubble-less rows. Filtering at the
    // normalisation layer means every entry point — initial slice
    // fetch, live updates, jump-to-message — drops them uniformly.
    if (message.type === 'service') return null;

    // The server leaves `out` off the account's notes to itself; like the
    // official clients, take everything written (not forwarded) there as sent
    // by the account. Nobody else reads that chat, so a note is always read.
    if (ChatManager.inSavedMessages(message) && (message.out || !message.forwarded)) {
      message = Object.assign({}, message, { out: true, read: !message.pending && !message.failed });
    }

    const peer = message.peer || null;
    const replySource = message.reply_to_info || message.reply_to || null;

    // Forwarded messages occasionally arrive with a corrupt `date`
    // (small integer, e.g. 86 / 236 / 10) when the upstream parser
    // fails to decode the message header. Falling back to
    // `forwarded.date` keeps such items in the right date group
    // instead of pushing them into 1970.
    const MIN_VALID_DATE = 1000000000; // 2001-09-09
    let date = typeof message.date === 'number' && Number.isFinite(message.date) ? message.date : 0;
    if (date < MIN_VALID_DATE) {
      const forwardedDate = message.forwarded && message.forwarded.date;
      if (typeof forwardedDate === 'number' && forwardedDate >= MIN_VALID_DATE) {
        date = forwardedDate;
      }
    }

    let sender = message.sender;
    if (!sender) {
      // The new API attaches the resolved sender profile under
      // `message.from` ({id, type, name, username}). Prefer it over
      // any heuristic fallback so the renderer doesn't drop to
      // "Unknown sender" for known authors.
      const fromProfile = message.from && typeof message.from === 'object' ? message.from : null;
      // An own post without a signature is authored by the channel.
      const postedIn =
        message.out && message.from_id == null && MessageRenderer.isChannelPost(message)
          ? [peer, ChatManager.currentDialog].find((chat) => chat && chat.type === 'channel')
          : null;

      if (postedIn) {
        sender = {
          id: postedIn.id,
          name: postedIn.name || '',
          username: postedIn.username || '',
          avatar: postedIn.avatar || null,
          channel: true,
        };
      } else if (message.out) {
        const account = AccountsComponent.getCurrentAccount();
        if (account) {
          // The Telegram user id, as on the account's messages the server
          // returns — never the catalogue id, which no peer is known by.
          sender = {
            id: account.tg_id != null ? account.tg_id : account.id,
            name: account.name || account.first_name || account.username || '',
            username: account.username || '',
            self: true,
          };
        }
      } else if (fromProfile) {
        sender = {
          id: fromProfile.id != null ? fromProfile.id : message.from_id,
          name: fromProfile.name || fromProfile.first_name || '',
          username: fromProfile.username || '',
          avatar: fromProfile.avatar || null,
          channel: fromProfile.type === 'channel' || fromProfile.type === 'chat',
        };
      } else if (peer && peer.type === 'user') {
        sender = {
          id: peer.id,
          name: peer.name || '',
          username: peer.username || '',
          avatar: peer.avatar || null,
        };
      } else if (peer && (peer.type === 'channel' || peer.type === 'chat') && message.from_id == null) {
        // Channel posts: the channel itself is the author.
        sender = {
          id: peer.id,
          name: peer.name || '',
          username: peer.username || '',
          avatar: peer.avatar || null,
          channel: true,
        };
      } else if (message.from_id != null) {
        // Group message from a user we don't have profile data for.
        // Probe the per-chat sender cache before falling back to a
        // bare {id} placeholder — the cache is populated by previous
        // `normalizeMessage` calls so we usually have the name from
        // a message the user has already seen in this dialog.
        const cached = ChatManager.senderProfileCache.get(message.from_id);
        sender = cached
          ? Object.assign({}, cached)
          : { id: message.from_id, name: '', username: '' };
      }
    }

    // Populate the per-chat sender cache whenever we resolved a name
    // — subsequent updates that ship only `from_id` will fall back to
    // this entry instead of "Unknown sender".
    if (sender && sender.id != null && !sender.self && (sender.name || sender.username)) {
      const existing = ChatManager.senderProfileCache.get(sender.id);
      const avatarId = sender.avatar ? sender.avatar.id : null;
      if (
        !existing ||
        existing.name !== sender.name ||
        existing.username !== sender.username ||
        (avatarId && (!existing.avatar || existing.avatar.id !== avatarId))
      ) {
        ChatManager.senderProfileCache.set(sender.id, {
          id: sender.id,
          name: sender.name || '',
          username: sender.username || '',
          avatar: sender.avatar || (existing && existing.avatar) || null,
          channel: sender.channel === true,
        });
      }
    }

    const replyInfo = ChatManager.normalizeReply(replySource, message.reply_to_msg_id);

    const mediaContent = ChatManager.normalizeMedia(message);

    return Object.assign({}, message, {
      __normalized: true,
      date,
      sender: sender || null,
      reply_to_info: replyInfo,
      reply_to_msg_id: message.reply_to_msg_id || (replyInfo ? replyInfo.id : undefined),
      content: mediaContent.content,
      media_type: mediaContent.media_type,
      media_details: mediaContent.media_details,
    });
  },

  /** Whether a message is in the account's chat with itself (Saved Messages). */
  inSavedMessages(message) {
    if (!message) return false;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || account.tg_id == null) return false;
    const peerId = message.peer && message.peer.id != null ? message.peer.id : message.peer_id;
    return peerId != null && Number(peerId) === Number(account.tg_id);
  },

  /**
   * Translate the modern `media: [{type, id, ...}]` payload into the
   * legacy `content[]` / `media_type` / `media_details` fields that
   * the renderer + reply preview still consume. Idempotent: existing
   * `content` arrays are left untouched. The first item also fills
   * the singular `media_type` / `media_details` so single-media code
   * paths keep working.
   */
  normalizeMedia(message) {
    const result = {
      content: message.content,
      media_type: message.media_type,
      media_details: message.media_details,
    };

    if (Array.isArray(message.content) && message.content.length) return result;
    if (!Array.isArray(message.media) || !message.media.length) return result;

    const items = message.media
      .filter((item) => item && typeof item === 'object' && item.type)
      .map((item) => {
        const attrs = Array.isArray(item.attributes) ? item.attributes : [];
        const audioAttr = attrs.find((a) => a && a.type === 'audio') || null;
        const videoAttr = attrs.find((a) => a && a.type === 'video') || null;
        const stickerAttr = attrs.find((a) => a && a.type === 'sticker') || null;
        const isAnimated = attrs.some((a) => a && a.type === 'animated');

        // Resolve the canonical media-type the renderer uses. Telegram
        // ships GIFs as `video` documents with an `animated` attribute;
        // map them onto a dedicated `gif` bucket so the gallery can
        // autoplay them without showing the regular video controls.
        // `video_note` is left as-is — it's the wire name Telegram
        // uses for round videos. Stickers wear `document` on the wire
        // (the underlying media kind) but carry a `sticker` attribute
        // — promote them to a dedicated bucket so the renderer can
        // pick the Lottie / placeholder pipeline instead of a generic
        // file card.
        let mediaType = item.type;
        if (mediaType === 'document' && stickerAttr) mediaType = 'sticker';
        if (mediaType === 'video' && isAnimated) mediaType = 'gif';
        if (mediaType === 'voice' || (audioAttr && audioAttr.voice === true)) mediaType = 'voice';

        // Some backends round-trip `video_note` as `video` plus
        // `round_message: true` on the video attribute. Normalize.
        if (mediaType === 'video' && videoAttr && videoAttr.round_message === true) {
          mediaType = 'video_note';
        }

        return {
          media_type: mediaType,
          media_details: {
            id: item.id,
            access_hash: item.access_hash,
            file_reference: item.file_reference,
            dc_id: item.dc_id,
            mime_type: item.mime_type,
            size: item.size,
            duration: item.duration,
            width: item.width,
            height: item.height,
            filename: item.filename || item.file_name,
            spoiler: item.spoiler === true,
            inline_thumb_hex: item.inline_thumb_hex,
            sizes: Array.isArray(item.sizes) ? item.sizes : undefined,
            // `thumbs` (document-side photo thumbs for videos / audio
            // cover art) and `video_thumbs` (animated profile photos /
            // animated stickers) carry the variant catalogue the backend
            // needs to map `thumb_size: 'preview'` / `'small'` to a real
            // small JPEG. Drop them and the backend has no thumbnail to
            // serve, so it falls back to the original-quality file.
            thumbs: Array.isArray(item.thumbs) ? item.thumbs : undefined,
            video_thumbs: Array.isArray(item.video_thumbs) ? item.video_thumbs : undefined,
            // Audio/voice extras consumed by the inline player.
            // `waveform_hex` is the 5-bit packed waveform Telegram
            // ships for voice notes (decoded into 0..1 bar heights
            // by the player). `title`/`performer` come from the
            // music document attribute. `round` is true for video
            // notes — kept around so the renderer can branch.
            voice: audioAttr ? audioAttr.voice === true : item.voice === true,
            round: item.round === true || (videoAttr ? videoAttr.round_message === true : false),
            waveform_hex: audioAttr ? audioAttr.waveform_hex || null : null,
            // The shape and the cameras of a video note (`VideoFace`).
            display_events: Array.isArray(item.display_events) ? item.display_events : undefined,
            title: audioAttr ? audioAttr.title || null : null,
            performer: audioAttr ? audioAttr.performer || null : null,
            animated: isAnimated,
            // Full attribute vector kept around so downstream
            // renderers (StickerRenderer, custom-emoji) can read
            // `sticker.alt`, `custom_emoji.text_color`, etc. without
            // re-walking the wire payload. Cheap — every entry is
            // already a plain object on the parsed message.
            attributes: attrs.length ? attrs : undefined,
            alt: stickerAttr && stickerAttr.alt ? stickerAttr.alt : item.alt || null,
          },
        };
      });

    if (!items.length) return result;

    result.content = items;
    if (!result.media_type) {
      result.media_type = items[0].media_type;
      result.media_details = items[0].media_details;
    }
    return result;
  },

  /**
   * Convert a raw `reply_to` block (or a legacy `reply_to_info`) into
   * the shape `MessageRenderer.createReplyElement` expects.
   * Returns `null` when there's no reply target at all so the caller
   * can skip rendering the reply container.
   *
   * The backend ships several reply_to shapes through the live-update
   * stream:
   *   - `{ msg_id, available: false }` — the listener knows there is
   *     a reply target but the message itself isn't loaded.
   *   - `{ msg_id, text, text_html, date, from_id, peer_id, peer,
   *        from, author_name, author_username }` — fully resolved.
   *   - Legacy `reply_to_info` shipped by `parse_messages` (uses `id`
   *     instead of `msg_id` and may carry `not_available`).
   */
  normalizeReply(reply, fallbackId) {
    if (!reply) {
      return fallbackId ? { id: fallbackId, not_available: true } : null;
    }

    if (reply.__normalized_reply) return reply;

    const id = reply.id != null
      ? reply.id
      : reply.msg_id != null
      ? reply.msg_id
      : reply.reply_to_msg_id != null
      ? reply.reply_to_msg_id
      : fallbackId != null
      ? fallbackId
      : null;
    if (id == null) return null;

    let sender = reply.sender;
    if (!sender) {
      const fromProfile = reply.from && typeof reply.from === 'object' ? reply.from : null;
      if (fromProfile) {
        sender = {
          id: fromProfile.id != null ? fromProfile.id : reply.from_id,
          name: fromProfile.name || fromProfile.first_name || '',
          username: fromProfile.username || '',
          channel: fromProfile.type === 'channel' || fromProfile.type === 'chat',
        };
      } else if (reply.author_name || reply.author_username) {
        sender = {
          id: reply.from_id || (reply.peer ? reply.peer.id : null),
          name: reply.author_name || '',
          username: reply.author_username || '',
        };
      } else if (reply.peer) {
        sender = {
          id: reply.peer.id,
          name: reply.peer.name || '',
          username: reply.peer.username || '',
          channel: reply.peer.type === 'channel',
        };
      }
    }

    let mediaType = reply.media_type;
    if (!mediaType && Array.isArray(reply.media) && reply.media.length) {
      mediaType = reply.media[0].type;
    }

    const text = reply.text != null
      ? reply.text
      : reply.message != null
      ? reply.message
      : '';

    // The backend marks unresolved reply targets with `available:
    // false` (omitting peer / text / from). The legacy parser used
    // `not_available` for the same thing — accept both. A reply that
    // *did* arrive with body or sender data is "available enough" to
    // render even if the flag accidentally lingers, so we only
    // consider it unavailable when there's truly nothing to show.
    const declaredUnavailable = reply.available === false || reply.not_available === true;
    const hasBody = !!text || !!mediaType;
    const hasSender = !!sender;
    const notAvailable = declaredUnavailable && !hasBody && !hasSender;

    return {
      __normalized_reply: true,
      id,
      text,
      sender: sender || null,
      media_type: mediaType || null,
      not_available: notAvailable,
      is_deleted: reply.is_deleted === true,
    };
  },

  /**
   * Find DOM elements
   */
  findElements() {
    this.elements.chatInterface = document.getElementById('chat-interface');
    this.elements.noChatState = document.getElementById('no-chat-state');
    this.elements.chatHeader = document.getElementById('chat-header');
    this.elements.chatAvatar = document.getElementById('chat-avatar');
    this.elements.chatTitle = document.getElementById('chat-title');
    this.elements.chatStatus = document.getElementById('chat-status');
    this.elements.messagesContainer = document.getElementById('messages-container');
    this.elements.messagesList = document.getElementById('messages-list');
    this.elements.messageInput = document.getElementById('message-input');
    this.elements.sendBtn = document.getElementById('send-btn');
    this.elements.typingIndicator = document.getElementById('typing-indicator');
    this.elements.attachBtn = document.querySelector('.attach-btn');
    this.elements.loadingIndicator = document.getElementById('loading-indicator');
  },

  /**
   * Setup virtual scroller
   */
  setupVirtualScroller() {
    if (!this.elements.messagesList) return;

    this.scroller = new VirtualScroller(this.elements.messagesList, {
      bufferDistance: this.config.bufferDistance,
      loadThreshold: this.config.loadThreshold,
      maxVisibleGroups: this.config.maxVisibleGroups,
    });

    // Override section creation method
    this.scroller.createSectionElement = (dateGroup) => {
      return MessageRenderer.createDateSection(dateGroup);
    };

    // Setup scroller callbacks. The diagnostic log fires on every
    // top-edge trigger so it's immediately obvious whether the gate
    // (`isInitialized`, `isLoading`) was the reason the next
    // `parse_messages` request didn't go out — useful when paging
    // appears to "silently stop" in some dialog types.
    this.scroller.onScrollToTop(() => {
      if (!this.isInitialized || this.isLoading) {
        console.log('⏸️ onScrollToTop suppressed:', {
          isInitialized: this.isInitialized,
          isLoading: this.isLoading,
          hasMoreMessages: this.hasMoreMessages,
          oldestMessageId: this.oldestMessageId,
          dialogId: this.currentDialog && this.currentDialog.id,
        });
        return;
      }
      this.loadOlderMessages();
    });

    // Newer-side paging only matters after a centered jump (or any
    // other path that loaded a slice not anchored at the dialog tail).
    // The same boundary observer that drives `loadOlderMessages` also
    // fires this when the bottom sentinel becomes visible.
    this.scroller.onScrollToBottom(() => {
      if (!this.isInitialized || this.isLoading) return;
      if (this.hasMoreNewerMessages) {
        this.loadNewerMessages();
      }
    });

    this.scroller.onUserScrollUp(() => {
      this.handleUserScrollUp();
    });

    this.scroller.onUserScrollDown(() => {
      this.handleUserScrollDown();
    });

    // Setup unread message visibility observer
    this.setupUnreadMessageObserver();
  },

  /**
   * Setup intersection observer for unread messages
   */
  setupUnreadMessageObserver() {
    if (!this.elements.messagesList) return;

    this.unreadMessageObserver = new IntersectionObserver(
      (entries) => {
        this.handleUnreadMessageVisibility(entries);
      },
      {
        root: this.elements.messagesList,
        rootMargin: '0px 0px -10% 0px',
        threshold: [0.3, 0.5, 0.7, 0.9],
      }
    );
  },

  /**
   * An unread message counts as read once at least 60% of it stays on
   * screen for a moment, in the active window. Its id is then reported
   * (`reportSeen`) — the server learns exactly how far the user read.
   * @param {Array} entries - Intersection observer entries
   */
  handleUnreadMessageVisibility(entries) {
    if (!this.currentDialog || this.unreadCount <= 0) return;
    const active = ReadSync.isWindowActive();

    entries.forEach((entry) => {
      const messageElement = entry.target;
      const messageId = Number(messageElement.dataset.messageId);
      if (!Number.isFinite(messageId) || !messageElement.classList.contains('unread-message')) return;
      if (this.visibleUnreadMessages.has(String(messageId))) return;

      if (active && entry.isIntersecting && this.visibleShare(messageElement) >= 0.6) {
        if (messageElement.dataset.readTimer) return;
        messageElement.dataset.readTimer = String(
          setTimeout(() => {
            delete messageElement.dataset.readTimer;
            // Still on screen, still looked at, a moment later.
            if (!messageElement.isConnected || !ReadSync.isWindowActive()) return;
            if (this.visibleShare(messageElement) < 0.6) return;
            this.markSingleMessageAsRead(messageElement, String(messageId));
            this.reportSeen(messageId);
            this.updateUnreadCountDisplay();
            if (this.unreadCount === 0) this.hideScrollDownButton();
          }, 1000)
        );
      } else if (messageElement.dataset.readTimer) {
        clearTimeout(Number(messageElement.dataset.readTimer));
        delete messageElement.dataset.readTimer;
      }
    });
  },

  /** Share (0..1) of `element` inside the messages viewport. */
  visibleShare(element) {
    const list = this.elements.messagesList;
    if (!element || !list) return 0;
    const rect = element.getBoundingClientRect();
    const container = list.getBoundingClientRect();
    const visible = Math.max(0, Math.min(rect.bottom, container.bottom) - Math.max(rect.top, container.top));
    return rect.height > 0 ? visible / rect.height : 0;
  },

  /**
   * Tell Telegram the user has seen the open chat up to `messageId` (see
   * ReadSync). Only while the window is active: a message that arrived
   * while nobody looked is not reported read to its sender.
   */
  reportSeen(messageId) {
    if (!this.currentDialog || !ReadSync.isWindowActive()) return;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.id) return;
    ReadSync.markSeen(account.id, this.currentDialog.id, messageId, {
      remaining: Math.max(0, this.unreadCount),
    });
  },

  /**
   * The user is at the live tail of the open chat in the active window:
   * everything up to the newest message is read.
   */
  markTailAsRead() {
    if (this.hasMoreNewerMessages || !this.newestMessageId) return;
    this.reportSeen(this.newestMessageId);
  },

  /**
   * Mark one message as read
   * @param {HTMLElement} messageElement - The element of the message
   * @param {string} messageId - Message id
   */
  markSingleMessageAsRead(messageElement, messageId) {
    if (!messageElement || this.visibleUnreadMessages.has(messageId)) {
      return;
    }

    this.visibleUnreadMessages.add(messageId);

    // Remove the CSS classes
    messageElement.classList.remove('unread-message', 'new-message');

    // Decrease the counter
    if (this.unreadCount > 0) {
      this.unreadCount--;
    }

    // Stop observing this message
    if (this.unreadMessageObserver) {
      this.unreadMessageObserver.unobserve(messageElement);
    }

    // Visual feedback
    messageElement.classList.add('message-just-read');
    setTimeout(() => {
      messageElement.classList.remove('message-just-read');
    }, 300);
  },

  /**
   * Create scroll down button
   */
  createScrollDownButton() {
    if (!this.elements.messagesContainer) return;

    const scrollDownHtml = `
		<div id="scroll-down-btn" class="scroll-down-button invisible" role="button" aria-label="${I18n.t('chat.scroll_to_bottom')}" data-i18n-tooltip="chat.scroll_to_bottom" data-tooltip="${I18n.t('chat.scroll_to_bottom')}" data-tooltip-placement="left">
		  <div class="scroll-down-content">
			<svg class="scroll-down-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
			  <path d="M6 9L12 15L18 9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
			</svg>
			<div id="unread-badge" class="unread-badge hidden">0</div>
		  </div>
		</div>
	  `;

    this.elements.messagesContainer.insertAdjacentHTML('beforeend', scrollDownHtml);
    this.elements.scrollDownBtn = document.getElementById('scroll-down-btn');
    this.elements.unreadBadge = document.getElementById('unread-badge');

    this.elements.scrollDownBtn.addEventListener('click', () => {
      // When the loaded slice is detached from the dialog tail (post
      // jump), "scroll to bottom" cannot just move the viewport — we
      // have to fetch the live tail first, otherwise the user lands
      // at the bottom of the snapshot, not the bottom of the chat.
      if (this.hasMoreNewerMessages && this.currentDialog) {
        this.loadInitialMessages(this.currentDialog.id).then(() => this.scrollToBottom());
      } else {
        this.scrollToBottom();
      }
      this.resetUnreadCount();
    });
  },

  /**
   * Bind event handlers
   */
  bindEvents() {
    // Message input events
    if (this.elements.messageInput) {
      const $messageInput = $(this.elements.messageInput);

      // Enter, Escape, formatting shortcuts and pastes are the composer's
      // own (see `setupMessageInput`); what reaches the field here is what
      // it left alone.
      $messageInput.on('keydown', (e) => this.handleInputKeyDown(e.originalEvent));
      $messageInput.on('input', (e) => this.handleInputInput(e.originalEvent));
    }

    // Send button
    if (this.elements.sendBtn) {
      $(this.elements.sendBtn).on('click', () => this.handleSendClick());
    }

    // Attach button
    if (this.elements.attachBtn) {
      $(this.elements.attachBtn).on('click', () => this.handleAttachClick());
    }

    // Delegated chat-area clicks. Reply-jump and spoiler reveal live
    // here; `.media-load-btn` is owned by `MediaLoaderUI` and is not
    // intercepted at this level.
    if (this.elements.messagesList) {
      this.elements.messagesList.addEventListener('click', (e) => {
        const commentButton = e.target.closest('.comment-button');
        if (commentButton) {
          e.preventDefault();
          e.stopPropagation();
          this.openComments(commentButton.dataset.postId);
          return;
        }
        const chip = e.target.closest('.reaction-chip');
        if (chip) {
          e.preventDefault();
          e.stopPropagation();
          this.handleReactionChipClick(chip);
          return;
        }
        const unsent = e.target.closest('[data-recording-retry]');
        if (unsent) {
          e.preventDefault();
          e.stopPropagation();
          this.retryRecording(unsent.dataset.recordingRetry);
          return;
        }
        const reply = e.target.closest('.message-reply');
        if (reply && reply.dataset.replyToId) {
          e.preventDefault();
          this.jumpToMessage(reply.dataset.replyToId);
          return;
        }
        // Forwarded peer link — navigate to the dialog backing the
        // original sender. Kept ahead of the spoiler-toggle branch
        // because the forwarded link can sit inside a spoiler-marked
        // text region and we want the navigation to win.
        const forwardedPeer = e.target.closest('.message-forwarded-peer');
        if (forwardedPeer && forwardedPeer.dataset.peerId) {
          e.preventDefault();
          e.stopPropagation();
          this.openPeer(forwardedPeer.dataset.peerId);
          return;
        }
        const spoiler = e.target.closest('.message-spoiler');
        if (spoiler) {
          spoiler.classList.toggle('revealed');
        }
      });

      // Keyboard activation for the comment bar (a `role="button"` div).
      this.elements.messagesList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const commentButton = e.target.closest && e.target.closest('.comment-button');
        if (!commentButton) return;
        e.preventDefault();
        this.openComments(commentButton.dataset.postId);
      });
    }
  },

  /**
   * Open the comment thread of a post in the active channel.
   */
  openComments(postId) {
    if (typeof CommentsThread === 'undefined' || !this.currentDialog) return;
    const post = this.findMessageById(postId);
    if (!post || !CommentButton.isAvailable(post)) return;
    if (typeof this.hideQuickReaction === 'function') this.hideQuickReaction();
    CommentsThread.open({ dialog: this.currentDialog, post });
  },

  /**
   * Replace the `replies` counters of a post and patch its comment bar in
   * place — the comments thread and the counters refresher report here.
   * Returns whether the post is in the loaded slice.
   */
  applyRepliesPatch(messageId, replies) {
    if (messageId == null || !Array.isArray(this.messageGroups)) return false;
    const numericId = Number(messageId);
    for (const group of this.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      const idx = group.messages.findIndex((m) => m && Number(m.id) === numericId);
      if (idx === -1) continue;
      const updated = Object.assign({}, group.messages[idx], { replies: replies || null });
      group.messages[idx] = updated;
      if (!this.refreshCommentButtonDom(updated)) {
        // Virtualised away: rewrite the stored markup so the restored
        // section shows the fresh counters.
        this.refreshBufferedSectionHtml(group);
      }
      return true;
    }
    return false;
  },

  /**
   * Add, patch or drop the comment bar of one rendered bubble. Returns
   * `false` when the bubble is not in the live DOM.
   */
  refreshCommentButtonDom(message) {
    const root = this.elements && this.elements.messagesList;
    if (!root || !message || message.id == null) return false;
    const item = root.querySelector(`.message-item[data-message-id="${message.id}"]`);
    const bubble = item && item.querySelector('.message-bubble');
    if (!bubble) return false;
    if (typeof CommentButton === 'undefined') return true;

    const existing = bubble.querySelector(':scope > .comment-button');
    if (CommentButton.isAvailable(message)) {
      if (existing) {
        CommentButton.patch(existing, message);
      } else {
        bubble.appendChild(CommentButton.create(message));
      }
      bubble.classList.add('has-comment-button');
    } else {
      if (existing) existing.remove();
      bubble.classList.remove('has-comment-button');
    }
    return true;
  },

  /**
   * Toggle the calling account's reaction on a message in response to
   * a chip click. Telegram's protocol replaces the user's reaction
   * set, so re-clicking the chip the user already chose clears it
   * (empty emoji + zero document id), and clicking a different chip
   * switches to that reaction. Works uniformly for Unicode and
   * custom-emoji chips — the optimistic patch carries the entry's
   * `type` so the chip strip rebuilds with the correct chip kind.
   */
  async handleReactionChipClick(chip) {
    const messageItem = chip.closest('.message-item');
    if (!messageItem) return;
    const messageId = Number(messageItem.dataset.messageId);
    if (!Number.isFinite(messageId)) return;

    const message = this.findMessageById(messageId);
    if (!message) return;

    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return;

    const target = this.currentDialog && this.currentDialog.id;
    if (target == null) return;

    const pick = this.pickFromChip(chip);
    if (!pick) return;

    const previous = message.reactions ? JSON.parse(JSON.stringify(message.reactions)) : null;
    const next = this.toggleReactionLocally(previous, pick);
    this.applyReactionsPatch(messageId, next);

    try {
      const chosen = this.isReactionChosen(next, pick);
      await WebSocketManager.sendReaction(
        account.session_id,
        target,
        messageId,
        chosen && pick.type !== 'custom_emoji' ? pick.emoji : '',
        chosen && pick.type === 'custom_emoji'
          ? { custom_emoji_id: pick.documentId }
          : {}
      );
    } catch (error) {
      console.error('send_reaction failed:', error);
      this.applyReactionsPatch(messageId, previous);
      if (typeof Toast !== 'undefined') {
        Toast.fromError(error, {
          action: CONSTANTS.API_METHODS.SEND_REACTION,
          titleKey: 'notifications.reaction_failed',
          dedupeKey: 'reaction-fail',
        });
      }
    }
  },

  /**
   * Build the canonical pick descriptor from a chip / picker button.
   * Unicode chips carry `data-reaction`; custom-emoji chips carry
   * `data-document-id`. The descriptor flattens both shapes so every
   * downstream API (toggle, send, key match) sees the same fields.
   *
   * For custom-emoji chips the stored `data-document-id` may be the
   * lossy form (chip was built from a `reactions.results` entry where
   * the int64 lost precision through `JSON.parse`). Look the document
   * up in `available_reactions` and prefer the precision-preserved id
   * so `send_reaction` round-trips successfully.
   */
  pickFromChip(node) {
    if (!node) return null;
    const type = node.dataset.reactionType === 'custom_emoji' ? 'custom_emoji' : 'emoji';
    if (type === 'custom_emoji') {
      const rawId = node.dataset.documentId;
      if (!rawId) return null;
      const doc = MessageRenderer.resolveCustomEmojiDocument(rawId);
      const documentId = doc && doc.id ? String(doc.id) : rawId;
      return { type, documentId, emoji: '' };
    }
    const emoji = node.dataset.reaction;
    if (!emoji) return null;
    return { type, emoji, documentId: '' };
  },

  /**
   * Compute the post-toggle reactions block for a pick click.
   * Telegram's single-reaction-per-user model means: choosing the
   * already-chosen entry clears the reaction; choosing a different
   * one replaces the previous. Works for both Unicode and
   * custom-emoji picks — the entry shape mirrors what
   * `collectReactionEntries` expects, so the patched block flows
   * straight through `refreshMessageReactionsDom` without an extra
   * normalisation step.
   */
  toggleReactionLocally(reactions, pick) {
    const base = reactions && typeof reactions === 'object'
      ? Object.assign({}, reactions)
      : { min: false, can_see_list: false, reactions_as_tags: false, total_count: 0, results: [] };
    const results = Array.isArray(base.results) ? base.results.map((r) => Object.assign({}, r)) : [];

    let previouslyChosen = null;
    results.forEach((entry) => {
      if (entry.chosen) {
        previouslyChosen = entry;
      }
    });

    const matchesPick = (entry) => {
      if (!entry || !pick) return false;
      if (pick.type === 'custom_emoji') {
        return entry.type === 'custom_emoji'
          && MessageRenderer.normalizeDocumentId(entry.document_id)
            === MessageRenderer.normalizeDocumentId(pick.documentId);
      }
      return (entry.type || 'emoji') === 'emoji' && entry.reaction === pick.emoji;
    };

    const turnOff = matchesPick(previouslyChosen);

    if (previouslyChosen) {
      previouslyChosen.chosen = false;
      previouslyChosen.chosen_order = null;
      previouslyChosen.count = Math.max(0, (previouslyChosen.count || 0) - 1);
    }

    if (!turnOff) {
      let entry = results.find(matchesPick);
      if (!entry) {
        entry = pick.type === 'custom_emoji'
          ? { type: 'custom_emoji', document_id: pick.documentId, count: 0, chosen: false, chosen_order: null }
          : { reaction: pick.emoji, type: 'emoji', count: 0, chosen: false, chosen_order: null };
        results.push(entry);
      }
      entry.chosen = true;
      entry.chosen_order = 0;
      entry.count = (entry.count || 0) + 1;
    }

    const cleaned = results.filter((r) => (r.count || 0) > 0);
    const total = cleaned.reduce((sum, r) => sum + (r.count || 0), 0);
    return Object.assign(base, { results: cleaned, total_count: total });
  },

  isReactionChosen(reactions, pick) {
    if (!reactions || !Array.isArray(reactions.results) || !pick) return false;
    return reactions.results.some((r) => {
      if (!r || !r.chosen) return false;
      if (pick.type === 'custom_emoji') {
        return r.type === 'custom_emoji'
          && MessageRenderer.normalizeDocumentId(r.document_id)
            === MessageRenderer.normalizeDocumentId(pick.documentId);
      }
      return (r.type || 'emoji') === 'emoji' && r.reaction === pick.emoji;
    });
  },

  /**
   * Apply a reaction to a message from the reaction picker (context
   * menu). Same path as the chip click but always sets the picked
   * emoji (never clears) — matches the official client's bar.
   */
  /**
   * Refetch a single message via `parse_messages` and patch its
   * `reactions` block in place. Used when an `updateMessageReactions`
   * push frame arrives — the frame only carries the message id, not
   * the new counts, so we bracket the fetch (`min_id` / `max_id`)
   * around the target id to get the canonical block back.
   */
  async refreshMessageReactions(messageId) {
    const numericId = Number(messageId);
    if (!Number.isFinite(numericId)) return;
    const dialog = this.currentDialog;
    if (!dialog || dialog.id == null) return;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return;

    try {
      const response = await WebSocketManager.parseMessages(account.session_id, dialog.id, {
        limit: 1,
        min_id: Math.max(0, numericId - 1),
        max_id: numericId + 1,
        enrich_replies: false,
        include_read_marks: false,
      });
      const messages = ChatManager.unwrapMessages(response);
      const fresh = messages.find((m) => Number(m && m.id) === numericId);
      if (fresh) {
        this.applyReactionsPatch(numericId, fresh.reactions || null);
      }
    } catch (error) {
      console.warn('refreshMessageReactions failed:', error && error.message ? error.message : error);
    }
  },

  async applyReactionPick(messageId, pickOrEmoji) {
    if (messageId == null || !pickOrEmoji) return;
    // Backward-compatible: callers that still pass a bare Unicode
    // emoji string get coerced into the canonical pick shape.
    const pick = typeof pickOrEmoji === 'string'
      ? { type: 'emoji', emoji: pickOrEmoji, documentId: '' }
      : pickOrEmoji;
    if (pick.type === 'custom_emoji' ? !pick.documentId : !pick.emoji) return;

    const message = this.findMessageById(messageId);
    if (!message) return;

    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return;
    const target = this.currentDialog && this.currentDialog.id;
    if (target == null) return;

    const previous = message.reactions ? JSON.parse(JSON.stringify(message.reactions)) : null;
    const alreadyChosen = this.isReactionChosen(previous, pick);
    const next = this.toggleReactionLocally(previous, pick);
    this.applyReactionsPatch(messageId, next);

    try {
      await WebSocketManager.sendReaction(
        account.session_id,
        target,
        messageId,
        alreadyChosen || pick.type === 'custom_emoji' ? '' : pick.emoji,
        !alreadyChosen && pick.type === 'custom_emoji'
          ? { custom_emoji_id: pick.documentId }
          : {}
      );
    } catch (error) {
      console.error('send_reaction failed:', error);
      this.applyReactionsPatch(messageId, previous);
      if (typeof Toast !== 'undefined') {
        Toast.fromError(error, {
          action: CONSTANTS.API_METHODS.SEND_REACTION,
          titleKey: 'notifications.reaction_failed',
          dedupeKey: 'reaction-fail',
        });
      }
    }
  },

  /**
   * Mount the hover reaction strip on the message list. The strip itself
   * is `QuickReactionPicker`; the chat supplies what may be picked for a
   * message and routes a pick through `applyReactionPick` (the same
   * optimistic-patch / rollback path the context-menu reaction bar uses).
   */
  setupQuickReactions() {
    if (!this.elements.messagesList || this.quickReactions) return;
    if (typeof QuickReactionPicker === 'undefined') return;
    this.quickReactions = new QuickReactionPicker({
      list: this.elements.messagesList,
      getPicks: (item) => this.listReactionPickerEmojis(this.findMessageById(Number(item.dataset.messageId))),
      onPick: (messageId, pick) => this.applyReactionPick(messageId, pick),
    });
  },

  hideQuickReaction() {
    if (this.quickReactions) this.quickReactions.hide();
  },

  /**
   * Curated fallback for `available_reactions.type === 'all'`. Telegram
   * does not ship the full standard-emoji catalogue inline — chats
   * marked "all reactions allowed" accept the whole set server-side,
   * so we surface a focused shortlist that matches the official
   * desktop client's quick-reaction lineup.
   */
  QUICK_REACTION_DEFAULTS: ['❤️', '👍', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🎉', '💯', '😢'],

  /**
   * The chat a reaction is judged against: its resolved entity info
   * (`available_reactions`, `reactions_limit`, `permissions`, banned
   * rights) and its dialog. The reaction rules below default to the
   * active chat; a view showing another chat's messages (the comments
   * thread shows the discussion group's) passes its own.
   */
  reactionContext() {
    return { entityInfo: this.currentEntityInfo, dialog: this.currentDialog };
  },

  /**
   * Strip the U+FE0F variation selector so a `❤️` (with VS-16) from
   * the client compares equal to a `❤` (without VS-16) from the
   * backend. Telegram is inconsistent across endpoints — this single
   * normaliser keeps every reaction lookup symmetric.
   */
  normalizeReactionEmoji(value) {
    return typeof value === 'string' ? value.replace(/️/g, '') : '';
  },

  /**
   * Decide whether the calling account is allowed to send reactions
   * in the active dialog. Combines:
   *   - presence + shape of `available_reactions`
   *     (`{type:'none'}` / empty `{type:'some'}` /
   *      `{type:'all', allow_user_reactions:false}` → denied)
   *   - backend-resolved `permissions.can_send_reactions` (API.md §
   *     `get_entity_info` — primary capability block, folds banned-
   *     rights + admin overrides + default allows into one flag).
   *   - legacy `banned_rights.send_reactions` /
   *     `default_banned_rights.send_reactions` as a fallback for
   *     older backend builds that omit `permissions`.
   * Both ban flags follow Telegram's `chatBannedRights` shape, so the
   * actual booleans live under `.restricted` — `banRightsFlag()`
   * unwraps either layout.
   *
   * `context` (see `reactionContext`) names the chat the reaction goes
   * to; it defaults to the active dialog.
   */
  canSendReactions(context = this.reactionContext()) {
    const block = this.getAvailableReactions(context);
    if (!block || block.type === 'none') return false;
    if (block.type === 'all' && block.allow_user_reactions === false) return false;
    if (block.type === 'some' && (!Array.isArray(block.reactions) || !block.reactions.length)) return false;
    const entity = context.entityInfo;
    // Backend-resolved capabilities are the source of truth when the
    // server shipped them. Raw `default_banned_rights` can disagree
    // with the resolved view (e.g. the chat's stored defaults restrict
    // `send_reactions` while an admin override or explicit allow-set
    // lifts the restriction) — trusting the legacy bits here would
    // mis-gate the picker on otherwise reaction-friendly chats.
    if (entity && entity.permissions && typeof entity.permissions === 'object') {
      return entity.permissions.can_send_reactions === true;
    }
    if (this.banRightsFlag(entity && entity.banned_rights, 'send_reactions')) return false;
    if (this.banRightsFlag(entity && entity.default_banned_rights, 'send_reactions')) return false;
    return true;
  },

  /**
   * Read a single key from a Telegram `chatBannedRights` block. The
   * backend serialises it either as a flat `{key: true}` map or as
   * `{restricted: {key: true}, allowed: {...}, until_date}`. Both
   * shapes appear in the wild — accept either.
   */
  banRightsFlag(block, key) {
    if (!block || typeof block !== 'object') return false;
    if (block.restricted && typeof block.restricted === 'object') {
      return block.restricted[key] === true;
    }
    return block[key] === true;
  },

  /**
   * Resolve the per-message unique-reaction cap configured for the
   * active chat. The flag only exists on channels / supergroups
   * (`reactions_limit` on `channelFull`).
   *
   * When the field is omitted, Telegram still enforces the app-wide
   * default from `appConfig.reactions_user_max_default` (11). Channels
   * that have not customised the value never serialise it in the
   * `channelFull` response, so we apply the same floor client-side —
   * otherwise capped messages would mis-detect as uncapped and the
   * picker would offer slots that the server is about to reject.
   *
   * Private chats fall through to `null` so the caller treats them
   * as uncapped (Telegram does not apply a per-message unique cap
   * on user DMs).
   */
  REACTIONS_LIMIT_DEFAULT: 11,

  getReactionsLimit(context = this.reactionContext()) {
    const info = context.entityInfo;
    if (!info) return null;
    const raw = info.reactions_limit;
    if (typeof raw === 'number' && raw > 0) return raw;
    if (info.type === 'channel' || info.broadcast === true || info.megagroup === true) {
      return this.REACTIONS_LIMIT_DEFAULT;
    }
    return null;
  },

  /**
   * Compute the ordered emoji list the picker should expose for a
   * specific message. A single chokepoint shared by the hover trigger
   * AND the context-menu reaction bar so both entry points stay
   * consistent. Gating, in order:
   *
   *   1. `canSendReactions()` — banned chats / empty allow lists
   *      return `[]` so neither UI is mounted.
   *   2. `available_reactions` is flattened to emoji codes. Both the
   *      channel shape (`{type:'emoji', emoji}`) and the user-DM
   *      shape (`{reaction, inactive, premium}`) are accepted. Entries
   *      flagged `inactive` are dropped.
   *   3. `{type:'all'}` falls back to `QUICK_REACTION_DEFAULTS`.
   *   4. If the message has already hit `reactions_limit` unique
   *      reactions, the picker collapses to that exact set — Telegram
   *      lets capped messages only stack on existing emojis. Matching
   *      is done on the VS-16-stripped form so the comparison is
   *      noise-free.
   *   5. Order mirrors the source. The hover strip reverses it on
   *      render so the most-prominent reactions land at the bottom
   *      (closest to the corner anchor); the context-menu reaction
   *      bar renders the source order left-to-right.
   */
  listReactionPickerEmojis(message, context = this.reactionContext()) {
    if (!this.canSendReactions(context)) return [];
    if (message && message.pending === true) return [];

    const block = this.getAvailableReactions(context);
    if (!block) return [];

    let picks = [];
    if (block.type === 'all') {
      picks = this.QUICK_REACTION_DEFAULTS.map((code) => ({ type: 'emoji', emoji: code, documentId: '' }));
    } else if (block.type === 'some' && Array.isArray(block.reactions)) {
      picks = block.reactions
        .map((entry) => {
          if (!entry || entry.inactive === true) return null;
          const entryType = entry.type || 'emoji';
          if (entryType === 'emoji') {
            const code = entry.emoji || entry.reaction;
            return typeof code === 'string' && code
              ? { type: 'emoji', emoji: code, documentId: '' }
              : null;
          }
          if (entryType === 'custom_emoji' && entry.document_id) {
            return {
              type: 'custom_emoji',
              emoji: '',
              documentId: String(entry.document_id),
              document: entry.document || null,
            };
          }
          return null;
        })
        .filter((pick) => !!pick);
    }
    if (!picks.length) return [];

    const limit = this.getReactionsLimit(context);
    // Count only the reactions that actually consume a unique-slot in
    // the `reactions_limit` budget:
    //   - zero-count rows are filtered out (transient optimistic-
    //     toggle state mid round-trip)
    //   - `type === 'paid'` rows are excluded — Telegram tracks paid
    //     star reactions separately and they do not count toward the
    //     unique-emoji cap.
    const existing =
      message && message.reactions && Array.isArray(message.reactions.results)
        ? message.reactions.results.filter(
            (entry) => entry && entry.type !== 'paid' && (entry.count || 0) > 0
          )
        : null;
    if (limit && existing && existing.length >= limit) {
      const allowedEmoji = new Set(
        existing
          .filter((entry) => (entry.type || 'emoji') === 'emoji' && entry.reaction)
          .map((entry) => this.normalizeReactionEmoji(entry.reaction))
      );
      const allowedCustom = new Set(
        existing
          .filter((entry) => entry.type === 'custom_emoji' && entry.document_id)
          .map((entry) => String(entry.document_id))
      );
      picks = picks.filter((pick) => {
        if (pick.type === 'custom_emoji') return allowedCustom.has(pick.documentId);
        return allowedEmoji.has(this.normalizeReactionEmoji(pick.emoji));
      });
    }
    return picks;
  },

  /**
   * Show chat interface
   */
  /** Whether `dialogId` is still the open view a request was made for. */
  isCurrentView(dialogId, viewToken) {
    return viewToken === this.viewToken && !!this.currentDialog && this.currentDialog.id === dialogId;
  },

  /**
   * The open chat as the next account can look it up: its id, kind and
   * public username. `null` when nothing is open.
   */
  describeOpenEntity() {
    const dialog = this.currentDialog;
    if (!dialog || dialog.id == null) return null;
    return {
      id: dialog.id,
      type: dialog.type || dialog.dialog_type || dialog.peer_type || 'user',
      username: dialog.username || (this.currentEntityInfo && this.currentEntityInfo.username) || null,
      title: dialog.title || dialog.name || '',
      self: this.isSelfDialog(dialog),
      dialog,
    };
  },

  /**
   * The account changed under the open chat: its messages, rights, read
   * marks and drafts belong to the previous account. Everything but the
   * header goes; the view waits, with a loading indicator, while the new
   * account is checked for the same chat. The caller then reopens it
   * (`showChat`, which ends the hold) or closes the view
   * (`closeAfterAccountSwitch`). Returns the hold's token, or `null` when
   * no chat was open.
   */
  holdForAccountSwitch() {
    // A second switch while the first is still being checked carries the
    // same chat on.
    const entity = this.describeOpenEntity() || (this.accountSwitchHold && this.accountSwitchHold.entity);
    if (!entity) return null;

    if (this.hideQuickReaction) this.hideQuickReaction();
    if (typeof CommentsThread !== 'undefined' && CommentsThread.isOpen()) {
      CommentsThread.close({ immediate: true });
    }
    if (typeof MessageSearch !== 'undefined' && MessageSearch.isOpen && MessageSearch.isOpen()) {
      MessageSearch.hide();
    }
    if (typeof MessageSelection !== 'undefined' && MessageSelection.isActive && MessageSelection.isActive()) {
      MessageSelection.exit();
    }
    this.replyContext = null;
    if (typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }

    this.viewToken += 1;
    if (this.editContext) this.finishEdit({ restore: true });
    this.currentDialog = null;
    if (this.voice) this.voice.sync();
    this.currentEntityInfo = null;
    this.currentPermissions = null;
    this.messageGroups = [];
    this.pendingArrivals = [];
    this.isInitialized = false;
    this.isLoading = false;
    this.unreadCount = 0;
    this.visibleUnreadMessages.clear();
    this.readOutboxMaxId = 0;
    if (this.scroller) this.scroller.clearAll();
    this.clearMessagesState();
    this.hideScrollDownButton();
    this.hideRestrictionBanner();
    this.hideMessageInput();
    this.showLoading(true);

    this.accountSwitchHold = { token: this.viewToken, entity };
    return this.viewToken;
  },

  /** Whether the view still waits on the account switch that got `token`. */
  isHoldingForAccountSwitch(token) {
    return !!this.accountSwitchHold && this.accountSwitchHold.token === token && this.viewToken === token;
  },

  /**
   * End an account-switch hold: the chat that was open is not available
   * on the new account, so the view closes.
   */
  closeAfterAccountSwitch(token) {
    if (!this.isHoldingForAccountSwitch(token)) return;
    this.hideChat();
  },

  showChat(dialog) {
    if (!this.elements.chatInterface || !this.elements.noChatState) return;
    this.viewToken += 1;
    this.accountSwitchHold = null;

    // Switching dialogs invalidates the hover-reaction target so the
    // floating trigger doesn't latch onto a stale `.message-item`
    // mid-tear-down.
    if (this.hideQuickReaction) this.hideQuickReaction();

    // A comment thread belongs to a post of the dialog being left.
    if (typeof CommentsThread !== 'undefined' && CommentsThread.isOpen()) {
      CommentsThread.close({ immediate: true });
    }

    // Reset state including unread tracking. Clearing `isLoading`
    // here is important — a still-pending fetch from the previous
    // dialog must not gate the bootstrap fetch for the new one.
    this.currentDialog = dialog;
    // A recording stays with its chat.
    if (this.voice) this.voice.sync();
    // Drop the previous entity info so the context menu / reaction
    // picker doesn't apply stale rights for the new dialog while the
    // fresh `get_entity_info` round-trip is in flight.
    this.currentEntityInfo = null;
    this.messageGroups = [];
    this.pendingArrivals = [];
    this.isInitialized = false;
    this.isLoading = false;
    this.hasMoreMessages = true;
    this.hasMoreNewerMessages = false;
    this.unreadCount = 0;
    this.oldestMessageId = null;
    this.newestMessageId = null;
    this.visibleUnreadMessages.clear();
    // The dialog list's read mark until the first slice brings a fresher one.
    this.readOutboxMaxId = Math.max(0, Number(dialog && dialog.read_outbox_max_id) || 0);
    this.replyContext = null;
    if (typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }
    // An edit belongs to a message of the chat being left.
    if (this.editContext) this.finishEdit({ restore: true });
    if (typeof InlineResults !== 'undefined') InlineResults.hide();
    if (typeof MessageSearch !== 'undefined' && MessageSearch.isOpen && MessageSearch.isOpen()) {
      MessageSearch.hide();
    }
    if (typeof MessageSelection !== 'undefined' && MessageSelection.isActive && MessageSelection.isActive()) {
      MessageSelection.exit();
    }

    // A bot's menu, keyboard and START bar belong to the chat they came with.
    if (typeof BotComposer !== 'undefined') BotComposer.onChatOpened(dialog);

    // Hide no-chat state
    this.elements.noChatState.classList.add('hidden');

    // Show chat interface
    this.elements.chatInterface.classList.remove('hidden');

    // Update header
    this.updateChatHeader(dialog);

    // Clear messages list
    if (this.scroller) {
      this.scroller.clearAll();
    }
    this.clearMessagesState();

    // Hide scroll down button
    this.hideScrollDownButton();

    // Check participation status and update UI accordingly
    this.updateParticipationUI(dialog);

    // Resolve the full entity profile (admin / banned rights,
    // available reactions, member counts, ...) for whichever peer
    // was just opened. `showChat` is the single chokepoint for
    // every open path (dialogs list click, search-result jump,
    // link-navigator deep link, live-update synthesis), so
    // routing the call here keeps the dependency in one place.
    this.fetchEntityInfo(dialog);

    // Focus input only when the resolved verdict permits posting —
    // grabbing focus on a hidden / disabled input causes the message
    // composer area to fight for caret position with the banner.
    // On mobile we skip the auto-focus because surfacing the soft
    // keyboard the moment a chat opens steals half the viewport
    // before the user has read a single message.
    const isMobile = typeof MessengerApp !== 'undefined' && MessengerApp.mobile && MessengerApp.mobile.isActive;
    if (!isMobile && this.currentPermissions && this.currentPermissions.canSend !== false) {
      setTimeout(() => {
        if (this.elements.messageInput) {
          this.elements.messageInput.focus();
        }
      }, 100);
    }

    if (typeof MessengerApp !== 'undefined' && MessengerApp.setMobileView) {
      MessengerApp.setMobileView('chat');
    }
  },

  /**
   * Kick off a `get_entity_info` request for the peer behind the
   * supplied dialog and hand the response to `setEntityInfo`.
   *
   * Called from `showChat` so it fires on every open path:
   *   - dialogs list click (`setCurrentDialog` → `showChat`)
   *   - search results "open at message" (`setCurrentDialog`)
   *   - link / deep-link navigation (`LinkNavigator`)
   *   - live-update join / synthesised dialog open
   *
   * Stale responses (the user switched dialog mid-flight) are
   * dropped inside `setEntityInfo` by comparing against the active
   * `currentDialog.id`.
   */
  fetchEntityInfo(dialog) {
    if (!dialog || dialog.id == null) return Promise.resolve(null);
    if (typeof WebSocketManager === 'undefined' || typeof WebSocketManager.getEntityInfo !== 'function') {
      return Promise.resolve(null);
    }
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return Promise.resolve(null);

    const dialogId = dialog.id;
    const viewToken = this.viewToken;
    return WebSocketManager.getEntityInfo(account.session_id, dialogId)
      .then((response) => {
        const info = ChatManager.unwrapEntityInfo(response);
        if (!info) return null;
        ChatManager.setEntityInfo(dialogId, info, viewToken);
        return info;
      })
      .catch((error) => {
        console.warn(
          'get_entity_info failed for peer:',
          dialogId,
          error && error.message ? error.message : error
        );
        return null;
      });
  },

  /**
   * Unwrap a `get_entity_info` response into a flat dict. The
   * backend's standard envelope nests the data under `data.result`,
   * but some legacy paths surface it on `result` or directly on the
   * top level — handle every shape so callers don't have to.
   */
  unwrapEntityInfo(response) {
    if (!response || typeof response !== 'object') return null;
    if (response.success === false) return null;
    const payload =
      (response.result && typeof response.result === 'object' && response.result) ||
      (response.data && typeof response.data === 'object' && response.data.result) ||
      (response.data && typeof response.data === 'object' && response.data) ||
      response;
    if (!payload || typeof payload !== 'object') return null;
    if (payload.success === false) return null;
    return payload;
  },

  /**
   * Resolve every input-gating flag (post / join / mute / slowmode /
   * broadcast) for the active dialog into one structured verdict.
   *
   * Source of truth:
   *   1. `info.permissions` — the backend-resolved capability block
   *      (`{can_send_messages, can_send_media, can_send_polls, …}`).
   *      Already accounts for `banned_rights` + `default_banned_rights`
   *      + admin overrides, so we just project it onto the verdict
   *      when present.
   *   2. Fallback path: when the backend hasn't shipped a `permissions`
   *      block yet, we recompute from the raw banned-rights structures
   *      so existing peers still gate correctly.
   *
   * Output (always returned, never `null`):
   *   ```
   *   {
   *     state:            'open' | 'self' | 'private'
   *                     | 'left' | 'kicked'
   *                     | 'join_to_send' | 'join_request'
   *                     | 'broadcast_no_post'
   *                     | 'restricted_personal' | 'restricted_default'
   *                     | 'slowmode_wait',
   *     canSend, canSendMedia, canSendPolls, canSendStickers,
   *     canSendReactions: boolean,
   *     isMember, isAdmin, isCreator, isBroadcast: boolean,
   *     bannedUntil:      number | null,
   *     slowmodeSeconds:  number | null,
   *     slowmodeWaitUntil: number | null,
   *     banner:           { messageKey, actionKey?, action? } | null,
   *   }
   *   ```
   */
  resolveChatPermissions(dialog, info) {
    const verdict = {
      state: 'open',
      canSend: true,
      canSendMedia: true,
      canSendVoices: true,
      canSendVideoMessages: true,
      canSendPolls: true,
      canSendStickers: true,
      canSendReactions: true,
      isMember: true,
      isAdmin: false,
      isCreator: false,
      isBroadcast: false,
      bannedUntil: null,
      slowmodeSeconds: null,
      slowmodeWaitUntil: null,
      banner: null,
    };
    if (!dialog) return verdict;

    const peerType =
      (info && info.type) || dialog.type || dialog.dialog_type || dialog.peer_type || 'user';

    if (this.isSelfDialog(dialog)) {
      verdict.state = 'self';
      return verdict;
    }
    if (peerType === 'user' || peerType === 'bot' || peerType === 'private') {
      verdict.state = 'private';
      return verdict;
    }

    const flag = (key) => {
      if (info && info[key] != null) return info[key] === true;
      if (dialog && dialog[key] != null) return dialog[key] === true;
      return false;
    };

    verdict.isBroadcast = flag('broadcast') && !flag('megagroup');
    verdict.isCreator = flag('creator');
    const adminRights = (info && info.admin_rights) || (dialog && dialog.admin_rights) || null;
    verdict.isAdmin = !!adminRights || verdict.isCreator;

    // Membership. `kicked` is terminal; `left` lets the user rejoin.
    const kicked = flag('kicked');
    const left = flag('left');
    const cachedParticipant =
      dialog.is_participant === false ||
      (dialog.is_participant === undefined && (kicked || left));
    verdict.isMember = !cachedParticipant && !kicked && !left;

    if (kicked) {
      verdict.state = 'kicked';
      verdict.canSend = verdict.canSendMedia = verdict.canSendPolls = verdict.canSendStickers = verdict.canSendReactions = false;
      verdict.banner = {
        messageKey: verdict.isBroadcast ? 'chat.kicked_channel' : 'chat.kicked_group',
      };
      return verdict;
    }

    if (!verdict.isMember) {
      verdict.canSend = verdict.canSendMedia = verdict.canSendPolls = verdict.canSendStickers = verdict.canSendReactions = false;
      if (flag('join_request')) {
        verdict.state = 'join_request';
        verdict.banner = {
          messageKey: 'chat.join_request_hint',
          actionKey: 'chat.request_to_join',
          action: 'join_request',
        };
        return verdict;
      }
      verdict.state = flag('join_to_send') ? 'join_to_send' : 'left';
      verdict.banner = {
        messageKey: 'chat.join_to_participate',
        actionKey: verdict.isBroadcast ? 'chat.join_channel' : 'chat.join_group',
        action: 'join',
      };
      return verdict;
    }

    // Broadcast channels: only admins with `post_messages` (or the
    // creator) can author posts. Everyone else views silently — the
    // input is hidden and no banner is shown (matches official
    // Telegram clients).
    if (verdict.isBroadcast) {
      const perms =
      (info && info.permissions && typeof info.permissions === 'object' && info.permissions) ||
      (dialog && dialog.permissions && typeof dialog.permissions === 'object' && dialog.permissions) ||
      null;
      const canPost = perms
        ? perms.can_send_messages === true
        : verdict.isCreator || !!(adminRights && adminRights.post_messages === true);
      if (!canPost) {
        verdict.state = 'broadcast_no_post';
        verdict.canSend = verdict.canSendMedia = verdict.canSendPolls = verdict.canSendStickers = false;
        // Reactions on broadcast posts are still allowed for the
        // viewer — leave `canSendReactions` at its default `true`.
        return verdict;
      }
      return verdict;
    }

    // Supergroup / group member. Backend-resolved `permissions` is
    // authoritative when present — it already folds in personal
    // `banned_rights`, group-wide `default_banned_rights`, and admin
    // overrides. The legacy path below only runs when the field is
    // missing (older backend builds).
    const perms =
      (info && info.permissions && typeof info.permissions === 'object' && info.permissions) ||
      (dialog && dialog.permissions && typeof dialog.permissions === 'object' && dialog.permissions) ||
      null;
    if (perms) {
      verdict.canSend = perms.can_send_messages === true;
      verdict.canSendMedia = perms.can_send_media === true;
      // Older engines name only the media as a whole.
      verdict.canSendVoices = perms.can_send_voices !== undefined
        ? perms.can_send_voices === true
        : verdict.canSendMedia;
      verdict.canSendVideoMessages = perms.can_send_roundvideos !== undefined
        ? perms.can_send_roundvideos === true
        : verdict.canSendMedia;
      verdict.canSendPolls = perms.can_send_polls === true;
      verdict.canSendStickers = perms.can_send_stickers === true;
      verdict.canSendReactions = perms.can_send_reactions === true;
    } else if (!verdict.isCreator) {
      const personal = (info && info.banned_rights) || (dialog && dialog.banned_rights) || null;
      const defaults =
        (info && info.default_banned_rights) || (dialog && dialog.default_banned_rights) || null;
      const restricted = (block, key) => {
        if (!block || typeof block !== 'object') return false;
        if (block.restricted && typeof block.restricted === 'object') return block.restricted[key] === true;
        return block[key] === true;
      };
      if (restricted(personal, 'send_messages') || restricted(personal, 'view_messages')) {
        verdict.canSend = verdict.canSendMedia = verdict.canSendPolls = verdict.canSendStickers = false;
      } else if (!verdict.isAdmin && restricted(defaults, 'send_messages')) {
        verdict.canSend = verdict.canSendMedia = verdict.canSendPolls = verdict.canSendStickers = false;
      } else if (!verdict.isAdmin) {
        if (restricted(defaults, 'send_media')) {
          verdict.canSendMedia = verdict.canSendVoices = verdict.canSendVideoMessages = false;
        }
        if (restricted(defaults, 'send_voices')) verdict.canSendVoices = false;
        if (restricted(defaults, 'send_roundvideos')) verdict.canSendVideoMessages = false;
        if (restricted(defaults, 'send_polls')) verdict.canSendPolls = false;
        if (restricted(defaults, 'send_stickers')) verdict.canSendStickers = false;
      }
      if (restricted(personal, 'send_reactions') || restricted(defaults, 'send_reactions')) {
        verdict.canSendReactions = false;
      }
    }

    // Distinguish personal vs group-wide restriction so the banner
    // copy can match. `banned_rights` is only emitted by the backend
    // when an individual restriction was actually applied to this
    // account, so its mere presence is the signal.
    if (!verdict.canSend) {
      const personal = (info && info.banned_rights) || (dialog && dialog.banned_rights) || null;
      if (personal && typeof personal === 'object') {
        verdict.state = 'restricted_personal';
        if (typeof personal.until_date === 'number') verdict.bannedUntil = personal.until_date;
        verdict.banner = { messageKey: 'chat.you_are_muted' };
      } else {
        verdict.state = 'restricted_default';
        verdict.banner = { messageKey: 'chat.group_restricted' };
      }
      return verdict;
    }

    // Slow-mode cooldown. `slowmode_next_send_date` is the next
    // allowed post time; without it we can only signal that slow
    // mode is on. Admins / creators bypass the cooldown.
    if (flag('slowmode_enabled') && !verdict.isAdmin) {
      const seconds = info && typeof info.slowmode_seconds === 'number' ? info.slowmode_seconds : null;
      const nextSend =
        info && typeof info.slowmode_next_send_date === 'number' ? info.slowmode_next_send_date : null;
      verdict.slowmodeSeconds = seconds;
      verdict.slowmodeWaitUntil = nextSend;
      const now = Math.floor(Date.now() / 1000);
      if (nextSend && nextSend > now) {
        verdict.state = 'slowmode_wait';
        // The input stays visible — only the send button locks.
        verdict.canSend = false;
      }
    }

    return verdict;
  },

  /**
   * Memoised "is the local user a participant" helper retained for
   * callers (context-menu, chat header, ...) that just need the
   * boolean. Delegates to `resolveChatPermissions` so the answer
   * stays in lock-step with the input gate.
   */
  isUserParticipant(dialog) {
    if (!dialog) return true;
    const peerType = dialog.type || dialog.dialog_type || dialog.peer_type || 'user';
    if (peerType === 'user' || peerType === 'bot' || peerType === 'private') return true;
    const info = this.currentDialog && this.currentDialog.id === dialog.id ? this.currentEntityInfo : null;
    return this.resolveChatPermissions(dialog, info).isMember;
  },

  /**
   * Apply the resolved permissions to the chat surface: input
   * visibility, restriction banner, and the `data-*` attributes the
   * stylesheet uses to dim header chrome for non-members.
   *
   * Safe to call repeatedly — every render pass is idempotent: the
   * banner is rebuilt against the latest `state`, the input visibility
   * is rederived from `canSend`, and any per-state side-effects
   * (slowmode tick, focus restoration) are scheduled exactly once.
   */
  updateParticipationUI(dialog) {
    if (!dialog) return;
    const permissions = this.resolveChatPermissions(dialog, this.currentEntityInfo);
    this.currentPermissions = permissions;

    if (this.elements.chatInterface) {
      this.elements.chatInterface.setAttribute('data-is-participant', String(permissions.isMember));
      this.elements.chatInterface.setAttribute('data-chat-state', permissions.state);
    }

    // Input visibility: hide whenever the user cannot post, with one
    // exception — slowmode. Slowmode keeps the input visible (only the
    // send button locks) so the user can compose a draft while
    // waiting for the cooldown to expire. Matches official clients.
    const inputVisible = (permissions.canSend || permissions.state === 'slowmode_wait')
      && !(typeof BotComposer !== 'undefined' && BotComposer.blocksComposer());
    if (inputVisible) this.showMessageInput();
    else this.hideMessageInput();

    if (permissions.banner) {
      this.renderRestrictionBanner(dialog, permissions);
    } else {
      this.hideRestrictionBanner();
    }

    this.updateSendButton();

    if (this.elements.messageInput) {
      const placeholder = this.resolveInputPlaceholder(permissions);
      this.elements.messageInput.setAttribute('placeholder', placeholder);
    }
  },

  /**
   * Resolve the placeholder shown inside the input pill. Slowmode
   * surfaces a remaining-time hint; everything else uses the default
   * "Type a message…" string.
   */
  resolveInputPlaceholder(permissions) {
    if (typeof I18n === 'undefined') return '';
    const botPlaceholder = typeof BotComposer !== 'undefined' ? BotComposer.inputPlaceholder() : null;
    if (botPlaceholder) return botPlaceholder;
    if (permissions && permissions.state === 'slowmode_wait' && permissions.slowmodeWaitUntil) {
      const remaining = Math.max(0, permissions.slowmodeWaitUntil - Math.floor(Date.now() / 1000));
      return I18n.t('chat.slowmode_wait', { seconds: remaining });
    }
    return I18n.t('messages.type_message');
  },

  /**
   * Show message input container
   */
  showMessageInput() {
    const container =
      this.elements.messageInput && this.elements.messageInput.closest('.message-input-container');
    if (container) container.style.display = '';
  },

  /**
   * Hide message input container
   */
  hideMessageInput() {
    const container =
      this.elements.messageInput && this.elements.messageInput.closest('.message-input-container');
    if (container) container.style.display = 'none';
  },

  /**
   * Render the bottom-of-chat restriction banner. One markup template
   * covers every non-`open` state (`left`, `kicked`, `join_request`,
   * `restricted_*`); the action button is only mounted when the
   * state exposes one (`join` / `join_request`).
   */
  renderRestrictionBanner(dialog, permissions) {
    this.hideRestrictionBanner();
    if (!permissions || !permissions.banner) return;

    const banner = permissions.banner;
    const dialogType = dialog.type || dialog.dialog_type || dialog.peer_type || 'group';

    let action = '';
    if (banner.action && banner.actionKey) {
      action = `
        <button class="restriction-banner-btn" data-action="${banner.action}" data-entity-id="${dialog.id}" data-entity-type="${dialogType}">
          <span class="restriction-banner-btn-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="5" x2="12" y2="19"/>
              <line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
          </span>
          <span class="restriction-banner-btn-text" data-i18n="${banner.actionKey}"></span>
        </button>`;
    }

    const html = `
    <div id="restriction-banner" class="restriction-banner" data-state="${permissions.state}">
      <div class="restriction-banner-content">
        <span class="restriction-banner-message" data-i18n="${banner.messageKey}"></span>
        ${action}
      </div>
    </div>`;

    const messagesContainer = this.elements.messagesContainer;
    if (!messagesContainer) return;
    messagesContainer.insertAdjacentHTML('afterend', html);

    const root = document.getElementById('restriction-banner');
    if (!root) return;
    if (typeof I18n !== 'undefined' && I18n.translateTree) I18n.translateTree(root);

    const actionBtn = root.querySelector('.restriction-banner-btn');
    if (actionBtn) {
      actionBtn.addEventListener('click', () => this.handleJoinRequest(dialog));
    }
  },

  /**
   * Tear down the restriction banner mounted by
   * `renderRestrictionBanner`. No-op when none is mounted.
   */
  hideRestrictionBanner() {
    const existing = document.getElementById('restriction-banner');
    if (existing) existing.remove();
  },

  /**
   * Drive the restriction-banner action — `join` for public/visible
   * peers and `join_request` for approval-required supergroups. Both
   * route through `join_target` on the backend; the bot still
   * responds with the chat profile and the resolver downgrades the
   * banner to either `open` (joined) or leaves the user in the
   * `join_request` waiting state.
   */
  async handleJoinRequest(dialog) {
    if (!dialog || !dialog.id) return;

    const actionBtn = document.querySelector('#restriction-banner .restriction-banner-btn');
    const actionType = actionBtn ? actionBtn.dataset.action : 'join';
    if (actionBtn) {
      actionBtn.disabled = true;
      const labelKey = actionType === 'join_request' ? 'chat.requesting' : 'chat.joining';
      actionBtn.innerHTML = `
      <span class="restriction-banner-btn-icon">⏳</span>
      <span class="restriction-banner-btn-text">${I18n.t(labelKey)}</span>
    `;
    }

    try {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (!currentAccount || !currentAccount.session_id) throw new Error('No active session');

      const response = await WebSocketManager.joinTarget(currentAccount.session_id, dialog.id);
      const ok = !response || response.success !== false;
      if (!ok) throw new Error((response && response.error) || 'Join failed');

      if (actionType === 'join_request') {
        // Approval-required: the request was queued on the server, the
        // user is NOT a member yet. Keep the banner, just lock the
        // button so a second click can't resend until an admin acts.
        if (actionBtn) actionBtn.disabled = true;
      } else {
        // Mirror the membership flip locally so the dialogs list and
        // any out-of-band reader sees fresh state immediately. The
        // authoritative permission set (`info.permissions`, banned
        // rights, slowmode) is reloaded via `fetchEntityInfo` below
        // — `setEntityInfo` will re-run `updateParticipationUI` once
        // the round-trip lands.
        this.currentDialog.is_participant = true;
        this.currentDialog.left = false;
        this.currentDialog.kicked = false;
        if (response && response.chat) Object.assign(this.currentDialog, response.chat);

        if (DialogsComponent && DialogsComponent.updateDialog) {
          DialogsComponent.updateDialog(this.currentDialog);
        }
        // A chat opened from search or a link sits in the list as a
        // dateless placeholder, if at all: bring its real dialog in.
        if (DialogsComponent && DialogsComponent.syncDialog) {
          DialogsComponent.syncDialog(dialog.username ? `@${dialog.username}` : dialog.id);
        }

        // Drop the stale entity-info snapshot so the resolver bridges
        // straight from the dialog flags while the refresh is in
        // flight — keeps the banner from lingering with `left=true`.
        this.currentEntityInfo = null;
        this.updateParticipationUI(this.currentDialog);

        // Refresh capabilities (`permissions`, `available_reactions`,
        // counters) from the source of truth. `setEntityInfo` will
        // re-paint the input and header once the response lands. If
        // the dialog had no message slice yet (closed group the user
        // couldn't read before joining), bootstrap one now.
        const refresh = this.fetchEntityInfo(this.currentDialog);
        if (!this.isInitialized) this.loadInitialMessages(dialog.id);
        await refresh;
      }

      const entityName = I18n.t(dialog.type === 'channel' ? 'chat.entity_channel' : 'chat.entity_group');
      const toastKey = actionType === 'join_request' ? 'notifications.join_requested' : 'notifications.joined_entity';
      Toast.success({ messageKey: toastKey, params: { name: entityName } });
    } catch (error) {
      console.error('Failed to join chat:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.JOIN_TARGET,
        titleKey: 'notifications.join_failed',
      });
      this.updateParticipationUI(this.currentDialog);
    }
  },

  /**
   * Update chat for participation change (called from context menu's
   * Join / Leave actions). Mirrors the membership flip on the local
   * dialog, swaps the input ↔ restriction-banner accordingly, and
   * re-fetches `get_entity_info` so the resolver picks up the fresh
   * `permissions` block and updated counters.
   *
   * Leaving deliberately preserves the already-rendered message
   * history — official Telegram clients do the same. Joining only
   * triggers an `loadInitialMessages` when the dialog had no slice
   * yet (closed peer the user couldn't read before).
   */
  updateChatForParticipationChange(isParticipant) {
    if (!this.currentDialog) return;

    this.currentDialog.is_participant = isParticipant;
    if (isParticipant) {
      this.currentDialog.left = false;
      this.currentDialog.kicked = false;
    } else {
      this.currentDialog.left = true;
    }

    // Drop the cached entity info so the resolver bridges from the
    // dialog flags while the refresh is in flight — prevents the
    // banner from latching onto stale `left` / `permissions` state.
    this.currentEntityInfo = null;
    this.updateParticipationUI(this.currentDialog);

    this.fetchEntityInfo(this.currentDialog);

    if (isParticipant && !this.isInitialized) {
      this.loadInitialMessages(this.currentDialog.id);
    }
  },

  /**
   * Store the entity profile resolved via `get_entity_info` for the
   * given dialog id. The store is discarded when the user switches
   * to a different dialog or when a stale response races a fresh
   * `showChat` — both paths null the field via `showChat`. After a
   * successful store we re-sync the chat header (participant count,
   * type-specific flags) and notify any open context menu so it
   * re-evaluates available actions / reactions.
   */
  setEntityInfo(dialogId, info, viewToken = this.viewToken) {
    if (!info || typeof info !== 'object') return;
    if (!this.isCurrentView(dialogId, viewToken)) return;

    this.currentEntityInfo = info;

    // Patch the cached dialog with whatever fresh fields the entity
    // info carries — counts / titles / capability flags — so the
    // header status text and dialogs cache reflect the latest state
    // without a follow-up `get_dialogs` round-trip.
    const patch = {};
    if (info.title) patch.title = info.title;
    if (info.username) patch.username = info.username;
    if (typeof info.participants_count === 'number') patch.participants_count = info.participants_count;
    if (typeof info.members_count === 'number') patch.participants_count = info.members_count;
    // Identity / capability flags. Channel-typed fields are tri-state
    // on the wire — explicit `false` is meaningful (e.g. a channel
    // that flipped `noforwards` off), so we copy the boolean either
    // way rather than only writing the `true` half.
    const flagKeys = [
      'megagroup', 'broadcast', 'verified', 'scam', 'fake', 'gigagroup', 'forum',
      'noforwards', 'creator', 'left', 'kicked', 'restricted', 'signatures',
      'slowmode_enabled', 'join_to_send', 'join_request',
    ];
    for (const key of flagKeys) {
      if (info[key] === true || info[key] === false) patch[key] = info[key];
    }
    // Permission structures. Always copy when present (including
    // `null`, which the backend uses to signal "explicitly absent").
    if (info.admin_rights !== undefined) patch.admin_rights = info.admin_rights;
    if (info.banned_rights !== undefined) patch.banned_rights = info.banned_rights;
    if (info.default_banned_rights !== undefined) patch.default_banned_rights = info.default_banned_rights;
    // Backend-resolved capability block (`{can_send_messages, …}`) —
    // see API.md §5.4. Primary input for `resolveChatPermissions`.
    if (info.permissions !== undefined) patch.permissions = info.permissions;
    // Slow-mode metadata — the backend may surface either field
    // depending on whether `channelFull` carried it on the wire.
    if (typeof info.slowmode_seconds === 'number') patch.slowmode_seconds = info.slowmode_seconds;
    if (typeof info.slowmode_next_send_date === 'number') {
      patch.slowmode_next_send_date = info.slowmode_next_send_date;
    }
    // Keep the cached membership flag aligned with the freshly-resolved
    // `left` / `kicked` pair. Downstream consumers (context-menu) still
    // probe `is_participant` first; this keeps that path coherent.
    if (info.left === true || info.kicked === true) patch.is_participant = false;
    else if (info.left === false && info.kicked === false) patch.is_participant = true;
    Object.assign(this.currentDialog, patch);

    if (this.updateChatHeader) this.updateChatHeader(this.currentDialog);
    // Fresh entity info may flip the input gating (broadcast / banned
    // / slowmode / join state), so re-run the permission resolver
    // every time it lands.
    this.updateParticipationUI(this.currentDialog);

    document.dispatchEvent(
      new CustomEvent('chat-entity-info', { detail: { dialogId, info } })
    );

    // Custom-emoji reactions rendered before `get_entity_info`
    // resolved would have missed the inline `document` blobs cached
    // on `available_reactions[].document`. Re-patch every existing
    // strip so the placeholder upgrades to the real animation now
    // that the metadata is available. Strips without custom-emoji
    // chips are no-ops (`patchReactionsStrip` short-circuits on a
    // matching key).
    if (this.elements && this.elements.messagesList) {
      const items = this.elements.messagesList.querySelectorAll('.message-item[data-message-id]');
      items.forEach((item) => {
        const numericId = Number(item.dataset.messageId);
        if (!Number.isFinite(numericId)) return;
        const message = this.findMessageById(numericId);
        if (!message || !message.reactions) return;
        this.refreshMessageReactionsDom(message);
      });
    }

    // If the user is already hovering a bubble when entity info
    // lands, the strip was built from stale state (typically the
    // private-chat fallback). Re-run the show path so it picks up
    // the freshly-resolved `available_reactions` / banned-rights.
    if (this.quickReactions && this.quickReactions.activeItem) {
      this.quickReactions.show(this.quickReactions.activeItem);
    }
  },

  /**
   * Resolve the `available_reactions` block (see
   * `get_entity_info` in API.md). PMs / DMs are not exposed via the
   * call — fall back to `{type: 'all'}` so the picker still works.
   */
  getAvailableReactions(context = this.reactionContext()) {
    const info = context.entityInfo;
    if (info && info.available_reactions && typeof info.available_reactions === 'object') {
      return info.available_reactions;
    }
    // Private chats omit `available_reactions` because every standard
    // emoji is accepted by default. Surface the same `{type: 'all'}`
    // shape so the picker logic stays uniform.
    const dialog = context.dialog;
    const peerType = dialog && (dialog.type || dialog.peer_type || dialog.dialog_type);
    if (peerType === 'user' || peerType === 'bot' || peerType === 'private') {
      return { type: 'all', allow_user_reactions: true };
    }
    return null;
  },

  /**
   * Look up a message currently held in `messageGroups` by id.
   * Returns `null` when the message has scrolled out of the
   * in-memory window or was never loaded.
   */
  findMessageById(messageId) {
    if (messageId == null || !Array.isArray(this.messageGroups)) return null;
    const numericId = Number(messageId);
    for (const group of this.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      for (const msg of group.messages) {
        if (msg && (msg.id === numericId || String(msg.id) === String(messageId))) {
          return msg;
        }
      }
    }
    return null;
  },

  /**
   * Replace the reactions summary on a message and surgically patch
   * its chip strip in the DOM. We deliberately avoid `updateSection`
   * here — that path rewrites every bubble in the date group via
   * `innerHTML`, which would re-render the surrounding messages on
   * every reaction toggle (flicker, lost focus, image re-decode).
   * No-op when the message has scrolled out of the in-memory
   * window; the next `parse_messages` page will carry the fresh
   * counts.
   */
  applyReactionsPatch(messageId, reactions) {
    if (messageId == null) return;
    const numericId = Number(messageId);
    for (const group of this.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      const idx = group.messages.findIndex(
        (m) => m && (m.id === numericId || String(m.id) === String(messageId))
      );
      if (idx !== -1) {
        const updated = Object.assign({}, group.messages[idx], { reactions });
        group.messages[idx] = updated;
        this.refreshMessageReactionsDom(updated);
        // If the hover-reaction strip is open on this exact message,
        // the `reactions_limit` gate may have flipped (a unique
        // reaction was added or cleared). Re-run the show path so
        // the picker stays in sync with the message-level state.
        if (this.quickReactions) this.quickReactions.refresh(numericId);
        return;
      }
    }
  },

  /**
   * Replace just the `.message-reactions` strip inside a single
   * bubble. Surrounding nodes (text, media, meta, sibling bubbles)
   * are untouched. Handles the three transitions cleanly:
   *   - reactions added       → strip didn't exist, insert before meta
   *   - reactions changed     → strip exists, swap node in place
   *   - reactions all cleared → strip exists, drop from DOM
   */
  refreshMessageReactionsDom(message) {
    if (!message || message.id == null) return;
    if (!this.elements || !this.elements.messagesList) return;

    const node = this.elements.messagesList.querySelector(
      `.message-item[data-message-id="${message.id}"]`
    );
    if (!node) return;

    const body = node.querySelector('.message-bubble > .message-body');
    if (!body) return;

    const entries = MessageRenderer.collectReactionEntries(message);
    const existing = body.querySelector(':scope > .message-reactions');

    if (!entries.length) {
      if (existing) {
        // Tear down any Lottie players hosted in custom-emoji chips
        // before detaching the strip so their raf hooks stop firing.
        if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.destroy) {
          existing.querySelectorAll('.custom-emoji-host').forEach((host) =>
            CustomEmojiRenderer.destroy(host)
          );
        }
        existing.remove();
      }
      return;
    }

    if (existing) {
      // In-place patch: keeps the emoji `<img>` nodes mounted so the
      // browser never re-decodes their bytes — only the count text
      // and `chosen` modifier change on the toggled chip, the rest of
      // the strip stays untouched.
      MessageRenderer.patchReactionsStrip(existing, message);
      return;
    }

    const fresh = MessageRenderer.createReactionsStrip(message);
    if (!fresh) return;
    // Insert in the slot `createMessageBody` would have used: right
    // before `.message-meta` so the chip row sits between the
    // message content and the time.
    const meta = body.querySelector(':scope > .message-meta');
    if (meta) {
      body.insertBefore(fresh, meta);
    } else {
      body.appendChild(fresh);
    }
  },

  /**
   * Load initial messages for dialog
   */
  async loadInitialMessages(dialogId) {
    if (!dialogId) return;
    const viewToken = this.viewToken;

    this.clearMessagesState();
    this.isLoading = true;
    // A fresh timeline: what arrives until it is drawn waits for it.
    this.isInitialized = false;
    this.showLoading(true);

    try {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (!currentAccount || !currentAccount.session_id) throw new Error('No active session');

      // Opening a dialog implicitly marks its history as read on the
      // backend — keep the client and server inboxes in sync.
      const response = await WebSocketManager.parseMessages(currentAccount.session_id, dialogId, {
        limit: this.config.messageLoadBatchSize,
        mark_read: true,
      });

      // Drop the response if the active dialog has changed (or was
      // closed) while the round-trip was in flight — otherwise the
      // stale messages would render on top of the new dialog.
      if (!this.isCurrentView(dialogId, viewToken)) {
        console.log('🚫 loadInitialMessages: dialog changed, dropping response');
        return;
      }

      // Reflect the server-side read state in the dialogs list
      // immediately so the unread badge clears without waiting for the
      // next `get_dialogs` poll.
      if (typeof DialogsComponent !== 'undefined' && DialogsComponent.markDialogAsRead) {
        DialogsComponent.markDialogAsRead(dialogId);
      }

      const messages = ChatManager.extractMessages(response);

      if (messages.length === 0) {
        // An empty chat is a timeline too: what is sent or received next
        // appears in it (a bot's chat before START, a new contact).
        this.processEmptyHistory();
        if (typeof BotComposer !== 'undefined') BotComposer.onHistoryLoaded(true);
        this.flushPendingArrivals();
        return;
      }

      // Process messages into date groups
      this.processInitialMessages(messages);
      if (typeof BotComposer !== 'undefined') BotComposer.onHistoryLoaded(false);
      this.flushPendingArrivals();
      this.notifyBotComposer();

      // The open read everything up to the tail: nothing below it is
      // reported again. The slice's read marks set the ✓✓ line.
      ReadSync.noteRead(currentAccount.id, dialogId, this.newestMessageId);
      this.applyDialogMarks(response, dialogId);

      // No messages-loaded event: the dialogs are updated
      // synchronously in dialogs.js
    } catch (error) {
      console.error('❌ Failed to load initial messages:', error);
      this.showErrorState(error);
    } finally {
      // A newer view owns the loading state now.
      if (viewToken === this.viewToken) {
        this.isLoading = false;
        this.showLoading(false);
      }
    }
  },

  /**
   * The open dialog has no history: an empty timeline, ready for the first
   * message to be appended, with the empty state shown until it is.
   */
  processEmptyHistory() {
    this.oldestMessageId = null;
    this.newestMessageId = null;
    this.hasMoreMessages = false;
    this.hasMoreNewerMessages = false;
    this.messageGroups = [];
    this.isInitialized = true;
    if (this.scroller) this.scroller.setSections([]);
    this.showEmptyState();
  },

  /**
   * Append what arrived while the first slice was loading. A message the
   * slice already holds is skipped, and so is the optimistic bubble of a
   * send the slice already brought back.
   */
  flushPendingArrivals() {
    const arrivals = this.pendingArrivals;
    this.pendingArrivals = [];
    arrivals.forEach((message) => {
      if (!message) return;
      const sentIds = Array.isArray(message.awaiting_msg_ids) ? message.awaiting_msg_ids : [];
      if (sentIds.some((id) => this.messageHasId(id))) return;
      if (this.messageHasId(message.id)) return;
      this.addNewMessage(message);
      if (sentIds.length) this.reconcileSent(message.id, sentIds, { dialogId: this.currentDialog && this.currentDialog.id });
    });
  },

  /**
   * Take in the first messages of a chat
   * @param {Array} messages - Messages
   */
  processInitialMessages(messages) {
    // Sort the messages by date
    const sortedMessages = [...messages].sort(MessageProcessor.inOrder);

    // Set the bounds of the loaded messages
    this.oldestMessageId = sortedMessages[0].id;
    this.newestMessageId = sortedMessages[sortedMessages.length - 1].id;
    // Always assume more history is available until the server proves
    // otherwise by returning an empty `parse_messages` slice. Comparing
    // against the configured batch size is unreliable: private chats
    // and channels routinely return fewer than 50 messages on the
    // first load (server-side filtering, end-of-window, deleted
    // entries, etc.), and the old check would lock the dialog into
    // "no more history" before the user ever scrolled.
    this.hasMoreMessages = true;
    // Initial load anchors at the dialog tail, so there is nothing
    // newer to fetch.
    this.hasMoreNewerMessages = false;

    // Set the initialised flag *before* `setSections` so the boundary
    // observer's first asynchronous fire (which can happen the moment
    // we observe the new top sentinel) finds `isInitialized === true`
    // and is allowed to call into `loadOlderMessages` straight away.
    this.isInitialized = true;

    this.clearMessagesState();

    // Group the messages by date
    const dateGroups = this.groupMessagesByDate(sortedMessages);
    this.messageGroups = dateGroups;

    // Set the sections and go to the bottom
    this.scroller.setSections(dateGroups);

    // To the bottom at once, no animation
    this.scroller.scrollToBottom(false);

    // No periodic updates from here:
    // dialogs.js runs them

    console.log(`✅ Loaded ${sortedMessages.length} initial messages in ${dateGroups.length} date groups`);
  },

  /**
   * Set all sections (replaces what was there)
   * @param {Array} sections - Sections
   */
  setSections(sections) {
    this.clearAll();
    this.sections = [...sections];

    // Dates seen so far, so separators do not repeat
    const seenTimestamps = new Set();

    this.sections.forEach((section) => {
      // Only the first section of a date shows its separator
      const showSeparator = section.timestamp && !seenTimestamps.has(section.timestamp);

      const element = this.createSectionElement(section, showSeparator);
      this.sectionElements.set(section.id, element);
      this.container.appendChild(element);

      this.intersectionObserver.observe(element);
      this.resizeObserver.observe(element);

      if (section.timestamp) {
        seenTimestamps.add(section.timestamp);
      }
    });

    this.addBoundaryElements();

    // Initialise on the next tick, once the DOM has settled
    setTimeout(() => {
      this.scheduleUpdate('initial-load');
      this.scheduleBufferUpdate();
    }, 100);
  },

  /**
   * Group messages by date, existing groups included
   * @param {Array} messages - Messages
   * @param {Array} existingGroups - Existing groups (optional)
   * @returns {Array} Date groups
   */
  groupMessagesByDate(messages, existingGroups = []) {
    const groups = [];
    const messagesByDate = new Map();

    // Existing groups first
    existingGroups.forEach((group) => {
      if (group.timestamp && group.messages) {
        if (!messagesByDate.has(group.timestamp)) {
          messagesByDate.set(group.timestamp, []);
        }
        messagesByDate.get(group.timestamp).push(...group.messages);
      }
    });

    // Then the new messages
    messages.forEach((message) => {
      const messageDate = new Date(message.date * 1000);
      const dayTimestamp = this.getDateTimestamp(messageDate);

      if (!messagesByDate.has(dayTimestamp)) {
        messagesByDate.set(dayTimestamp, []);
      }
      messagesByDate.get(dayTimestamp).push(message);
    });

    // Create the date groups
    messagesByDate.forEach((dateMessages, timestamp) => {
      // Sort the messages of a group by time
      const sortedMessages = dateMessages.sort(MessageProcessor.inOrder);

      groups.push({
        id: `date-group-${timestamp}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        timestamp: timestamp,
        messages: sortedMessages,
      });
    });

    // Sort the groups by date
    return groups.sort((a, b) => a.timestamp - b.timestamp);
  },

  /**
   * Get timestamp for start of day
   */
  getDateTimestamp(date) {
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    return dayStart.getTime();
  },

  /**
   * Day-start timestamp of a date group. Groups always carry
   * `timestamp`; the `date` fallback covers legacy group objects
   * built before the label became timestamp-derived.
   */
  resolveGroupTimestamp(dateGroup) {
    if (!dateGroup) return null;
    if (dateGroup.timestamp) return dateGroup.timestamp;
    const parsed = DateFormatter.toDate(dateGroup.date);
    return parsed ? ChatManager.getDateTimestamp(parsed) : null;
  },

  /**
   * Load older messages
   */
  async loadOlderMessages() {
    if (this.isLoading || !this.hasMoreMessages || !this.currentDialog) {
      console.log('⏸️ Load older messages blocked:', {
        isLoading: this.isLoading,
        hasMoreMessages: this.hasMoreMessages,
        currentDialog: !!this.currentDialog,
      });
      return;
    }

    const expectedDialogId = this.currentDialog.id;
    const viewToken = this.viewToken;

    this.isLoading = true;
    this.showLoading(true);

    try {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (!currentAccount || !currentAccount.session_id) throw new Error('No active session');

      const offsetId = this.oldestMessageId || 0;

      console.log(`📚 Loading older messages from offset: ${offsetId}`);

      // Older-history paging — canonical "scroll up" form.
      //
      // `offset_id` is an *exclusive* upper bound on message id, so
      // the server returns only messages with `id < offset_id` in
      // newest→oldest order. The anchor itself is never echoed back,
      // which means no client-side dedup is strictly required.
      const response = await WebSocketManager.parseMessages(currentAccount.session_id, expectedDialogId, {
        limit: this.config.messageLoadBatchSize,
        offset_id: offsetId,
      });

      // Drop a stale response if the dialog changed mid-flight.
      if (!this.isCurrentView(expectedDialogId, viewToken)) {
        console.log('🚫 loadOlderMessages: dialog changed, dropping response');
        return;
      }

      this.applyDialogMarks(response, expectedDialogId);

      const olderMessages = ChatManager.extractMessages(response);

      console.log(`📥 Received ${olderMessages.length} older messages`);

      // Empty response is the canonical "history exhausted" signal —
      // the only condition that flips `hasMoreMessages` to false. A
      // partial batch (e.g. 23/50) just means the next slice may be
      // smaller; we keep paging until the server returns nothing.
      if (olderMessages.length === 0) {
        this.hasMoreMessages = false;
        console.log('📭 No more older messages available');
        return;
      }

      // Drop any standalone fragment bubbles that the server-coalesced
      // album in this slice supersedes (live updates that arrived
      // mid-flight before the full album was known).
      this.consolidateAlbumFragments(olderMessages);

      // Defensive dedup. The server's `offset_id` semantics already
      // excludes the anchor, but reconnects / overlapping polls can
      // still surface duplicates we've rendered. The known-ids set
      // covers both bubble ids and every album member id folded into
      // a coalesced bubble (`grouped_message_ids`), so a non-anchor
      // member resurfacing in a later slice resolves to its own
      // album. Two messages sharing media ids but with different
      // message ids are NOT duplicates — Telegram reuses photo refs
      // across separate sends, and the backend mints a fresh message
      // id for every distinct send event.
      const existingMessageIds = this.collectKnownMessageIds();

      const newMessages = olderMessages.filter(
        (msg) => !existingMessageIds.has(msg.id) && MessageProcessor.shouldDisplayMessage(msg)
      );

      if (newMessages.length === 0) {
        console.log('📭 All received messages already exist');
        return;
      }

      const sortedMessages = newMessages.sort(MessageProcessor.inOrder);

      // Update the lower boundary; keep `hasMoreMessages = true`
      // until the next request comes back empty.
      if (sortedMessages.length > 0) {
        this.oldestMessageId = sortedMessages[0].id;
      }

      // Group the new messages only
      const olderGroups = this.groupMessagesByDate(sortedMessages);

      console.log(`📅 Created ${olderGroups.length} date groups from older messages`);

      // Add at the start of the groups
      this.messageGroups.unshift(...olderGroups);

      // Prepend them in the scroller
      this.scroller.prependSections(olderGroups);
      this.notifyBotComposer();

      console.log(`✅ Successfully loaded ${newMessages.length} older messages`);
    } catch (error) {
      console.error('❌ Failed to load older messages:', error);
    } finally {
      // A newer view owns the loading state now.
      if (viewToken === this.viewToken) {
        this.isLoading = false;
        this.showLoading(false);
      }
    }

    // If the prepended slice didn't push the viewport away from the
    // top (e.g. fewer messages came back than the threshold zone, or
    // the user kept scrolling during the load), the next load won't
    // be triggered by a scroll event because the user is already
    // there. Re-arm by checking the scroller's at-top flag after a
    // frame and firing again. Each invocation goes back through the
    // same `isLoading` / `hasMoreMessages` guards so it can't loop
    // unbounded.
    requestAnimationFrame(() => {
      if (
        this.currentDialog &&
        this.isCurrentView(expectedDialogId, viewToken) &&
        this.scroller &&
        this.scroller.isAtTop &&
        this.hasMoreMessages &&
        !this.isLoading
      ) {
        this.loadOlderMessages();
      }
    });
  },

  /**
   * Scroll the chat to a specific message id, fetching a slice
   * around it if it's not currently in memory.
   *
   * Lookup ladder:
   *   1. Already in DOM     → scroll + flash.
   *   2. In `messageGroups` → restore the section, then flash.
   *   3. Otherwise          → fetch a slice centred on the target via
   *      `parse_messages` (`offset_id = target+1`, `add_offset = -limit/2`
   *      so the request walks both backward *and* forward), reset the
   *      view to the new window, then flash.
   *
   * Cross-dialog jumps (`options.dialogId`) hand control to
   * `DialogsComponent.setCurrentDialog` with a `jumpToMessageId`
   * marker so the dialog opens directly at the target slice instead
   * of loading the latest tail and immediately repositioning.
   *
   * Used by the inline reply-click handler, the in-chat search
   * results, and the global search results in the dialogs sidebar.
   */
  async jumpToMessage(messageId, options = {}) {
    const numericId = Number(messageId);
    if (!Number.isFinite(numericId) || numericId <= 0) return;

    // Cross-dialog jump: open the target dialog and let it bootstrap
    // straight into the centered slice (no wasteful tail-then-jump
    // round trip).
    const targetDialogId = options.dialogId != null ? Number(options.dialogId) : null;
    if (
      targetDialogId != null &&
      Number.isFinite(targetDialogId) &&
      (!this.currentDialog || Number(this.currentDialog.id) !== targetDialogId)
    ) {
      if (typeof DialogsComponent !== 'undefined' && DialogsComponent.setCurrentDialog) {
        DialogsComponent.setCurrentDialog(targetDialogId, { jumpToMessageId: numericId });
      }
      return;
    }

    if (!this.currentDialog) return;

    // Step 1: already in DOM.
    if (this.flashMessageInDom(numericId)) return;

    // Step 2: known to memory but virtualised out — restore its section
    // and the message item will rejoin the DOM.
    const group = this.messageGroups.find((g) => g.messages.some((m) => m.id === numericId));
    if (group && this.scroller && this.scroller.scrollToSection) {
      this.scroller.scrollToSection(group.id, 'auto');
      requestAnimationFrame(() => {
        if (!this.flashMessageInDom(numericId)) {
          // Section restoration is async — give the renderer one more frame.
          setTimeout(() => this.flashMessageInDom(numericId), 120);
        }
      });
      return;
    }

    // Step 3: fetch a window centred on the target and reset the view.
    await this.loadMessagesAroundId(numericId);
  },

  /**
   * Scroll a message currently mounted in the DOM into view, optionally
   * flashing it. Returns `true` when the node was found, `false`
   * otherwise — callers use the boolean to decide whether to fall
   * through to the slice-fetch path or keep polling.
   *
   * `options.behavior` controls the scroll style (default `'smooth'`).
   * Pass `'auto'` for an instant snap — useful immediately after
   * `setSections` to pre-empt the virtual scroller's buffer pass so
   * the target's section stays mounted.
   *
   * `options.flash` toggles the highlight pulse (default `true`).
   */
  flashMessageInDom(messageId, options = {}) {
    const node = document.querySelector(`.message-item[data-message-id="${messageId}"]`);
    if (!node) return false;
    node.scrollIntoView({ behavior: options.behavior || 'smooth', block: 'center' });
    if (options.flash !== false) {
      node.classList.add('message-flash');
      setTimeout(() => node.classList.remove('message-flash'), 1500);
    }
    return true;
  },

  /**
   * Fetch a slice of messages centred on `messageId` and reset the
   * view to that window. Shared by `jumpToMessage` (step 3) and the
   * dialogs sidebar's "open at message" entry point.
   *
   * The fetch leaves `hasMoreMessages` and `hasMoreNewerMessages`
   * both `true` so the boundary observers can extend the slice in
   * either direction. They get cleared the moment a boundary fetch
   * comes back empty, exactly as for the regular tail-anchored open.
   */
  async loadMessagesAroundId(messageId) {
    const numericId = Number(messageId);
    if (!Number.isFinite(numericId) || numericId <= 0) return;
    if (!this.currentDialog) return;
    if (this.isLoading) return;

    // Capture the dialog id we expect the response to belong to. If
    // the user switches dialogs (or opens a different jump target)
    // before the network round-trip finishes, the late response must
    // not paint over the new dialog's chat view.
    const expectedDialogId = this.currentDialog.id;
    const viewToken = this.viewToken;

    this.isLoading = true;
    this.showLoading(true);
    try {
      const account = AccountsComponent.getCurrentAccount();
      if (!account || !account.session_id) return;

      const limit = this.config.messageLoadBatchSize || 50;
      const half = Math.max(1, Math.floor(limit / 2));
      const response = await WebSocketManager.parseMessages(account.session_id, expectedDialogId, {
        limit,
        // `offset_id` is exclusive (start strictly *before* this id) —
        // bumping by 1 keeps the target itself inside the slice.
        offset_id: numericId + 1,
        // Negative `add_offset` walks forward from the anchor, so the
        // returned slice straddles the target instead of trailing it.
        add_offset: -half,
      });

      // Stale response — the user has moved on. Drop it silently.
      if (!this.isCurrentView(expectedDialogId, viewToken)) {
        console.log('🚫 loadMessagesAroundId: dialog changed, dropping response');
        return;
      }

      this.applyDialogMarks(response, expectedDialogId);

      const fetched = ChatManager.extractMessages(response);
      if (!fetched.length) {
        console.warn(`loadMessagesAroundId: empty slice around ${numericId}`);
        return;
      }

      const sorted = fetched
        .filter((m) => MessageProcessor.shouldDisplayMessage(m))
        .sort(MessageProcessor.inOrder);
      if (!sorted.length) return;

      this.messageGroups = this.groupMessagesByDate(sorted);
      this.oldestMessageId = sorted[0].id;
      this.newestMessageId = sorted[sorted.length - 1].id;
      // The window is bounded on neither side; both flags stay open
      // until the corresponding boundary fetch comes back empty.
      this.hasMoreMessages = true;
      this.hasMoreNewerMessages = true;
      this.isInitialized = true;

      this.scroller.setSections(this.messageGroups);
      this.notifyBotComposer();

      // Snap the viewport onto the target *before* the buffer pass
      // (scheduled for +100ms inside `setSections`) decides which
      // sections to virtualise. Without this, the container is at
      // `scrollTop=0` when buffering kicks in, so any section past
      // the buffer threshold gets replaced by a placeholder and the
      // polling lookup below would never find the target node.
      this.flashMessageInDom(numericId, { behavior: 'auto', flash: false });

      // The user is reading mid-history now — show the scroll-down
      // affordance so they can jump back to the live tail.
      this.showScrollDownButton();
    } catch (error) {
      console.error('❌ Failed to load messages around id:', error);
      return;
    } finally {
      // A newer view owns the loading state now.
      if (viewToken === this.viewToken) {
        this.isLoading = false;
        this.showLoading(false);
      }
    }

    // Refine the scroll once layout has fully settled (lazy emoji /
    // avatar images can shift heights after the initial snap). The
    // smooth scroll + flash here is the visible effect the user
    // perceives as the "jump".
    let attempts = 0;
    const maxAttempts = 12;
    const tick = () => {
      if (!this.isCurrentView(expectedDialogId, viewToken)) return;
      if (this.flashMessageInDom(numericId)) return;
      if (++attempts < maxAttempts) setTimeout(tick, 120);
    };
    setTimeout(tick, 120);
  },

  /**
   * Pull in newer messages above `newestMessageId`. Symmetric to
   * `loadOlderMessages`: triggered by the bottom-edge boundary
   * observer when `hasMoreNewerMessages` is set (i.e. the current
   * slice is not anchored at the dialog tail).
   *
   * The fetch combines `min_id` (lower-exclusive bound = current
   * newest id) with `offset_id = newestId + limit + 1` so the slice
   * is clamped to `(newestId, newestId + limit]` in newest-first
   * order. This keeps the returned chunk continuous with what's
   * already rendered — no risk of a "jump to dialog tail and miss
   * everything in between" gap that a bare `min_id` query would open
   * up when the dialog has a long tail of unloaded messages.
   */
  async loadNewerMessages() {
    if (this.isLoading || !this.hasMoreNewerMessages || !this.currentDialog) {
      return;
    }
    const anchor = this.newestMessageId;
    if (!anchor) {
      this.hasMoreNewerMessages = false;
      return;
    }

    const expectedDialogId = this.currentDialog.id;
    const viewToken = this.viewToken;

    this.isLoading = true;
    this.showLoading(true);

    try {
      const account = AccountsComponent.getCurrentAccount();
      if (!account || !account.session_id) throw new Error('No active session');

      const limit = this.config.messageLoadBatchSize;
      const response = await WebSocketManager.parseMessages(account.session_id, expectedDialogId, {
        limit,
        offset_id: anchor + limit + 1,
        min_id: anchor,
      });

      // Drop a stale response if the dialog changed mid-flight.
      if (!this.isCurrentView(expectedDialogId, viewToken)) {
        console.log('🚫 loadNewerMessages: dialog changed, dropping response');
        return;
      }

      this.applyDialogMarks(response, expectedDialogId);

      const newer = ChatManager.extractMessages(response);

      if (newer.length === 0) {
        // Dialog tail reached. Live updates can resume their normal
        // append flow now that there is nothing unseen between the
        // current slice and the live message stream.
        this.hasMoreNewerMessages = false;
        if (this.scroller && this.scroller.isAtBottom) {
          this.hideScrollDownButton();
        }
        return;
      }

      // Replace fragment bubbles with the full album records this
      // slice carries before the dedup pass runs.
      this.consolidateAlbumFragments(newer);

      const existingIds = this.collectKnownMessageIds();
      const fresh = newer.filter(
        (m) => !existingIds.has(m.id) && MessageProcessor.shouldDisplayMessage(m)
      );

      if (fresh.length === 0) return;

      const sorted = fresh.sort(MessageProcessor.inOrder);
      this.newestMessageId = sorted[sorted.length - 1].id;

      // Merge into the existing groups: append to the last group when
      // the date matches, otherwise emit a new section.
      const newSections = [];
      const newGroups = this.groupMessagesByDate(sorted);
      newGroups.forEach((group) => {
        const lastExisting = this.messageGroups[this.messageGroups.length - 1];
        if (lastExisting && lastExisting.timestamp === group.timestamp) {
          lastExisting.messages.push(...group.messages);
          lastExisting.messages.sort(MessageProcessor.inOrder);
          this.updateSection(lastExisting);
        } else {
          this.messageGroups.push(group);
          newSections.push(group);
        }
      });

      if (newSections.length) {
        this.scroller.appendSections(newSections, false);
      }
      this.notifyBotComposer();
    } catch (error) {
      console.error('❌ Failed to load newer messages:', error);
    } finally {
      // A newer view owns the loading state now.
      if (viewToken === this.viewToken) {
        this.isLoading = false;
        this.showLoading(false);
      }
    }

    // Re-arm if the user is still pinned at the bottom of the loaded
    // slice (the boundary observer might not fire again until the
    // user scrolls). The same `isLoading` / `hasMoreNewerMessages`
    // guards apply, so this can't loop unbounded.
    requestAnimationFrame(() => {
      if (
        this.currentDialog &&
        this.isCurrentView(expectedDialogId, viewToken) &&
        this.scroller &&
        this.scroller.isAtBottom &&
        this.hasMoreNewerMessages &&
        !this.isLoading
      ) {
        this.loadNewerMessages();
      }
    });
  },

  /**
   * Add a message that has just arrived
   * @param {Object} message - The message
   */
  addNewMessage(message) {
    if (!message) return;
    // The dialog's first slice is still on its way: the message joins the
    // timeline once that is drawn (`flushPendingArrivals`) instead of
    // being lost — a send right after opening a chat, a bot's answer to
    // /start.
    if (!this.isInitialized) {
      if (this.currentDialog && this.isLoading) this.pendingArrivals.push(message);
      return;
    }
    // The peer may have read it already (a read mark that came first).
    this.applyReadMark(message);

    // The current slice is anchored mid-history (post-jump) and we
    // do not have the messages between our `newestMessageId` and the
    // live tail. Appending the live message would punch a gap into
    // the rendered timeline. Bump the unread indicator instead and
    // let the scroll-down button (or the user scrolling) trigger
    // `loadNewerMessages` to fill the gap properly.
    if (this.hasMoreNewerMessages) {
      if (!message.out) this.incrementUnreadCount();
      this.showScrollDownButton();
      return;
    }

    // Replace any partial album fragments this consolidated message
    // supersedes — happens when individual album members rendered
    // first and the full anchor arrives later carrying every member
    // id under `grouped_message_ids`.
    if (
      message.grouped_id != null &&
      message.grouped_id !== '' &&
      Array.isArray(message.grouped_message_ids) &&
      message.grouped_message_ids.length > 1
    ) {
      this.consolidateAlbumFragments([message]);
    }

    // Duplicate guard. Match against album members too, so an
    // album-member id resurfacing through a delayed live frame after
    // the bubble has already been coalesced under a different anchor
    // does not spawn a sibling bubble.
    if (this.messageHasId(message.id)) {
      console.log(`📭 Message ${message.id} already exists, skipping duplicate`);
      return;
    }

    const messageDate = new Date(message.date * 1000);
    const messageDateTimestamp = this.getDateTimestamp(messageDate);

    // Find ALL groups of this date (there may be several)
    const dateGroups = this.messageGroups.filter((group) => group.timestamp === messageDateTimestamp);

    let targetGroup = null;

    if (dateGroups.length > 0) {
      // Find the group the message belongs to
      dateGroups.sort((a, b) => {
        const indexA = this.messageGroups.findIndex((g) => g.id === a.id);
        const indexB = this.messageGroups.findIndex((g) => g.id === b.id);
        return indexA - indexB;
      });

      // Check every group of this date
      for (let i = dateGroups.length - 1; i >= 0; i--) {
        const group = dateGroups[i];
        if (group.messages.length > 0) {
          const lastMessageInGroup = group.messages[group.messages.length - 1];
          if (message.date >= lastMessageInGroup.date) {
            targetGroup = group;
            break;
          }
        }
      }

      // No group fits: take the last one
      if (!targetGroup) {
        targetGroup = dateGroups[dateGroups.length - 1];
      }
    } else {
      // Create a group for this date
      targetGroup = {
        id: `group-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        date: messageDate,
        timestamp: messageDateTimestamp,
        messages: [],
      };

      // Insert the group in its place
      let insertIndex = this.messageGroups.length;
      for (let i = 0; i < this.messageGroups.length; i++) {
        if (this.messageGroups[i].timestamp > messageDateTimestamp) {
          insertIndex = i;
          break;
        }
      }

      this.messageGroups.splice(insertIndex, 0, targetGroup);
    }

    // Add the message to the group
    targetGroup.messages.push(message);

    // Update the id of the last message
    if (!this.newestMessageId || message.id > this.newestMessageId) {
      this.newestMessageId = message.id;
    }

    // Incremental insert: append a single message-item to the existing
    // section's DOM rather than rebuilding it via `updateSection`. The
    // full rebuild swaps `innerHTML`, which destroys every sibling
    // bubble — including its `<img>` decoded buffers — and re-arms the
    // media observer, so unrelated media tiles flash through a
    // re-fetch each time a live update lands. `appendMessageToLiveSection`
    // touches only the new bubble and the immediate neighbor's
    // last-in-group class, leaving the rest of the section untouched.
    this.appendMessageToLiveSection(targetGroup, message);

    console.log(`📨 Added message ${message.id} to group ${targetGroup.id}`);

    // The message may bring (or take away) a bot's reply keyboard.
    this.notifyBotComposer();

    // Whether to scroll along
    const shouldAutoScroll = this.scroller?.isAtBottom;
    // Our own messages are never unread. Someone else's is read only when
    // the user can see it — the same verdict the dialog list asks for
    // (`seesArrivalIn`), so its row never shows a count the chat clears.
    const incoming = !message.out;
    const seenOnArrival = this.seesArrivalIn(this.currentDialog && this.currentDialog.id);

    if (incoming && !seenOnArrival) {
      this.incrementUnreadCount();
      this.markArrivalUnread(message.id);
      if (!shouldAutoScroll) this.showScrollDownButton();
    }

    if (shouldAutoScroll) {
      setTimeout(() => {
        this.scroller.scrollToBottom(true);
        if (incoming && seenOnArrival) this.markTailAsRead();
      }, 100);
    }
  },

  /**
   * Flag a freshly arrived message as unread and watch it: it is read once
   * the user actually looks at it (`handleUnreadMessageVisibility`, or
   * `checkVisibleUnreadMessages` when the window becomes active again).
   */
  markArrivalUnread(messageId) {
    setTimeout(() => {
      const messageElement = this.elements.messagesList?.querySelector(`[data-message-id="${messageId}"]`);
      if (!messageElement) return;
      messageElement.classList.add('unread-message', 'new-message');
      // Watch its visibility a little later, once the DOM has settled
      setTimeout(() => {
        if (this.unreadMessageObserver && messageElement.classList.contains('unread-message')) {
          this.unreadMessageObserver.observe(messageElement);
        }
      }, 200);
    }, 100);
  },

  /**
   * Update a section after its messages changed
   * @param {Object} dateGroup - Messages of one date
   */
  updateSection(dateGroup) {
    const element = this.scroller.sectionElements.get(dateGroup.id);
    if (!element) return;

    // Remember which messages are unread
    const observedMessages = new Map();
    const unreadMessages = element.querySelectorAll('.message-item.unread-message');

    unreadMessages.forEach((msg) => {
      const messageId = msg.dataset.messageId;
      if (messageId) {
        observedMessages.set(messageId, {
          isUnread: true,
          hasNewUpdate: msg.classList.contains('new-update'),
        });

        // Clear the read timers
        if (msg.dataset.readTimer) {
          clearTimeout(msg.dataset.readTimer);
          delete msg.dataset.readTimer;
        }

        // Stop observing for now
        this.unreadMessageObserver?.unobserve(msg);
      }
    });

    // Whether this section needs a date separator
    const sectionIndex = this.messageGroups.findIndex((group) => group.id === dateGroup.id);
    const isFirstSectionWithThisDate =
      sectionIndex === 0 || this.messageGroups[sectionIndex - 1].timestamp !== dateGroup.timestamp;

    // Create the new element of the section
    const newElement = MessageRenderer.createDateSection(dateGroup, isFirstSectionWithThisDate);

    // Copy the attributes
    newElement.className = element.className;
    newElement.dataset.sectionId = element.dataset.sectionId;

    // Update the dataset
    if (dateGroup.timestamp) {
      newElement.dataset.dateTimestamp = dateGroup.timestamp;
    }

    // Replace the contents
    element.innerHTML = newElement.innerHTML;

    // Track the unread messages again
    setTimeout(() => {
      const messageElements = element.querySelectorAll('.message-item');

      messageElements.forEach((msgElement) => {
        const messageId = msgElement.dataset.messageId;
        const messageData = observedMessages.get(messageId);

        if (messageData && messageData.isUnread) {
          // Restore the unread state
          msgElement.classList.add('unread-message');

          if (messageData.hasNewUpdate) {
            msgElement.classList.add('new-update');
          }

          // Observe again
          setTimeout(() => {
            if (this.unreadMessageObserver && msgElement.classList.contains('unread-message')) {
              this.unreadMessageObserver.observe(msgElement);
            }
          }, 100);
        }
      });
    }, 50);

    // Observe the sizes again
    if (this.scroller.resizeObserver) {
      this.scroller.resizeObserver.unobserve(element);
      this.scroller.resizeObserver.observe(element);
    }

    // Schedule an update of the separators
    setTimeout(() => {
      this.scroller.updateDateSeparatorVisibility();
    }, 100);
  },

  /**
   * Append a single message bubble into an existing section without
   * rebuilding the whole section. Preserves every sibling bubble's
   * live DOM (and its decoded `<img>` buffers), so unrelated media
   * tiles do not flicker through a re-fetch when a live update lands.
   *
   * Three section states:
   *   - Mounted (live `<section>` in the scroll container): walks the
   *     last `bubbles-group`, decides whether the new message joins
   *     the current chunk (same author, ≤5 min apart, chunk size
   *     under 20, same forwarded origin) or starts a new chunk, and
   *     mutates only the affected nodes.
   *   - Buffered (placeholder in DOM, innerHTML stashed in
   *     `bufferedSections`): re-serialises the section's HTML into
   *     the buffer so the cached snapshot reflects the new message
   *     on restore.
   *   - Never mounted (brand-new date group from a midnight crossing):
   *     hands off to `scroller.appendSections` so the section is
   *     registered with the virtualiser the same way as a paged-in
   *     section would be.
   */
  appendMessageToLiveSection(group, message) {
    if (!group || !message) return;
    const scroller = this.scroller;
    if (!scroller) return;

    this.clearMessagesState();

    const sectionElement = scroller.sectionElements.get(group.id);

    if (!sectionElement) {
      // Brand-new section — register with the virtual scroller so it
      // gets observer wiring, boundary insertion, and position tracking.
      scroller.appendSections([group], false);
      return;
    }

    if (sectionElement.dataset && sectionElement.dataset.buffered === 'true') {
      this.refreshBufferedSectionHtml(group);
      return;
    }

    const lastBubblesGroup = sectionElement.querySelector(':scope > .bubbles-group:last-of-type');
    const previousMessage =
      group.messages.length >= 2 ? group.messages[group.messages.length - 2] : null;
    const canJoin = !!(
      lastBubblesGroup &&
      previousMessage &&
      this.canChunkWith(previousMessage, message) &&
      (parseInt(lastBubblesGroup.dataset.messageCount || '0', 10) || 0) < 20
    );

    if (canJoin) {
      const hasAvatar = lastBubblesGroup.classList.contains('has-avatar');
      const count = parseInt(lastBubblesGroup.dataset.messageCount || '0', 10) || 0;

      const previousLast = lastBubblesGroup.querySelector(
        ':scope > .message-item.message-last-in-group'
      );
      if (previousLast) previousLast.classList.remove('message-last-in-group');

      const isLastChunk = lastBubblesGroup.classList.contains('bubbles-group-last');
      const newItem = MessageRenderer.createMessageElement(
        message,
        count,
        count + 1,
        0,
        isLastChunk,
        hasAvatar
      );
      newItem.classList.remove('message-first-in-group');
      newItem.classList.add('message-last-in-group');
      lastBubblesGroup.appendChild(newItem);
      lastBubblesGroup.dataset.messageCount = String(count + 1);
    } else {
      // New chunk: demote the prior tail group's `bubbles-group-last`
      // and append a fresh chunk carrying just this message.
      if (lastBubblesGroup) {
        lastBubblesGroup.classList.remove('bubbles-group-last');
      }
      const newGroupEl = MessageRenderer.createBubblesGroup([message], 1, 2);
      newGroupEl.classList.remove('bubbles-group-first');
      newGroupEl.classList.add('bubbles-group-last');
      sectionElement.appendChild(newGroupEl);
    }

    // Update the section-level counter and re-arm the resize observer
    // so the scroller picks up the height delta on the next frame.
    sectionElement.dataset.messageCount = String(group.messages.length);
    if (scroller.resizeObserver) {
      scroller.resizeObserver.unobserve(sectionElement);
      scroller.resizeObserver.observe(sectionElement);
    }

    // Date-separator visibility may shift if this is the first message
    // in a new date group (the section was created earlier with no
    // separator). One scheduled pass covers the new layout.
    scroller.scheduleUpdate('message-appended');
  },

  /**
   * Apply the chunking rules from `groupConsecutiveMessages` to a
   * pair of messages so the incremental insert path can decide
   * whether the new bubble joins the trailing chunk or starts a fresh
   * one. Mirrors the renderer exactly — same author, within 5
   * minutes, same forwarded origin. Chunk-size cap is checked by the
   * caller (the rendered count lives on the DOM dataset).
   */
  canChunkWith(prev, next) {
    if (!prev || !next) return false;
    const prevUser = prev.sender ? prev.sender.id : prev.out ? 'self' : 'unknown';
    const nextUser = next.sender ? next.sender.id : next.out ? 'self' : 'unknown';
    if (prevUser !== nextUser) return false;
    const minutes = (next.date - prev.date) / 60;
    if (minutes > 5) return false;
    return (
      MessageRenderer.forwardedGroupKey(prev) ===
      MessageRenderer.forwardedGroupKey(next)
    );
  },

  /**
   * Refresh the cached HTML of a buffered section so it reflects the
   * current data model. Buffered sections live in the scroller as a
   * placeholder + a stashed `innerHTML` string; without this hook a
   * live update against a section the user scrolled past would resurface
   * as stale content on the next restore.
   */
  refreshBufferedSectionHtml(group) {
    const buf = this.scroller.bufferedSections.get(group.id);
    if (!buf) return;
    const sectionIndex = this.messageGroups.findIndex((g) => g.id === group.id);
    const isFirstWithDate =
      sectionIndex <= 0 ||
      this.messageGroups[sectionIndex - 1].timestamp !== group.timestamp;
    const fresh = MessageRenderer.createDateSection(group, isFirstWithDate);
    buf.innerHTML = fresh.innerHTML;
  },

  /**
   * Detach a set of `.message-item` nodes from the live DOM and
   * rebalance the chunk/section structure around them. Reserved for
   * deletions — call after the disintegrate animation has cleared so
   * the user does not see the layout snap underneath the overlay.
   *
   * For each removed item:
   *   - drop the node;
   *   - if the parent `.bubbles-group` is now empty, drop it too;
   *   - otherwise refresh `data-message-count` and the
   *     `message-first-in-group` / `message-last-in-group` flags on
   *     the surviving siblings.
   *
   * Once all chunks of a section have been rebalanced, refresh
   * `bubbles-group-first` / `bubbles-group-last` on the section's
   * children. Returns the set of section elements that were emptied
   * by the removal so the caller can run scroller-side cleanup.
   */
  removeMessageItemElements(nodes) {
    if (!nodes || !nodes.length) return new Set();
    const sectionsTouched = new Set();
    const groupsTouched = new Set();

    nodes.forEach((node) => {
      const bubblesGroup = node.parentNode && node.parentNode.classList && node.parentNode.classList.contains('bubbles-group')
        ? node.parentNode
        : node.closest('.bubbles-group');
      const section = node.closest('.bubbles-date-group');
      try {
        node.remove();
      } catch (_) {
        /* already detached */
      }
      if (bubblesGroup) groupsTouched.add(bubblesGroup);
      if (section) sectionsTouched.add(section);
    });

    groupsTouched.forEach((bubblesGroup) => {
      if (!bubblesGroup.isConnected) return;
      const remaining = bubblesGroup.querySelectorAll(':scope > .message-item');
      if (remaining.length === 0) {
        bubblesGroup.remove();
        return;
      }
      bubblesGroup.dataset.messageCount = String(remaining.length);
      remaining.forEach((item, index) => {
        item.classList.toggle('message-first-in-group', index === 0);
        item.classList.toggle('message-last-in-group', index === remaining.length - 1);
      });
    });

    const emptiedSections = new Set();
    sectionsTouched.forEach((section) => {
      if (!section.isConnected) return;
      const groups = section.querySelectorAll(':scope > .bubbles-group');
      if (groups.length === 0) {
        emptiedSections.add(section);
        return;
      }
      groups.forEach((group, index) => {
        group.classList.toggle('bubbles-group-first', index === 0);
        group.classList.toggle('bubbles-group-last', index === groups.length - 1);
      });
      section.dataset.messageCount = String(
        section.querySelectorAll(':scope .message-item').length
      );
    });

    return emptiedSections;
  },

  /**
   * Tear down a section that no longer carries any messages: stop the
   * intersection/resize observers, drop it from the scroller's
   * bookkeeping maps, and remove its DOM node. Mirrors the inverse of
   * `appendSections`.
   */
  detachSectionFromScroller(sectionId) {
    const scroller = this.scroller;
    if (!scroller) return;
    const element = scroller.sectionElements.get(sectionId);
    if (element) {
      if (scroller.intersectionObserver) scroller.intersectionObserver.unobserve(element);
      if (scroller.resizeObserver) scroller.resizeObserver.unobserve(element);
      if (element.parentNode) element.parentNode.removeChild(element);
    }
    scroller.sectionElements.delete(sectionId);
    scroller.sectionPositions.delete(sectionId);
    scroller.visibleSections.delete(sectionId);
    scroller.bufferedSections.delete(sectionId);
    const idx = scroller.sections.findIndex((s) => s.id === sectionId);
    if (idx !== -1) scroller.sections.splice(idx, 1);
  },

  /**
   * Handle user scroll events
   */
  handleUserScrollUp() {
    if (!this.scroller.isAtBottom) {
      this.showScrollDownButton();
    }

    // Check the unread messages in view while scrolling up
    this.checkVisibleUnreadMessages();
  },

  handleUserScrollDown() {
    // Check the unread messages in view while scrolling down
    this.checkVisibleUnreadMessages();

    // The "bottom" the scroller sees is the bottom of the rendered
    // slice, not necessarily the dialog tail. When more newer
    // messages are still pending we keep the affordance visible and
    // skip the read-mark — the user is mid-history, not caught up.
    // A scroll the window did not see (an auto-scroll to a message that
    // arrived in the background) reads nothing.
    if (this.scroller.isAtBottom && !this.hasMoreNewerMessages && ReadSync.isWindowActive()) {
      // The bottom is reached: reset the counter
      this.resetUnreadCount();
      this.hideScrollDownButton();
      this.markTailAsRead();
    }
  },

  /**
   * Find the groups of a date
   * @param {number} timestamp - Start of the day
   * @returns {Array} Groups of this date
   */
  getGroupsForDate(timestamp) {
    return this.messageGroups.filter((group) => group.timestamp === timestamp);
  },

  /**
   * The last group of a date
   * @param {number} timestamp - Start of the day
   * @returns {Object|null} The last group of the date, or null
   */
  getLastGroupForDate(timestamp) {
    const dateGroups = this.getGroupsForDate(timestamp);

    if (dateGroups.length === 0) {
      return null;
    }

    // Sort the groups by their position in the main list
    dateGroups.sort((a, b) => {
      const indexA = this.messageGroups.findIndex((g) => g.id === a.id);
      const indexB = this.messageGroups.findIndex((g) => g.id === b.id);
      return indexA - indexB;
    });

    return dateGroups[dateGroups.length - 1];
  },

  /**
   * Read the unread messages that are on screen now — on scroll, and when
   * the user comes back to the window. At least 70% of a message must
   * show; nothing is read while the window is hidden or unfocused.
   */
  checkVisibleUnreadMessages() {
    if (!this.elements.messagesList || this.unreadCount <= 0) return;
    if (!ReadSync.isWindowActive()) return;

    const unreadMessages = this.elements.messagesList.querySelectorAll('.message-item.unread-message');
    let maxVisibleMessageId = 0;

    unreadMessages.forEach((messageElement) => {
      const messageId = Number(messageElement.dataset.messageId);
      if (!Number.isFinite(messageId) || this.visibleUnreadMessages.has(String(messageId))) return;
      if (this.visibleShare(messageElement) < 0.7) return;
      this.markSingleMessageAsRead(messageElement, String(messageId));
      if (messageId > maxVisibleMessageId) maxVisibleMessageId = messageId;
    });

    if (maxVisibleMessageId > 0) {
      this.updateUnreadCountDisplay();
      if (this.unreadCount === 0) this.hideScrollDownButton();
      this.reportSeen(maxVisibleMessageId);
    }
  },

  /**
   * Unread count management
   */
  incrementUnreadCount() {
    this.unreadCount++;

    // Cap the number so the badge does not overflow
    if (this.unreadCount > 999) {
      this.unreadCount = 999;
    }

    this.updateUnreadCountDisplay();
    console.log(`📬 Unread count increased to: ${this.unreadCount}`);
  },

  resetUnreadCount() {
    const previousCount = this.unreadCount;
    this.unreadCount = 0;
    this.visibleUnreadMessages.clear();

    console.log(`📖 Reset unread count from ${previousCount} to 0`);

    // Clear the unread marks in the DOM
    const unreadMessages = this.elements.messagesList?.querySelectorAll(
      '.message-item.unread-message, .message-item.new-message'
    );

    unreadMessages?.forEach((msg) => {
      const messageId = msg.dataset.messageId;

      // Clear the read timers
      if (msg.dataset.readTimer) {
        clearTimeout(msg.dataset.readTimer);
        delete msg.dataset.readTimer;
      }

      // Remove the classes
      msg.classList.remove('unread-message', 'new-message');

      // Stop observing
      if (this.unreadMessageObserver) {
        this.unreadMessageObserver.unobserve(msg);
      }

      // Add to the read ones
      if (messageId) {
        this.visibleUnreadMessages.add(messageId);
      }
    });

    this.updateUnreadCountDisplay();
  },

  updateUnreadCountDisplay() {
    if (!this.elements.unreadBadge) return;

    const badge = this.elements.unreadBadge;
    const previousCount = parseInt(badge.textContent) || 0;
    const currentCount = Math.max(0, this.unreadCount);

    if (currentCount > 0) {
      let displayCount;

      if (currentCount > 999) {
        displayCount = '999+';
      } else if (currentCount > 99) {
        displayCount = '99+';
      } else {
        displayCount = currentCount.toString();
      }

      // Animate the change of the counter
      if (previousCount !== currentCount && previousCount > 0) {
        badge.classList.add('count-updating');

        setTimeout(() => {
          badge.textContent = displayCount;
          badge.classList.remove('count-updating', 'hidden');

          // Pulse only when it grows
          if (currentCount > previousCount) {
            badge.classList.add('count-pulse');
            setTimeout(() => {
              badge.classList.remove('count-pulse');
            }, 600);
          }
        }, 150);
      } else {
        badge.textContent = displayCount;
        badge.classList.remove('hidden');

        // Animation for new messages
        if (currentCount > previousCount) {
          badge.classList.add('count-pulse');
          setTimeout(() => {
            badge.classList.remove('count-pulse');
          }, 600);
        }
      }
    } else {
      // Fade the badge out
      badge.classList.add('count-updating');
      setTimeout(() => {
        badge.classList.add('hidden');
        badge.classList.remove('count-updating');
        badge.textContent = '0';
      }, 150);
    }

    // Update the scroll button. The "at bottom" check
    // refers to the loaded slice; when newer history is still
    // pending the user is not actually caught up, so the button has
    // to stay even with a zero unread count.
    if (currentCount === 0 && this.scroller?.isAtBottom && !this.hasMoreNewerMessages) {
      this.hideScrollDownButton();
    } else if ((currentCount > 0 || this.hasMoreNewerMessages) && !this.scroller?.isAtBottom) {
      this.showScrollDownButton();
    }
  },

  /**
   * Show/hide scroll down button
   */
  showScrollDownButton() {
    if (this.elements.scrollDownBtn) {
      this.elements.scrollDownBtn.classList.remove('invisible');
    }
  },

  hideScrollDownButton() {
    if (this.elements.scrollDownBtn) {
      this.elements.scrollDownBtn.classList.add('invisible');
    }
  },

  /**
   * Loading state management
   */
  showLoading(show) {
    if (this.elements.loadingIndicator) {
      this.elements.loadingIndicator.style.display = show ? 'flex' : 'none';
    }
  },

  /**
   * Scroll to bottom
   */
  scrollToBottom() {
    if (this.scroller) {
      this.scroller.scrollToBottom(true);
    }
  },

  /**
   * The host the message-area placeholder states mount into. They are
   * rendered as an overlay on `messages-container` rather than inside
   * `messages-list`, because the list belongs to the virtual scroller —
   * anything injected there is wiped by the next `setSections` call.
   */
  getMessagesStateHost() {
    return this.elements ? this.elements.messagesContainer : null;
  },

  /**
   * Drop whichever placeholder state the message area is showing.
   * Called before any path that puts real content on screen.
   */
  clearMessagesState() {
    if (typeof StateView === 'undefined') return;
    const host = this.getMessagesStateHost();
    if (host) StateView.clear(host);
  },

  /**
   * Show the "conversation has no messages yet" state.
   */
  showEmptyState() {
    if (this.scroller) {
      this.scroller.clearAll();
    }
    if (typeof StateView === 'undefined') return;

    const host = this.getMessagesStateHost();
    if (!host) return;

    // An empty bot chat introduces the bot instead ("What can this bot do?").
    if (typeof BotComposer !== 'undefined' && BotComposer.renderIntro()) return;

    StateView.empty(host, {
      layout: 'overlay',
      icon: 'chat',
      titleKey: 'messages.no_messages',
      descriptionKey: 'messages.no_messages_hint',
    });
  },

  /**
   * Let the bot composer re-read the reply keyboard in force after the
   * loaded messages changed.
   */
  notifyBotComposer() {
    if (typeof BotComposer !== 'undefined') BotComposer.onMessagesChanged();
  },

  /**
   * Show the message-history failure state. Takes the thrown value (not
   * a pre-flattened string) so `ErrorPresenter` can classify it by code
   * and decide whether retrying is worth offering.
   */
  showErrorState(error) {
    if (this.scroller) {
      this.scroller.clearAll();
    }
    console.error('Error loading messages:', error);
    if (typeof StateView === 'undefined') return;

    const host = this.getMessagesStateHost();
    if (!host) return;

    const dialogId = this.currentDialog ? this.currentDialog.id : null;

    StateView.fromError(host, error, {
      layout: 'overlay',
      action: CONSTANTS.API_METHODS.PARSE_MESSAGES,
      titleKey: 'messages.load_failed',
      onRetry: dialogId ? () => this.loadInitialMessages(dialogId) : null,
    });
  },

  /**
   * Update chat header with new data
   */
  /**
   * Detects whether `dialog` is the current account's self-chat
   * (Saved Messages). Mirrors `DialogsComponent.isSelfDialog`.
   */
  /**
   * Whether `dialog` is the account's own chat (Saved Messages): the
   * server's `self` flag, or the peer being the account's Telegram id
   * (`tg_id` — `id` is the catalogue's).
   */
  isSelfDialog(dialog) {
    if (!dialog) return false;
    if (dialog.self === true || dialog.is_self === true) return true;
    const peerType = dialog.type || dialog.peer_type;
    if (peerType && peerType !== 'user' && peerType !== 'bot') return false;
    const account = AccountsComponent.getCurrentAccount();
    if (!account || account.tg_id == null) return false;
    const dialogId = dialog.id != null ? dialog.id : dialog.peer_id;
    return dialogId != null && Number(dialogId) === Number(account.tg_id);
  },

  updateChatHeader(dialog) {
    if (!dialog) return;

    const self = this.isSelfDialog(dialog);

    if (this.elements.chatInterface) {
      const dialogType = self ? 'saved' : dialog.type || dialog.dialog_type || dialog.peer_type || 'user';
      this.elements.chatInterface.setAttribute('data-dialog-type', dialogType);

      const isParticipant = this.isUserParticipant(dialog);
      this.elements.chatInterface.setAttribute('data-is-participant', isParticipant.toString());
    }

    if (this.elements.chatAvatar) {
      this.updateChatAvatar(dialog, self);
    }

    if (this.elements.chatTitle) {
      const rawTitle = self ? I18n.t('dialogs.saved_messages') : dialog.title || I18n.t('messages.unknown_title');
      const processedTitle =
        EmojiProcessor && EmojiProcessor.processTextForElement
          ? EmojiProcessor.processTextForElement(rawTitle, 'title')
          : rawTitle;
      this.elements.chatTitle.innerHTML = processedTitle;
    }

    if (this.elements.chatStatus) {
      this.updateChatStatus(dialog, self);
    }
  },

  updateChatAvatar(dialog, isSelf = false) {
    if (!this.elements.chatAvatar) return;

    // Story ring: the peer has active stories, and a click shows them.
    const ring =
      !isSelf && typeof StoriesComponent !== 'undefined'
        ? StoriesComponent.ringClasses(StoriesComponent.ringOf(dialog.peer_type, dialog.id))
        : '';
    this.elements.chatAvatar.className = 'chat-avatar' + ring;
    if (ring) {
      this.elements.chatAvatar.setAttribute('data-tooltip', I18n.t('stories.view'));
      this.elements.chatAvatar.setAttribute('role', 'button');
    } else {
      this.elements.chatAvatar.removeAttribute('data-tooltip');
      this.elements.chatAvatar.removeAttribute('role');
    }

    if (isSelf) {
      this.elements.chatAvatar.innerHTML =
        '<div class="avatar-initial chat-avatar-img avatar-saved" data-color="5">' +
        '<svg class="saved-messages-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
        '<path d="M5 6.2C5 5.07989 5 4.51984 5.21799 4.09202C5.40973 3.71569 5.71569 3.40973 6.09202 3.21799C6.51984 3 7.07989 3 8.2 3H15.8C16.9201 3 17.4802 3 17.908 3.21799C18.2843 3.40973 18.5903 3.71569 18.782 4.09202C19 4.51984 19 5.07989 19 6.2V21L12 16L5 21V6.2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round" fill="currentColor"/>' +
        '</svg></div>';
      return;
    }

    if (dialog.photo) {
      this.elements.chatAvatar.innerHTML = `<img src="${dialog.photo}" alt="${dialog.title}" class="chat-avatar-img">`;
    } else if (typeof AvatarGenerator !== 'undefined' && AvatarGenerator.generateHTML) {
      this.elements.chatAvatar.innerHTML = AvatarGenerator.generateHTML(dialog, 'chat-avatar-img');
    } else {
      const initials = dialog.title ? dialog.title.charAt(0).toUpperCase() : '?';
      this.elements.chatAvatar.innerHTML = `<div class="chat-avatar-img">${initials}</div>`;
    }
  },

  /**
   * `{key, params}` naming how many people a chat has, the way Telegram
   * words it: subscribers of a broadcast channel, members of a group —
   * in the plural form the count takes. `null` when the count is unknown.
   */
  participantsCountSpec(chat) {
    const count = chat ? Number(chat.participants_count) : 0;
    if (!count || count < 0) return null;
    const base = chat.type === 'channel' ? 'dialogs.subscriber_count' : 'dialogs.member_count';
    return {
      key: I18n.pluralKey(count, base),
      params: { count: I18n.formatNumber(count) },
    };
  },

  updateChatStatus(dialog, isSelf = false) {
    if (!this.elements.chatStatus) return;

    // Resolve to either a `{key, params}` spec (preferred — survives
    // language switches) or `{text}` for cases the i18n catalogue does
    // not cover.
    let spec = null;
    const isParticipant = this.isUserParticipant(dialog);

    if (isSelf) {
      spec = null;
    } else if (dialog.type === 'user') {
      if (dialog.status === 'online') {
        spec = { key: 'messages.online' };
      } else if (dialog.last_seen) {
        spec = {
          key: 'messages.last_seen',
          params: { time: Utils.formatRelativeTime(dialog.last_seen) },
        };
      }
    } else if (dialog.type === 'group' || dialog.type === 'channel' || dialog.type === 'supergroup') {
      if (!isParticipant) {
        spec = { key: 'chat.not_a_member' };
      } else {
        spec = this.participantsCountSpec(dialog);
      }
    }

    const el = this.elements.chatStatus;
    if (spec && spec.key && typeof I18n !== 'undefined' && I18n.setText) {
      // Tag the element with the active key so a future language switch
      // re-translates this status line in place. Re-firing this method
      // (we listen for `languageChanged` below) refreshes interpolated
      // params like the relative-time string.
      I18n.setText(el, spec.key, spec.params || {});
    } else {
      if (el.hasAttribute('data-i18n')) {
        el.removeAttribute('data-i18n');
        el.removeAttribute('data-i18n-params');
      }
      el.textContent = spec && spec.text ? spec.text : '';
    }

    if (!isParticipant && !isSelf) {
      el.classList.add('non-participant-status');
    } else {
      el.classList.remove('non-participant-status');
    }
  },

  /**
   * Message input handling
   */
  /**
   * Mount the message field: a `RichComposer` (Enter sends, Shift+Enter
   * breaks the line, formatting bar and shortcuts), files pasted or
   * dropped into it go to the attachment strip, and the markup button
   * follows what the text will be sent as.
   */
  setupMessageInput() {
    const host = this.elements.messageInput;
    if (!host) return;
    host.setAttribute('placeholder', I18n.t('messages.type_message'));
    this.composer = RichComposer.create(host, {
      placeholder: I18n.t('messages.type_message'),
      onSubmit: () => this.sendMessage(),
      onEscape: () => this.handleComposerEscape(),
      onFiles: (files) => {
        if (typeof FileAttach !== 'undefined' && FileAttach.addFiles) FileAttach.addFiles(files);
      },
    });
    if (this.composer && typeof MarkupMode !== 'undefined') {
      this.markupControl = MarkupMode.attach(document.getElementById('markup-mode-btn'), this.composer);
    }
    this.setupVoice(host);
  },

  /** The microphone and the camera of the message field: voice messages,
   *  video messages and dictation. */
  setupVoice(host) {
    const area = host.closest('.input-area');
    if (!this.composer || !area || !this.elements.sendBtn || typeof VoiceComposer === 'undefined') return;
    const attachments = () => typeof FileAttach !== 'undefined' && FileAttach && FileAttach.hasPending();
    const allowed = (right) => {
      const permissions = this.currentPermissions;
      return !this.editContext && !attachments()
        && !(permissions && (permissions.canSend === false || permissions[right] === false));
    };
    this.voice = VoiceComposer.attach(area, {
      sendButton: this.elements.sendBtn,
      chat: () => (this.currentDialog ? VoiceTranscripts.chatOf(this.currentDialog.id) : null),
      texts: () => Array.from(document.querySelectorAll('#messages-list .message-text'))
        .slice(-40).map((node) => node.textContent),
      canSend: () => allowed('canSendVoices'),
      canSendVideo: () => allowed('canSendVideoMessages'),
      canType: () => !(attachments() && FileAttach.captionAllowed && !FileAttach.captionAllowed()),
      isEmpty: () => this.composer.isEmpty() && !attachments(),
      insert: (text) => this.composer.insertWords(text),
      send: (recording) => this.sendRecording(recording),
      focus: () => this.composer.focus(),
    });
  },

  /**
   * Keys the composer left alone. Arrow Up in an empty field edits the
   * account's last message, as in the official clients.
   */
  handleInputKeyDown(event) {
    if (!event || event.defaultPrevented) return;
    if (event.key !== 'ArrowUp' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (this.editContext || !this.composer || !this.composer.isEmpty()) return;
    if (typeof FileAttach !== 'undefined' && FileAttach.hasPending()) return;
    const message = this.lastEditableMessage();
    if (!message) return;
    event.preventDefault();
    const target = typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.resolveCurrentTarget
      ? ContextMenuComponent.resolveCurrentTarget()
      : this.currentDialog && this.currentDialog.id;
    this.beginEdit(message, { target });
  },

  handleInputInput() {
    this.updateSendButton();
  },

  /**
   * Escape in the composer steps back one level: an edit is cancelled, a
   * reply dropped, and only then the draft cleared. Returns whether it
   * did anything.
   */
  handleComposerEscape() {
    if (this.editContext) {
      this.cancelEdit();
      return true;
    }
    if (this.replyContext && typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
      return true;
    }
    if (this.composer && !this.composer.isEmpty()) {
      this.clearInput();
      return true;
    }
    return false;
  },

  /**
   * The composer grows with its content up to the CSS `max-height` and
   * scrolls past it; nothing to measure. Kept for the callers that resize
   * the field after writing to it.
   */
  autoResizeInput() {},

  handleSendClick() {
    this.sendMessage();
  },

  handleAttachClick() {
    if (typeof FileAttach !== 'undefined' && FileAttach && typeof FileAttach.pick === 'function') {
      FileAttach.pick();
      return;
    }
    console.warn('FileAttach component not initialized');
  },

  /**
   * Media loading
   */
  /**
   * Send message
   */
  async sendMessage() {
    if (this.editContext) return this.submitEdit();

    let draft = this.readDraft();
    const hasAttachments = typeof FileAttach !== 'undefined' && FileAttach && FileAttach.hasPending();

    if (!draft.text && !hasAttachments) return;
    if (!this.currentDialog) return;

    // Permission gate — last line of defence in case the input was
    // kept open (e.g. mid-flight `get_entity_info`) but the resolved
    // verdict denies posting. Surfaces a focused toast that mirrors
    // the on-screen banner copy.
    const permissions = this.currentPermissions;
    if (permissions && permissions.canSend === false) {
      if (typeof Toast !== 'undefined' && Toast.show) {
        const messageKey =
          permissions.state === 'slowmode_wait'
            ? 'chat.slowmode_wait_toast'
            : 'chat.cannot_send_here';
        try { Toast.show({ messageKey, variant: 'info' }); } catch (_) { /* ignore */ }
      }
      return;
    }

    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount) return;

    if (!currentAccount.session_id) {
      console.warn('⚠️ Cannot send message — current account has no session_id');
      return;
    }

    // Video notes are caption-less per Telegram. If the user typed
    // text earlier and only then attached a round video, the caption
    // is silently dropped on send — the input is also visually
    // locked while a video_note is pending, so this is only a guard
    // for any text that was already present.
    if (hasAttachments && typeof FileAttach.captionAllowed === 'function' && !FileAttach.captionAllowed()) {
      if (draft.text && typeof Toast !== 'undefined' && Toast.show) {
        try { Toast.show({ messageKey: 'chat.video_note_no_caption', variant: 'info' }); } catch (_) { /* ignore */ }
      }
      draft = { text: '', html: '', formatted: false, format: null };
    }

    const content = hasAttachments ? FileAttach.getPayload() : null;
    const attachmentSummary = hasAttachments ? FileAttach.getSummaryText() : '';
    // Snapshot the pending strip BEFORE clearing it — the optimistic
    // bubble keeps a reference to the local previews until the server
    // copy of the message replaces it (`reconcileSent`).
    const pendingAttachments = hasAttachments ? FileAttach.pending.slice() : null;
    const pendingContent = pendingAttachments
      ? this.pendingContentFromAttachments(pendingAttachments)
      : null;

    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempMessage = {
      id: tempId,
      // The text bubble only shows when there is no media — captions
      // ride alongside the gallery. The summary fallback is reserved
      // for non-visual channels (document / audio) where we have no
      // inline preview to render.
      text: draft.text || (pendingContent ? '' : attachmentSummary),
      // The bubble shows the message as Telegram will: formatting the
      // markup conversion produced, never a client-side guess at it.
      text_html: draft.text ? draft.html : undefined,
      date: this.serverNow(),
      out: true,
      pending: true,
    };

    if (pendingContent && pendingContent.length) {
      tempMessage.content = pendingContent;
      tempMessage.media_type = pendingContent[0].media_type;
      tempMessage.media_details = pendingContent[0].media_details;
    }

    const replyContext = this.replyContext;
    const replyTo = replyContext && replyContext.msg_id ? replyContext.msg_id : 0;
    if (replyTo) tempMessage.reply_to_msg_id = replyTo;

    // The field is free for the next message at once.
    this.clearInput();
    if (hasAttachments) FileAttach.clearPending();
    if (replyTo && typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }

    const dialogId = this.currentDialog.id;
    // A history slice detached from the tail (after a jump) is swapped for
    // the tail first: what the account sends lands where it is seen.
    if (this.hasMoreNewerMessages) this.loadInitialMessages(dialogId);

    const normalisedTemp = ChatManager.normalizeMessage(tempMessage) || tempMessage;
    this.addNewMessage(normalisedTemp);
    this.scrollToBottom();
    this.readOnSend();

    const messageText = draft.formatted ? draft.html : draft.text;
    const options = { mode: 'advanced' };
    if (draft.formatted) options.html = true;
    if (content) options.content = content;

    try {
      const request = replyTo
        ? WebSocketManager.replyMessage(currentAccount.session_id, dialogId, replyTo, messageText, options)
        : WebSocketManager.sendMessage(currentAccount.session_id, dialogId, Object.assign({ text: messageText }, options));
      // The dialog list shows the message and moves the chat up at once.
      const response = await OutgoingMessages.track(
        { sessionId: currentAccount.session_id, dialogId, message: tempMessage },
        request
      );
      this.confirmSentMessage(tempId, response, draft.text || attachmentSummary, {
        dialogId,
        count: pendingAttachments ? pendingAttachments.length : 1,
      });
    } catch (error) {
      console.error('❌ Failed to send message:', error);
      this.markMessageFailed(tempId);
      Toast.fromError(error, { action: CONSTANTS.API_METHODS.SEND_MESSAGE });
    }
  },

  /**
   * What the composer holds, as it will be sent: the text and Telegram
   * HTML after the markup conversion of the chosen mode (`MarkupMode`).
   *
   * @returns {{text: string, html: string, formatted: boolean, format: string|null}}
   */
  readDraft() {
    if (!this.composer) {
      const text = this.getInputText().trim();
      return { text, html: '', formatted: false, format: null };
    }
    const mode = typeof MarkupMode !== 'undefined' ? MarkupMode.current() : Markup.MODES.AUTO;
    return Markup.render(this.composer.getStyledText(), mode);
  },

  /** The server's current time (the local clock corrected by it). */
  serverNow() {
    return typeof OutgoingMessages !== 'undefined' && OutgoingMessages.serverNow
      ? OutgoingMessages.serverNow()
      : Math.floor(Date.now() / 1000);
  },

  /**
   * Send a text that does not come from the composer — a reply-keyboard
   * button, a bot command picked from a list, `/start`. It goes through
   * the same optimistic bubble and confirmation as a typed message but
   * leaves the composer's draft, attachments and reply untouched.
   *
   * @param {string} text
   * @param {{replyTo?: number}} [options] - `replyTo`: message to reply to.
   * @returns {Promise<boolean>} whether the message was sent.
   */
  async sendText(text, options = {}) {
    const value = String(text || '').trim();
    if (!value || !this.currentDialog) return false;
    const permissions = this.currentPermissions;
    if (permissions && permissions.canSend === false) {
      Toast.show({ messageKey: 'chat.cannot_send_here', variant: 'info' });
      return false;
    }
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id) return false;

    const dialogId = this.currentDialog.id;
    const replyTo = Number(options.replyTo) || 0;
    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempMessage = { id: tempId, text: value, date: this.serverNow(), out: true, pending: true };
    if (replyTo) tempMessage.reply_to_msg_id = replyTo;
    if (this.hasMoreNewerMessages) this.loadInitialMessages(dialogId);
    this.addNewMessage(ChatManager.normalizeMessage(tempMessage) || tempMessage);
    // What the account sends is shown where it lands, as after typing it.
    this.scrollToBottom();
    this.readOnSend();

    try {
      const request = replyTo
        ? WebSocketManager.replyMessage(account.session_id, dialogId, replyTo, value)
        : WebSocketManager.sendMessage(account.session_id, dialogId, { text: value, mode: 'advanced' });
      const response = await OutgoingMessages.track(
        { sessionId: account.session_id, dialogId, message: tempMessage },
        request
      );
      this.confirmSentMessage(tempId, response, value, { dialogId, count: 1 });
      return true;
    } catch (error) {
      console.error('❌ Failed to send message:', error);
      this.markMessageFailed(tempId);
      Toast.fromError(error, { action: CONSTANTS.API_METHODS.SEND_MESSAGE });
      return false;
    }
  },

  /**
   * Send a voice or a video message recorded here, as an answer if one is
   * being written. Its bubble is there at once, as it will be when sent.
   *
   * @param {Object} recording - see `VoiceComposer`, `send`.
   */
  async sendRecording(recording) {
    const account = AccountsComponent.getCurrentAccount();
    if (!this.currentDialog || !account || !account.session_id) return;

    const dialogId = this.currentDialog.id;
    const replyTo = (this.replyContext && this.replyContext.msg_id) || 0;
    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const item = RecordedMessage.item(recording, tempId);
    const tempMessage = {
      id: tempId, text: '', date: this.serverNow(), out: true, pending: true, content: [item], ...item,
    };
    if (replyTo) tempMessage.reply_to_msg_id = replyTo;
    if (replyTo && typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }
    if (this.hasMoreNewerMessages) this.loadInitialMessages(dialogId);
    this.addNewMessage(ChatManager.normalizeMessage(tempMessage) || tempMessage);
    this.scrollToBottom();
    this.readOnSend();
    await this.deliverRecording({ recording, sessionId: account.session_id, dialogId, replyTo, tempId, tempMessage });
  },

  async deliverRecording(outgoing) {
    const { recording, sessionId, dialogId, replyTo, tempId, tempMessage } = outgoing;
    this.unsentRecordings.set(tempId, outgoing);
    try {
      const response = await RecordedMessage.deliver(recording, (content) => {
        const options = { mode: 'advanced', content };
        const request = replyTo
          ? WebSocketManager.replyMessage(sessionId, dialogId, replyTo, '', options)
          : WebSocketManager.sendMessage(sessionId, dialogId, Object.assign({ text: '' }, options));
        return OutgoingMessages.track({ sessionId, dialogId, message: tempMessage }, request);
      });
      this.unsentRecordings.delete(tempId);
      this.confirmSentMessage(tempId, response, '', { dialogId, count: 1 });
    } catch (error) {
      console.error('❌ Failed to send a recording:', error);
      this.markMessageFailed(tempId);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.SEND_MESSAGE,
        titleKey: RecordedMessage.failedKey(recording),
        onRetry: () => this.retryRecording(tempId),
      });
    }
  },

  /** Send a recording that failed once more, from its bubble. */
  retryRecording(tempId) {
    const outgoing = this.unsentRecordings.get(tempId);
    if (!outgoing) return;
    this.unsentRecordings.delete(tempId);
    this.updatePendingMessage(tempId, { pending: true, failed: false });
    this.deliverRecording(outgoing);
  },

  /**
   * Replace an optimistically-rendered (pending) message with the
   * real one once `send_message` confirms delivery. The new API
   * returns `{ msg_id, date, target }` (sometimes wrapped in
   * `result`), but legacy `{ message: {...} }` payloads are still
   * accepted for forward-compat.
   *
   * @param {string} tempId - the optimistic bubble's id.
   * @param {Object} response - the send action's answer.
   * @param {string} text - what was sent (log only).
   * @param {{dialogId?: number|string, count?: number}} [sent] - the
   *   dialog sent to and how many messages the send made (an album: one
   *   per file), for fetching the server copy (`reconcileSent`).
   */
  confirmSentMessage(tempId, response, text, sent = {}) {
    void text;
    const payload = response && response.result ? response.result : response || {};
    const inlineMessage = payload.message || (response && response.message);

    // Locate the optimistic bubble. We DO NOT swap its id here — the
    // bubble keeps its `pending-…` synthetic id until the server copy
    // of the message lands (its live echo or `reconcileSent`), which is
    // the only payload carrying the server-side media descriptors the
    // final tile needs. Doing the swap on RPC ack alone races with the
    // echo arrival order: if the echo lands first the bubble gets
    // double-rendered; if the ack lands first the bubble keeps an
    // outdated preview because we already dropped the temp marker.
    let pendingGroup = null;
    let pendingIndex = -1;
    let pendingMessage = null;
    for (const group of this.messageGroups) {
      const idx = group.messages.findIndex((m) => m.id === tempId);
      if (idx !== -1) {
        pendingGroup = group;
        pendingIndex = idx;
        pendingMessage = group.messages[idx];
        break;
      }
    }
    // Still waiting for the dialog's first slice to be drawn.
    if (!pendingMessage) {
      pendingMessage = this.pendingArrivals.find((m) => m && m.id === tempId) || null;
    }

    // Album sends echo back several message ids — the backend may
    // ship them as `msg_ids: [...]` or a single `msg_id`. Stash them
    // on the temp bubble so the subsequent `updateNewMessage` echo
    // (which carries the real `id`) resolves to this bubble via
    // `awaiting_msg_ids` instead of inserting a duplicate.
    const idsFromPayload = Array.isArray(payload.msg_ids) && payload.msg_ids.length
      ? payload.msg_ids.slice()
      : payload.msg_id != null
      ? [payload.msg_id]
      : [];

    // Legacy: some backends inline the full message. Take it directly
    // — no echo will follow, so we replace the temp here and now.
    if (inlineMessage && typeof inlineMessage === 'object') {
      const confirmed = Object.assign({}, inlineMessage, { out: true, pending: false });
      const normalised = ChatManager.normalizeMessage(confirmed) || confirmed;
      if (pendingGroup && pendingIndex !== -1) {
        pendingGroup.messages[pendingIndex] = normalised;
        // Swap just this bubble's DOM instead of rebuilding the whole
        // section — every sibling's `<img>` stays decoded and the
        // media loader doesn't re-arm a `loading` shimmer onto tiles
        // that already settled.
        if (!this.replaceMessageItemInPlace(tempId, normalised)) {
          this.updateSection(pendingGroup);
        }
      } else {
        this.addNewMessage(normalised);
      }
      return;
    }

    // Fast-echo path: the live update for one of the returned ids
    // arrived ahead of this ack. The real bubble is already in the
    // list — drop the optimistic temp so the user does not see two
    // copies of the same send.
    if (idsFromPayload.length && pendingGroup && pendingIndex !== -1) {
      const realBubbleExists = idsFromPayload.some((id) => {
        if (id == null) return false;
        for (const group of this.messageGroups) {
          for (const msg of group.messages) {
            if (!msg || msg.id === tempId) continue;
            if (msg.id === id) return true;
            if (Array.isArray(msg.grouped_message_ids) && msg.grouped_message_ids.includes(id)) {
              return true;
            }
          }
        }
        return false;
      });
      if (realBubbleExists) {
        pendingGroup.messages.splice(pendingIndex, 1);
        // The real bubble already rendered; the temp's DOM is the
        // only thing to clean up — detach it directly so siblings'
        // media tiles do not get re-armed by a section rebuild.
        const root = this.elements.messagesList;
        const tempNode = root && root.querySelector(`.message-item[data-message-id="${tempId}"]`);
        if (tempNode) {
          this.removeMessageItemElements([tempNode]);
        } else {
          this.updateSection(pendingGroup);
        }
        return;
      }
    }

    if (!idsFromPayload.length) {
      console.warn('⚠️ send_message returned no message data; clearing pending state only');
      this.updatePendingMessage(tempId, { pending: false });
      return;
    }

    if (!pendingMessage) {
      // Temp message lost (e.g. dialog switched mid-send). Nothing to
      // pin the resolution onto — the live update will insert a fresh
      // bubble when it arrives.
      return;
    }

    // Standard path: stash the awaited ids onto the temp bubble and
    // dim the upload spinner, then fetch the server copy: it replaces
    // the bubble through `applyParsedEditMessage` (as a live echo would,
    // should one come first).
    const patch = {
      pending: false,
      awaiting_media: Array.isArray(pendingMessage.content) && pendingMessage.content.length > 0,
      awaiting_msg_ids: idsFromPayload.slice(),
    };
    if (payload.date && (!pendingMessage.date || pendingMessage.date <= 0)) {
      patch.date = payload.date;
    }
    this.updatePendingMessage(tempId, patch);
    this.reconcileSent(tempId, idsFromPayload, sent);
  },

  /**
   * Fetch the server copy of messages the account just sent and put it in
   * place of their optimistic bubble.
   *
   * The sending session gets no live echo of its own messages: Telegram
   * answers the send itself, and the update stream replays the message
   * only on a later difference, if at all. Waiting for the echo left the
   * bubble with its temporary id and local previews — no reactions,
   * replies or edits on it, an upload veil over its media — until the
   * chat was opened again. The copy is read by id right after the send
   * is confirmed, and again a little later while the bubble still waits
   * (the message can take a moment to be readable); an echo that lands
   * first settles the bubble and the fetch then has nothing left to do.
   *
   * @param {string} tempId
   * @param {Array<number>} ids - the ids the send answered with.
   * @param {{dialogId?: number|string, count?: number}} [sent]
   */
  reconcileSent(tempId, ids, sent = {}) {
    const known = (ids || []).map(Number).filter((id) => Number.isFinite(id) && id > 0);
    if (!known.length || this.reconciling.has(tempId)) return;
    const viewToken = this.viewToken;
    const dialogId = sent.dialogId != null ? sent.dialogId : this.currentDialog && this.currentDialog.id;
    if (dialogId == null) return;
    // An album answers with its first id; its other messages follow it.
    const span = Math.max(1, Number(sent.count) || 1);
    const first = Math.min(...known);
    const last = Math.max(Math.max(...known), first + span - 1);
    const delays = CONSTANTS.UI.SENT_RECONCILE_DELAYS;
    let attempt = 0;

    const run = async () => {
      this.reconciling.delete(tempId);
      if (!this.isCurrentView(dialogId, viewToken) || !this.awaitsServerCopy(tempId)) return;
      const account = AccountsComponent.getCurrentAccount();
      if (!account || !account.session_id) return;
      // The first slice is still loading: the bubble joins it first.
      if (this.isInitialized) {
        try {
          const response = await WebSocketManager.parseMessages(account.session_id, dialogId, {
            limit: last - first + 3,
            min_id: first - 1,
            max_id: last + 1,
            include_read_marks: false,
          });
          // An echo that landed meanwhile settled the bubble already.
          if (!this.isCurrentView(dialogId, viewToken) || !this.awaitsServerCopy(tempId)) return;
          ChatManager.coalesceAlbumMessages(ChatManager.unwrapMessages(response))
            .filter((message) => message && Number(message.id) >= first && Number(message.id) <= last)
            .forEach((message) => this.applyParsedEditMessage(Object.assign({}, message, { peer_id: dialogId })));
        } catch (error) {
          console.warn('⚠️ Could not read the sent message back:', error && error.message ? error.message : error);
        }
      }
      attempt += 1;
      if (attempt < delays.length && this.awaitsServerCopy(tempId)) schedule(delays[attempt]);
    };
    const schedule = (delay) => {
      this.reconciling.set(tempId, setTimeout(run, delay));
    };
    schedule(delays[0]);
  },

  /** Whether the optimistic bubble `tempId` still stands in for a sent message. */
  awaitsServerCopy(tempId) {
    if (this.pendingArrivals.some((message) => message && message.id === tempId)) return true;
    return this.messageGroups.some((group) => group.messages.some((message) => message && message.id === tempId));
  },

  /**
   * Patch an in-flight (pending) message in place. Used for partial
   * updates that don't come with a full message payload.
   */
  updatePendingMessage(tempId, patch) {
    const queued = this.pendingArrivals.find((message) => message && message.id === tempId);
    if (queued) {
      Object.assign(queued, patch);
      return true;
    }
    for (const group of this.messageGroups) {
      const index = group.messages.findIndex((m) => m.id === tempId);
      if (index !== -1) {
        Object.assign(group.messages[index], patch);
        // In-place swap of the single bubble so the rest of the
        // section's media keeps its decoded `<img>` buffers — a full
        // `updateSection` rebuild would paint a transient `loading`
        // shimmer onto every sibling tile.
        if (!this.replaceMessageItemInPlace(tempId, group.messages[index])) {
          this.updateSection(group);
        }
        return true;
      }
    }
    return false;
  },

  /**
   * Mark a pending message as failed so the UI can surface the
   * error state (clock → exclamation, retains the original text).
   */
  markMessageFailed(tempId) {
    this.updatePendingMessage(tempId, { pending: false, failed: true });
  },

  getInputText() {
    const input = this.elements.messageInput;
    if (!input) return '';
    return typeof input.value === 'string' ? input.value : input.textContent || '';
  },

  clearInput() {
    if (this.composer) this.composer.clear();
    else if (this.elements.messageInput) this.elements.messageInput.value = '';
    this.updateSendButton();
  },

  // ---------------------------------------------------------------------
  // Editing a sent message
  // ---------------------------------------------------------------------

  /** The account's newest message of the open chat it may still edit. */
  lastEditableMessage() {
    const canEdit = (message) => typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.canEdit
      ? ContextMenuComponent.canEdit(message)
      : message.out === true;
    for (let g = this.messageGroups.length - 1; g >= 0; g -= 1) {
      const messages = this.messageGroups[g].messages;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (!message || !message.out || message.pending || message.failed) continue;
        if (!/^\d+$/.test(String(message.id))) continue;
        return canEdit(message) ? message : null;
      }
    }
    return null;
  },

  /** Whether a message carries an attachment (its text is then a caption). */
  messageHasMedia(message) {
    if (!message) return false;
    if (Array.isArray(message.content) && message.content.length) return true;
    if (Array.isArray(message.media) ? message.media.length > 0 : !!message.media) return true;
    return !!message.media_type;
  },

  /**
   * Edit `message` in the composer, as the official clients do: its text
   * and formatting are loaded into the field, a banner names what is
   * being edited, Enter (or ✓) saves and Escape gives the draft back.
   *
   * @param {Object} message - a message of the open chat.
   * @param {{target?: string|number}} [options] - the chat as the edit
   *   request names it (the dialog's id when omitted).
   */
  beginEdit(message, options = {}) {
    if (!message || !this.composer || !this.currentDialog) return;
    if (this.editContext) this.finishEdit({ restore: true });
    if (this.replyContext && typeof ContextMenuComponent !== 'undefined' && ContextMenuComponent.clearReplyBanner) {
      ContextMenuComponent.clearReplyBanner();
    }
    this.editContext = {
      message,
      target: options.target != null ? options.target : this.currentDialog.id,
      draft: this.composer.getStyledText(),
    };
    if (typeof message.text_html === 'string' && message.text_html.trim()) {
      this.composer.setTelegramHtml(message.text_html);
    } else {
      this.composer.setText(message.text || '');
    }
    this.renderEditBanner(message);
    const container = document.getElementById('message-input-container');
    if (container) container.classList.add('is-editing');
    this.composer.focus();
    this.updateSendButton();
  },

  renderEditBanner(message) {
    const container = document.getElementById('message-input-container');
    if (!container) return;
    let banner = document.getElementById('reply-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'reply-banner';
      container.insertBefore(banner, container.firstChild);
    }
    banner.className = 'reply-banner is-edit';
    const preview = typeof MessagePreview !== 'undefined' ? MessagePreview.toText(message, 120) : (message.text || '');
    const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    banner.innerHTML = `
      <div class="reply-banner-bar"></div>
      <div class="reply-banner-body">
        <div class="reply-banner-sender">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zm17.7-10.2a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
          <span>${escape(I18n.t('composer.edit.title'))}</span>
        </div>
        <div class="reply-banner-preview">${escape(preview)}</div>
      </div>
      <button type="button" class="reply-banner-cancel" aria-label="${escape(I18n.t('composer.edit.cancel'))}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
      </button>
    `;
    banner.querySelector('.reply-banner-cancel').addEventListener('click', () => this.cancelEdit());
  },

  /** Leave edit mode, giving the composer its draft back. */
  cancelEdit() {
    if (!this.editContext) return;
    this.finishEdit({ restore: true });
    if (this.composer) this.composer.focus();
  },

  finishEdit({ restore }) {
    const context = this.editContext;
    this.editContext = null;
    const banner = document.getElementById('reply-banner');
    if (banner && banner.classList.contains('is-edit')) banner.remove();
    const container = document.getElementById('message-input-container');
    if (container) container.classList.remove('is-editing');
    if (this.composer) {
      if (restore && context && context.draft) this.composer.setStyledText(context.draft);
      else this.composer.clear();
    }
    this.updateSendButton();
  },

  /**
   * Save the edit: the bubble shows the new text at once, the server's copy
   * (entities as Telegram stored them) replaces it once the edit is done,
   * and a refused edit puts the old text back.
   */
  async submitEdit() {
    const context = this.editContext;
    if (!context) return;
    const { message, target } = context;
    const draft = this.readDraft();
    if (!draft.text && !this.messageHasMedia(message)) {
      Toast.show({ messageKey: 'composer.edit.empty', variant: 'warning' });
      return;
    }
    const account = AccountsComponent.getCurrentAccount();
    if (!account || !account.session_id || !this.currentDialog) return;

    const before = Markup.render(
      message.text_html ? Markup.fromTelegramHtml(message.text_html) : Markup.StyledText.plain(message.text || ''),
      Markup.MODES.PLAIN
    );
    this.finishEdit({ restore: true });
    if (before.html === draft.html) return;

    const dialogId = this.currentDialog.id;
    const viewToken = this.viewToken;
    const previous = this.findMessageById(message.id);
    const patch = {
      id: message.id,
      peer_id: dialogId,
      text: draft.text,
      text_html: draft.html,
      edit_date: this.serverNow(),
    };
    this.applyParsedEditMessage(patch);
    if (typeof DialogsComponent !== 'undefined' && DialogsComponent.applyMessageEdit) {
      DialogsComponent.applyMessageEdit(patch);
    }

    try {
      await WebSocketManager.editMessage(account.session_id, target, message.id,
        draft.formatted ? draft.html : draft.text, { html: draft.formatted });
      if (this.isCurrentView(dialogId, viewToken)) this.refreshServerCopy(message.id);
    } catch (error) {
      console.error('Edit message failed:', error);
      if (previous && this.isCurrentView(dialogId, viewToken)) this.restoreMessage(previous);
      // The expired-edit-window case has its own sentence: it is a
      // Telegram rule the user can act on, not a transient failure.
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.EDIT_MESSAGE,
        messageKey: error.code === 'MESSAGE_EDIT_TIME_EXPIRED' ? 'notifications.edit_window_expired' : null,
      });
    }
  },

  /** Read one message of the open chat from the server and apply it. */
  async refreshServerCopy(messageId) {
    const id = Number(messageId);
    const dialog = this.currentDialog;
    const account = AccountsComponent.getCurrentAccount();
    if (!Number.isFinite(id) || !dialog || !account || !account.session_id) return;
    const viewToken = this.viewToken;
    try {
      const response = await WebSocketManager.parseMessages(account.session_id, dialog.id, {
        limit: 1,
        min_id: Math.max(0, id - 1),
        max_id: id + 1,
        include_read_marks: false,
      });
      if (!this.isCurrentView(dialog.id, viewToken)) return;
      const fresh = ChatManager.unwrapMessages(response).find((m) => m && Number(m.id) === id);
      if (fresh) this.applyParsedEditMessage(Object.assign({}, fresh, { peer_id: dialog.id }));
    } catch (error) {
      console.warn('⚠️ Could not read message', id, 'back:', error && error.message ? error.message : error);
    }
  },

  /** Put a message object back as it was (an edit the server refused). */
  restoreMessage(message) {
    for (const group of this.messageGroups) {
      const index = group.messages.findIndex((m) => m && m.id === message.id);
      if (index === -1) continue;
      group.messages[index] = message;
      if (!this.replaceMessageItemInPlace(message.id, message)) this.updateSection(group);
      return;
    }
  },

  updateSendButton() {
    if (!this.elements.sendBtn) return;

    const hasText = this.getInputText().trim().length > 0;
    const hasAttachments = typeof FileAttach !== 'undefined' && FileAttach && FileAttach.hasPending();
    // A caption may be removed by an edit; a text message cannot be emptied.
    const editsCaption = !!this.editContext && this.messageHasMedia(this.editContext.message);
    const isEmpty = !hasText && !hasAttachments && !editsCaption;
    // Permission-level gate. `currentPermissions` is populated by
    // `updateParticipationUI`; a hidden input means the banner is on
    // screen and the button shouldn't dispatch even if the user
    // re-shows it via DevTools.
    const denied = !!(this.currentPermissions && this.currentPermissions.canSend === false);

    this.elements.sendBtn.disabled = isEmpty || denied;
    if (isEmpty || denied) {
      this.elements.sendBtn.classList.add('disabled');
    } else {
      this.elements.sendBtn.classList.remove('disabled');
    }
    if (this.voice) this.voice.update();
  },

  /**
   * Hide chat interface
   */
  hideChat() {
    if (!this.elements.chatInterface || !this.elements.noChatState) return;
    this.viewToken += 1;
    this.accountSwitchHold = null;
    this.isLoading = false;
    this.showLoading(false);

    this.elements.noChatState.classList.remove('hidden');
    this.elements.chatInterface.classList.add('hidden');

    if (typeof CommentsThread !== 'undefined' && CommentsThread.isOpen()) {
      CommentsThread.close({ immediate: true });
    }

    // Drop the restriction banner so the next opened dialog starts
    // from a clean slate. Restoring the input visibility here is also
    // important — `hideMessageInput` could have toggled it off for
    // the previous peer.
    this.hideRestrictionBanner();
    this.showMessageInput();
    if (typeof BotComposer !== 'undefined') BotComposer.onChatClosed();
    if (this.editContext) this.finishEdit({ restore: true });

    this.currentDialog = null;
    if (this.voice) this.voice.sync();
    this.currentEntityInfo = null;
    this.currentPermissions = null;
    this.messageGroups = [];
    this.pendingArrivals = [];
    this.isInitialized = false;

    if (this.scroller) {
      this.scroller.clearAll();
    }
    this.clearMessagesState();

    this.hideScrollDownButton();

    if (typeof MessengerApp !== 'undefined' && MessengerApp.setMobileView) {
      MessengerApp.setMobileView('dialogs');
    }
  },

  /**
   * Update message
   */
  updateMessage(updatedMessage) {
    if (!updatedMessage) return;

    // Find message in groups and update it
    this.messageGroups.forEach((group) => {
      const messageIndex = group.messages.findIndex((m) => m.id === updatedMessage.id);
      if (messageIndex !== -1) {
        group.messages[messageIndex] = updatedMessage;
        this.updateSection(group);
      }
    });
  },

  /**
   * Remove messages from the active chat. When the disintegrate
   * animation module is available we run the native "Thanos snap"
   * effect on each visible bubble first — `MessageDisintegrate` clones
   * the bubble into a sibling overlay, applies an animated SVG
   * displacement filter, and collapses the source's slot in parallel.
   * The data-model mutation is deferred until the animation has
   * finished. Off-screen bubbles and ids that aren't in the live DOM
   * (buffered sections, never-mounted) fall straight through to the
   * synchronous data-model removal below.
   *
   * Once animation completes the affected `.message-item` nodes are
   * detached one at a time via `removeMessageItemElements`, which
   * preserves every surviving bubble's DOM (and its decoded `<img>`
   * buffers). This is the critical difference from the old path:
   * rebuilding a section via `updateSection` swaps the entire
   * `innerHTML`, which forces unrelated media tiles to re-fetch and
   * re-arm the media observer for no reason.
   *
   * Bulk deletes (`updateDeleteMessages` with many ids) are staggered
   * in DOM order so the cascade plays top-down. The per-step delay
   * scales inversely with the batch size (`MAX_TOTAL_STAGGER_MS`) so
   * even huge selections start shedding bubbles immediately while
   * keeping the top-down sweep readable as an effect. Each visible
   * bubble runs the same dust animation, and they share a single RAF
   * ticker for the SVG displacement updates, so concurrent dissolves
   * stay smooth.
   */
  removeMessages(messageIds) {
    if (!Array.isArray(messageIds) || !messageIds.length) return;

    const targetIds = new Set(messageIds);
    // Album bubbles render under the first member's id, but Telegram
    // deletes individual album items by their own ids. Resolve every
    // bubble whose `grouped_message_ids` intersects the deletion set
    // and treat its anchor id as a deletion target so the whole
    // mosaic disappears in one cascade.
    this.messageGroups.forEach((group) => {
      group.messages.forEach((msg) => {
        if (!msg || !Array.isArray(msg.grouped_message_ids)) return;
        if (msg.grouped_message_ids.some((gid) => targetIds.has(gid))) {
          targetIds.add(msg.id);
        }
      });
    });

    const messagesList = this.elements.messagesList;
    const animator = typeof MessageDisintegrate !== 'undefined' ? MessageDisintegrate : null;

    // Resolve DOM nodes in document order, then split into the
    // bubbles currently inside the scroll viewport (which get the
    // disintegrate cascade) and the ones rendered off-screen by the
    // virtual scroller (which would burn paint budget animating
    // pixels the user can't see). Ids belonging to buffered or
    // never-mounted sections aren't in `nodes` — they fall through
    // to the data-model cleanup in `finalize`.
    const visibleNodes = [];
    const offscreenNodes = [];
    if (messagesList) {
      const listRect = messagesList.getBoundingClientRect();
      const nodes = messagesList.querySelectorAll('.message-item');
      nodes.forEach((node) => {
        const idAttr = node.dataset && node.dataset.messageId;
        if (!idAttr) return;
        const id = Number(idAttr);
        if (!Number.isFinite(id)) return;
        if (!targetIds.has(id)) return;
        if (!animator) {
          offscreenNodes.push(node);
          return;
        }
        const r = node.getBoundingClientRect();
        const intersectsViewport = r.bottom > listRect.top && r.top < listRect.bottom;
        if (intersectsViewport) visibleNodes.push(node);
        else offscreenNodes.push(node);
      });
    }

    // Off-screen bubbles cost no animation budget: detach immediately
    // through the incremental remover so the surrounding chunk/section
    // structure stays consistent (sibling first/last classes, empty
    // group cleanup, section emptiness detection).
    const emptiedFromOffscreen = this.removeMessageItemElements(offscreenNodes);

    // Tight cascade for the visible cluster only. Total stagger is
    // capped low so even a large multi-select delete starts shedding
    // bubbles almost immediately while keeping the top-down sweep
    // readable as an effect.
    const MAX_TOTAL_STAGGER_MS = 120;
    const PER_NODE_STAGGER_MS = 18;
    const stride = visibleNodes.length > 1
      ? Math.min(PER_NODE_STAGGER_MS, MAX_TOTAL_STAGGER_MS / (visibleNodes.length - 1))
      : 0;

    // Every visible bubble runs the dust dissolve — each gets its
    // own overlay + SVG filter, with the displacement scale ticks
    // multiplexed onto a single shared RAF loop in the animator.
    const animations = animator
      ? visibleNodes.map((node, index) => {
          if (index === 0) return animator.run(node);
          return new Promise((resolve) => {
            setTimeout(
              () => animator.run(node).then(resolve),
              Math.round(index * stride)
            );
          });
        })
      : [];

    const finalize = () => {
      // The animator hid each visible bubble during the cascade but
      // left the node attached so the layout stayed stable for its
      // siblings. Detach them now alongside any unmounted target ids.
      const emptiedFromVisible = this.removeMessageItemElements(visibleNodes);

      const emptiedSections = new Set([...emptiedFromOffscreen, ...emptiedFromVisible]);

      // Synchronise the data model: drop the deleted messages, then
      // either clean up empty groups (whose section element is gone)
      // or refresh the buffered HTML cache for groups whose section
      // was off-screen.
      const groupsToCheck = this.messageGroups.slice();
      const survivingGroups = [];
      groupsToCheck.forEach((group) => {
        const before = group.messages.length;
        group.messages = group.messages.filter((m) => !targetIds.has(m.id));
        if (group.messages.length === 0 && before > 0) {
          this.detachSectionFromScroller(group.id);
          return;
        }
        if (group.messages.length !== before) {
          const sectionEl = this.scroller.sectionElements.get(group.id);
          if (sectionEl && sectionEl.dataset && sectionEl.dataset.buffered === 'true') {
            this.refreshBufferedSectionHtml(group);
          }
        }
        survivingGroups.push(group);
      });
      this.messageGroups = survivingGroups;

      // Any mounted section that lost every chunk needs the same
      // scroller-side cleanup (the DOM is already gone via the
      // incremental remover; this just unhooks the bookkeeping).
      emptiedSections.forEach((section) => {
        const id = section.dataset && section.dataset.sectionId;
        if (id && this.scroller.sectionElements.get(id) === section) {
          this.detachSectionFromScroller(id);
        }
      });

      this.scroller.scheduleUpdate('messages-removed');
      setTimeout(() => this.scroller.updateDateSeparatorVisibility(), 50);
    };

    if (animations.length) {
      Promise.all(animations).then(finalize);
    } else {
      finalize();
    }
  },

  /**
   * Fan-out for a single parsed sub-update. Live updates carry fully
   * parsed fields so the active chat can be patched in place without
   * a follow-up `parse_messages` — that round-trip would race the
   * user's clicks and is the typical source of stale-session
   * (`NO_SESSION`) errors when a dialog switch and an update arrival
   * overlap.
   *
   * Recognised shapes:
   *   - `updateNewMessage` / `updateNewChannelMessage` (full Message
   *     payload via `container: "updates"` / `"updateShort"` /
   *     `"updates.difference"`): `id`, `peer_id`, `from_id`, `date`,
   *     `text`, `text_html`, `entities`, `media`, `reply_to_msg_id`,
   *     `forwarded`, `alt_sender_name`, `reply_markup`,
   *     `boosts_applied`, ...
   *   - Synthesised single-message containers
   *     (`container: "updateShortMessage"` /
   *     `"updateShortChatMessage"`): the inner `update_type` is
   *     still `updateNewMessage`, but the payload uses `message_id`
   *     instead of `id` and exposes the peer through `user_id`
   *     (PM) or `from_id` + `chat_id` (group).
   *   - `updateEditMessage` / `updateEditChannelMessage`: same
   *     shape as the full new-message payload, plus `edit_date`.
   *   - Diff-poll edits: the listener's `updates.getDifference`
   *     backstop dispatches edits as plain `updateNewMessage`. We
   *     detect them by probing the in-memory cache for the id and
   *     route to the edit path instead of a duplicate insert.
   */
  handleLiveUpdate(detail) {
    if (!detail || !detail.update_type) return;
    if (!this.currentDialog) return;

    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return;
    if (detail.session_id && detail.session_id !== currentAccount.session_id) return;

    const data = detail.data || {};

    switch (detail.update_type) {
      case 'updateNewMessage':
      case 'updateNewChannelMessage':
        this.applyParsedNewMessage(detail.container, data);
        this.notifyBotComposer();
        break;

      case 'updateEditMessage':
      case 'updateEditChannelMessage':
        this.applyParsedEditMessage(data);
        this.notifyBotComposer();
        break;

      case 'updateShortSentMessage':
        // Outbound echo of the local client's own send. The
        // optimistic-UI placeholder was already confirmed by
        // `confirmSentMessage` from the `send_message` RPC response,
        // and `updateMessageID` covers the random_id → message_id
        // mapping. Nothing extra to do.
        break;

      case 'updateMessageID':
        // Random-id → message-id reconciliation. Surfaced for
        // completeness; the placeholder swap already happened in
        // `confirmSentMessage` from the RPC response.
        break;

      case 'updatesTooLong':
        // Backend listener is catching up via `updates.getDifference`
        // on its own. No frontend action — the diff-poll backstop
        // will replay the missed events as regular update entries.
        break;

      case 'updateDeleteMessages':
        // Per-peer batched deletion. The generic vector lacks an
        // explicit peer id, but the message ids are global within
        // their peer scope; stripping whichever ids are currently
        // rendered is correct (no-op for ids we never had).
        if (Array.isArray(data.message_ids) && data.message_ids.length) {
          this.removeMessages(data.message_ids);
          this.notifyBotComposer();
        }
        break;

      case 'updateDeleteChannelMessages':
        if (data.channel_id != null && this.isCurrentPeer(data.channel_id) &&
            Array.isArray(data.message_ids) && data.message_ids.length) {
          this.removeMessages(data.message_ids);
        }
        break;

      case 'updateReadHistoryInbox':
      case 'updateReadChannelInbox': {
        const peerId =
          detail.update_type === 'updateReadChannelInbox' ? data.channel_id : data.peer_id;
        if (peerId != null && this.isCurrentPeer(peerId)) {
          this.applyInboxReadForCurrentDialog(data.max_id);
        }
        break;
      }

      case 'updateReadHistoryOutbox':
      case 'updateReadChannelOutbox': {
        // The peer read our messages: ✓ becomes ✓✓ up to `max_id`.
        const peerId =
          detail.update_type === 'updateReadChannelOutbox' ? data.channel_id : data.peer_id;
        if (peerId != null && this.isCurrentPeer(peerId)) {
          this.applyOutboxReadForCurrentDialog(data.max_id);
        }
        break;
      }

      case 'updateChannelMessageViews':
      case 'updateChannelMessageForwards': {
        if (data.channel_id != null && this.isCurrentPeer(data.channel_id) && data.message_id != null) {
          this.applyPostCounters(
            data.message_id,
            detail.update_type === 'updateChannelMessageViews' ? { views: data.views } : { forwards: data.forwards }
          );
        }
        break;
      }

      case 'updateMessageReactions': {
        // The push frame only carries `peer_id` / `message_id` /
        // `top_msg_id`, not the new counts — refetch the single
        // message so the chip strip reflects the server-side state.
        if (data.peer_id != null && this.isCurrentPeer(data.peer_id) && data.message_id != null) {
          this.refreshMessageReactions(data.message_id);
        }
        break;
      }

      // Typing indicators, user-status changes: handled (or
      // intentionally ignored) outside this view — keep the fan-out
      // tight so unrelated events do not pay for an in-place re-render.
      default:
        break;
    }
  },

  /** Whether a peer id names the open dialog (ids arrive as numbers or strings). */
  isCurrentPeer(peerId) {
    return !!this.currentDialog && peerId != null && String(peerId) === String(this.currentDialog.id);
  },

  /**
   * Whether a message arriving in `peerId` right now is seen as it lands:
   * its chat is open on the live tail, scrolled to the end, in the active
   * window. Such a message is read the moment it is shown — it never
   * counts as unread, here or in the dialog list.
   */
  seesArrivalIn(peerId) {
    return this.isCurrentPeer(peerId) &&
      this.isInitialized &&
      !this.hasMoreNewerMessages &&
      !!(this.scroller && this.scroller.isAtBottom) &&
      ReadSync.isWindowActive();
  },

  /**
   * Answering a chat is reading it: whatever arrived before the account's
   * own message counts as read, in the chat and on the server.
   */
  readOnSend() {
    this.resetUnreadCount();
    this.hideScrollDownButton();
    this.markTailAsRead();
  },

  /**
   * Resolve the message id across the two field-name conventions:
   * the full `updateNewMessage` payload (push / diff-poll) uses
   * `id`, while the synthesised `updateShortMessage` /
   * `updateShortChatMessage` containers use `message_id`.
   */
  resolveUpdateMessageId(data) {
    if (data == null) return null;
    if (data.id != null) return data.id;
    if (data.message_id != null) return data.message_id;
    return null;
  },

  /**
   * Resolve the implicit peer id across the two payload shapes:
   * the full `updateNewMessage` exposes `peer_id` directly; the
   * synthesised PM / group containers expose `user_id` / `chat_id`.
   * The `container` hint is the authoritative discriminator when
   * both are absent.
   */
  resolveUpdatePeerId(container, data) {
    if (data.peer_id != null) return data.peer_id;
    if (data.chat_id != null) return data.chat_id;
    if (data.user_id != null) return data.user_id;
    if (container === 'updateShortChatMessage') return data.chat_id;
    if (container === 'updateShortMessage') return data.user_id;
    return null;
  },

  /**
   * Append a freshly arrived message (parsed from the live-updates
   * stream) to the active dialog. Builds a renderer-shaped object
   * directly from the update payload — no follow-up RPC. Off-target
   * peers are filtered out before the dispatch to `addNewMessage`,
   * which owns the virtual-scroller insertion, group-merge logic,
   * unread-bump and scroll-down indicator.
   *
   * Diff-poll edit detection: when the listener's
   * `updates.getDifference` backstop replays missed events it
   * dispatches edits as plain `updateNewMessage`. If the message id
   * is already in our cache we route to `applyParsedEditMessage`
   * instead of a duplicate insert — preserving the rendered bubble's
   * position and emoji/avatar resources.
   */
  applyParsedNewMessage(container, data) {
    if (!data) return;
    const messageId = this.resolveUpdateMessageId(data);
    if (messageId == null) return;

    const peerId = this.resolveUpdatePeerId(container, data);
    if (peerId == null || !this.isCurrentPeer(peerId)) return;

    // Probe every plausible candidate id when routing to the edit
    // path: the echo's own id, plus each member id of a coalesced
    // album. The RPC ack may have stashed a single (non-anchor) id
    // onto the optimistic bubble's `awaiting_msg_ids`, and the
    // coalescer here picks the anchor as `messageId`; without the
    // album cross-check the temp would never resolve.
    const candidateIds = [messageId];
    if (Array.isArray(data.grouped_message_ids)) {
      for (const memberId of data.grouped_message_ids) {
        if (memberId != null && !candidateIds.includes(memberId)) {
          candidateIds.push(memberId);
        }
      }
    }
    for (const candidate of candidateIds) {
      if (this.messageHasId(candidate)) {
        this.applyParsedEditMessage(Object.assign({}, data, { id: messageId, peer_id: peerId }));
        return;
      }
    }

    // Cross-batch album member: a previous batch coalesced N items
    // under a `grouped_id`, and the (N+1)th member arrived in a
    // later frame. Merge it into the existing bubble instead of
    // spawning a sibling — the renderer treats the album as one
    // record and we keep IDs in `grouped_message_ids` for deletion.
    if (data.grouped_id != null && data.grouped_id !== '') {
      const merged = this.mergeIntoExistingAlbum(data);
      if (merged) return;
    }

    const text = data.text != null ? data.text : data.message != null ? data.message : '';
    const peerType = this.currentDialog.peer_type || this.currentDialog.type || 'user';

    // PMs that arrive as the synthesised container omit `from_id`;
    // the inbound sender is `user_id`, the outbound sender is the
    // local account (caller of `send_message`).
    let fromId = data.from_id;
    if (fromId == null && container === 'updateShortMessage' && data.out !== true) {
      fromId = data.user_id;
    }

    // Pull the sender profile straight off the update payload when
    // the backend resolved it ("from" — `{id, type, name, username}`)
    // and fall back to the dialog's own peer profile for PMs (the
    // sender *is* the peer). Without this, `normalizeMessage`'s
    // `from_id`-only fallback lands in `sender = { name: '' }`, which
    // the renderer surfaces as "Unknown sender".
    let fromProfile = data.from && typeof data.from === 'object' ? data.from : null;
    if (!fromProfile && peerType === 'user' && data.out !== true) {
      fromProfile = {
        id: peerId,
        type: 'user',
        name: this.currentDialog.title || this.currentDialog.name || '',
        username: this.currentDialog.username || '',
      };
    }

    const message = {
      id: messageId,
      date: typeof data.date === 'number' && data.date > 0
        ? data.date
        : Math.floor(Date.now() / 1000),
      text,
      text_html: data.text_html != null ? data.text_html : undefined,
      entities: Array.isArray(data.entities) ? data.entities : undefined,
      out: data.out === true,
      mentioned: data.mentioned === true,
      silent: data.silent === true,
      pinned: data.pinned === true,
      media_unread: data.media_unread === true,
      from_id: fromId,
      from: fromProfile,
      peer_id: peerId,
      reply_to_msg_id: data.reply_to_msg_id != null
        ? data.reply_to_msg_id
        : data.reply_to && (data.reply_to.msg_id != null
            ? data.reply_to.msg_id
            : data.reply_to.id != null
            ? data.reply_to.id
            : data.reply_to.reply_to_msg_id),
      reply_to: data.reply_to,
      forwarded: data.forwarded,
      alt_sender_name: data.alt_sender_name,
      boosts_applied: data.boosts_applied,
      reply_markup: data.reply_markup,
      via_bot_id: data.via_bot_id,
      via_bot: data.via_bot,
      views: data.views,
      forwards: data.forwards,
      post: typeof data.post === 'boolean' ? data.post : undefined,
      peer: {
        id: peerId,
        type: peerType,
        name: this.currentDialog.title || '',
        username: this.currentDialog.username || '',
      },
    };

    // Single-object `media` (full `updateNewMessage` shape) wraps
    // into the array form `normalizeMedia` consumes; arrays pass
    // through untouched.
    if (data.media) {
      message.media = Array.isArray(data.media) ? data.media : [data.media];
    }

    // Forward album metadata so cross-batch merges and album-wide
    // deletions resolve to the right bubble.
    if (data.grouped_id != null && data.grouped_id !== '') {
      message.grouped_id = data.grouped_id;
    }
    if (Array.isArray(data.grouped_message_ids) && data.grouped_message_ids.length) {
      message.grouped_message_ids = data.grouped_message_ids.slice();
    }

    const normalised = ChatManager.normalizeMessage(message);
    if (!normalised || !MessageProcessor.shouldDisplayMessage(normalised)) return;

    this.addNewMessage(normalised);
  },

  /**
   * Cross-batch album merge: an incoming `updateNewMessage` carries
   * a `grouped_id` that already anchors a rendered bubble. Append
   * its media to the existing record, track its id in
   * `grouped_message_ids`, and adopt its caption when the bubble
   * had none. Returns `true` when a host bubble was found.
   */
  mergeIntoExistingAlbum(data) {
    if (!data || data.grouped_id == null || data.grouped_id === '') return false;
    const key = String(data.grouped_id);
    const incomingId = this.resolveUpdateMessageId(data);

    for (const group of this.messageGroups) {
      for (let i = 0; i < group.messages.length; i++) {
        const msg = group.messages[i];
        if (!msg || msg.grouped_id == null) continue;
        if (String(msg.grouped_id) !== key) continue;

        const existingIds = Array.isArray(msg.grouped_message_ids) ? msg.grouped_message_ids : [];
        const incomingIds = Array.isArray(data.grouped_message_ids)
          ? data.grouped_message_ids.filter((id) => id != null)
          : incomingId != null
          ? [incomingId]
          : [];
        // Idempotency guard: a duplicate frame (same id already
        // merged) or an echo that brings no new ids is a no-op —
        // returning `true` keeps the caller from inserting a sibling
        // bubble for a member we've already rendered.
        const newIds = incomingIds.filter((id) => !existingIds.includes(id));
        if (newIds.length === 0) return true;

        const ids = existingIds.slice();
        for (const id of newIds) ids.push(id);

        const existingMedia = Array.isArray(msg.media) ? msg.media.slice() : [];
        // Dedup media by `id` so a cross-batch echo for a member
        // whose photo is already in the gallery doesn't append a
        // duplicate tile.
        const seenMediaIds = new Set();
        for (const item of existingMedia) {
          if (item && item.id != null) seenMediaIds.add(String(item.id));
        }
        if (data.media != null) {
          const incoming = Array.isArray(data.media) ? data.media : [data.media];
          for (const item of incoming) {
            if (!item) continue;
            const key = item.id != null ? String(item.id) : null;
            if (key && seenMediaIds.has(key)) continue;
            existingMedia.push(item);
            if (key) seenMediaIds.add(key);
          }
        }

        const hasCaption =
          (typeof msg.text === 'string' && msg.text.length > 0) ||
          (typeof msg.text_html === 'string' && msg.text_html.length > 0);
        const incomingHasCaption =
          (typeof data.text === 'string' && data.text.length > 0) ||
          (typeof data.text_html === 'string' && data.text_html.length > 0);

        const patched = Object.assign({}, msg, {
          media: existingMedia,
          grouped_message_ids: ids,
        });
        if (!hasCaption && incomingHasCaption) {
          patched.text = data.text;
          patched.text_html = data.text_html;
          patched.entities = data.entities;
        }
        delete patched.content;
        delete patched.media_type;
        delete patched.media_details;
        delete patched.__normalized;

        group.messages[i] = ChatManager.normalizeMessage(patched);
        this.updateSection(group);
        return true;
      }
    }
    return false;
  },

  /**
   * Apply an edit update to a message currently rendered in the
   * active dialog. The parsed payload carries the same fields as
   * `updateNewMessage`, so the existing record can be patched
   * without fetching it again. Unknown ids (the message scrolled out
   * or was never loaded) are ignored — the next time the user
   * navigates to that range, the fresh slice from `parse_messages`
   * will surface the edited body.
   */
  /**
   * Telegram routinely echoes the full message in every
   * `updateEditMessage` frame — including a verbatim copy of the
   * text / media / reply-markup that didn't change. Detecting "value
   * actually changed" (vs "key present in payload") is what keeps
   * the reactions-only fast path from over-firing on reaction
   * toggles and tearing down already-mounted inline players.
   */
  editTextChanged(previous, data) {
    const has = (key) => Object.prototype.hasOwnProperty.call(data, key);
    const previousText = typeof previous.text === 'string' ? previous.text : '';
    const previousHtml = typeof previous.text_html === 'string' ? previous.text_html : '';
    const incomingText = has('text') && typeof data.text === 'string'
      ? data.text
      : has('message') && typeof data.message === 'string'
      ? data.message
      : null;
    const incomingHtml = has('text_html') && typeof data.text_html === 'string'
      ? data.text_html
      : null;
    if (incomingText !== null && incomingText !== previousText) return true;
    if (incomingHtml !== null && incomingHtml !== previousHtml) return true;
    if (Array.isArray(data.entities)) {
      const a = JSON.stringify(data.entities);
      const b = JSON.stringify(Array.isArray(previous.entities) ? previous.entities : []);
      if (a !== b) return true;
    }
    return false;
  },

  editMediaChanged(previous, data) {
    if (!Object.prototype.hasOwnProperty.call(data, 'media')) return false;
    const idsOf = (m) => {
      if (m == null) return [];
      const arr = Array.isArray(m) ? m : [m];
      return arr
        .map((item) => (item && item.id != null ? String(item.id) : ''))
        .filter(Boolean)
        .sort();
    };
    const prev = idsOf(previous.media);
    const next = idsOf(data.media);
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i++) {
      if (prev[i] !== next[i]) return true;
    }
    return false;
  },

  editReplyMarkupChanged(previous, data) {
    if (!Object.prototype.hasOwnProperty.call(data, 'reply_markup')) return false;
    const prev = previous.reply_markup || null;
    const next = data.reply_markup || null;
    if (prev === next) return false;
    return JSON.stringify(prev) !== JSON.stringify(next);
  },

  /**
   * Splice fresh `file_reference` / `access_hash` tokens from a wire
   * echo into a stored message (and the rendered DOM) without
   * rebuilding the bubble. Used by the reactions-only fast path so
   * the next `download_media` request after a reaction toggle still
   * resolves against a valid reference — Telegram rotates the token
   * on every echo even when the underlying media is unchanged.
   *
   * Only items whose id matches an entry in the existing record are
   * touched; that keeps an unrelated media swap (which is caught by
   * `editMediaChanged` and routed through the full rebuild) from
   * corrupting the store via this surgical path.
   */
  refreshMediaReferences(messageRecord, incomingMedia) {
    if (!messageRecord || !incomingMedia) return;
    const incomingArr = Array.isArray(incomingMedia) ? incomingMedia : [incomingMedia];
    if (!incomingArr.length) return;

    const byId = new Map();
    for (const item of incomingArr) {
      if (item && item.id != null) byId.set(String(item.id), item);
    }
    if (!byId.size) return;

    const patchMedia = (item) => {
      if (!item || item.id == null) return item;
      const fresh = byId.get(String(item.id));
      if (!fresh) return item;
      const next = Object.assign({}, item);
      if (fresh.file_reference != null) next.file_reference = fresh.file_reference;
      if (fresh.access_hash != null) next.access_hash = fresh.access_hash;
      return next;
    };

    if (Array.isArray(messageRecord.media)) {
      messageRecord.media = messageRecord.media.map(patchMedia);
    } else if (messageRecord.media && messageRecord.media.id != null) {
      messageRecord.media = patchMedia(messageRecord.media);
    }

    if (Array.isArray(messageRecord.content)) {
      messageRecord.content = messageRecord.content.map((item) => {
        if (!item || !item.media_details || item.media_details.id == null) return item;
        const fresh = byId.get(String(item.media_details.id));
        if (!fresh) return item;
        const details = Object.assign({}, item.media_details);
        if (fresh.file_reference != null) details.file_reference = fresh.file_reference;
        if (fresh.access_hash != null) details.access_hash = fresh.access_hash;
        return Object.assign({}, item, { media_details: details });
      });
    }
    if (messageRecord.media_details && messageRecord.media_details.id != null) {
      const fresh = byId.get(String(messageRecord.media_details.id));
      if (fresh) {
        const details = Object.assign({}, messageRecord.media_details);
        if (fresh.file_reference != null) details.file_reference = fresh.file_reference;
        if (fresh.access_hash != null) details.access_hash = fresh.access_hash;
        messageRecord.media_details = details;
      }
    }

    // DOM-side fan-out: every rendered element carrying a matching
    // `data-media-id` gets its token attributes updated in place. The
    // inline players (voice / audio / video-round / file-card) and
    // every gallery tile read these from `dataset`, so a single pass
    // refreshes the entire bubble without tearing nodes down.
    const root = this.elements && this.elements.messagesList;
    if (!root || messageRecord.id == null) return;
    const ids = [messageRecord.id];
    if (Array.isArray(messageRecord.grouped_message_ids)) {
      for (const id of messageRecord.grouped_message_ids) {
        if (id != null && !ids.includes(id)) ids.push(id);
      }
    }
    let node = null;
    for (const id of ids) {
      node = root.querySelector(`.message-item[data-message-id="${id}"]`);
      if (node) break;
    }
    if (!node) return;
    node.querySelectorAll('[data-media-id]').forEach((el) => {
      const id = el.dataset.mediaId;
      if (!id) return;
      const fresh = byId.get(id);
      if (!fresh) return;
      if (fresh.file_reference != null) el.dataset.fileReference = String(fresh.file_reference);
      if (fresh.access_hash != null) el.dataset.accessHash = String(fresh.access_hash);
    });
  },

  applyParsedEditMessage(data) {
    if (!data) return;
    const messageId = this.resolveUpdateMessageId(data);
    if (messageId == null) return;
    if (data.peer_id != null && !this.isCurrentPeer(data.peer_id)) return;

    // Build the full set of incoming ids the echo could be referring
    // to — the anchor id plus every album member id the coalescer
    // folded in. The bubble can match by any of them.
    const incomingIds = [messageId];
    if (Array.isArray(data.grouped_message_ids)) {
      for (const memberId of data.grouped_message_ids) {
        if (memberId != null && !incomingIds.includes(memberId)) {
          incomingIds.push(memberId);
        }
      }
    }
    const anyOverlap = (list) =>
      Array.isArray(list) && list.some((id) => incomingIds.includes(id));

    for (const group of this.messageGroups) {
      const idx = group.messages.findIndex((m) => {
        if (!m) return false;
        if (incomingIds.includes(m.id)) return true;
        if (anyOverlap(m.grouped_message_ids)) return true;
        if (anyOverlap(m.awaiting_msg_ids)) return true;
        return false;
      });
      if (idx === -1) continue;
      const previous = group.messages[idx];

      // Optimistic-send echo path: this isn't a real "edit", it's the
      // server-side `updateNewMessage` finally landing for a bubble
      // we already rendered through the pending / awaiting flow. The
      // temp id (`pending-…`) or awaiting marker is replaced with
      // the real id; pending / awaiting flags are cleared so the
      // bubble graduates to a fully-rendered server message.
      const isOptimisticEcho =
        previous.pending === true ||
        previous.awaiting_media === true ||
        (Array.isArray(previous.awaiting_msg_ids) && previous.awaiting_msg_ids.length > 0);

      const has = (key) => Object.prototype.hasOwnProperty.call(data, key);

      // Reactions-only fast path. Telegram echoes the FULL message on
      // every edit — text, media and reply markup come back verbatim
      // even when the user only touched a reaction. Detecting "field
      // present in payload" therefore over-fires: every reaction
      // toggle would rebuild the bubble body and reset the inline
      // `<video-round>` / `<audio-message>` playback state. Detect
      // "value actually changed" instead so the surgical
      // `applyReactionsPatch` runs whenever the only delta is the
      // chip strip.
      const reactionsTouched = has('reactions');
      // The comment counters of a channel post ride the same echo; like
      // reactions they patch their own bar and never rebuild the body.
      const repliesTouched = has('replies');
      const textChanged = ChatManager.editTextChanged(previous, data);
      const mediaChangedActually = ChatManager.editMediaChanged(previous, data);
      const replyMarkupChanged = ChatManager.editReplyMarkupChanged(previous, data);
      if (
        (reactionsTouched || repliesTouched)
        && !textChanged
        && !mediaChangedActually
        && !replyMarkupChanged
        && !isOptimisticEcho
      ) {
        // Bump `edit_date` alongside the reactions write so subsequent
        // diff polls match the server's timestamp; `applyReactionsPatch`
        // owns the store + DOM patch (and reseats the hover picker).
        if (typeof data.edit_date === 'number') {
          previous.edit_date = data.edit_date;
        }
        // Telegram rotates `file_reference` (and occasionally
        // `access_hash`) on every wire echo even when the underlying
        // media is unchanged. Mirror the fresh tokens onto the stored
        // record and the rendered inline players / gallery tiles so
        // the next `download_media` call doesn't trip
        // FILE_REFERENCE_EXPIRED.
        if (has('media')) {
          this.refreshMediaReferences(previous, data.media);
        }
        if (reactionsTouched) this.applyReactionsPatch(previous.id, data.reactions || null);
        if (repliesTouched) this.applyRepliesPatch(previous.id, data.replies || null);
        if (has('views') || has('forwards')) this.applyPostCounters(previous.id, data);
        return;
      }

      const merged = Object.assign({}, previous, {
        id: isOptimisticEcho ? messageId : previous.id,
        edited: isOptimisticEcho ? !!previous.edited : true,
        edit_date: typeof data.edit_date === 'number' ? data.edit_date : previous.edit_date,
        // A graduating send takes the server's date over the local guess.
        date: isOptimisticEcho && typeof data.date === 'number' && data.date > 0 ? data.date : previous.date,
      });

      // Text replacement is authoritative when the field is in the
      // payload — an empty string means "caption removed", which is
      // a legal edit outcome. The HTML / entities pair travels with
      // the plain text so a single hop replaces the whole text
      // bundle; without the pair, formatting from the old text would
      // leak onto the new content.
      if (has('text') || has('message') || has('text_html') || Array.isArray(data.entities)) {
        const newText = has('text')
          ? (typeof data.text === 'string' ? data.text : '')
          : has('message')
          ? (typeof data.message === 'string' ? data.message : '')
          : previous.text || '';
        merged.text = newText;
        merged.text_html = has('text_html')
          ? (typeof data.text_html === 'string' ? data.text_html : '')
          : newText;
        merged.entities = Array.isArray(data.entities) ? data.entities.slice() : undefined;
      }

      // Reply markup is wiped when the new payload omits it
      // explicitly (`reply_markup: null`); a missing field leaves
      // the existing one alone.
      if (has('reply_markup')) {
        if (data.reply_markup == null) delete merged.reply_markup;
        else merged.reply_markup = data.reply_markup;
      }

      // Media replacement: a full edit can add, swap, or remove the
      // attachment. The `media` field is authoritative when present,
      // BUT there is one case where we must leave it alone — the
      // bubble is a coalesced album and the edit is for one of its
      // members. Telegram sends `updateEditMessage` for the specific
      // member whose caption changed; the payload's `media` carries
      // only that member's photo. Replacing the bubble's `media[]`
      // with the single-member array would shrink the album down to
      // one photo and discard the rest.
      //
      // Recognise the case from the bubble side alone: an album
      // bubble (`previous.grouped_id` set) whose `media[]` is strictly
      // longer than the incoming list AND whose existing items
      // include every incoming id. The edit payload itself does not
      // need to carry `grouped_id` — Telegram routinely omits it on
      // single-member edits, so requiring it would let the wipe path
      // fire and shrink the gallery.
      let mediaChanged = false;
      if (has('media')) {
        const isEmpty =
          data.media == null ||
          (Array.isArray(data.media) && data.media.length === 0);
        const incomingArr = isEmpty
          ? []
          : Array.isArray(data.media)
          ? data.media
          : [data.media];

        const isAlbumMemberEdit =
          !isEmpty &&
          previous &&
          previous.grouped_id != null &&
          previous.grouped_id !== '' &&
          Array.isArray(previous.media) &&
          previous.media.length > incomingArr.length &&
          incomingArr.every((item) => {
            if (!item || item.id == null) return false;
            const incomingId = String(item.id);
            return previous.media.some(
              (existing) => existing && existing.id != null && String(existing.id) === incomingId
            );
          });

        if (!isAlbumMemberEdit) {
          delete merged.content;
          delete merged.media_type;
          delete merged.media_details;
          if (isEmpty) {
            delete merged.media;
          } else {
            merged.media = incomingArr;
          }
          mediaChanged = true;
        }
      }

      // Reactions ride alongside text / media edits in the same
      // `updateEditMessage` payload. The reactions-only fast path
      // above handles the pure case; here we just fold the new block
      // into `merged` so the body rebuild renders the right chip
      // strip. `null` / empty results clears every reaction.
      if (reactionsTouched) {
        merged.reactions = data.reactions || null;
      }
      if (repliesTouched) {
        merged.replies = data.replies || null;
      }

      // Counters only grow (see `applyPostCounters`); whether it is a
      // channel post is the server's word.
      ['views', 'forwards'].forEach((key) => {
        if (!has(key) || data[key] == null) return;
        const value = Number(data[key]);
        const current = Number(previous[key]);
        if (!Number.isFinite(value) || value < 0) return;
        if (previous[key] != null && Number.isFinite(current) && current >= value) return;
        merged[key] = Math.trunc(value);
      });
      if (typeof data.post === 'boolean') merged.post = data.post;

      if (isOptimisticEcho) {
        delete merged.pending;
        delete merged.failed;
        delete merged.awaiting_media;
        delete merged.awaiting_msg_ids;
      }

      // Forward grouped metadata so subsequent album-member echoes
      // and bulk deletes resolve to this bubble.
      if (data.grouped_id != null && data.grouped_id !== '') {
        merged.grouped_id = data.grouped_id;
      }
      if (Array.isArray(data.grouped_message_ids) && data.grouped_message_ids.length) {
        merged.grouped_message_ids = data.grouped_message_ids.slice();
      }

      delete merged.__normalized;
      const renormalised = ChatManager.normalizeMessage(merged);

      // The edit may have stripped every renderable bit (caption +
      // media). `shouldDisplayMessage` is the source of truth for
      // "is there anything to show" — if not, drop the bubble
      // entirely so it doesn't render as a hollow shell.
      if (!renormalised || !MessageProcessor.shouldDisplayMessage(renormalised)) {
        group.messages.splice(idx, 1);
        const root = this.elements.messagesList;
        const probeIds = [previous.id, messageId];
        if (Array.isArray(previous.grouped_message_ids)) {
          for (const gid of previous.grouped_message_ids) probeIds.push(gid);
        }
        let node = null;
        if (root) {
          for (const probeId of probeIds) {
            if (probeId == null) continue;
            node = root.querySelector(`.message-item[data-message-id="${probeId}"]`);
            if (node) break;
          }
        }
        if (node) {
          this.removeMessageItemElements([node]);
        } else {
          this.updateSection(group);
        }
        return;
      }

      // A send graduating to its server id may already be read, and is the
      // newest message the timeline holds.
      this.applyReadMark(renormalised);
      group.messages[idx] = renormalised;
      if (isOptimisticEcho && Number(messageId) > (Number(this.newestMessageId) || 0)) {
        this.newestMessageId = Number(messageId);
      }

      // Visual smoothness: when the edit only touched text / meta
      // (no media swap, no media wipe, no optimistic-id graduation),
      // patch the bubble's body in place so the loaded gallery
      // images keep their decoded buffers and don't flicker through
      // a re-fetch.
      if (!mediaChanged && !isOptimisticEcho && this.patchMessageBodyInPlace(renormalised)) {
        // The comment bar sits beside the body, not inside it.
        this.refreshCommentButtonDom(renormalised);
        return;
      }

      // Media changed or the optimistic temp graduated to the real id.
      // Replace just this bubble's DOM rather than blowing away the
      // whole section — siblings' decoded `<img>` buffers and inline
      // players stay intact, so a single edit no longer paints a
      // transient `loading` shimmer across every media tile in the
      // section.
      if (this.replaceMessageItemInPlace(previous.id, renormalised)) {
        return;
      }

      this.updateSection(group);
      return;
    }
  },

  /**
   * In-place patch of a single bubble's body — used for caption-only
   * edits so the already-decoded gallery images stay attached and
   * the user does not see them flash through a re-fetch. Returns
   * `false` when the bubble is not in the live DOM (virtualised
   * away or never rendered), letting the caller fall back to the
   * standard section rebuild.
   */
  patchMessageBodyInPlace(message) {
    const root = this.elements.messagesList;
    if (!root || !message || message.id == null) return false;
    const item = root.querySelector(`.message-item[data-message-id="${message.id}"]`);
    if (!item) return false;
    const bubble = item.querySelector('.message-bubble');
    if (!bubble) return false;

    const newBody = MessageRenderer.createMessageBody(message);
    const oldBody = bubble.querySelector(':scope > .message-body');
    if (oldBody) {
      oldBody.replaceWith(newBody);
    } else {
      bubble.appendChild(newBody);
    }

    // A bot editing a message usually edits its buttons with it.
    this.patchInlineKeyboard(item, message);

    // Bubble-level `media-only` toggles with content shape: a caption
    // added to a previously bare gallery promotes the bubble out of
    // media-only, and a caption removal does the reverse. Reactions
    // / voice / audio / video-note short-circuit out of media-only
    // the same way `createMessageElement` decides on first render.
    const hasGallery = !!bubble.querySelector(':scope > .image-gallery');
    const hasInlinePlayer = !!newBody.querySelector('voice-message, audio-message, video-round, file-card');
    const hasText = !!newBody.querySelector('.message-text');
    const hasReactions =
      !!(message.reactions && Array.isArray(message.reactions.results) && message.reactions.results.length);
    if (hasGallery && !hasReactions && !hasText && !hasInlinePlayer) {
      bubble.classList.add('media-only');
    } else {
      bubble.classList.remove('media-only');
    }

    return true;
  },

  /**
   * Replace the inline keyboard drawn under a bubble with the one
   * `message` carries now (or drop it).
   */
  patchInlineKeyboard(item, message) {
    if (typeof BotKeyboard === 'undefined' || !item) return;
    const content = item.querySelector('.message-content');
    if (!content) return;
    const existing = content.querySelector(':scope > .inline-keyboard');
    const next = BotKeyboard.createInline(message);
    if (existing && next) existing.replaceWith(next);
    else if (existing) existing.remove();
    else if (next) content.appendChild(next);
    item.classList.toggle('has-inline-keyboard', !!next);
    MessageRenderer.fitKeyboardToMedia(content, item.querySelector('.message-bubble'));
  },

  /**
   * Swap a single `.message-item` element for a freshly-rendered
   * version. Reserved for cases where the bubble's contents change
   * but the section's chunk structure does not — optimistic-send
   * graduation (temp id → real id), pending-state patches, and edits
   * that touch the media gallery itself.
   *
   * Rebuilding the whole section via `updateSection` would also work
   * but blasts `innerHTML` — every sibling bubble loses its `<img>`
   * decoded buffer and the media loader re-arms, painting `loading`
   * onto tiles that had been settled for ages. Touching only this
   * one bubble's DOM keeps every sibling untouched.
   *
   * Position-in-group state (`message-first-in-group`,
   * `message-last-in-group`, `has-group-avatar`) and ephemeral flags
   * (`unread-message`, `new-update`, `message-selected`) are carried
   * over to the replacement so the user-visible state survives the
   * swap.
   *
   * Returns `false` when the bubble is not in the live DOM (buffered
   * or never rendered), letting the caller fall back to the standard
   * section rebuild.
   */
  replaceMessageItemInPlace(oldId, message) {
    const root = this.elements.messagesList;
    if (!root || !message || message.id == null) return false;
    const candidates = [];
    if (oldId != null && oldId !== message.id) candidates.push(oldId);
    candidates.push(message.id);
    let item = null;
    for (const id of candidates) {
      item = root.querySelector(`.message-item[data-message-id="${id}"]`);
      if (item) break;
    }
    if (!item) return false;

    const bubblesGroup = item.parentElement;
    const siblings = bubblesGroup
      ? Array.from(bubblesGroup.querySelectorAll(':scope > .message-item'))
      : [item];
    const total = siblings.length || 1;
    const index = siblings.indexOf(item);
    const chunkIsLast = !!(
      bubblesGroup && bubblesGroup.classList.contains('bubbles-group-last')
    );
    const hasGroupAvatar = item.classList.contains('has-group-avatar');

    const preserved = {
      first: item.classList.contains('message-first-in-group'),
      last: item.classList.contains('message-last-in-group'),
      unread: item.classList.contains('unread-message'),
      newUpdate: item.classList.contains('new-update'),
      selected: item.classList.contains('message-selected'),
    };

    // Carry the read-timer over so the read-receipt scheduler does
    // not double-fire after the swap.
    const readTimer = item.dataset.readTimer;

    const replacement = MessageRenderer.createMessageElement(
      message,
      index,
      total,
      0,
      chunkIsLast,
      hasGroupAvatar
    );
    replacement.classList.toggle('message-first-in-group', preserved.first);
    replacement.classList.toggle('message-last-in-group', preserved.last);
    if (preserved.unread) replacement.classList.add('unread-message');
    if (preserved.newUpdate) replacement.classList.add('new-update');
    if (preserved.selected) replacement.classList.add('message-selected');
    if (readTimer) replacement.dataset.readTimer = readTimer;

    item.replaceWith(replacement);
    return true;
  },

  /**
   * O(1) probe against the in-memory message groups. Used to skip
   * duplicate inserts when the same message id surfaces through more
   * than one update path (sent echo + new-message frame, etc.).
   */
  messageHasId(messageId) {
    for (const group of this.messageGroups) {
      for (const msg of group.messages) {
        if (msg.id === messageId) return true;
        if (Array.isArray(msg.grouped_message_ids) && msg.grouped_message_ids.includes(messageId)) {
          return true;
        }
        // Optimistic-send reconciliation: the RPC ack stashes the
        // resolved msg id on the temp bubble before the live echo
        // arrives. Treat that hint as authoritative so the echo
        // patches the temp in place instead of inserting a sibling.
        if (Array.isArray(msg.awaiting_msg_ids) && msg.awaiting_msg_ids.includes(messageId)) {
          return true;
        }
      }
    }
    return false;
  },

  /**
   * Replace previously rendered album fragments with the full album
   * carried by an incoming slice.
   *
   * When a live `updateNewMessage` lands for a single album member
   * before the cross-batch buffer can fold its siblings (or before a
   * `parse_messages` round-trip returns the server-coalesced album),
   * the timeline ends up with one or more partial bubbles per album.
   * A subsequent paging slice / live frame that ships the full album
   * must supersede those fragments instead of rendering alongside.
   *
   * Two removal rules:
   *   1. Stray fragments with no `grouped_id` whose `id` shows up in
   *      one of the incoming albums' member sets — clearly a single-
   *      member live update rendered before its siblings arrived.
   *   2. Bubbles that share an incoming album's `grouped_id` but
   *      carry strictly fewer media items than the incoming record.
   *      A bubble that already has the same media count (or more) is
   *      left in place so an overlap-paging round-trip can't wipe a
   *      complete album that subsequent dedup would just rebuild.
   */
  consolidateAlbumFragments(incoming) {
    if (!Array.isArray(incoming) || incoming.length === 0) return;

    const mediaCount = (msg) => {
      if (!msg) return 0;
      if (Array.isArray(msg.media)) return msg.media.length;
      if (Array.isArray(msg.content)) return msg.content.length;
      return 0;
    };

    const byGroupedId = new Map();
    const memberIds = new Set();
    for (const msg of incoming) {
      if (!msg || msg.grouped_id == null || msg.grouped_id === '') continue;
      byGroupedId.set(String(msg.grouped_id), mediaCount(msg));
      if (msg.id != null) memberIds.add(msg.id);
      if (Array.isArray(msg.grouped_message_ids)) {
        for (const id of msg.grouped_message_ids) {
          if (id != null) memberIds.add(id);
        }
      }
      if (Array.isArray(msg.album_msg_ids)) {
        for (const id of msg.album_msg_ids) {
          if (id != null) memberIds.add(id);
        }
      }
    }
    if (byGroupedId.size === 0 && memberIds.size === 0) return;

    for (const group of this.messageGroups) {
      const before = group.messages.length;
      group.messages = group.messages.filter((msg) => {
        if (!msg) return true;
        if (msg.grouped_id != null && msg.grouped_id !== '') {
          const key = String(msg.grouped_id);
          if (byGroupedId.has(key)) {
            const incomingCount = byGroupedId.get(key);
            return mediaCount(msg) >= incomingCount;
          }
          return true;
        }
        // Stray single-member fragment: no grouped_id, but its id
        // belongs to one of the incoming albums.
        if (msg.id != null && memberIds.has(msg.id)) return false;
        return true;
      });
      if (group.messages.length !== before) {
        this.updateSection(group);
      }
    }
  },

  /**
   * Build the set of every message id we already render — bubble
   * anchor ids plus every album member id folded into a coalesced
   * bubble. Paging dedup must consult this set, not just `msg.id`,
   * otherwise the same album member resurfacing through a fresh
   * `parse_messages` slice would render as a sibling bubble next to
   * its own album. Returning a `Set` keeps the per-page filter at
   * O(1) per message.
   */
  collectKnownMessageIds() {
    const known = new Set();
    for (const group of this.messageGroups) {
      for (const msg of group.messages) {
        if (!msg) continue;
        if (msg.id != null) known.add(msg.id);
        if (Array.isArray(msg.grouped_message_ids)) {
          for (const id of msg.grouped_message_ids) {
            if (id != null) known.add(id);
          }
        }
      }
    }
    return known;
  },

  /**
   * The open chat was read up to `maxId` elsewhere — another device of
   * the account, or the read marks of a loaded slice. The server has it:
   * nothing at or below it is reported again (ReadSync), and the messages
   * up to it stop being unread here.
   */
  applyInboxReadForCurrentDialog(maxId) {
    const max = Number(maxId);
    if (!this.currentDialog || !Number.isFinite(max) || max <= 0) return;
    const account = AccountsComponent.getCurrentAccount();
    if (account && account.id) ReadSync.noteRead(account.id, this.currentDialog.id, max);
    if (this.unreadCount <= 0) return;

    const newest = Number(this.newestMessageId);
    if (!this.hasMoreNewerMessages && Number.isFinite(newest) && max >= newest) {
      this.resetUnreadCount();
      return;
    }
    const root = this.elements && this.elements.messagesList;
    if (!root) return;
    root.querySelectorAll('.message-item.unread-message').forEach((element) => {
      const id = Number(element.dataset.messageId);
      if (Number.isFinite(id) && id <= max) this.markSingleMessageAsRead(element, String(id));
    });
    this.updateUnreadCountDisplay();
  },

  /**
   * The peer has read our messages up to `maxId` — a live outbox read
   * update, or the read marks of a loaded slice. Every outgoing message up
   * to it shows ✓✓: bubbles on screen are patched in place, a virtualised
   * section in its stored markup, and messages arriving later take the
   * mark from `readOutboxMaxId` (`applyReadMark`). The mark never moves
   * back.
   */
  applyOutboxReadForCurrentDialog(maxId) {
    const incoming = Number(maxId);
    if (!this.currentDialog) return;
    // The highest mark known wins; the loaded messages are brought up to
    // it every time — a freshly loaded slice may predate a mark seen
    // earlier (from the dialog list or a live update).
    if (Number.isFinite(incoming) && incoming > this.readOutboxMaxId) this.readOutboxMaxId = incoming;
    const max = this.readOutboxMaxId;
    if (max <= 0) return;
    for (const group of this.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      let virtualised = false;
      group.messages.forEach((message, index) => {
        if (!message || !message.out || message.read || !ChatManager.isReadUpTo(message, max)) return;
        const updated = Object.assign({}, message, { read: true });
        group.messages[index] = updated;
        if (!this.refreshDeliveryStatusDom(updated)) virtualised = true;
      });
      if (virtualised) this.refreshBufferedSectionHtml(group);
    }
  },

  /**
   * Whether an outgoing message falls under a read mark of `maxId`: its
   * server id is at or below it — or, for a bubble still waiting for its
   * echo, one of the ids its send returned is.
   */
  isReadUpTo(message, maxId) {
    const ids = [message.id].concat(Array.isArray(message.awaiting_msg_ids) ? message.awaiting_msg_ids : []);
    return ids.some((id) => {
      const numeric = Number(id);
      return Number.isFinite(numeric) && numeric > 0 && numeric <= maxId;
    });
  },

  /** Give an outgoing message of the open dialog the read mark it is under. */
  applyReadMark(message) {
    if (
      message &&
      message.out &&
      !message.read &&
      this.readOutboxMaxId > 0 &&
      ChatManager.isReadUpTo(message, this.readOutboxMaxId)
    ) {
      message.read = true;
    }
    return message;
  },

  /**
   * Take the read marks a `parse_messages` slice carries (its `dialog`
   * block): how far the peer read our messages and how far we read theirs.
   */
  applyDialogMarks(response, dialogId) {
    if (!this.currentDialog || this.currentDialog.id !== dialogId) return;
    const payload = response && response.result ? response.result : response || {};
    const marks = payload.dialog && typeof payload.dialog === 'object' ? payload.dialog : null;
    // Without marks of its own the slice still takes the mark known so far.
    this.applyOutboxReadForCurrentDialog(marks ? marks.read_outbox_max_id : null);
    if (!marks) return;
    const account = AccountsComponent.getCurrentAccount();
    if (account && account.id) ReadSync.noteRead(account.id, dialogId, marks.read_inbox_max_id);
  },

  /**
   * Bring the delivery indicator of one rendered bubble in line with its
   * message. Returns `false` when the bubble is not in the live DOM.
   */
  refreshDeliveryStatusDom(message) {
    const root = this.elements && this.elements.messagesList;
    if (!root || !message || message.id == null) return false;
    const item = root.querySelector(`.message-item[data-message-id="${message.id}"]`);
    const meta = item && item.querySelector('.message-bubble .message-meta');
    if (!meta) return false;
    const state = MessageRenderer.deliveryStateOf(message);
    const existing = meta.querySelector(':scope > .delivery-status');
    if (!state) {
      if (existing) existing.remove();
    } else if (!existing || existing.dataset.state !== state) {
      const fresh = MessageRenderer.createDeliveryStatus(state);
      if (existing) existing.replaceWith(fresh);
      else meta.appendChild(fresh);
    }
    return true;
  },

  /**
   * New counters of a channel post (`views`, `forwards`) — a counters
   * refresh, a counted view, a live update. They only grow: answers
   * crossing on the wire never take the shown count back. The views are
   * patched into the bubble in place (or into the stored markup of a
   * virtualised section). Returns whether the post is in the loaded slice.
   */
  applyPostCounters(messageId, counters) {
    if (messageId == null || !counters || !Array.isArray(this.messageGroups)) return false;
    const numericId = Number(messageId);
    for (const group of this.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      const idx = group.messages.findIndex((m) => m && Number(m.id) === numericId);
      if (idx === -1) continue;
      const message = group.messages[idx];
      const patch = {};
      ['views', 'forwards'].forEach((key) => {
        if (counters[key] == null) return;
        const value = Number(counters[key]);
        if (!Number.isFinite(value) || value < 0) return;
        const current = Number(message[key]);
        if (message[key] != null && Number.isFinite(current) && current >= value) return;
        patch[key] = Math.trunc(value);
      });
      if (!Object.keys(patch).length) return true;
      const updated = Object.assign({}, message, patch);
      group.messages[idx] = updated;
      if ('views' in patch && !this.refreshViewsDom(updated)) {
        this.refreshBufferedSectionHtml(group);
      }
      return true;
    }
    return false;
  },

  /**
   * Show a post's views in its rendered bubble. Returns `false` when the
   * bubble is not in the live DOM.
   */
  refreshViewsDom(message) {
    const root = this.elements && this.elements.messagesList;
    if (!root || !message || message.id == null) return false;
    const item = root.querySelector(`.message-item[data-message-id="${message.id}"]`);
    const body = item && item.querySelector('.message-bubble > .message-body');
    const meta = body && body.querySelector(':scope > .message-meta');
    if (!meta) return false;
    const views = MessageRenderer.viewsOf(message);
    if (views == null) return true;
    const existing = meta.querySelector(':scope > .message-views');
    if (existing) {
      MessageRenderer.patchViewsCounter(existing, views);
    } else {
      meta.insertBefore(MessageRenderer.createViewsCounter(views), meta.firstChild);
    }
    body.style.setProperty('--meta-extra-w', MessageRenderer.viewsReserveWidth(views) + 'px');
    return true;
  },

  /**
   * Show notification for new messages
   */
  showNewMessageNotification(count) {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
      return;
    }

    try {
      const dialogTitle = this.currentDialog.title || I18n.t('messages.unknown_title');
      const message = count === 1 ? I18n.t('messages.new_message') : I18n.t('messages.new_messages_count', { count });

      const notification = new Notification(`${dialogTitle}`, {
        body: message,
        icon: '/favicon.ico',
        tag: `new-message-${this.currentDialog.id}`,
        requireInteraction: false,
      });

      // Auto-close after 5 seconds
      setTimeout(() => {
        notification.close();
      }, 5000);

      // Focus window when notification is clicked
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
    } catch (error) {
      console.warn('Failed to show notification:', error);
    }
  },

  /**
   * Get stats for debugging
   */
  getStats() {
    const totalMessages = this.messageGroups.reduce((total, group) => total + group.messages.length, 0);

    return {
      totalGroups: this.messageGroups.length,
      totalMessages,
      unreadCount: this.unreadCount,
      isInitialized: this.isInitialized,
      hasMoreMessages: this.hasMoreMessages,
      currentDialog: this.currentDialog?.id || null,
      scroller: this.scroller ? this.scroller.getStats() : null,
    };
  },

  /**
   * Destroy chat manager
   */
  destroy() {
    // Clean up all pending read timers
    if (this.elements.messagesList) {
      const messagesWithTimers = this.elements.messagesList.querySelectorAll('.message-item[data-read-timer]');
      messagesWithTimers.forEach((msg) => {
        if (msg.dataset.readTimer) {
          clearTimeout(msg.dataset.readTimer);
          delete msg.dataset.readTimer;
        }
      });
    }

    // Cleanup unread message observer
    if (this.unreadMessageObserver) {
      this.unreadMessageObserver.disconnect();
      this.unreadMessageObserver = null;
    }

    if (this.scroller) {
      this.scroller.destroy();
      this.scroller = null;
    }

    // Remove event listeners
    Object.entries(this.boundHandlers).forEach(([event, handler]) => {
      // Clean up event listeners
    });

    this.messageGroups = [];
    this.currentDialog = null;
    this.currentAccount = null;
    this.isInitialized = false;
    this.visibleUnreadMessages.clear();

    if (CONSTANTS.APP.DEBUG) {
      console.log('💬 Integrated Chat Manager destroyed');
    }
  },
};
