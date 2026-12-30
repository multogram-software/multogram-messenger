/**
 * Messenger - Quick Reaction Picker
 *
 * The hover strip that reacts to a message without opening a menu: a
 * 26 px circle docked at the bubble's corner that grows into a column of
 * picks on hover (styles: `.quick-reaction-trigger` in emoji.css). One
 * element is kept alive per message list and re-parented to whichever
 * bubble is under the cursor, so it scrolls with its bubble without any
 * position tracking.
 *
 * One instance serves one message list; the chat and the comments thread
 * each own one. What can be picked and what a pick does belong to the
 * owner:
 *
 *   const picker = new QuickReactionPicker({
 *     list,                                   // scroll viewport of `.message-item`s
 *     getPicks: (item) => [...],              // [] keeps the strip hidden
 *     onPick: (messageId, pick) => {...},
 *   });
 *   picker.refresh(messageId);                // the message's reactions changed
 *   picker.destroy();
 */
class QuickReactionPicker {
  /**
   * Geometry of the closed circle relative to its host and the height of
   * the expanded pill — mirrors `emoji.css`, keep them in sync.
   * `*ClosedBottomOffset` is how far the closed circle's bottom sits below
   * the host's bottom edge (bubbles: `bottom:-8px`, round videos: 0).
   */
  static GEOMETRY = {
    closedHeight: 26,
    expandedHeight: 122,
    bubbleClosedBottomOffset: 8,
    roundClosedBottomOffset: 0,
  };

  /**
   * Lift for the message-item (and its bubbles-group) owning the strip.
   * Each `.message-item` is its own stacking context (`translateZ(0)`), so
   * without the lift an expanded pill would be painted under the next
   * bubble and stop receiving `:hover`.
   */
  static ANCHOR_CLASS = 'is-reaction-anchor';

  // Delays matched to the transitions in `emoji.css`.
  static HIDE_DELAY = 180;
  static SWITCH_DELAY = 240;
  static DETACH_DELAY = 280;

  /**
   * @param {object} options
   * @param {HTMLElement} options.list - Scroll viewport holding the message items.
   * @param {(item: HTMLElement) => object[]} options.getPicks - Picks for a hovered item.
   * @param {(messageId: number, pick: object) => void} options.onPick - Runs a pick.
   */
  constructor({ list, getPicks, onPick }) {
    this.list = list;
    this.getPicks = getPicks;
    this.onPick = onPick;

    this.trigger = null;
    this.activeItem = null;
    this.hideTimer = null;
    this.switchTimer = null;
    this.detachTimer = null;
    this.pickKey = '';
    // Button -> pick of the current render, so a click needs no parsing.
    this.picksByButton = new WeakMap();

    this.listeners = [];
    this.resizeObserver = null;
    this.mount();
  }

  // -----------------------------------------------------------------
  // Wiring
  // -----------------------------------------------------------------

  listen(target, type, handler, options) {
    target.addEventListener(type, handler, options);
    this.listeners.push(() => target.removeEventListener(type, handler, options));
  }

