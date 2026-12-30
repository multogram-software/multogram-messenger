/**
 * Context Menu Component
 *
 * Owns three menus that share a single floating container:
 *   - Dialog list right-click (chat / channel / group entry).
 *   - Chat header dropdown (`.chat-menu-btn`).
 *   - Message right-click inside `.messages-list`.
 *
 * Each source produces its own item set; activation is dispatched
 * to dedicated handlers below. Backend interaction goes through
 * `WebSocketManager` and is keyed by the active session id.
 */
const ContextMenuComponent = (function () {
  let $contextMenu = null;
  let menuVisible = false;
  // Handle of the in-flight hide-cleanup timer. The hide animation
  // takes ~180ms; cleanup is deferred until the transition finishes so
  // the menu can fade out gracefully. A rapid reopen (right-click
  // again while the previous menu is still hiding) MUST cancel this
  // timer — otherwise the stale callback adds `.hidden` (display:none)
  // to the freshly-shown menu and the user sees a flicker / phantom
  // re-show.
  let hideTimeout = null;

  // Who triggered the menu — used by handlers to know whether we
  // operate on a dialog (entity) or on a single message.
  let activeContext = null; // { source, entity, message, messageElement }

  // Submenu panel (a sibling of the menu, so the menu's own clipping
  // never cuts it) and the item it currently belongs to.
  let $submenu = null;
  let submenuParent = null;
  let submenuCloseTimer = null;

  // What the open menu is anchored to — `{ point }` or `{ rect }` — and
  // the size it was placed at, so it can be re-placed when its content
  // changes size after opening (reaction strip emoji loading in).
  let menuAnchor = null;
  let placedSize = null;
  let placementObserver = null;

  // How long the pointer may be off a submenu and its item before the
  // submenu closes.
  const SUBMENU_CLOSE_DELAY = 220;

  // Edit-message budget enforced client-side (server returns
  // MESSAGE_EDIT_TIME_EXPIRED beyond this window).
  const EDIT_WINDOW_SECONDS = 48 * 60 * 60;

  /**
   * SVG icon registry for context-menu items. All paths share a
   * 24x24 viewBox and use `currentColor` so the parent menu item
   * controls colour (including the `.danger` red-tint state).
   */
  const ICONS = {
    reply:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17 4 12l5-5"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
    edit:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    pin:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v5.76a2 2 0 0 0 1.106 1.789l1.65.825A1 1 0 0 1 18.236 15H5.764a1 1 0 0 1-.481-1.626l1.65-.825A2 2 0 0 0 9 10.76z"/></svg>',
    unpin:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 3 18 18"/><path d="M9 10.76V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v5.76a2 2 0 0 0 1.106 1.789l1.65.825A1 1 0 0 1 18.236 15h-3.236"/><path d="M11 15H5.764a1 1 0 0 1-.481-1.626l1.65-.825A2 2 0 0 0 8 10.76V8"/><path d="M12 17v5"/></svg>',
    copy:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    forward:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 17 5-5-5-5"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/></svg>',
    trash:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>',
    select:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
    leave:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
    join:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>',
    block:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>',
    download:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    info:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    user:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    cut:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>',
    paste:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>',
    link:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    hash:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>',
    at:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"/></svg>',
    chevron:
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    eyeOff:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
    selectAll:
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M20 16v2a2 2 0 0 1-2 2h-2"/><path d="M8 20H6a2 2 0 0 1-2-2v-2"/><rect x="8" y="8" width="8" height="8" rx="1"/></svg>',
  };

  function renderIcon(key) {
    return ICONS[key] || '';
  }

  /**
   * Initialize context menu component.
   */
  function init() {
    createContextMenu();
    bindEvents();
    if (typeof LinkNavigator !== 'undefined' && LinkNavigator.init) {
      LinkNavigator.init();
    }
    console.log('🎯 Context Menu Component initialized');
  }

  function createContextMenu() {
    if ($contextMenu) return;
    const menuHTML = `
      <div id="context-menu" class="context-menu hidden" role="menu">
        <div class="context-menu-content"></div>
      </div>
      <div id="context-submenu" class="context-menu context-submenu hidden" role="menu">
        <div class="context-menu-content"></div>
      </div>
    `;
    $('body').append(menuHTML);
    $contextMenu = $('#context-menu');
    $submenu = $('#context-submenu');
  }

  /**
   * Wire global listeners for showing / hiding the menu.
   */
  function bindEvents() {
    $(document).on('click', '.chat-menu-btn', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (ChatManager.currentDialog) {
        showEntityMenu(e, ChatManager.currentDialog, 'chat-header');
      }
    });

    $(document).on('click', '.search-messages-btn', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (typeof MessageSearch !== 'undefined' && ChatManager.currentDialog) {
        MessageSearch.toggle(ChatManager.currentDialog);
      }
    });

    $(document).on('contextmenu', '.dialog-item', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const dialogId = parseInt($(this).data('id'), 10);
      const dialog = getDialogData(dialogId);
      if (dialog) {
        showEntityMenu(e, dialog, 'dialog-list');
      }
    });

    $(document).on('contextmenu', '.account-item', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const catalogueId = $(this).data('id');
      if (!catalogueId || typeof AccountsComponent === 'undefined') return;
      const account = AccountsComponent.getAccountByCatalogueId(String(catalogueId));
      if (!account) return;
      showAccountMenu(e, account);
    });

    $(document).on('contextmenu', '.message-item', function (e) {
      // Allow native menu for raw text selection when modifier held.
      if (e.shiftKey) return;
      const messageElement = this;
      const message = resolveMessageData(messageElement);
      if (!message) return;
      e.preventDefault();
      e.stopPropagation();
      // Detect whether the right-click landed on a media surface so
      // the menu can offer media-specific actions keyed to the exact
      // item the user clicked on. Resolution order:
      //   1. File-card — has its own Download / Show-in-folder pair.
      //   2. Inline players (voice / audio / video-note) — single
      //      Download entry that routes through the same save dialog
      //      as the gallery's Save As…
      //   3. Gallery tile — Save As… for photo / video / gif albums.
      const fileCard = e.target && e.target.closest
        ? e.target.closest('file-card')
        : null;
      const inlinePlayer = !fileCard && e.target && e.target.closest
        ? e.target.closest('voice-message, audio-message, video-round')
        : null;
      const mediaTile = !fileCard && !inlinePlayer && e.target && e.target.closest
        ? e.target.closest('.image-gallery-item')
        : null;
      const savable = mediaTile || inlinePlayer || null;
      showMessageMenu(e, message, messageElement, savable, fileCard || null);
    });

    // Right-click on any text input surface (native <input>, <textarea>,
    // or a `contenteditable` host) opens the editing-actions menu
    // (Cut / Copy / Paste / Delete / Select all). Registered after the
    // domain-specific handlers above so an input nested inside a
    // dialog / message item is still routed here — the earlier handlers
    // stop propagation on their own targets, so we never double-fire.
    $(document).on('contextmenu', 'input, textarea, [contenteditable=""], [contenteditable="true"]', function (e) {
      // Honour the message-item shift-escape: holding Shift falls back
      // to the browser's native menu for native text selection.
      if (e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      showInputMenu(e, this);
    });

    // Plain-text paste enforcement for every editable host (the chat
    // input, profile bio, search boxes, ...). Strips HTML / images /
    // formatting from the clipboard; Unicode characters — including
    // emoji glyphs — survive intact. The message composer handles its
    // own pastes (rich content, files) and preventDefaults the event
    // first; we honour that by bailing on `defaultPrevented`.
    $(document).on('paste', '[contenteditable=""], [contenteditable="true"]', function (event) {
      const e = event.originalEvent || event;
      if (e.defaultPrevented) return;
      const cd = e.clipboardData;
      if (!cd) return;
      const text = cd.getData ? cd.getData('text/plain') : '';
      if (!text) return;
      e.preventDefault();
      // `insertText` preserves the caret position and the undo stack —
      // unlike a manual range-replace, which silently breaks Ctrl+Z.
      document.execCommand('insertText', false, text);
    });

    $(document).on('click', function (e) {
      if (menuVisible && !$(e.target).closest('#context-menu, #context-submenu').length) {
        hideContextMenu();
      }
    });

    // Placement is computed against the window; a resized window makes
    // it stale, and an open menu would no longer be guaranteed visible.
    $(window).on('resize.contextMenu', () => {
      if (menuVisible) hideContextMenu();
    });

    // Submenus open on hover (and on click, for touch); moving onto
    // another item of the menu closes the open one.
    $(document).on('mouseenter', '#context-menu .context-menu-item', function () {
      if (this.classList.contains('has-submenu')) openSubmenu(this);
      else scheduleSubmenuClose();
    });
    $(document).on('mouseenter', '#context-submenu', () => cancelSubmenuClose());
    $(document).on('mouseleave', '#context-submenu', () => scheduleSubmenuClose());

    $(document).on('scroll', '.dialogs-list, .messages-list, .messages-container', function () {
      if (menuVisible) {
        hideContextMenu();
      }
    });

    $(document).on('keydown', function (e) {
      if (e.key === 'Escape' && menuVisible) {
        hideContextMenu();
      }
    });

    $(document).on('click', '.context-menu-item', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (this.classList.contains('has-submenu')) {
        openSubmenu(this);
        return;
      }
      handleMenuAction($(this).data('action'), this);
    });

    $(document).on('click', '.context-menu-reactions .reaction-pick', function (e) {
      e.preventDefault();
      e.stopPropagation();
      const node = this;
      const pick = ChatManager && typeof ChatManager.pickFromChip === 'function'
        ? ChatManager.pickFromChip(node)
        : (node.dataset.reaction
            ? { type: 'emoji', emoji: node.dataset.reaction, documentId: '' }
            : null);
      handleReactionPick(pick);
    });
  }

  /**
   * Apply the picked reaction to the message backing the active
   * menu context. The menu collapses immediately so the bubble
   * animation underneath is visible. `pick` is the canonical
   * `{ type, emoji, documentId }` descriptor — both Unicode and
   * custom-emoji picks share the same downstream code path.
   */
  function handleReactionPick(pick) {
    if (activeContext && activeContext.source === 'custom') {
      const onReact = activeContext.onReact;
      hideContextMenu();
      if (pick && typeof onReact === 'function') onReact(pick);
      return;
    }
    if (!activeContext || activeContext.source !== 'message') return;
    if (!pick) return;
    const message = activeContext.message;
    hideContextMenu();
    if (!message) return;
    if (typeof ChatManager !== 'undefined' && typeof ChatManager.applyReactionPick === 'function') {
      ChatManager.applyReactionPick(message.id, pick);
    }
  }

  /**
   * Resolve a dialog from the DialogsComponent cache by id.
   */
  function getDialogData(dialogId) {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) return null;

    if (DialogsComponent.getDialogCache) {
      const cache = DialogsComponent.getDialogCache(currentAccount.session_id);
      if (cache) {
        return cache.get(dialogId);
      }
    }

    return null;
  }

  /**
   * Recover the canonical message object backing a `.message-item`
   * DOM node so menu handlers can read fields server-side
   * (`out`, `text`, `id`, `date`, ...).
   */
  function resolveMessageData(element) {
    if (!element) return null;
    if (typeof ChatManager === 'undefined' || !Array.isArray(ChatManager.messageGroups)) return null;
    const messageId = element.dataset.messageId;
    if (!messageId) return null;

    const numericId = Number(messageId);
    for (const group of ChatManager.messageGroups) {
      if (!group || !Array.isArray(group.messages)) continue;
      for (const msg of group.messages) {
        if (msg && (msg.id === numericId || String(msg.id) === messageId)) {
          return msg;
        }
      }
    }
    return null;
  }

  /**
   * Resolve a stable target identifier accepted by the backend
   * (`@username`, phone, or numeric id as a fallback).
   */
  function resolveTarget(entity) {
    if (!entity) return null;
    if (entity.username) return `@${entity.username}`;
    if (entity.phone) return entity.phone;
    return entity.id;
  }

  /**
   * Dialog / chat-header context menu.
   */
  function showEntityMenu(event, entity, source) {
    activeContext = { source, entity };
    const menuItems = generateEntityMenuItems(entity);
    populateMenu(menuItems);
    presentMenu(event, source);
    console.log('🎯 Context menu shown for entity:', entity.id, 'source:', source);
  }

  /**
   * Editing-actions context menu for `<input>`, `<textarea>` and any
   * `contenteditable` host. Items are gated on selection / editable
   * state so a read-only field never offers Cut, an empty field never
   * offers Select all, etc.
   *
   * The user's selection is captured at open time because clicking a
   * menu item moves focus to the menu and would otherwise collapse the
   * selection before the action can run.
   */
  function showInputMenu(event, element) {
    const inspect = inspectInputState(element);
    const saved = captureInputSelection(element);
    activeContext = { source: 'input', element, state: inspect, savedSelection: saved };

    const items = [];
    if (inspect.editable && inspect.hasSelection) {
      items.push({ action: 'input-cut', icon: 'cut', text: I18n.t('context_menu.cut') });
    }
    if (inspect.hasSelection) {
      items.push({ action: 'input-copy', icon: 'copy', text: I18n.t('context_menu.copy') });
    }
    if (inspect.editable) {
      items.push({ action: 'input-paste', icon: 'paste', text: I18n.t('context_menu.paste') });
    }
    if (inspect.hasContent) {
      if (items.length) items.push({ separator: true });
      items.push({ action: 'input-select-all', icon: 'selectAll', text: I18n.t('context_menu.select_all') });
    }
    if (!items.length) return; // nothing meaningful to offer

    populateMenu(items);
    presentMenu(event, 'input');
  }

  /**
   * Snapshot the editable / selection state of the right-clicked host.
   * `<input>` / `<textarea>` use the `selectionStart`/`selectionEnd`
   * indices; `contenteditable` hosts use the active Range. Disabled or
   * readonly fields surface only Copy / Select-all.
   */
  function inspectInputState(element) {
    const isFormField =
      element.tagName === 'INPUT' || element.tagName === 'TEXTAREA';
    const editable = isFormField
      ? !element.disabled && !element.readOnly
      : element.isContentEditable === true;

    let hasSelection = false;
    let hasContent = false;
    if (isFormField) {
      const value = element.value != null ? String(element.value) : '';
      hasContent = value.length > 0;
      const start = element.selectionStart;
      const end = element.selectionEnd;
      hasSelection = typeof start === 'number' && typeof end === 'number' && start !== end;
    } else {
      const selection = window.getSelection ? window.getSelection() : null;
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        hasSelection = element.contains(range.commonAncestorContainer)
          || element === range.commonAncestorContainer;
      }
      hasContent = (element.textContent || '').length > 0 || element.children.length > 0;
    }
    return { isFormField, editable, hasSelection, hasContent };
  }

  function captureInputSelection(element) {
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
      return {
        kind: 'form',
        start: element.selectionStart,
        end: element.selectionEnd,
      };
    }
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || selection.rangeCount === 0) return { kind: 'range', range: null };
    return { kind: 'range', range: selection.getRangeAt(0).cloneRange() };
  }

  function restoreInputSelection(element, saved) {
    try { element.focus({ preventScroll: true }); } catch (_) { element.focus(); }
    if (!saved) return;
    if (saved.kind === 'form') {
      if (typeof element.setSelectionRange === 'function'
        && typeof saved.start === 'number'
        && typeof saved.end === 'number') {
        element.setSelectionRange(saved.start, saved.end);
      }
      return;
    }
    if (saved.range && window.getSelection) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(saved.range);
    }
  }

  async function readClipboardText() {
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      try {
        const text = await navigator.clipboard.readText();
        if (typeof text === 'string') return text;
      } catch (_) {
        // Permission denied or unsupported — fall through to execCommand.
      }
    }
    return null;
  }

  async function handleInputAction(action, ctx) {
    const element = ctx.element;
    if (!element) return;
    restoreInputSelection(element, ctx.savedSelection);

    switch (action) {
      case 'input-cut':
        try { document.execCommand('cut'); } catch (_) {}
        break;
      case 'input-copy':
        try { document.execCommand('copy'); } catch (_) {}
        break;
      case 'input-paste': {
        const text = await readClipboardText();
        if (text !== null) {
          // `insertText` keeps the field in sync with input events
          // (placeholder swap, send-button enable, ...) and preserves
          // the undo stack. Sanitization for contenteditable is the
          // delegated `paste` handler's job; here we already have
          // plain text from `readText()`.
          try { document.execCommand('insertText', false, text); } catch (_) {}
        } else {
          // Fall back to a real paste — the delegated sanitizer
          // strips HTML before the bytes hit the DOM.
          try { document.execCommand('paste'); } catch (_) {}
        }
        // Some inputs (jQuery-bound chat input, profile fields) only
        // react to actual `input` events. execCommand fires them
        // automatically; the explicit dispatch below is a safety net
        // for hosts where it doesn't (legacy contenteditable shims).
        try {
          element.dispatchEvent(new Event('input', { bubbles: true }));
        } catch (_) {}
        break;
      }
      case 'input-select-all':
        if (ctx.state && ctx.state.isFormField) {
          if (typeof element.select === 'function') element.select();
        } else if (window.getSelection) {
          const range = document.createRange();
          range.selectNodeContents(element);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
        break;
      default:
        console.warn('Unknown input action:', action);
    }
  }

  /**
   * Account avatar right-click context menu (left panel): the account's
   * details and profile, then taking it off the sidebar — "Hide" keeps it
   * in the account list (launcher), "Delete" removes it from the messenger.
   */
  function showAccountMenu(event, account) {
    activeContext = { source: 'account', account };
    const menuItems = [
      { action: 'account-info', icon: 'info', text: I18n.t('context_menu.account_info') },
      { action: 'account-edit-profile', icon: 'user', text: I18n.t('context_menu.edit_profile') },
      { separator: true },
      { action: 'account-hide', icon: 'eyeOff', text: I18n.t('context_menu.hide_account') },
      { action: 'account-delete', icon: 'trash', text: I18n.t('context_menu.delete_account'), danger: true },
    ];
    populateMenu(menuItems);
    presentMenu(event, 'account');
    console.log('🎯 Context menu shown for account:', account.id);
  }

  /**
   * Message right-click context menu.
   */
  function showMessageMenu(event, message, messageElement, mediaTile = null, fileCard = null) {
    activeContext = { source: 'message', message, messageElement, mediaTile, fileCard };
    const menuItems = generateMessageMenuItems(message, mediaTile, fileCard);
    const reactionEmojis = collectReactionPickerEmojis(message);
    populateMenu(menuItems, { reactions: reactionEmojis, message });
    presentMenu(event, 'message');
    console.log('🎯 Context menu shown for message:', message.id);
  }

  /**
   * Two-pass reveal: drop the menu off-screen with `.hidden` removed
   * so it gets a real bounding box, position it against the actual
   * measured size, then run the show animation. Without the warmup
   * pass the positioner would have to guess at the menu's
   * dimensions and would clip near the viewport edges.
   */
  function presentMenu(event, source) {
    // 0. Cancel any pending hide-cleanup from a previous open. Without
    //    this, a rapid right-click → click outside → right-click cycle
    //    leaves the stale `setTimeout` from the first hide alive; when
    //    it fires (~180ms later) it slaps `.hidden` onto the newly
    //    opened menu and the user sees it flash away.
    if (hideTimeout != null) {
      clearTimeout(hideTimeout);
      hideTimeout = null;
    }
    // A submenu of the previous open belongs to rows that are gone.
    closeSubmenu();

    // 1. Make the menu measurable. `.hidden` is `display: none`;
    //    removing it produces a real bounding box. The base
    //    `.context-menu` rules keep it `opacity: 0` /
    //    `pointer-events: none` so it stays invisible until the
    //    show class is added below.
    $contextMenu.removeClass('hidden context-menu-show context-menu-hide');
    $contextMenu.css({ left: '-9999px', top: '-9999px' });

    // 2. Reflow once so getBoundingClientRect() is accurate.
    $contextMenu[0].offsetHeight;

    // 3. Place it with the real size in hand, and keep it in view if
    //    its content changes size after opening.
    menuAnchor = resolveAnchor(event, source);
    placeMenu();
    watchPlacement();

    // 4. Trigger the entrance animation on the next frame so the
    //    transition has a clean start.
    requestAnimationFrame(() => $contextMenu.addClass('context-menu-show'));
    menuVisible = true;
  }

  /**
   * Resolve the ordered list of emojis to render in the reaction
   * picker bar above a message context menu. Returns an empty array
   * when the entity bans reactions for the calling account, when no
   * reactions are configured, or when the message is still pending
   * (no server-side id to react against).
   */
  function collectReactionPickerEmojis(message) {
    if (!message || message.pending === true) return [];
    const isNumericId = typeof message.id === 'number' || /^\d+$/.test(String(message.id));
    if (!isNumericId) return [];
    if (typeof ChatManager.listReactionPickerEmojis !== 'function') return [];
    // The unified helper handles `available_reactions`, banned
    // `send_reactions` and the per-message `reactions_limit` cap (when
    // a message has already hit its unique-reaction limit, only the
    // emojis already on it are offered — matching Telegram's rule).
    return ChatManager.listReactionPickerEmojis(message);
  }

  /**
   * Animate and remove the context menu from view.
   */
  function hideContextMenu() {
    if (!menuVisible) return;

    // Mark hidden first so a re-entrant call from a parallel close
    // path (scroll handler firing during the click handler, Escape
    // arriving mid-fade) doesn't queue a second timer.
    menuVisible = false;
    closeSubmenu();
    unwatchPlacement();
    $contextMenu.removeClass('context-menu-show').addClass('context-menu-hide');

    // Cleanup runs after the CSS fade-out completes. The handle is
    // tracked so `presentMenu` can cancel it on a rapid reopen.
    if (hideTimeout != null) clearTimeout(hideTimeout);
    hideTimeout = setTimeout(() => {
      hideTimeout = null;
      $contextMenu.addClass('hidden').removeClass('context-menu-hide');
      activeContext = null;
      // Tear down any Lottie players mounted by the custom-emoji
      // reaction strip — the menu DOM is reused across opens so we
      // can't rely on detach-from-DOM cleanup.
      if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.destroy) {
        $contextMenu[0].querySelectorAll('.custom-emoji-host').forEach((host) =>
          CustomEmojiRenderer.destroy(host)
        );
      }
    }, 180);

    console.log('🎯 Context menu hidden');
  }

  /**
   * Build dialog/entity menu items based on the entity kind /
   * participation state.
   */
  function generateEntityMenuItems(entity) {
    const items = [];
    const entityType = entity.type || 'user';
    const isBot = entity.bot || false;

    let isParticipant = true;
    if (entityType === 'group' || entityType === 'channel' || entityType === 'supergroup') {
      if (entity.is_participant !== undefined) {
        isParticipant = entity.is_participant;
      } else if (entity.participant !== undefined) {
        isParticipant = entity.participant;
      } else if (entity.left !== undefined) {
        isParticipant = !entity.left;
      } else if (entity.kicked !== undefined) {
        isParticipant = !entity.kicked;
      }
    }

    // Copy rows first: harmless, and the most frequent use of the menu
    // in automation work. Grouped in a submenu so they never crowd out
    // the chat actions.
    const copyRows = [];
    const link = MessageLinks.forPeer(entity);
    if (link) copyRows.push(copyItem('context_menu.link', link, { icon: 'link', successKey: 'notifications.link_copied' }));
    const username = MessageLinks.usernameOf(entity);
    if (username) {
      copyRows.push(copyItem('context_menu.username', `@${username}`, {
        icon: 'at',
        hint: `@${username}`,
        successKey: 'notifications.username_copied',
      }));
    }
    if (entity.id != null) {
      copyRows.push(copyItem('context_menu.id', String(entity.id), {
        icon: 'hash',
        hint: String(entity.id),
        successKey: 'notifications.id_copied',
      }));
    }
    if (copyRows.length) {
      items.push({ icon: 'copy', text: I18n.t('context_menu.copy'), submenu: copyRows });
      items.push({ separator: true });
    }

    if (isBot) {
      items.push({ action: 'block-bot', icon: 'block', text: I18n.t('context_menu.stop_and_block_bot'), danger: true });
    }

    if (entityType === 'user' && !isBot) {
      items.push({ action: 'delete-dialog', icon: 'trash', text: I18n.t('context_menu.delete_conversation'), danger: true });
    }

    if (entityType === 'group' || entityType === 'channel' || entityType === 'supergroup') {
      if (isParticipant && entity.creator === true && entityType !== 'group') {
        // Telegram refuses an owner's leave (USER_CREATOR); what the owner
        // can do is delete the channel / supergroup, as the official
        // clients offer. A basic group's creator leaves like anyone else.
        items.push({
          action: 'delete-entity',
          icon: 'trash',
          text: entityType === 'channel' ? I18n.t('context_menu.delete_channel') : I18n.t('context_menu.delete_group'),
          danger: true,
        });
      } else if (isParticipant) {
        items.push({
          action: 'leave',
          icon: 'leave',
          text: entityType === 'channel' ? I18n.t('context_menu.leave_channel') : I18n.t('context_menu.leave_chat'),
          danger: true,
        });
      } else {
        items.push({
          action: 'join',
          icon: 'join',
          text: entityType === 'channel' ? I18n.t('context_menu.join_channel') : I18n.t('context_menu.join_chat'),
        });
      }
    }

    if (entityType === 'user' && !isBot) {
      items.push({ action: 'rename', icon: 'edit', text: I18n.t('context_menu.rename_contact') });
    }

    return items;
  }

  /**
   * Build message-level menu items, gating each action by the rights
   * surfaced via `get_entity_info` (`admin_rights`,
   * `default_banned_rights`, `banned_rights`, `noforwards`). When the
   * right-click landed on a media tile, the `Save As…` action is
   * added at the top so users can persist the file to their library
   * without having to first open the lightbox.
   */
  function generateMessageMenuItems(message, mediaTile = null, fileCard = null) {
    const items = [];

    const dialog = ChatManager.currentDialog || {};
    const entity = ChatManager.currentEntityInfo || null;
    const rights = computeMessageRights(message, dialog, entity);
    const isPending = message.pending === true;
    const isNumericId = typeof message.id === 'number' || /^\d+$/.test(String(message.id));

    if (isPending) {
      items.push({ action: 'copy-text', icon: 'copy', text: I18n.t('context_menu.copy_text') });
      return items;
    }

    if (fileCard) {
      const savedPath = resolveFileCardSavedPath(fileCard);
      if (savedPath) {
        items.push({ action: 'file-show-in-folder', icon: 'folder', text: I18n.t('context_menu.show_in_folder') });
      } else {
        items.push({ action: 'file-download', icon: 'download', text: I18n.t('context_menu.download') });
      }
    } else if (mediaTile) {
      // Inline players (voice / audio / video-note) read as a single
      // "Download" action; mosaic-gallery tiles surface as "Save As…"
      // since the user expects per-frame selection there.
      const tag = (mediaTile.tagName || '').toLowerCase();
      const isInlinePlayer = tag === 'voice-message' || tag === 'audio-message' || tag === 'video-round';
      items.push({
        action: 'save-media',
        icon: 'download',
        text: isInlinePlayer ? I18n.t('context_menu.download') : I18n.t('context_menu.save_as'),
      });
    }

    if (rights.canReply && isNumericId) {
      items.push({ action: 'reply', icon: 'reply', text: I18n.t('context_menu.reply') });
    }

    if (rights.canEdit && isNumericId) {
      items.push({ action: 'edit', icon: 'edit', text: I18n.t('context_menu.edit_message') });
    }

    if (rights.canPin && isNumericId) {
      const isPinned = message.pinned === true;
      items.push({
        action: isPinned ? 'unpin' : 'pin',
        icon: isPinned ? 'unpin' : 'pin',
        text: isPinned ? I18n.t('context_menu.unpin_message') : I18n.t('context_menu.pin_message'),
      });
    }

    if (rights.canCopyText) {
      items.push({ action: 'copy-text', icon: 'copy', text: I18n.t('context_menu.copy_text') });
    }

    if (isNumericId) {
      const senderId = message.sender && message.sender.id != null ? message.sender.id : message.from_id;
      items.push(...messageCopyItems({
        link: MessageLinks.forMessage(dialog, message.id),
        ids: [
          { textKey: 'context_menu.message_id', value: message.id },
          { textKey: 'context_menu.chat_id', value: dialog.id },
          // The channel is the author of its own posts — no separate sender.
          {
            textKey: 'context_menu.sender_id',
            value: senderId != null && String(senderId) !== String(dialog.id) ? senderId : null,
          },
        ],
      }));
    }

    if (rights.canForward && isNumericId) {
      items.push({ action: 'forward', icon: 'forward', text: I18n.t('context_menu.forward') });
    }

    if (rights.canDelete && isNumericId) {
      items.push({ separator: true });
      items.push({ action: 'delete', icon: 'trash', text: I18n.t('context_menu.delete_message'), danger: true });
    }

    if (rights.canSelect) {
      items.push({ action: 'select', icon: 'select', text: I18n.t('context_menu.select') });
    }

    return items;
  }

  /**
   * Collapse the message + dialog + entity_info triple into a flat
   * `rights` dict consumed by `generateMessageMenuItems` and the
   * reaction picker. Centralising the checks keeps the menu builder
   * declarative and lets the reaction strip share the same gating
   * (e.g. banned `send_reactions` hides the picker).
   *
   * Telegram's permission model:
   *   - `admin_rights`         → the calling account's per-action
   *                              powers in this chat (when admin).
   *   - `banned_rights`        → individual restrictions applied to
   *                              the calling account (overrides
   *                              defaults).
   *   - `default_banned_rights`→ chat-wide defaults for non-admins.
   *
   * A right is denied when banned_rights / default_banned_rights say
   * so AND the account is not an admin with the matching override.
   */
  function computeMessageRights(message, dialog, entity) {
    const dialogType = dialog.type || dialog.dialog_type || dialog.peer_type || 'user';
    const isPrivate = dialogType === 'user' || dialogType === 'private' || dialogType === 'bot';
    const isChannel = dialogType === 'channel' && entity && entity.broadcast === true;
    const isOwn = message.out === true;

    const admin = (entity && entity.admin_rights) || {};
    const defaultBanned = banRights(entity && entity.default_banned_rights);
    const ownBanned = banRights(entity && entity.banned_rights);
    const isBanned = (key) => defaultBanned[key] === true || ownBanned[key] === true;

    // `is_participant` survives at the dialog layer (`get_dialogs`).
    // Channels we haven't joined block every interactive action.
    const isParticipant = isPrivate || isParticipantInEntity(dialog);

    const canSendMessages = !isChannel
      ? isParticipant && !isBanned('send_messages')
      : !!admin.post_messages || isOwn;

    const canForward = canForwardMessage(message, dialog, entity);

    return {
      // Entity-info-driven flags consumed by the reaction picker /
      // menu (private + non-empty `available_reactions`).
      canSendReactions: canSendReactionsFor(dialog, entity),
      canReply: canSendMessages,
      canEdit: isOwn && canEditMessage(message) && (isPrivate || !isBanned('send_messages')),
      canPin: canPinMessage(isOwn, isPrivate, isChannel, admin, isBanned),
      canForward,
      canDelete: canDeleteMessage(isOwn, isPrivate, admin),
      canCopyText: hasCopyableText(message),
      canSelect: isOwn || canForward,
    };
  }

  /**
   * `chatBannedRights` is exposed by the backend with a top-level
   * `restricted` set (banned actions) and an `until_date` clock. The
   * flat boolean shape this module operates on is restored by
   * looking at the keys whose value is `true` in `restricted`.
   */
  function banRights(block) {
    if (!block || typeof block !== 'object') return {};
    if (block.restricted && typeof block.restricted === 'object') return block.restricted;
    return block;
  }

  function isParticipantInEntity(dialog) {
    if (!dialog) return false;
    if (dialog.is_participant === false) return false;
    if (dialog.left === true) return false;
    if (dialog.kicked === true) return false;
    return true;
  }

  function hasCopyableText(message) {
    return typeof message.text === 'string' && message.text.trim().length > 0;
  }

  /**
   * 48-hour edit window (Telegram limit). Uses the server-side
   * timestamp on the message to stay aligned with backend rules.
   * Notes in Saved Messages can be edited at any time.
   */
  function canEditMessage(message) {
    if (!message || !message.date) return false;
    if (ChatManager.inSavedMessages(message)) return true;
    const ageSeconds = Math.floor(Date.now() / 1000) - Number(message.date);
    return ageSeconds >= 0 && ageSeconds < EDIT_WINDOW_SECONDS;
  }

  /**
   * Pin gating: PMs always allow pinning; groups / supergroups
   * require admin `pin_messages`; broadcast channels require
   * `edit_messages` (admin post-edit ladder).
   */
  function canPinMessage(isOwn, isPrivate, isChannel, admin, isBanned) {
    if (isPrivate) return true;
    if (isChannel) return !!admin.edit_messages || !!admin.post_messages;
    if (admin.pin_messages) return true;
    return !isBanned('pin_messages');
  }

  /**
   * Foreign messages: deletion in a group requires admin
   * `delete_messages`. Own messages can always be deleted
   * (`revoke=true` on the backend).
   */
  function canDeleteMessage(isOwn, isPrivate, admin) {
    if (isOwn) return true;
    if (isPrivate) return true;
    return !!admin.delete_messages;
  }

  /**
   * Forwarding may be blocked by entity-level rules (`noforwards`)
   * or the per-message `noforwards` flag.
   */
  function canForwardMessage(message, dialog, entity) {
    if (message && message.noforwards === true) return false;
    if (entity && entity.noforwards === true) return false;
    if (dialog && dialog.noforwards === true) return false;
    return true;
  }

  /**
   * Reactions can be sent when the entity exposes a non-empty
   * `available_reactions` block AND no banned-rights flag denies
   * `send_reactions` for the calling account. Delegated to
   * `ChatManager.canSendReactions` so both the hover trigger and the
   * context-menu agree on the gate — keeping the rule in one place
   * also means future capability bits (paid reactions, etc.) only
   * need wiring once.
   */
  function canSendReactionsFor(dialog, entity) {
    if (!ChatManager || typeof ChatManager.canSendReactions !== 'function') return false;
    return ChatManager.canSendReactions();
  }

  /**
   * Render menu items into the container. When `extras.reactions` is
   * a non-empty array, a horizontal picker strip is prepended above
   * the items — matching the Telegram desktop UX. Clicks on a chip
   * route through `ChatManager.applyReactionPick`.
   */
  function populateMenu(items, extras = {}) {
    const $content = $contextMenu.find('.context-menu-content');
    $content.empty();

    const reactions = extras && Array.isArray(extras.reactions) ? extras.reactions : [];
    const hasReactions = reactions.length > 0 && !!extras.message;
    const hasItems = items.length > 0;

    $contextMenu.toggleClass('with-reactions', hasReactions);
    $contextMenu.toggleClass('items-only', hasItems && !hasReactions);

    if (hasReactions) {
      const $strip = $(`<div class="context-menu-reactions" role="group" aria-label="${escapeHtml(I18n.t('context_menu.add_reaction'))}"></div>`);
      reactions.forEach((pick) => {
        // Normalise — older call sites still pass a bare Unicode
        // string per item; new ones pass a `{ type, emoji|documentId,
        // document }` descriptor.
        const normalized = typeof pick === 'string'
          ? { type: 'emoji', emoji: pick, documentId: '' }
          : pick;
        if (!normalized) return;
        $strip.append(ReactionPicks.createButton(normalized, {
          className: 'reaction-pick',
          labelKey: 'context_menu.react_with',
          size: 24,
          hostClass: 'in-context-pick',
        }));
      });
      $content.append($strip);
      ReactionPicks.attachWheelScroll($strip[0]);
    }

    if (hasItems) {
      items.forEach((item) => $content.append(buildItem(item)));
      return;
    }

    // No items AND no reactions: show a centred placeholder that
    // matches the menu's typography. If we have reactions but no
    // items we deliberately render just the strip — the placeholder
    // would be visual noise next to a working picker.
    if (!hasReactions) {
      $content.append(`
        <div class="context-menu-empty">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9"/>
            <line x1="8" y1="12" x2="16" y2="12"/>
          </svg>
          <span class="context-menu-empty-text" data-i18n="context_menu.no_actions">${escapeHtml(I18n.t('context_menu.no_actions'))}</span>
        </div>
      `);
    }
  }

  /**
   * One menu row from its descriptor:
   *
   *   { action, icon, text, danger?, hint?, submenu?, copyValue?, copySuccessKey? }
   *   { separator: true }
   *
   * `submenu` makes the row open a nested menu instead of acting;
   * `copyValue` makes it a `copy-value` action carrying its own value;
   * `hint` is a muted trailing note (the ID a copy row would copy).
   */
  function buildItem(item) {
    if (item.separator) return $('<div class="context-menu-separator" role="separator"></div>');
    const hasSubmenu = Array.isArray(item.submenu) && item.submenu.length > 0;
    const $item = $(`
      <div class="context-menu-item${item.danger ? ' danger' : ''}${hasSubmenu ? ' has-submenu' : ''}" role="menuitem">
        <span class="menu-icon" aria-hidden="true">${renderIcon(item.icon)}</span>
        <span class="menu-text"></span>
      </div>
    `);
    $item.find('.menu-text').text(item.text || '');
    if (item.action) $item.attr('data-action', item.action);
    if (item.copyValue != null) {
      $item.attr('data-copy-value', String(item.copyValue));
      if (item.copySuccessKey) $item.attr('data-copy-success', item.copySuccessKey);
    }
    if (item.hint) {
      $('<span class="menu-hint"></span>').text(item.hint).appendTo($item);
    }
    if (hasSubmenu) {
      $item.attr('aria-haspopup', 'menu');
      $item.append(`<span class="menu-chevron" aria-hidden="true">${renderIcon('chevron')}</span>`);
      $item.data('submenu', item.submenu);
    }
    return $item;
  }

  /**
   * A row that copies `value` to the clipboard (see `buildItem`).
   * Exported so other menus (the comments thread) build the same rows.
   */
  function copyItem(textKey, value, options = {}) {
    return {
      action: 'copy-value',
      icon: options.icon || 'copy',
      text: I18n.t(textKey),
      hint: options.hint,
      copyValue: value,
      copySuccessKey: options.successKey || 'notifications.copied',
    };
  }

  /**
   * Copy rows of a message: its link (where Telegram has one) and a
   * "Copy ID" submenu with the identifiers that apply. `ids` entries are
   * `{ textKey, value }`; empty values are skipped.
   */
  function messageCopyItems({ link = null, linkTextKey = 'context_menu.copy_message_link', ids = [] } = {}) {
    const items = [];
    if (link) items.push(copyItem(linkTextKey, link, { icon: 'link', successKey: 'notifications.link_copied' }));
    const idItems = ids
      .filter((entry) => entry && entry.value != null && String(entry.value) !== '')
      .map((entry) =>
        copyItem(entry.textKey, String(entry.value), {
          icon: 'hash',
          hint: String(entry.value),
          successKey: 'notifications.id_copied',
        })
      );
    if (idItems.length) {
      items.push({ icon: 'hash', text: I18n.t('context_menu.copy_id'), submenu: idItems });
    }
    return items;
  }

  function openSubmenu(parent) {
    cancelSubmenuClose();
    const items = $(parent).data('submenu');
    if (!Array.isArray(items) || !items.length || !$submenu) return;
    if (submenuParent === parent && !$submenu.hasClass('hidden')) return;

    if (submenuParent) submenuParent.classList.remove('is-open');
    submenuParent = parent;
    parent.classList.add('is-open');

    const $content = $submenu.find('.context-menu-content').empty();
    items.forEach((item) => $content.append(buildItem(item)));

    // Same two-pass reveal as the menu: measurable off-screen first,
    // then placed beside its row with the real size.
    $submenu.removeClass('hidden context-menu-show context-menu-hide');
    $submenu.css({ left: '-9999px', top: '-9999px' });
    $submenu[0].offsetHeight;
    MenuPlacement.alongRect($submenu[0], parent.getBoundingClientRect(), { side: 'right', gap: 2, offset: 6 });
    requestAnimationFrame(() => {
      if (submenuParent === parent) $submenu.addClass('context-menu-show');
    });
  }

  function closeSubmenu() {
    cancelSubmenuClose();
    if (submenuParent) submenuParent.classList.remove('is-open');
    submenuParent = null;
    if ($submenu) {
      $submenu.removeClass('context-menu-show context-menu-hide').addClass('hidden');
      $submenu.find('.context-menu-content').empty();
    }
  }

  function scheduleSubmenuClose() {
    cancelSubmenuClose();
    if (!submenuParent) return;
    submenuCloseTimer = setTimeout(closeSubmenu, SUBMENU_CLOSE_DELAY);
  }

  function cancelSubmenuClose() {
    if (submenuCloseTimer) {
      clearTimeout(submenuCloseTimer);
      submenuCloseTimer = null;
    }
  }

  // ---------------------------------------------------------------------
  // Placement
  // ---------------------------------------------------------------------

  /**
   * What the menu opens from: the header's menu button (the menu hangs
   * under it, right-aligned), or the point of the context event.
   */
  function resolveAnchor(event, source) {
    if (source === 'chat-header') {
      const button = document.querySelector('.chat-menu-btn');
      if (button) return { rect: button.getBoundingClientRect() };
    }
    return { point: MenuPlacement.pointFromEvent(event) };
  }

  function placeMenu() {
    const menu = $contextMenu && $contextMenu[0];
    if (!menu || !menuAnchor) return;
    if (menuAnchor.rect) {
      MenuPlacement.alongRect(menu, menuAnchor.rect, { side: 'bottom', align: 'end', gap: 5 });
    } else {
      MenuPlacement.atPoint(menu, menuAnchor.point);
    }
    placedSize = { width: menu.offsetWidth, height: menu.offsetHeight };
  }

  /**
   * Re-place the open menu when its size changes — custom-emoji picks and
   * images load after the first measurement — so it never grows past the
   * window edge.
   */
  function watchPlacement() {
    unwatchPlacement();
    if (typeof ResizeObserver === 'undefined' || !$contextMenu) return;
    const menu = $contextMenu[0];
    placementObserver = new ResizeObserver(() => {
      if (!menuVisible || !placedSize) return;
      if (menu.offsetWidth === placedSize.width && menu.offsetHeight === placedSize.height) return;
      placeMenu();
      if (submenuParent) {
        MenuPlacement.alongRect($submenu[0], submenuParent.getBoundingClientRect(), { side: 'right', gap: 2, offset: 6 });
      }
    });
    placementObserver.observe(menu);
  }

  function unwatchPlacement() {
    if (placementObserver) placementObserver.disconnect();
    placementObserver = null;
    placedSize = null;
  }

  /**
   * Show a menu built by another component (the comments thread) through
   * the same surface, placement and reaction strip as the app's own
   * menus. `onSelect(action)` receives the chosen row's action (copy rows
   * are handled here); `onReact(pick)` a pick from the reaction strip.
   */
  function open(event, { items = [], reactions = [], onSelect = null, onReact = null } = {}) {
    if (!$contextMenu) return;
    activeContext = { source: 'custom', onSelect, onReact };
    populateMenu(items, { reactions, message: reactions.length ? {} : null });
    presentMenu(event, 'custom');
  }

  function isOpen() {
    return menuVisible;
  }

  /** Copy the value a `copy-value` row carries. */
  function copyRowValue(element) {
    const value = element && element.dataset ? element.dataset.copyValue : '';
    if (!value) return;
    const successKey = element.dataset.copySuccess || 'notifications.copied';
    if (typeof FeedbackParts !== 'undefined' && FeedbackParts.copyText) {
      FeedbackParts.copyText(value, { successKey });
    }
  }

  /**
   * Dispatch a click on a menu item to its handler.
   */
  function handleMenuAction(action, element = null) {
    if (!activeContext) return;
    const ctx = activeContext;
    hideContextMenu();

    if (action === 'copy-value') {
      copyRowValue(element);
      return;
    }

    if (ctx.source === 'custom') {
      if (typeof ctx.onSelect === 'function') ctx.onSelect(action);
      return;
    }

    if (ctx.source === 'input') {
      handleInputAction(action, ctx);
      return;
    }

    if (ctx.source === 'account') {
      switch (action) {
        case 'account-info':
          if (typeof AccountInfoModal !== 'undefined' && AccountInfoModal.open) {
            AccountInfoModal.open(ctx.account);
          }
          break;
        case 'account-edit-profile':
          if (typeof ProfileModal !== 'undefined' && ProfileModal.open) {
            ProfileModal.open(ctx.account);
          }
          break;
        case 'account-hide':
          MessengerApp.hideAccount(ctx.account.id);
          break;
        case 'account-delete':
          MessengerApp.deleteAccount(ctx.account.id);
          break;
        default:
          console.warn('Unknown account action:', action);
      }
      return;
    }

    if (ctx.source === 'message') {
      switch (action) {
        case 'reply':
          handleReplyMessage(ctx.message);
          break;
        case 'edit':
          handleEditMessage(ctx.message);
          break;
        case 'pin':
          handlePinMessage(ctx.message, true);
          break;
        case 'unpin':
          handlePinMessage(ctx.message, false);
          break;
        case 'copy-text':
          handleCopyText(ctx.message);
          break;
        case 'forward':
          handleForwardMessage(ctx.message);
          break;
        case 'delete':
          handleDeleteMessage(ctx.message, ctx.messageElement);
          break;
        case 'select':
          handleSelectMessage(ctx.message, ctx.messageElement);
          break;
        case 'save-media':
          handleSaveMedia(ctx.message, ctx.mediaTile);
          break;
        case 'file-download':
          handleFileCardDownload(ctx.fileCard);
          break;
        case 'file-show-in-folder':
          handleFileCardShowInFolder(ctx.fileCard);
          break;
        default:
          console.warn('Unknown message action:', action);
      }
      return;
    }

    switch (action) {
      case 'delete-dialog':
        handleDeleteDialog(ctx.entity);
        break;
      case 'leave':
        handleLeaveEntity(ctx.entity);
        break;
      case 'delete-entity':
        handleDeleteEntity(ctx.entity);
        break;
      case 'join':
        handleJoinEntity(ctx.entity);
        break;
      case 'rename':
        handleRenameContact(ctx.entity);
        break;
      case 'block-bot':
        handleBlockBot(ctx.entity);
        break;
      default:
        console.warn('Unknown context menu action:', action);
    }
  }

  /**
   * Read the current account or surface a notification.
   */
  function requireAccount() {
    const currentAccount = AccountsComponent.getCurrentAccount();
    if (!currentAccount || !currentAccount.session_id) {
      Toast.error({ messageKey: 'notifications.no_active_account' });
      return null;
    }
    return currentAccount;
  }

  /**
   * Resolve the currently-active dialog as the message target. Falls
   * back to a direct id if the cache lookup misses.
   */
  function resolveCurrentTarget() {
    if (!ChatManager.currentDialog) return null;
    return resolveTarget(ChatManager.currentDialog) || ChatManager.currentDialog.id;
  }

  // ---------------------------------------------------------------------
  // Message-level handlers
  // ---------------------------------------------------------------------

  function handleReplyMessage(message) {
    if (!ChatManager || !ChatManager.elements) return;
    const input = ChatManager.elements.messageInput;
    if (!input) return;
    // A reply is a new message: an edit in progress gives the field back.
    if (ChatManager.editContext) ChatManager.cancelEdit();

    ChatManager.replyContext = {
      msg_id: message.id,
      preview: message.text || '',
      sender: message.sender || null,
    };

    showReplyBanner(message);
    input.focus();
  }

  function showReplyBanner(message) {
    let banner = document.getElementById('reply-banner');
    const inputContainer = document.getElementById('message-input-container');
    if (!inputContainer) return;

    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'reply-banner';
      banner.className = 'reply-banner';
      inputContainer.insertBefore(banner, inputContainer.firstChild);
    }

    const senderName =
      (message.sender && (message.sender.name || message.sender.username)) ||
      I18n.t('messages.you');
    const preview = MessagePreview.toText(message, 120);

    banner.innerHTML = `
      <div class="reply-banner-bar"></div>
      <div class="reply-banner-body">
        <div class="reply-banner-sender">${escapeHtml(senderName)}</div>
        <div class="reply-banner-preview">${escapeHtml(preview)}</div>
      </div>
      <button type="button" class="reply-banner-cancel" aria-label="${escapeHtml(I18n.t('context_menu.cancel_reply'))}">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>
      </button>
    `;

    banner
      .querySelector('.reply-banner-cancel')
      .addEventListener('click', () => clearReplyBanner());
  }

  function clearReplyBanner() {
    const banner = document.getElementById('reply-banner');
    if (banner) banner.remove();
    if (ChatManager) ChatManager.replyContext = null;
  }

  /**
   * Edit a sent message the way the official clients do: in the composer,
   * its formatting loaded (`ChatManager.beginEdit`).
   */
  function handleEditMessage(message) {
    const account = requireAccount();
    if (!account) return;
    const target = resolveCurrentTarget();
    if (!target) {
      Toast.error({ messageKey: 'notifications.no_active_chat' });
      return;
    }
    ChatManager.beginEdit(message, { target });
  }

  async function handlePinMessage(message, pin) {
    const account = requireAccount();
    if (!account) return;
    const target = resolveCurrentTarget();
    if (!target) return;

    try {
      if (pin) {
        await WebSocketManager.pinMessage(account.session_id, target, message.id);
        message.pinned = true;
        Toast.success({ messageKey: 'notifications.message_pinned' });
      } else {
        await WebSocketManager.unpinMessage(account.session_id, target, { msg_id: message.id });
        message.pinned = false;
        Toast.success({ messageKey: 'notifications.message_unpinned' });
      }
      if (ChatManager.updateMessage) {
        ChatManager.updateMessage(message);
      }
    } catch (error) {
      console.error('Pin/unpin failed:', error);
      Toast.fromError(error, {
        action: pin ? CONSTANTS.API_METHODS.PIN_MESSAGE : CONSTANTS.API_METHODS.UNPIN_MESSAGE,
        titleKey: 'notifications.operation_failed',
      });
    }
  }

  async function handleCopyText(message) {
    const text = (message.text || '').toString();
    if (!text) {
      Toast.warning({ messageKey: 'notifications.nothing_to_copy' });
      return;
    }

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        document.execCommand('copy');
        helper.remove();
      }
      Toast.success({ messageKey: 'notifications.copied' });
    } catch (error) {
      console.error('Clipboard write failed:', error);
      Toast.error({ messageKey: 'notifications.copy_failed' });
    }
  }

  async function handleForwardMessage(message) {
    const account = requireAccount();
    if (!account) return;

    const sourceTarget = resolveCurrentTarget();
    if (!sourceTarget) return;

    if (typeof ForwardPicker === 'undefined' || !ForwardPicker.open) {
      Toast.error({ messageKey: 'notifications.forward_picker_unavailable' });
      return;
    }

    const picked = await ForwardPicker.open({ account });
    if (!picked) return;

    const destination = resolveTarget(picked) || picked.id;
    if (!destination) {
      Toast.error({ messageKey: 'notifications.invalid_destination' });
      return;
    }

    try {
      await OutgoingMessages.track(
        { sessionId: account.session_id, dialogId: picked.id, message },
        WebSocketManager.forwardMessage(account.session_id, sourceTarget, destination, message.id)
      );
      Toast.success({ messageKey: 'notifications.forwarded' });
    } catch (error) {
      console.error('Forward failed:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.FORWARD_MESSAGE,
        titleKey: 'notifications.forward_failed',
      });
    }
  }

  async function handleDeleteMessage(message, element) {
    const account = requireAccount();
    if (!account) return;
    const target = resolveCurrentTarget();
    if (!target) return;

    const confirmed = await Dialog.confirm(
      I18n.t('context_menu.delete_message_confirm'),
      { titleKey: 'context_menu.delete_message', danger: true, okLabelKey: 'modals.delete' }
    );
    if (!confirmed) return;

    // Optimistic UI: hand the bubble straight to `removeMessages` so
    // the disintegrate animation and the DOM/data cleanup live in
    // one pipeline. The WS request flies in parallel and its
    // round-trip is hidden behind the animation.
    WebSocketManager.deleteMessage(account.session_id, target, {
      msg_id: message.id,
      revoke: true,
    }).catch((error) => {
      console.error('Delete failed:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.DELETE_MESSAGE,
        titleKey: 'notifications.delete_failed',
      });
    });

    if (ChatManager.removeMessages) {
      ChatManager.removeMessages([message.id]);
    }
  }

  /**
   * Persist a media item to a user-visible location on disk. Drives
   * the gallery `Save As…` action and the `Download` entry on inline
   * players (voice / audio / video-note) — both surfaces hand off to
   * `Utils.saveMediaWithDialog`, which prompts the user via Electron's
   * native save dialog and then asks the backend's `save_to_disk`
   * action to materialise the file at the chosen path. The response
   * path is surfaced in the toast so the user knows where it landed.
   */
  async function handleSaveMedia(message, mediaTile) {
    if (!mediaTile) {
      Toast.error({ messageKey: 'notifications.no_media_selected' });
      return;
    }
    const account = requireAccount();
    if (!account) return;

    const descriptor = readMediaDescriptor(mediaTile);
    const fallbackName = descriptor.file_name || buildFallbackName(descriptor, mediaTile.dataset.mediaType);

    try {
      const path = await Utils.saveMediaWithDialog({
        sessionId: account.session_id,
        descriptor: descriptor.id != null ? descriptor : null,
        target: mediaTile.dataset.parentTargetId || resolveCurrentTarget(),
        msgId: message.id,
        mediaIndex: mediaTile.dataset.index ? Number(mediaTile.dataset.index) : 0,
        defaultName: fallbackName,
      });
      // `null` means the user cancelled the save dialog — silent no-op,
      // matching how every other download surface treats cancellation.
      if (!path) return;
      Toast.success({ messageKey: 'notifications.media_saved_to', params: { path } });
    } catch (error) {
      console.error('Save media failed:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.SAVE_TO_DISK,
        titleKey: 'notifications.media_save_failed',
      });
    }
  }

  /**
   * Resolve the `FileCard` controller bound to a `<file-card>` element.
   * `MediaViewer.getComponent` walks the live controller map populated
   * by `initializeIn` — the same hook the virtual scroller fires when
   * a section is painted — so we always get the live instance.
   */
  function resolveFileCard(element) {
    if (!element) return null;
    if (typeof MediaViewer === 'undefined' || typeof MediaViewer.getComponent !== 'function') return null;
    return MediaViewer.getComponent(element);
  }

  /**
   * Read-only saved-path probe — used by the menu builder to decide
   * between the Download and Show-in-folder entries.
   */
  function resolveFileCardSavedPath(element) {
    const card = resolveFileCard(element);
    if (card && typeof card.getSavedPath === 'function') {
      return card.getSavedPath();
    }
    return element ? (element.getAttribute('data-saved-path') || null) : null;
  }

  async function handleFileCardDownload(element) {
    const card = resolveFileCard(element);
    if (!card) {
      Toast.error({ messageKey: 'notifications.no_media_selected' });
      return;
    }
    try {
      await card.download();
    } catch (error) {
      console.error('File-card download failed:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.DOWNLOAD_MEDIA,
        titleKey: 'notifications.media_save_failed',
      });
    }
  }

  async function handleFileCardShowInFolder(element) {
    const card = resolveFileCard(element);
    if (!card) return;
    try {
      await card.showInFolder();
    } catch (error) {
      console.error('Show in folder failed:', error);
    }
  }

  /**
   * Translate a tile's dataset back into a media descriptor shaped
   * like the one returned by `parse_messages`. Mirrors
   * `MediaLoaderUI.buildDescriptor` but kept local so this module
   * doesn't have to reach across components.
   *
   * `id` / `access_hash` are 64-bit ints exceeding JS Number safe
   * range and travel as strings end-to-end — converting them with
   * `Number()` would lose the low bits and the backend would reject
   * the resulting `download_media` / `save_to_disk` request.
   */
  function readMediaDescriptor(tile) {
    const ds = tile.dataset;
    const numeric = (value) => {
      if (value == null || value === '') return undefined;
      const n = Number(value);
      return Number.isFinite(n) ? n : undefined;
    };
    const str = (value) => (value == null || value === '' ? undefined : String(value));
    const descriptor = {
      type: ds.mediaType || undefined,
      id: str(ds.mediaId),
      access_hash: str(ds.accessHash),
      dc_id: numeric(ds.dcId),
      file_reference: ds.fileReference || undefined,
      mime_type: ds.mime || undefined,
      size: numeric(ds.size),
      width: numeric(ds.width),
      height: numeric(ds.height),
      duration: numeric(ds.duration),
      file_name: ds.fileName || undefined,
    };
    if (ds.sizes) {
      try {
        const parsed = JSON.parse(ds.sizes);
        if (Array.isArray(parsed) && parsed.length) descriptor.sizes = parsed;
      } catch (_) {
        // Ignore malformed sizes attribute.
      }
    }
    Object.keys(descriptor).forEach((k) => descriptor[k] === undefined && delete descriptor[k]);
    return descriptor;
  }

  /**
   * Pick a sensible filename for a media tile when the descriptor
   * doesn't carry one. Photos get a `.jpg`, videos `.mp4`, voice
   * `.ogg` — same defaults the backend uses.
   */
  function buildFallbackName(descriptor, mediaType) {
    const id = descriptor.id != null ? descriptor.id : 'media';
    const type = (descriptor.type || mediaType || 'file').toLowerCase();
    if (type === 'photo') return `photo_${id}.jpg`;
    if (type === 'video' || type === 'video_note' || type === 'video-round') return `video_${id}.mp4`;
    if (type === 'voice') return `voice_${id}.ogg`;
    if (type === 'audio') return `audio_${id}.mp3`;
    if (descriptor.mime_type === 'image/png') return `image_${id}.png`;
    if (descriptor.mime_type === 'image/webp') return `image_${id}.webp`;
    return `${type}_${id}`;
  }

  function handleSelectMessage(message, element) {
    if (typeof MessageSelection === 'undefined') {
      // Fallback when the selection component is unavailable.
      if (element) element.classList.toggle('message-selected');
      return;
    }
    if (MessageSelection.isActive()) {
      MessageSelection.toggle(message, element);
    } else {
      MessageSelection.enter({ message, element });
    }
  }

  // ---------------------------------------------------------------------
  // Dialog-level handlers
  // ---------------------------------------------------------------------

  async function handleDeleteDialog(entity) {
    const confirmed = await Dialog.confirm(
      I18n.t('context_menu.delete_conversation_confirm'),
      { titleKey: 'context_menu.delete_conversation', danger: true, okLabelKey: 'modals.delete' }
    );
    if (!confirmed) return;

    const account = requireAccount();
    if (!account) return;

    const target = resolveTarget(entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_entity' });
      return;
    }

    try {
      const response = await WebSocketManager.deleteChat(account.session_id, target, true);

      if (response && response.success !== false) {
        forgetDialog(entity);
        Toast.success({ messageKey: 'notifications.conversation_deleted' });
      } else {
        throw new Error((response && response.error) || 'Delete operation failed');
      }
    } catch (error) {
      console.error('Failed to delete dialog:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.DELETE_CHAT,
        titleKey: 'notifications.conversation_delete_failed',
      });
    }
  }

  /**
   * Leave a channel, supergroup or group. The chat stops being one of the
   * account's dialogs — its row goes from the list and, when it is the
   * one on screen, the chat closes — as in the official clients. A basic
   * group keeps its dialog on the server after the leave, so it is deleted
   * as well ("Delete and leave"); a channel's goes with the membership.
   */
  async function handleLeaveEntity(entity) {
    const isChannel = entity.type === 'channel';
    const isBasicGroup = entity.type === 'group';
    const entityName = isChannel ? I18n.t('context_menu.entity_channel') : I18n.t('context_menu.entity_chat');
    const confirmMsg = isChannel
      ? I18n.t('context_menu.leave_channel_confirm')
      : I18n.t('context_menu.leave_chat_confirm');
    const titleKey = isChannel ? 'context_menu.leave_channel' : 'context_menu.leave_chat';
    const confirmed = await Dialog.confirm(confirmMsg, {
      titleKey,
      danger: true,
      okLabelKey: 'context_menu.leave_action',
    });
    if (!confirmed) return;

    const account = requireAccount();
    if (!account) return;

    const target = resolveTarget(entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_entity' });
      return;
    }

    try {
      // `already_left` (left from another device, removed) is a success:
      // the account is outside the chat either way.
      const response = await WebSocketManager.leaveTarget(account.session_id, target);
      if (!response || response.success === false) {
        throw new Error((response && response.error) || 'Leave operation failed');
      }
    } catch (error) {
      console.error('Failed to leave entity:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.LEAVE_TARGET,
        titleKey: 'notifications.leave_failed',
        params: { name: entityName },
      });
      return;
    }

    if (isBasicGroup) {
      try {
        await WebSocketManager.deleteChat(account.session_id, target, false);
      } catch (error) {
        // Left already; the row returns as a left group on the next full load.
        console.warn('Left the group, but its dialog was not deleted:', error);
      }
    }

    entity.is_participant = false;
    entity.left = true;
    forgetDialog(entity);
    Toast.success({ messageKey: 'notifications.left_chat', params: { name: entityName } });
  }

  /**
   * Delete a channel or supergroup the account owns — what the owner gets
   * instead of "Leave": Telegram refuses an owner's leave (USER_CREATOR).
   * Irreversible, for every member, so it is confirmed as such.
   */
  async function handleDeleteEntity(entity) {
    const isChannel = entity.type === 'channel';
    const confirmed = await Dialog.confirm(
      I18n.t(isChannel ? 'context_menu.delete_channel_confirm' : 'context_menu.delete_group_confirm'),
      {
        titleKey: isChannel ? 'context_menu.delete_channel' : 'context_menu.delete_group',
        danger: true,
        okLabelKey: 'modals.delete',
      }
    );
    if (!confirmed) return;

    const account = requireAccount();
    if (!account) return;

    const target = resolveTarget(entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_entity' });
      return;
    }

    try {
      const response = await WebSocketManager.removeEntity(account.session_id, target);
      if (!response || response.success === false || response.ok === false) {
        throw new Error((response && response.error) || 'Delete operation failed');
      }
    } catch (error) {
      console.error('Failed to delete entity:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.REMOVE_ENTITY,
        titleKey: isChannel ? 'notifications.channel_delete_failed' : 'notifications.group_delete_failed',
      });
      return;
    }

    forgetDialog(entity);
    Toast.success({ messageKey: isChannel ? 'notifications.channel_deleted' : 'notifications.group_deleted' });
  }

  /**
   * The account no longer has this chat: drop its dialog everywhere and
   * close it if it is the one on screen (with its comments thread).
   */
  function forgetDialog(entity) {
    if (!entity || entity.id == null) return;
    if (typeof DialogsComponent !== 'undefined' && DialogsComponent.removeDialog) {
      DialogsComponent.removeDialog(entity.id);
    }
    if (ChatManager.currentDialog && String(ChatManager.currentDialog.id) === String(entity.id)) {
      ChatManager.hideChat();
    }
  }

  async function handleJoinEntity(entity) {
    const account = requireAccount();
    if (!account) return;

    const target = resolveTarget(entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_entity' });
      return;
    }

    try {
      const response = await WebSocketManager.joinTarget(account.session_id, target);

      if (response && response.success !== false) {
        entity.is_participant = true;
        if (response.chat) Object.assign(entity, response.chat);
        updateEntityUI(entity);

        if (ChatManager.currentDialog && ChatManager.currentDialog.id === entity.id) {
          ChatManager.updateChatForParticipationChange(true);
        }

        // A chat joined from search or a link is not in the list yet (or
        // only as a dateless placeholder): bring its real dialog in.
        if (typeof DialogsComponent !== 'undefined' && DialogsComponent.syncDialog) {
          DialogsComponent.syncDialog(target);
        }

        const entityName = entity.type === 'channel'
          ? I18n.t('context_menu.entity_channel')
          : I18n.t('context_menu.entity_chat');
        Toast.success({ messageKey: 'notifications.joined_chat', params: { name: entityName } });
      } else {
        throw new Error((response && response.error) || 'Join operation failed');
      }
    } catch (error) {
      console.error('Failed to join entity:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.JOIN_TARGET,
        titleKey: 'notifications.join_failed',
      });
    }
  }

  async function handleBlockBot(entity) {
    const confirmed = await Dialog.confirm(I18n.t('context_menu.block_bot_confirm'), {
      titleKey: 'context_menu.block_bot_title',
      danger: true,
      okLabelKey: 'context_menu.block_action',
    });
    if (!confirmed) return;

    const account = requireAccount();
    if (!account) return;

    const target = resolveTarget(entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_entity' });
      return;
    }

    try {
      const response = await WebSocketManager.blockUser(account.session_id, target);

      if (response && response.success !== false) {
        forgetDialog(entity);
        Toast.success({ messageKey: 'notifications.bot_blocked' });
      } else {
        throw new Error((response && response.error) || 'Block operation failed');
      }
    } catch (error) {
      console.error('Failed to block bot:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.BLOCK_USER,
        titleKey: 'notifications.block_bot_failed',
      });
    }
  }

  function handleRenameContact(entity) {
    showRenameDialog(entity);
  }

  async function showRenameDialog(entity) {
    const currentName = entity.title || '';
    const nameParts = currentName.split(' ');
    const firstName = nameParts[0] || '';
    const lastName = nameParts.slice(1).join(' ') || '';

    const wrapper = document.createElement('div');
    wrapper.className = 'dialog-rename';
    wrapper.innerHTML = `
      <div class="form-group">
        <label data-i18n="context_menu.first_name">${escapeHtml(I18n.t('context_menu.first_name'))}</label>
        <input type="text" class="dialog-input" id="contact-first-name" value="${escapeHtml(firstName)}" placeholder="${escapeHtml(I18n.t('context_menu.first_name'))}" data-i18n-placeholder="context_menu.first_name" />
      </div>
      <div class="form-group">
        <label data-i18n="context_menu.last_name">${escapeHtml(I18n.t('context_menu.last_name'))}</label>
        <input type="text" class="dialog-input" id="contact-last-name" value="${escapeHtml(lastName)}" placeholder="${escapeHtml(I18n.t('context_menu.last_name'))}" data-i18n-placeholder="context_menu.last_name" />
      </div>
    `;

    const result = await Dialog.show({
      titleKey: 'context_menu.rename_contact',
      bodyElement: wrapper,
      buttons: [
        { id: 'cancel', labelKey: 'modals.cancel', variant: 'secondary', confirmed: false },
        { id: 'save', labelKey: 'modals.save', variant: 'primary', confirmed: true },
      ],
    });

    if (!result.confirmed) return;

    const newFirst = wrapper.querySelector('#contact-first-name').value.trim();
    const newLast = wrapper.querySelector('#contact-last-name').value.trim();

    if (!newFirst) {
      Toast.error({ messageKey: 'notifications.first_name_empty' });
      return;
    }

    const account = requireAccount();
    if (!account) return;

    const cache = DialogsComponent.getDialogCache
      ? DialogsComponent.getDialogCache(account.session_id)
      : null;
    const cachedEntity = cache ? cache.get(entity.id) : null;
    const target = resolveTarget(cachedEntity || entity);
    if (!target) {
      Toast.error({ messageKey: 'notifications.invalid_contact' });
      return;
    }

    try {
      const response = await WebSocketManager.addContact(account.session_id, {
        target,
        first_name: newFirst,
        last_name: newLast,
        phone: cachedEntity && cachedEntity.phone ? cachedEntity.phone : undefined,
      });

      if (response && response.success !== false) {
        if (cachedEntity) {
          cachedEntity.title = newLast ? `${newFirst} ${newLast}` : newFirst;
          cachedEntity.first_name = newFirst;
          cachedEntity.last_name = newLast;
          if (response.contact) Object.assign(cachedEntity, response.contact);
          updateEntityUI(cachedEntity);
        }
        Toast.success({ messageKey: 'notifications.contact_renamed' });
      } else {
        throw new Error((response && response.error) || 'Rename operation failed');
      }
    } catch (error) {
      console.error('Failed to rename contact:', error);
      Toast.fromError(error, {
        action: CONSTANTS.API_METHODS.ADD_CONTACT,
        titleKey: 'notifications.contact_rename_failed',
      });
    }
  }

  /**
   * Sync entity changes across the dialogs cache, dialog list and
   * any open chat header.
   */
  function updateEntityUI(entity) {
    if (!entity || !entity.id) return;

    try {
      const account = AccountsComponent.getCurrentAccount();
      if (!account || !account.session_id) return;

      const cache = DialogsComponent.getDialogCache
        ? DialogsComponent.getDialogCache(account.session_id)
        : null;
      if (cache && cache.has(entity.id)) {
        const cached = cache.get(entity.id);
        Object.assign(cached, entity);
        cache.set(entity.id, cached);
      }

      updateDialogElementUI(entity);

      if (ChatManager && ChatManager.currentDialog && ChatManager.currentDialog.id === entity.id) {
        Object.assign(ChatManager.currentDialog, entity);
        if (ChatManager.updateChatHeader) {
          ChatManager.updateChatHeader(ChatManager.currentDialog);
        }
      }

      if (DialogsComponent && DialogsComponent.updateDialog) {
        DialogsComponent.updateDialog(entity);
      }
    } catch (error) {
      console.error('Failed to update entity UI:', error);
    }
  }

  /**
   * Visually refresh a single dialog row.
   */
  function updateDialogElementUI(entity) {
    const $dialogItem = $(`.dialog-item[data-id="${entity.id}"]`);
    if (!$dialogItem.length) return;

    try {
      if (entity.title) {
        const $titleText = $dialogItem.find('.title-text');
        if ($titleText.length) {
          const processedTitle =
            EmojiProcessor && EmojiProcessor.processTextForElement
              ? EmojiProcessor.processTextForElement(entity.title, 'title')
              : entity.title;
          $titleText.html(processedTitle);
        }
      }
      $dialogItem.addClass('updating');
      setTimeout(() => $dialogItem.removeClass('updating'), 300);
    } catch (error) {
      console.error('Failed to update dialog element UI:', error);
    }
  }

  function escapeHtml(value) {
    if (value == null) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  return {
    init,
    open,
    isOpen,
    hideContextMenu,
    clearReplyBanner,
    startReply: handleReplyMessage,
    copyItem,
    messageCopyItems,
    canEdit: (message) => !!message &&
      computeMessageRights(message, ChatManager.currentDialog || {}, ChatManager.currentEntityInfo || null).canEdit,
    resolveCurrentTarget,
  };
})();
