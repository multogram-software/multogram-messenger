/**
 * Dialog Component
 *
 * Custom UI replacement for the native `alert()`, `confirm()` and
 * `prompt()` browser dialogs, plus a generic `show()` helper for
 * arbitrary popup content (used for Telegram invite links, edit
 * dialogs, etc.). Every dialog returns a Promise so callers can
 * `await` user input asynchronously.
 *
 * Usage:
 *   await Dialog.alert('Saved');
 *   const ok  = await Dialog.confirm('Delete message?');
 *   const txt = await Dialog.prompt('New name', { defaultValue: '' });
 *   await Dialog.show({ title, body, buttons });
 *   const dialog = Dialog.open({ title, bodyElement, buttons, onClose });
 */
const Dialog = (function () {
  let stackEl = null;
  const stack = [];

  // Overlay exit duration. Matches the `--dur` transition on
  // `.dialog-overlay` plus a frame of slack, so the node is removed
  // after the fade has finished rather than cutting through it.
  const EXIT_TRANSITION_MS = 220;

  /**
   * Lazily create the root container that hosts every active dialog.
   * Anchored to <body> so dialogs render above the rest of the UI.
   */
  function ensureRoot() {
    if (stackEl && document.body.contains(stackEl)) return stackEl;
    stackEl = document.createElement('div');
    stackEl.id = 'dialog-root';
    stackEl.className = 'dialog-root';
    document.body.appendChild(stackEl);

    document.addEventListener('keydown', onKeyDown);
    return stackEl;
  }

  /**
   * Global Esc / Enter handler: applies to the topmost dialog only
   * so background dialogs don't intercept input.
   */
  function onKeyDown(event) {
    if (!stack.length) return;
    const top = stack[stack.length - 1];
    if (event.key === 'Escape' && top.options.dismissible !== false) {
      event.preventDefault();
      top.close({ confirmed: false, cancelled: true });
    } else if (event.key === 'Enter' && top.options.submitOnEnter !== false) {
      const focused = document.activeElement;
      if (focused && focused.tagName === 'TEXTAREA') return;
      const primary = top.element.querySelector('.dialog-btn.primary');
      if (primary) {
        event.preventDefault();
        primary.click();
      }
    }
  }

  /**
   * Plain-text → HTML escape used for any user-supplied string we
   * inject into the dialog body.
   */
  function escapeHtml(value) {
    if (value == null) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  /**
   * Build a dialog DOM tree from the user-supplied options. The
   * returned object exposes `element`, `close`, `options` so the
   * caller can interact with it.
   */
  function buildDialog(options) {
    const root = ensureRoot();

    const overlay = document.createElement('div');
    overlay.className = 'dialog-overlay';
    if (options.size) overlay.dataset.size = options.size;
    if (options.variant) overlay.dataset.variant = options.variant;

    const card = document.createElement('div');
    card.className = 'dialog-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'dialog-card-header';

    const titleEl = document.createElement('h3');
    titleEl.className = 'dialog-card-title';
    titleEl.textContent = options.title || '';
    header.appendChild(titleEl);

    if (options.dismissible !== false) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'dialog-close';
      closeBtn.setAttribute('aria-label', I18n.t('modals.close'));
      closeBtn.innerHTML = FeedbackParts.svg(FeedbackParts.ICONS.close, 2);
      closeBtn.addEventListener('click', () => {
        instance.close({ confirmed: false, cancelled: true });
      });
      header.appendChild(closeBtn);
    }

    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'dialog-body';

    if (options.html) {
      body.innerHTML = options.html;
    } else if (options.bodyElement instanceof Node) {
      body.appendChild(options.bodyElement);
    } else if (options.message) {
      const text = document.createElement('div');
      text.className = 'dialog-card-message';
      text.innerHTML = escapeHtml(options.message).replace(/\n/g, '<br>');
      body.appendChild(text);
    }

    card.appendChild(body);

    const footer = document.createElement('div');
    footer.className = 'dialog-footer';
    card.appendChild(footer);

    overlay.appendChild(card);
    root.appendChild(overlay);

    if (options.dismissible !== false) {
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) {
          instance.close({ confirmed: false, cancelled: true });
        }
      });
    }

    const instance = {
      element: card,
      overlay,
      options,
      body,
      footer,
      buttons: new Map(),
      close(result) {
        if (instance.closed) return;
        instance.closed = true;
        overlay.classList.add('dialog-overlay-hide');
        setTimeout(() => {
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          const idx = stack.indexOf(instance);
          if (idx !== -1) stack.splice(idx, 1);
          if (stack.length === 0 && stackEl && stackEl.children.length === 0) {
            // Keep root mounted for future dialogs.
          }
          if (typeof instance.onClose === 'function') {
            instance.onClose(result);
          }
        }, EXIT_TRANSITION_MS);
      },
    };

    if (Array.isArray(options.buttons)) {
      options.buttons.forEach((btn) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'dialog-btn';
        if (btn.variant) button.classList.add(btn.variant);
        if (btn.id) button.dataset.btnId = btn.id;
        button.textContent = btn.label || btn.id || '';
        if (btn.disabled) button.disabled = true;
        button.addEventListener('click', () => {
          if (typeof btn.onClick === 'function') {
            const maybe = btn.onClick(instance);
            if (maybe === false) return;
          }
          instance.close({
            confirmed: btn.confirmed === true,
            cancelled: btn.confirmed === false,
            buttonId: btn.id || null,
          });
        });
        instance.buttons.set(btn.id || btn.label || `btn-${instance.buttons.size}`, button);
        footer.appendChild(button);
      });
    }

    stack.push(instance);

    requestAnimationFrame(() => {
      overlay.classList.add('dialog-overlay-show');
    });

    setTimeout(() => {
      const focusTarget =
        card.querySelector('input, textarea, select') ||
        card.querySelector('.dialog-btn.primary') ||
        card.querySelector('.dialog-btn');
      if (focusTarget) focusTarget.focus();
    }, 30);

    return instance;
  }

  /**
   * Generic show() — returns a Promise that resolves when the user
   * dismisses the dialog or clicks a button.
   */
  function show(options) {
    return new Promise((resolve) => {
      const instance = buildDialog(options || {});
      instance.onClose = (result) => resolve(result || { confirmed: false, cancelled: true });
    });
  }

  /**
   * Open a dialog and hand back its instance — `{ element, close, buttons,
   * options }` — for a caller that keeps working with it while it is open
   * (the story kit's template window closes it from inside). `onClose` runs
   * with the result once it has gone.
   */
  function open(options) {
    const settings = options || {};
    const instance = buildDialog(settings);
    if (typeof settings.onClose === 'function') instance.onClose = settings.onClose;
    return instance;
  }

  /**
   * Resolve a translation key (or default) into a display string. Used
   * by alert/confirm/prompt so callers can pass either a literal label
   * or a translation key (`titleKey`, `messageKey`, `okLabelKey`, ...)
   * and have it rendered in the active language.
   */
  function resolveLabel(direct, key, fallbackKey) {
    if (key && typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const translated = I18n.t(key);
      if (translated && translated !== key) return translated;
    }
    if (direct) return direct;
    if (fallbackKey && typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const translated = I18n.t(fallbackKey);
      if (translated && translated !== fallbackKey) return translated;
    }
    return '';
  }

  /**
   * `alert()` replacement.
   */
  function alert(message, options = {}) {
    return show({
      title: resolveLabel(options.title, options.titleKey, 'dialog.notice') || 'Notice',
      message: resolveLabel(message, options.messageKey),
      variant: options.variant || 'info',
      dismissible: options.dismissible !== false,
      buttons: [
        {
          id: 'ok',
          label: resolveLabel(options.okLabel, options.okLabelKey, 'modals.ok') || 'OK',
          variant: 'primary',
          confirmed: true,
        },
      ],
    });
  }

  /**
   * `confirm()` replacement. Resolves with `true` when the user
   * picks the primary button.
   */
  async function confirm(message, options = {}) {
    const result = await show({
      title: resolveLabel(options.title, options.titleKey, 'dialog.confirm') || 'Confirm',
      message: resolveLabel(message, options.messageKey),
      variant: options.variant || (options.danger ? 'danger' : 'info'),
      dismissible: options.dismissible !== false,
      buttons: [
        {
          id: 'cancel',
          label: resolveLabel(options.cancelLabel, options.cancelLabelKey, 'modals.cancel') || 'Cancel',
          variant: 'secondary',
          confirmed: false,
        },
        {
          id: 'ok',
          label: resolveLabel(options.okLabel, options.okLabelKey, options.danger ? 'modals.delete' : 'modals.ok')
            || (options.danger ? 'Delete' : 'OK'),
          variant: options.danger ? 'danger' : 'primary',
          confirmed: true,
        },
      ],
    });
    return result.confirmed === true;
  }

  /**
   * `prompt()` replacement. Resolves with the typed string or `null`
   * when the user cancels.
   */
  async function prompt(message, options = {}) {
    const wrapper = document.createElement('div');
    wrapper.className = 'dialog-prompt';

    if (message) {
      const label = document.createElement('label');
      label.className = 'dialog-card-message';
      label.innerHTML = escapeHtml(message).replace(/\n/g, '<br>');
      wrapper.appendChild(label);
    }

    const input =
      options.multiline === true ? document.createElement('textarea') : document.createElement('input');
    input.className = 'dialog-input';
    if (options.multiline !== true) {
      input.type = options.inputType || 'text';
    } else {
      input.rows = options.rows || 4;
    }
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.defaultValue != null) input.value = options.defaultValue;
    if (options.maxLength) input.maxLength = options.maxLength;
    wrapper.appendChild(input);

    let captured = null;

    const result = await show({
      title: options.title || 'Input',
      bodyElement: wrapper,
      variant: options.variant || 'info',
      dismissible: options.dismissible !== false,
      buttons: [
        {
          id: 'cancel',
          label: options.cancelLabel || 'Cancel',
          variant: 'secondary',
          confirmed: false,
        },
        {
          id: 'ok',
          label: options.okLabel || 'OK',
          variant: 'primary',
          confirmed: true,
          onClick: () => {
            captured = input.value;
          },
        },
      ],
    });

    if (result.confirmed && captured != null) {
      const trimmed = captured.trim();
      if (options.allowEmpty === false && !trimmed) {
        return null;
      }
      return options.preserveWhitespace ? captured : trimmed;
    }
    return null;
  }

  /**
   * Return the topmost dialog instance, or `null` when nothing is
   * open. Helpful for callers that want to update or close a dialog
   * after dispatching an async action.
   */
  function top() {
    return stack.length ? stack[stack.length - 1] : null;
  }

  function closeAll() {
    while (stack.length) {
      const instance = stack[stack.length - 1];
      instance.close({ confirmed: false, cancelled: true });
    }
  }

  return {
    show,
    open,
    alert,
    confirm,
    prompt,
    top,
    closeAll,
  };
})();

if (typeof window !== 'undefined') {
  window.Dialog = Dialog;
}