  mount() {
    const trigger = document.createElement('div');
    trigger.className = 'quick-reaction-trigger';
    trigger.setAttribute('role', 'menu');
    if (typeof I18n !== 'undefined') trigger.setAttribute('aria-label', I18n.t('messages.quick_reactions'));
    this.trigger = trigger;

    const isInside = (target, node) => !!(target && node && (target === node || node.contains(target)));
    // Moving onto the bubble body or onto the strip keeps it open.
    const ownsTrigger = (related) => isInside(related, trigger) || isInside(related, this.activeItem);

    this.listen(this.list, 'mouseover', (event) => {
      const item = event.target.closest('.message-item');
      if (!item || !this.list.contains(item)) return;
      this.show(item);
    });

    this.listen(this.list, 'mouseout', (event) => {
      const item = event.target.closest('.message-item');
      if (!item || item !== this.activeItem) return;
      if (ownsTrigger(event.relatedTarget)) return;
      this.scheduleHide();
    });

    this.listen(trigger, 'mouseenter', () => {
      this.cancelHide();
      // The layout may have shifted between the hover on the bubble and
      // this mouseenter (images loading above, scroller compensation):
      // re-check the expansion direction before `:hover` grows the pill.
      if (!this.activeItem) return;
      const host = this.resolveHost(this.activeItem);
      if (host) this.syncDirection(this.pickDirection(host));
    });

    this.listen(trigger, 'mouseleave', (event) => {
      if (ownsTrigger(event.relatedTarget)) return;
      this.scheduleHide();
    });

    this.listen(trigger, 'click', (event) => {
      const button = event.target.closest('.quick-reaction-pick');
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      const item = this.activeItem;
      const pick = this.picksByButton.get(button);
      if (!item || !pick) return;
      const messageId = Number(item.dataset.messageId);
      this.hide();
      if (Number.isFinite(messageId)) this.onPick(messageId, pick);
    });

    // Keep the anchor pick docked while `max-height` animates: re-pin the
    // scroll to the anchor edge on every height change (bottom for upward
    // expansion, top for `is-expand-down`). Wheel scrolling inside the open
    // strip changes only `scrollTop`, never the size, so it is unaffected.
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        trigger.scrollTop = trigger.classList.contains('is-expand-down') ? 0 : trigger.scrollHeight;
      });
      this.resizeObserver.observe(trigger);
    }

    // Scrolling the list means the user moved past this message. The
    // listener sits on the list itself — the scrolling element.
    this.listen(
      this.list,
      'scroll',
      () => {
        if (this.activeItem) this.hide();
      },
      { passive: true }
    );

    // An outside click dismisses the strip.
    this.listen(document, 'click', (event) => {
      if (!this.activeItem) return;
      if (ownsTrigger(event.target)) return;
      this.hide();
    });
  }

  /** Tear the picker down: listeners, observer and the strip itself. */
  destroy() {
    this.hide();
    clearTimeout(this.detachTimer);
    this.listeners.forEach((remove) => remove());
    this.listeners = [];
    if (this.resizeObserver) this.resizeObserver.disconnect();
    this.resizeObserver = null;
    if (this.trigger) {
      ReactionPicks.teardown(this.trigger);
      this.trigger.remove();
    }
    this.trigger = null;
  }

  // -----------------------------------------------------------------
  // Show / hide
  // -----------------------------------------------------------------

  /**
   * React to a `.message-item` hover:
   *   1. the item already shows the strip — cancel any pending hide;
   *   2. the strip is visible on another bubble — fade it out, then
   *      re-parent and fade in (a fast sweep collapses into one move);
   *   3. first show — render the picks, mount, fade in.
   * Items without a numeric server id (pending bubbles) get no strip.
   */
  show(item) {
    const trigger = this.trigger;
    if (!trigger || !item) return;

    const idAttr = item.dataset.messageId;
    if (!idAttr || !/^\d+$/.test(String(idAttr))) {
      this.hide();
      return;
    }

    const picks = this.getPicks(item) || [];
    if (!picks.length) {
      this.hide();
      return;
    }

    const host = this.resolveHost(item);
    if (!host) {
      this.hide();
      return;
    }
    const direction = this.pickDirection(host);
    this.renderPicks(picks, direction);

    // The direction class follows the freshly ordered picks, so CSS picks
    // the right anchor (`:last-child` up, `:first-child` down) even while
    // a fade on the previous bubble is still running.
    trigger.classList.toggle('is-expand-down', direction === 'down');

    this.cancelHide();
    // A pending detach from the previous hide would rip the strip out
    // mid-fade on a quick re-hover.
    if (this.detachTimer) {
      clearTimeout(this.detachTimer);
      this.detachTimer = null;
    }

    if (this.activeItem === item && trigger.classList.contains('is-visible')) return;

    // A detached strip reads as "not visible" whatever its classes say.
    const wasVisible = trigger.classList.contains('is-visible') && trigger.isConnected;
    this.activeItem = item;

    // A switch fade is in flight; it places the strip on whatever the
    // active item is when it settles.
    if (this.switchTimer != null) return;

    if (!wasVisible) {
      this.placeAndReveal();
      return;
    }
    // Retract from the previous bubble first; re-parenting mid-retract
    // would snap the strip across the list.
    trigger.classList.remove('is-visible');
    this.switchTimer = setTimeout(() => this.placeAndReveal(), QuickReactionPicker.SWITCH_DELAY);
  }

  /**
   * Build the pick buttons for `direction`. The anchor pick (shown in the
   * closed circle) is the last DOM child when expanding up and the first
   * when expanding down, so the source order is reversed for `up`.
   * Skipped when the same picks in the same order are already rendered.
   */
  renderPicks(picks, direction) {
    const trigger = this.trigger;
    const ordered = direction === 'up' ? picks.slice().reverse() : picks.slice();
    const key = direction + '|' + ordered
      .map((pick) => (pick.type === 'custom_emoji' ? 'c:' + pick.documentId : 'e:' + pick.emoji))
      .join('|');
    if (key === this.pickKey) return;

    ReactionPicks.teardown(trigger);
    trigger.textContent = '';
    this.picksByButton = new WeakMap();
    const lastIndex = ordered.length - 1;
    ordered.forEach((pick, index) => {
      const button = ReactionPicks.createButton(pick, {
        className: 'quick-reaction-pick',
        role: 'menuitem',
        labelKey: 'messages.react_with',
        size: 22,
        hostClass: 'in-quick-pick',
      });
      // Distance from the anchor pick drives the cascade in `emoji.css`.
      button.style.setProperty('--stagger-index', direction === 'up' ? lastIndex - index : index);
      this.picksByButton.set(button, pick);
      trigger.appendChild(button);
    });
    this.pickKey = key;
  }

  placeAndReveal() {
    this.switchTimer = null;
    const trigger = this.trigger;
    const target = this.activeItem;
    if (!trigger || !target || !document.body.contains(target)) return;

    // Round videos anchor to the 220×220 circle; every other kind to the
    // bubble's `.message-content`.
    const host = this.resolveHost(target);
    if (!host) return;
    const isRoundAnchor = host.tagName && host.tagName.toLowerCase() === 'video-round';
    trigger.classList.toggle('is-round-anchor', !!isRoundAnchor);
    // The final host decides the direction — the bubble may have moved
    // since the hover.
    const direction = this.pickDirection(host);
    trigger.classList.toggle('is-expand-down', direction === 'down');
    if (trigger.parentElement !== host) host.appendChild(trigger);
    this.applyAnchor(target);

    // `scrollHeight` reads 0 while the strip is `visibility: hidden`, so
    // the pin is repeated once it is visible.
    const pinScroll = () => {
      trigger.scrollTop = direction === 'down' ? 0 : trigger.scrollHeight;
    };
    pinScroll();
    // Two frames: one commits the re-parent, one the transitioned change.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (this.activeItem === target && this.trigger) {
          trigger.classList.add('is-visible');
          pinScroll();
        }
      });
    });
  }

  scheduleHide() {
    this.cancelHide();
    this.hideTimer = setTimeout(() => this.hide(), QuickReactionPicker.HIDE_DELAY);
  }

  cancelHide() {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  hide() {
    this.cancelHide();
    if (this.switchTimer) {
      clearTimeout(this.switchTimer);
      this.switchTimer = null;
    }
    // Drop the stacking lift as the exit starts, so the next hovered
    // bubble is not painted under a fading neighbour.
    this.clearAnchor();
    const trigger = this.trigger;
    if (trigger) {
      trigger.classList.remove('is-visible');
      // Detach once the exit animation settled; a quick re-hover cancels
      // this and keeps the mount. Detaching destroys the custom-emoji
      // players inside the picks, so the next show rebuilds them.
      clearTimeout(this.detachTimer);
      this.detachTimer = setTimeout(() => {
        this.detachTimer = null;
        if (this.trigger && !this.trigger.classList.contains('is-visible') && this.trigger.parentNode) {
          this.trigger.parentNode.removeChild(this.trigger);
          this.pickKey = '';
        }
      }, QuickReactionPicker.DETACH_DELAY);
    }
    this.activeItem = null;
  }

  /**
   * Re-run the show path for the item of `messageId` when it holds the
   * strip — its picks depend on the message's reactions (a capped message
   * only offers the reactions already on it).
   */
  refresh(messageId) {
    const item = this.activeItem;
    if (item && Number(item.dataset.messageId) === Number(messageId)) this.show(item);
  }

  // -----------------------------------------------------------------
  // Geometry
  // -----------------------------------------------------------------

  /** The element the strip docks under for `item`. */
  resolveHost(item) {
    if (!item) return null;
    const round = item.querySelector('.message-bubble.round-only video-round');
    if (round) return round;
    return item.querySelector('.message-content') || item;
  }

  /**
   * `up` (default, grows from the bubble's bottom corner) or `down` when
   * the expanded pill would clip above the visible list. Measured against
   * the list, which clips its descendants' painting; when neither side
   * fits, the side with more room wins.
   */
  pickDirection(host) {
    if (!host || !this.list) return 'up';
    const viewport = this.list.getBoundingClientRect();
    const rect = host.getBoundingClientRect();
    const geom = QuickReactionPicker.GEOMETRY;
    const isRoundAnchor = host.tagName && host.tagName.toLowerCase() === 'video-round';
    const closedBottom = rect.bottom + (isRoundAnchor ? geom.roundClosedBottomOffset : geom.bubbleClosedBottomOffset);
    const closedTop = closedBottom - geom.closedHeight;
    const padding = 8;
    const upRoom = closedBottom - (viewport.top + padding);
    const downRoom = viewport.bottom - padding - closedTop;
    if (upRoom >= geom.expandedHeight) return 'up';
    if (downRoom >= geom.expandedHeight) return 'down';
    return upRoom >= downRoom ? 'up' : 'down';
  }

  /**
   * Flip the open strip to `direction` in place: reverse the picks so the
   * anchor pick stays on the edge the strip grows from, and re-stagger
   * the cascade.
   * Custom-emoji players survive — appending a node only moves it.
   */
  syncDirection(direction) {
    const trigger = this.trigger;
    if (!trigger) return;
    const wantsDown = direction === 'down';
    if (trigger.classList.contains('is-expand-down') === wantsDown) return;
    trigger.classList.toggle('is-expand-down', wantsDown);

    const picks = Array.from(trigger.children).filter(
      (node) => node.classList && node.classList.contains('quick-reaction-pick')
    );
    if (!picks.length) return;
    const reordered = picks.slice().reverse();
    const lastIndex = reordered.length - 1;
    reordered.forEach((pick, index) => {
      pick.style.setProperty('--stagger-index', wantsDown ? index : lastIndex - index);
      trigger.appendChild(pick);
    });
    trigger.scrollTop = wantsDown ? 0 : trigger.scrollHeight;
    this.pickKey = direction + '|' + reordered
      .map((pick) =>
        pick.dataset.reactionType === 'custom_emoji'
          ? 'c:' + (pick.dataset.documentId || '')
          : 'e:' + (pick.dataset.reaction || '')
      )
      .join('|');
  }

  /**
   * Lift `item` and its bubbles-group above their siblings: the item
   * orders bubbles within a group, the group orders whole groups in the
   * list. Done in JS rather than `:has()` for older Chromium builds.
   */
  applyAnchor(item) {
    if (!this.list) return;
    const cls = QuickReactionPicker.ANCHOR_CLASS;
    const group = item && item.closest ? item.closest('.bubbles-group') : null;
    this.list.querySelectorAll('.message-item.' + cls).forEach((node) => {
      if (node !== item) node.classList.remove(cls);
    });
    this.list.querySelectorAll('.bubbles-group.' + cls).forEach((node) => {
      if (node !== group) node.classList.remove(cls);
    });
    if (!item || !item.classList) return;
    item.classList.add(cls);
    if (group) group.classList.add(cls);
  }

  clearAnchor() {
    if (!this.list) return;
    const cls = QuickReactionPicker.ANCHOR_CLASS;
    this.list.querySelectorAll('.message-item.' + cls + ', .bubbles-group.' + cls)
      .forEach((node) => node.classList.remove(cls));
  }
}
