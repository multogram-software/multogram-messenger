/**
 * Messenger - Reaction Picks
 *
 * The buttons every reaction picker offers — the hover strip docked on a
 * message (`QuickReactionPicker`) and the strip heading a message menu —
 * built from the canonical pick descriptor
 * `{ type: 'emoji' | 'custom_emoji', emoji, documentId, document? }`
 * that `ChatManager.listReactionPickerEmojis` produces.
 *
 * A button carries its pick in `data-*` (`data-reaction-type`,
 * `data-reaction` / `data-emoji` or `data-document-id`), so a delegated
 * handler can read it back through `ChatManager.pickFromChip`.
 */
const ReactionPicks = (function () {
  /** The glyph standing for a pick in labels. */
  function labelOf(pick) {
    if (pick.type === 'custom_emoji') return (pick.document && pick.document.alt) || '✨';
    return pick.emoji;
  }

  /**
   * One pick button.
   *
   * @param {object} pick - Canonical pick descriptor.
   * @param {object} [options]
   * @param {string} [options.className='reaction-pick'] - Button class.
   * @param {string} [options.role] - ARIA role (e.g. `menuitem`).
   * @param {string} [options.labelKey] - i18n key taking an `{emoji}` param.
   * @param {number} [options.size=24] - Custom-emoji render size, px.
   * @param {string} [options.hostClass] - Custom-emoji host class.
   * @returns {HTMLButtonElement}
   */
  function createButton(pick, options = {}) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = options.className || 'reaction-pick';
    button.dataset.reactionType = pick.type;
    if (options.role) button.setAttribute('role', options.role);

    const label = labelOf(pick);
    if (pick.type === 'custom_emoji') {
      button.dataset.documentId = pick.documentId;
      if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.create) {
        button.appendChild(CustomEmojiRenderer.create(
          { document_id: pick.documentId, document: pick.document },
          { size: options.size || 24, hostClass: options.hostClass, eager: true }
        ));
      } else {
        button.textContent = label;
      }
    } else {
      button.dataset.reaction = pick.emoji;
      button.dataset.emoji = pick.emoji;
      if (typeof EmojiProcessor !== 'undefined' && EmojiProcessor.getEmojiHTML) {
        button.innerHTML = EmojiProcessor.getEmojiHTML(pick.emoji);
      } else {
        button.textContent = pick.emoji;
      }
    }

    if (options.labelKey && typeof I18n !== 'undefined') {
      button.setAttribute('aria-label', I18n.t(options.labelKey, { emoji: label }));
    }
    return button;
  }

  /**
   * Translate vertical wheel input on a horizontal strip into horizontal
   * scroll, so off-screen picks are reachable with a plain mouse wheel.
   * Native horizontal gestures keep their direction. Idempotent.
   */
  function attachWheelScroll(strip) {
    if (!strip || strip.dataset.wheelScroll === 'true') return;
    strip.dataset.wheelScroll = 'true';
    strip.addEventListener(
      'wheel',
      (event) => {
        if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
        if (strip.scrollWidth <= strip.clientWidth) return;
        event.preventDefault();
        strip.scrollLeft += event.deltaY;
      },
      { passive: false }
    );
  }

  /** Remove the custom-emoji players of every pick under `root`. */
  function teardown(root) {
    if (!root || typeof CustomEmojiRenderer === 'undefined' || !CustomEmojiRenderer.destroy) return;
    root.querySelectorAll('.custom-emoji-host').forEach((host) => CustomEmojiRenderer.destroy(host));
  }

  return {
    createButton,
    attachWheelScroll,
    teardown,
  };
})();
