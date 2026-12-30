/**
 * Message Selection Component
 *
 * Telegram-like multi-select mode for chat messages. Activates on
 * the "Select" context-menu action, replaces the chat header with
 * a selection toolbar (count + bulk actions), and lets the user
 * toggle additional messages with a single click. Esc, the cancel
 * button, switching dialog, or completing a bulk action all exit
 * the mode.
 *
 * Emits a `message-selection-changed` DOM event so other components
 * can react (e.g. virtual scroller restore-state).
 */
const MessageSelection = (function () {
  const state = {
    active: false,
    selected: new Map(), // messageId -> { id, fromSelf, element }
    toolbar: null,
    backupHeader: null,
    chatHeader: null,
    boundClick: null,
    boundKey: null,
    boundDialogChanged: null,
    observer: null,
  };

  /**
   * Enter selection mode and (optionally) seed the selection with
   * the message that triggered the action. Safe to call repeatedly.
   */
  function enter(initial) {
    if (!state.active) {
      const right = document.getElementById('right-panel');
      const messages = document.getElementById('messages-list');
      if (!right || !messages) return;

      state.chatHeader = document.getElementById('chat-header');
      state.toolbar = buildToolbar();

      if (state.chatHeader && state.chatHeader.parentNode) {
        state.chatHeader.classList.add('hidden-by-selection');
        state.chatHeader.parentNode.insertBefore(state.toolbar, state.chatHeader);
      } else {
        right.insertBefore(state.toolbar, right.firstChild);
      }

      messages.classList.add('selection-mode');

      state.boundClick = onMessageClickCapture;
      state.boundKey = onKeydown;
      state.boundDialogChanged = exit;

      messages.addEventListener('click', state.boundClick, true);
      document.addEventListener('keydown', state.boundKey);
      document.addEventListener('dialog-selected', state.boundDialogChanged);
      document.addEventListener('account-changed', state.boundDialogChanged);

      // Re-apply selection state when virtual scroller remounts message
      // nodes; otherwise scrolling away and back wipes the highlight.
      state.observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          m.addedNodes.forEach((node) => {
            if (!(node instanceof Element)) return;
            const items = node.matches && node.matches('.message-item') ? [node] : [];
            if (node.querySelectorAll) {
              node.querySelectorAll('.message-item').forEach((el) => items.push(el));
            }
            items.forEach((el) => {
              const id = el.dataset && el.dataset.messageId;
              if (id && state.selected.has(String(id))) {
                el.classList.add('message-selected');
                state.selected.get(String(id)).element = el;
              }
            });
          });
        }
      });
      state.observer.observe(messages, { childList: true, subtree: true });

      state.active = true;
    }

    if (initial) {
      add(initial.message, initial.element);
    }
    refreshToolbar();
  }

  function exit() {
    if (!state.active) return;
    state.active = false;

    state.selected.forEach(({ element }) => {
      if (element) element.classList.remove('message-selected');
    });
    state.selected.clear();

    const messages = document.getElementById('messages-list');
    if (messages) {
      messages.classList.remove('selection-mode');
      if (state.boundClick) messages.removeEventListener('click', state.boundClick, true);
    }
    if (state.boundKey) document.removeEventListener('keydown', state.boundKey);
    if (state.boundDialogChanged) {
      document.removeEventListener('dialog-selected', state.boundDialogChanged);
      document.removeEventListener('account-changed', state.boundDialogChanged);
    }
    state.boundClick = null;
    state.boundKey = null;
    state.boundDialogChanged = null;

    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }

    if (state.toolbar && state.toolbar.parentNode) {
      state.toolbar.parentNode.removeChild(state.toolbar);
    }
    state.toolbar = null;
    if (state.chatHeader) {
      state.chatHeader.classList.remove('hidden-by-selection');
    }
    state.chatHeader = null;

    document.dispatchEvent(new CustomEvent('message-selection-changed', { detail: { count: 0 } }));
  }

  /**
   * Toggle a message in the selection. When the last item is
   * removed we automatically exit selection mode.
   */
  function toggle(message, element) {
    if (!message || message.id == null) return;
    const id = String(message.id);
    if (state.selected.has(id)) {
      state.selected.delete(id);
      if (element) element.classList.remove('message-selected');
      if (state.selected.size === 0) {
        exit();
        return;
      }
    } else {
      add(message, element);
    }
    refreshToolbar();
  }

  function add(message, element) {
    if (!message || message.id == null) return;
    const id = String(message.id);
    if (state.selected.has(id)) return;
    state.selected.set(id, {
      id: message.id,
      fromSelf: !!(message.outgoing || message.is_outgoing || message.out),
      element: element || null,
      message,
    });
    if (element) element.classList.add('message-selected');
  }

  function isActive() {
    return state.active;
  }

  function getSelected() {
    return Array.from(state.selected.values());
  }

  // -------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------

  function buildToolbar() {
    const bar = document.createElement('div');
    bar.className = 'selection-toolbar';
    bar.innerHTML = `
      <button type="button" class="selection-cancel" data-tooltip="Cancel selection" data-i18n-tooltip="tooltip.cancel" aria-label="Cancel selection" data-i18n-aria-label="selection.cancel">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
          <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
        </svg>
      </button>
      <div class="selection-count" data-i18n="selection.label" data-i18n-params='{"count":0}'>0 selected</div>
      <div class="selection-actions">
        <button type="button" class="selection-action" data-action="forward" data-tooltip="Forward" data-i18n-tooltip="messages.forward">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M14 9V5l7 7-7 7v-4.1c-5 0-8.5 1.6-11 5.1 1-5 4-10 11-11z"/>
          </svg>
        </button>
        <button type="button" class="selection-action danger" data-action="delete" data-tooltip="Delete" data-i18n-tooltip="messages.delete">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>
          </svg>
        </button>
      </div>
    `;

    bar.querySelector('.selection-cancel').addEventListener('click', exit);
    bar.querySelectorAll('.selection-action').forEach((btn) => {
      btn.addEventListener('click', () => runAction(btn.dataset.action));
    });

    if (typeof I18n !== 'undefined' && typeof I18n.translateTree === 'function') {
      I18n.translateTree(bar);
    }

    return bar;
  }

  function refreshToolbar() {
    if (!state.toolbar) return;
    const count = state.selected.size;
    const label = state.toolbar.querySelector('.selection-count');
    if (label) {
      const fallback = `${count} selected`;
      const text = (typeof I18n !== 'undefined' && I18n.t)
        ? (() => {
            const value = I18n.t('selection.label', { count });
            return value && value !== 'selection.label' ? value : fallback;
          })()
        : fallback;
      label.textContent = text;
      label.setAttribute('data-i18n-params', JSON.stringify({ count }));
    }

    const allFromSelf = Array.from(state.selected.values()).every((item) => item.fromSelf);
    const dlg = (typeof ChatManager !== 'undefined' && ChatManager.currentDialog) || null;
    const isPrivate = dlg && (dlg.type === 'user' || dlg.type === 'private');

    const deleteBtn = state.toolbar.querySelector('[data-action="delete"]');
    if (deleteBtn) deleteBtn.disabled = !(allFromSelf || isPrivate);
  }

  function onMessageClickCapture(event) {
    const messageEl = event.target.closest('.message-item');
    if (!messageEl) return;
    event.preventDefault();
    event.stopPropagation();

    const id = messageEl.dataset.messageId;
    if (!id) return;

    const msg = findMessage(id);
    if (!msg) return;
    toggle(msg, messageEl);
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      exit();
    }
  }

  /**
   * Locate a message object inside the active ChatManager state by
   * its DOM id. Falls back to a synthetic minimal object so toggling
   * still works even if the lookup misses.
   */
  function findMessage(id) {
    const numeric = parseInt(id, 10);
    if (typeof ChatManager !== 'undefined' && Array.isArray(ChatManager.messageGroups)) {
      for (const group of ChatManager.messageGroups) {
        if (!group || !Array.isArray(group.messages)) continue;
        for (const m of group.messages) {
          if (m && (m.id === numeric || String(m.id) === id)) return m;
        }
      }
    }
    return { id: numeric || id };
  }

  // -------------------------------------------------------------
  // Bulk actions
  // -------------------------------------------------------------

  async function runAction(action) {
    const items = getSelected();
    if (!items.length) return;

    switch (action) {
      case 'forward':
        return forwardSelected(items);
      case 'delete':
        return deleteSelected(items);
    }
  }

  async function forwardSelected(items) {
    const account = AccountsComponent.getCurrentAccount();
    const dlg = ChatManager.currentDialog;
    if (!account || !dlg) return;

    const promptMsg = (typeof I18n !== 'undefined' && I18n.t)
      ? (I18n.t('selection.forward_prompt') !== 'selection.forward_prompt'
        ? I18n.t('selection.forward_prompt')
        : 'Forward selected messages to (username, phone, or chat id):')
      : 'Forward selected messages to (username, phone, or chat id):';
    const promptTitle = (typeof I18n !== 'undefined' && I18n.t)
      ? (I18n.t('selection.forward_title', { count: items.length }) !== 'selection.forward_title'
        ? I18n.t('selection.forward_title', { count: items.length })
        : `Forward ${items.length} messages`)
      : `Forward ${items.length} messages`;
    const destination = await Dialog.prompt(
      promptMsg,
      { title: promptTitle, placeholder: '@username', allowEmpty: false }
    );
    if (!destination) return;

    const ids = items.map((i) => Number(i.id)).filter(Number.isFinite).sort((a, b) => a - b);
    // The newest forwarded message is what the destination's row will show;
    // which dialog that is, only the answer says (the destination is typed).
    const newest = ids.length && typeof ChatManager.findMessageById === 'function'
      ? ChatManager.findMessageById(ids[ids.length - 1])
      : null;
    try {
      await OutgoingMessages.track(
        { sessionId: account.session_id, message: newest },
        WebSocketManager.forwardMessage(account.session_id, dlg.id, destination, ids)
      );
      Toast.success({ messageKey: 'notifications.forwarded_count', params: { count: ids.length } });
    } catch (error) {
      console.error('Bulk forward failed:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.FORWARD_MESSAGE,
        titleKey: 'notifications.forward_failed',
      });
    } finally {
      exit();
    }
  }

  async function deleteSelected(items) {
    const account = AccountsComponent.getCurrentAccount();
    const dlg = ChatManager.currentDialog;
    if (!account || !dlg) return;

    const fallbackMsg = `Delete ${items.length} message${items.length === 1 ? '' : 's'}? This action cannot be undone.`;
    const confirmMsg = (typeof I18n !== 'undefined' && I18n.t)
      ? (I18n.t('selection.delete_confirm', { count: items.length }) !== 'selection.delete_confirm'
        ? I18n.t('selection.delete_confirm', { count: items.length })
        : fallbackMsg)
      : fallbackMsg;
    const confirmed = await Dialog.confirm(
      confirmMsg,
      {
        titleKey: 'selection.delete_title',
        danger: true,
        okLabelKey: 'modals.delete',
        cancelLabelKey: 'modals.cancel',
      }
    );
    if (!confirmed) return;

    const ids = items.map((i) => Number(i.id)).filter(Number.isFinite);
    if (!ids.length) {
      exit();
      return;
    }

    // Single bulk websocket request — `delete_message` accepts an
    // `msg_ids` array, so N selected messages collapse into one
    // round-trip instead of N parallel deletes.
    WebSocketManager.deleteMessage(account.session_id, dlg.id, {
      msg_ids: ids,
      revoke: true,
    }).catch((error) => {
      console.error('Bulk delete failed:', error);
    });

    // Delegate the deletion animation + data-model cleanup to the
    // chat component. It partitions the targets into visible (the
    // particle cascade) and off-screen (silent removal); the shared
    // dust overlay drives every visible bubble from a single RAF
    // loop, so even large bulk selections dissolve in parallel.
    if (ChatManager.removeMessages) {
      ChatManager.removeMessages(ids);
    }
    exit();
  }

  return {
    enter,
    exit,
    toggle,
    isActive,
    getSelected,
  };
})();

if (typeof window !== 'undefined') {
  window.MessageSelection = MessageSelection;
}
