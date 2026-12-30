/**
 * Messenger - Rich Composer
 *
 * The message field: a Tiptap editor holding the formatting Telegram
 * messages carry — bold, italic, underline, strikethrough, spoiler,
 * monospace, code blocks, quotes, links and custom emoji — and nothing
 * else, so what the field shows is what the message will look like.
 *
 * Formatting, as in the official clients:
 *   - selecting text raises a formatting bar above it (the link button
 *     turns the bar into a URL field);
 *   - the Telegram Desktop shortcuts: Ctrl+B / I / U, Ctrl+Shift+X
 *     (strikethrough), Ctrl+Shift+M (monospace), Ctrl+Shift+P (spoiler),
 *     Ctrl+K (link), Ctrl+Shift+. (quote), Ctrl+Shift+N (clear);
 *   - Enter sends, Shift+Enter breaks the line (twice at the end of a
 *     quote or a code block leaves it).
 *
 * Markdown typed into the field stays text — it is converted when the
 * message is sent, under the markup mode the user chose (see `Markup`),
 * so turning conversion off really sends the text as typed.
 *
 * Pasting: rich content (a web page, another message) keeps the
 * formatting Telegram has a counterpart for; plain text keeps its line
 * breaks; files go to `options.onFiles`. Ctrl+Shift+V pastes plain text.
 *
 * The host element doubles as a `<textarea>` for the modules written
 * against one (inline bots, bot commands, the emoji picker, attachments):
 * `value`, `selectionStart` / `selectionEnd`, `setSelectionRange()`,
 * `setRangeText()`, `readOnly`, the `placeholder` attribute, and one
 * `input` event per change of the text, `focus` / `blur` events. Rich
 * reads and writes go through the instance (`getStyledText`,
 * `setTelegramHtml`, ...).
 *
 * Usage:
 *   const composer = RichComposer.create(hostElement, {
 *     placeholder: 'Message',
 *     onSubmit: () => send(),
 *     onFiles: (files) => attach(files),
 *     onEscape: () => cancelReply(),     // returns true when it handled it
 *   });
 *   composer.getStyledText();            // Markup.StyledText
 */
const RichComposer = (function () {
  'use strict';

  const FORMATS = Object.freeze([
    'bold', 'italic', 'underline', 'strike', 'spoiler', 'code', 'quote', 'link',
  ]);

  // Tags in pasted HTML that make it worth keeping as rich content.
  const RICH_PASTE = /<(b|strong|i|em|u|ins|s|strike|del|code|pre|a\s|blockquote|tg-spoiler|tg-emoji|h[1-6]|li)\b/i;

  // Gap between the selection and the formatting bar, in px.
  const BAR_GAP = 8;

  const ICONS = {
    bold: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h6.2a3.8 3.8 0 0 1 2.6 6.6A4 4 0 0 1 13.8 19H7V5zm2.4 2.2v3.6h3.6a1.8 1.8 0 0 0 0-3.6H9.4zm0 5.8v3.8h4.3a1.9 1.9 0 0 0 0-3.8H9.4z" fill="currentColor"/></svg>',
    italic: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 5h8v2.2h-2.9l-3.3 9.6H15V19H7v-2.2h2.9l3.3-9.6H10V5z" fill="currentColor"/></svg>',
    underline: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h2.3v7a2.7 2.7 0 0 0 5.4 0V4H17v7a5 5 0 0 1-10 0V4zm-1 15h12v2H6v-2z" fill="currentColor"/></svg>',
    strike: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.3 4c2.4 0 4.1 1 4.9 2.8l-2 .9C14.7 6.6 13.7 6 12.3 6c-1.6 0-2.7.8-2.7 1.9 0 .7.4 1.2 1.4 1.6H7.9a3.6 3.6 0 0 1-.6-2C7.3 5.5 9.4 4 12.3 4zM4 11h16v2h-4.3c.7.6 1.1 1.5 1.1 2.5 0 2.5-2.2 4.5-5.3 4.5-2.6 0-4.6-1.2-5.4-3.2l2-.9c.6 1.3 1.8 2 3.4 2 1.8 0 3-.9 3-2.2 0-1.1-.8-1.8-2.5-2.2L11.6 13H4v-2z" fill="currentColor"/></svg>',
    spoiler: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor"><circle cx="5" cy="8" r="1.3"/><circle cx="9.5" cy="6" r="1.1"/><circle cx="14" cy="8.5" r="1.4"/><circle cx="19" cy="6.5" r="1.1"/><circle cx="7" cy="12.5" r="1.2"/><circle cx="12" cy="12" r="1"/><circle cx="17" cy="12.5" r="1.3"/><circle cx="4.5" cy="16.5" r="1"/><circle cx="9.5" cy="17" r="1.4"/><circle cx="14.5" cy="16.5" r="1.1"/><circle cx="19.5" cy="17.5" r="1.2"/></g></svg>',
    code: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.6 7 3.6 12l5 5 1.5-1.5L6.6 12l3.5-3.5L8.6 7zm6.8 0-1.5 1.5 3.5 3.5-3.5 3.5 1.5 1.5 5-5-5-5z" fill="currentColor"/></svg>',
    quote: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 17h3.5L11 12V6H5v6h3l-3 5zm8 0h3.5L19 12V6h-6v6h3l-3 5z" fill="currentColor"/></svg>',
    link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.6 13.4a1 1 0 0 0 1.4 0l4.6-4.6a3 3 0 0 0-4.2-4.2L10 7a1 1 0 0 0 1.4 1.4L13.8 6a1 1 0 0 1 1.4 1.4l-4.6 4.6a1 1 0 0 0 0 1.4zm2.8-2.8a1 1 0 0 0-1.4 0l-4.6 4.6a3 3 0 0 0 4.2 4.2L14 17a1 1 0 0 0-1.4-1.4L10.2 18a1 1 0 0 1-1.4-1.4l4.6-4.6a1 1 0 0 0 0-1.4z" fill="currentColor"/></svg>',
    clear: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h12v2.4h-4.8L11.6 12l-1.8-1.8.9-2.8H6V5zm-2.3 1.4L5.1 5l14.2 14.2-1.4 1.4-6.1-6.1L10.4 19H7.9l1.8-5.7-6-6.9z" fill="currentColor"/></svg>',
    apply: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6 11-11-1.4-1.4z" fill="currentColor"/></svg>',
    cancel: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7l-1.4-1.4L9.2 12 2.9 5.7l1.4-1.4 6.3 6.3 6.3-6.3z" fill="currentColor"/></svg>',
  };

  const BAR_BUTTONS = [
    { format: 'bold', key: 'composer.format.bold', shortcut: 'Ctrl+B' },
    { format: 'italic', key: 'composer.format.italic', shortcut: 'Ctrl+I' },
    { format: 'underline', key: 'composer.format.underline', shortcut: 'Ctrl+U' },
    { format: 'strike', key: 'composer.format.strike', shortcut: 'Ctrl+Shift+X' },
    { separator: true },
    { format: 'spoiler', key: 'composer.format.spoiler', shortcut: 'Ctrl+Shift+P' },
    { format: 'code', key: 'composer.format.code', shortcut: 'Ctrl+Shift+M' },
    { format: 'quote', key: 'composer.format.quote', shortcut: 'Ctrl+Shift+.' },
    { format: 'link', key: 'composer.format.link', shortcut: 'Ctrl+K' },
    { separator: true },
    { format: 'clear', key: 'composer.format.clear', shortcut: 'Ctrl+Shift+N' },
  ];

  function t(key, params) {
    return typeof I18n !== 'undefined' && I18n.t ? I18n.t(key, params) : key;
  }

  function escapeAttribute(value) {
    return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  function normalizeUrl(raw) {
    const value = String(raw || '').trim();
    if (!value) return '';
    if (/^(https?:\/\/|tg:\/\/|mailto:|tel:|ton:\/\/)/i.test(value)) return value;
    if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(value)) return 'https://' + value;
    return '';
  }

  // =====================================================================
  // Schema extensions
  // =====================================================================

  function buildExtensions(kit, composer) {
    const Spoiler = kit.Mark.create({
      name: 'spoiler',
      parseHTML() {
        return [{ tag: 'tg-spoiler' }, { tag: 'span.tg-spoiler' }, { tag: 'span.message-spoiler' }];
      },
      renderHTML({ HTMLAttributes }) {
        return ['tg-spoiler', kit.mergeAttributes(HTMLAttributes, { class: 'composer-spoiler' }), 0];
      },
    });

    // A custom emoji keeps its document id through an edit of the message.
    const CustomEmoji = kit.Mark.create({
      name: 'customEmoji',
      inclusive: false,
      addAttributes() {
        return {
          id: {
            default: null,
            parseHTML: (element) => element.getAttribute('emoji-id'),
            renderHTML: (attributes) => (attributes.id ? { 'emoji-id': attributes.id } : {}),
          },
        };
      },
      parseHTML() {
        return [{ tag: 'tg-emoji[emoji-id]' }];
      },
      renderHTML({ HTMLAttributes }) {
        return ['tg-emoji', HTMLAttributes, 0];
      },
    });

    // Telegram quotes hold plain lines only: no nesting, no lists, no code.
    const Blockquote = kit.Node.create({
      name: 'blockquote',
      content: 'paragraph+',
      group: 'block',
      defining: true,
      parseHTML() {
        return [{ tag: 'blockquote' }];
      },
      renderHTML({ HTMLAttributes }) {
        return ['blockquote', kit.mergeAttributes(HTMLAttributes, { class: 'composer-quote' }), 0];
      },
    });

    const Keymap = kit.Extension.create({
      name: 'composerKeymap',
      priority: 1000,
      addKeyboardShortcuts() {
        return {
          Enter: () => composer.submit(),
          'Mod-Enter': () => composer.submit(),
          'Shift-Enter': () => composer.breakLine(),
          Escape: () => composer.escape(),
          'Mod-Shift-x': () => composer.toggle('strike'),
          'Mod-Shift-m': () => composer.toggle('code'),
          'Mod-Shift-p': () => composer.toggle('spoiler'),
          'Mod-Shift-.': () => composer.toggle('quote'),
          'Mod-k': () => composer.toggle('link'),
          'Mod-Shift-n': () => composer.toggle('clear'),
          'Mod-Shift-v': () => {
            composer.plainPasteRequested = true;
            setTimeout(() => {
              composer.plainPasteRequested = false;
            }, 500);
            return false;
          },
        };
      },
    });

    return [
      kit.StarterKit.configure({
        heading: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        horizontalRule: false,
        blockquote: false,
        dropcursor: false,
        gapcursor: false,
        codeBlock: { HTMLAttributes: { class: 'composer-pre' } },
        code: { HTMLAttributes: { class: 'composer-code' } },
        history: { depth: 200 },
      }),
      kit.Underline,
      kit.Link.configure({
        openOnClick: false,
        autolink: false,
        linkOnPaste: true,
        HTMLAttributes: { class: 'composer-link', rel: 'noopener noreferrer', target: null },
      }),
      kit.Placeholder.configure({
        placeholder: () => composer.placeholder,
        showOnlyWhenEditable: false,
      }),
      Spoiler,
      CustomEmoji,
      Blockquote,
      Keymap,
    ];
  }

  // =====================================================================
  // Document <-> styled text
  // =====================================================================

  const MARK_STYLES = {
    bold: () => ({ bold: true }),
    italic: () => ({ italic: true }),
    underline: () => ({ underline: true }),
    strike: () => ({ strike: true }),
    spoiler: () => ({ spoiler: true }),
    code: () => ({ code: true }),
    link: (mark) => (mark.attrs && mark.attrs.href ? { link: mark.attrs.href } : null),
    customEmoji: (mark) => (mark.attrs && mark.attrs.id ? { emoji: String(mark.attrs.id) } : null),
  };

  function styleOfMarks(marks, base) {
    const style = Object.assign({}, base);
    (marks || []).forEach((mark) => {
      const resolve = MARK_STYLES[mark.type.name];
      const patch = resolve ? resolve(mark) : null;
      if (patch) Object.assign(style, patch);
    });
    return style;
  }

  /**
   * Walk the text blocks of a document in reading order. `visit(block,
   * pos, quote)` gets every paragraph / code block, its content position
   * and the blockquote holding it (or null).
   */
  function eachTextBlock(doc, visit) {
    doc.forEach((node, offset) => {
      if (node.type.name === 'blockquote') {
        node.forEach((child, childOffset) => {
          if (child.isTextblock) visit(child, offset + 1 + childOffset + 1, node);
        });
        return;
      }
      if (node.isTextblock) visit(node, offset + 1, null);
    });
  }

  function styledFromDoc(doc) {
    const builder = new Markup.StyledTextBuilder();
    let previousQuote;
    let first = true;
    eachTextBlock(doc, (block, pos, quote) => {
      const quoteStyle = quote ? { quote: 'quote' } : {};
      if (!first) builder.append('\n', quote && quote === previousQuote ? quoteStyle : null);
      first = false;
      previousQuote = quote;
      if (block.type.name === 'codeBlock') {
        builder.append(block.textContent, Object.assign({ pre: (block.attrs && block.attrs.language) || '' }, quoteStyle));
        return;
      }
      block.forEach((inline) => {
        if (inline.isText) builder.append(inline.text, styleOfMarks(inline.marks, quoteStyle));
        else if (inline.type.name === 'hardBreak') builder.append('\n', quoteStyle);
      });
    });
    return builder.build();
  }

  /** Where every text block's content starts, in positions and in text offsets. */
  function textSegments(doc) {
    const segments = [];
    let offset = 0;
    let first = true;
    eachTextBlock(doc, (block, pos) => {
      if (!first) offset += 1;
      first = false;
      segments.push({ pos, offset, size: block.content.size });
      offset += block.content.size;
    });
    return segments;
  }

  // =====================================================================
  // Composer
  // =====================================================================

  class Composer {
    constructor(host, options = {}) {
      const kit = window.TiptapKit;
      if (!kit || !kit.Editor) throw new Error('RichComposer: the editor bundle (TiptapKit) is not loaded');

      this.host = host;
      this.options = options;
      this.kit = kit;
      this.placeholder = options.placeholder || host.getAttribute('placeholder') || '';
      this.plainPasteRequested = false;
      this.segmentsDoc = null;
      this.segments = [];
      this.bar = null;
      this.barMode = 'format';
      this.barTimer = null;
      this.destroyed = false;

      host.classList.add('rich-composer');
      host.setAttribute('role', 'presentation');

      this.editor = new kit.Editor({
        element: host,
        extensions: buildExtensions(kit, this),
        content: '<p></p>',
        injectCSS: false,
        enableInputRules: false,
        enablePasteRules: false,
        editorProps: {
          attributes: {
            class: 'rich-composer-surface',
            role: 'textbox',
            'aria-multiline': 'true',
            spellcheck: host.getAttribute('spellcheck') === 'false' ? 'false' : 'true',
          },
          handlePaste: (view, event) => this.handlePaste(event),
          handleDrop: (view, event) => this.handleDrop(event),
        },
        onUpdate: () => this.emit('input'),
        onSelectionUpdate: () => this.scheduleBar(),
        onFocus: () => {
          this.emit('focus');
          this.scheduleBar();
        },
        onBlur: () => {
          this.emit('blur');
          this.scheduleBar();
        },
      });

      // Typing fires a native `input` on the surface; `onUpdate` announces
      // every change exactly once, typed or not, so the native one stays in.
      this.editor.view.dom.addEventListener('input', (event) => event.stopPropagation());

      this.installFacade();
      this.observePlaceholder();
      this.applyPlaceholder();
    }

    // -------------------------------------------------------------------
    // Reading
    // -------------------------------------------------------------------

    /** The plain text, lines joined by '\n' (what `value` returns). */
    getText() {
      return styledFromDoc(this.editor.state.doc).text;
    }

    /** The content as `Markup.StyledText`. */
    getStyledText() {
      return styledFromDoc(this.editor.state.doc);
    }

    isEmpty() {
      return this.getText().trim().length === 0;
    }

    hasFormatting() {
      return this.getStyledText().hasFormatting();
    }

    // -------------------------------------------------------------------
    // Writing
    // -------------------------------------------------------------------

    /** Replace the content with plain text, the caret at its end. */
    setText(text) {
      this.setDocument(this.plainDocument(String(text == null ? '' : text)));
    }

    /** Replace the content with styled text, the caret at its end. */
    setStyledText(styled) {
      this.setDocument(Markup.toEditorHtml(styled || Markup.StyledText.empty()));
    }

    /** Replace the content with Telegram HTML (a message's `text_html`). */
    setTelegramHtml(html) {
      this.setStyledText(Markup.fromTelegramHtml(html || ''));
    }

    clear() {
      this.setDocument('<p></p>');
    }

    setDocument(content) {
      // Announced like a typed change, so whatever follows the text (the
      // send button, the markup badge, bot suggestions) follows this too.
      this.editor.commands.setContent(content, true);
      this.editor.commands.setTextSelection(this.editor.state.doc.content.size);
      this.hideBar();
    }

    plainDocument(text) {
      return {
        type: 'doc',
        content: text.split('\n').map((line) => ({
          type: 'paragraph',
          content: line ? [{ type: 'text', text: line }] : [],
        })),
      };
    }

    /** Insert plain text at the selection, keeping its line breaks. */
    insertText(text) {
      const value = String(text == null ? '' : text);
      if (!value) return;
      const { view } = this.editor;
      const { state } = view;
      const { $from } = state.selection;
      if ($from.parent.type.spec.code || value.indexOf('\n') === -1) {
        view.dispatch(state.tr.insertText(value).scrollIntoView());
        return;
      }
      const { Fragment, Slice } = this.kit;
      const paragraph = state.schema.nodes.paragraph;
      const nodes = value.split('\n').map((line) => paragraph.create(null, line ? state.schema.text(line) : null));
      view.dispatch(state.tr.replaceSelection(new Slice(Fragment.fromArray(nodes), 1, 1)).scrollIntoView());
    }

    /**
     * Put words at the selection as if they were typed there: a space
     * keeps them apart from what they would run into.
     */
    insertWords(text) {
      const value = String(text == null ? '' : text).trim();
      if (!value) return;
      this.focus();
      const { start, end } = this.getSelection();
      const whole = this.getText();
      const before = /\S$/.test(whole.slice(0, start)) ? ' ' : '';
      const after = /^[^\s.,!?;:)]/.test(whole.slice(end)) ? ' ' : '';
      this.insertText(before + value + after);
    }

    /** Insert Telegram-flavoured rich HTML at the selection. */
    insertRichHtml(html) {
      const styled = Markup.parseHtml(html);
      this.editor.chain().focus().insertContent(Markup.toEditorHtml(styled), {
        parseOptions: { preserveWhitespace: false },
      }).run();
    }

    // -------------------------------------------------------------------
    // Selection in text offsets
    // -------------------------------------------------------------------

    textSegments() {
      const doc = this.editor.state.doc;
      if (this.segmentsDoc !== doc) {
        this.segments = textSegments(doc);
        this.segmentsDoc = doc;
      }
      return this.segments;
    }

    offsetOfPos(pos) {
      const segments = this.textSegments();
      for (let i = segments.length - 1; i >= 0; i -= 1) {
        const segment = segments[i];
        if (pos >= segment.pos) return segment.offset + Math.min(pos - segment.pos, segment.size);
      }
      return 0;
    }

    posOfOffset(offset) {
      const segments = this.textSegments();
      const value = Math.max(0, offset);
      for (let i = 0; i < segments.length; i += 1) {
        const segment = segments[i];
        if (value <= segment.offset + segment.size) {
          return segment.pos + Math.max(0, value - segment.offset);
        }
      }
      const last = segments[segments.length - 1];
      return last ? last.pos + last.size : 1;
    }

    getSelection() {
      const { from, to } = this.editor.state.selection;
      return { start: this.offsetOfPos(from), end: this.offsetOfPos(to) };
    }

    setSelection(start, end) {
      const from = this.posOfOffset(start);
      const to = this.posOfOffset(end == null ? start : end);
      this.editor.commands.setTextSelection({ from: Math.min(from, to), to: Math.max(from, to) });
    }

    /** `HTMLTextAreaElement.setRangeText` over the plain text. */
    replaceRange(text, start, end, selectMode) {
      const selection = this.getSelection();
      const from = start == null ? selection.start : start;
      const to = end == null ? selection.end : end;
      this.setSelection(from, to);
      this.insertText(text);
      const value = String(text == null ? '' : text);
      if (selectMode === 'select') this.setSelection(from, from + value.length);
      else if (selectMode === 'start') this.setSelection(from, from);
    }

    // -------------------------------------------------------------------
    // State
    // -------------------------------------------------------------------

    focus() {
      if (!this.destroyed) this.editor.commands.focus();
    }

    blur() {
      this.editor.commands.blur();
    }

    isFocused() {
      return this.editor.isFocused;
    }

    setEditable(editable) {
      this.editor.setEditable(!!editable);
      this.host.classList.toggle('is-readonly', !editable);
      if (!editable) this.hideBar();
    }

    isEditable() {
      return this.editor.isEditable;
    }

    setPlaceholder(text) {
      this.placeholder = String(text || '');
      this.applyPlaceholder();
    }

    applyPlaceholder() {
      const { view } = this.editor;
      // The placeholder is a decoration: a no-op transaction redraws it.
      view.dispatch(view.state.tr.setMeta('composerPlaceholder', this.placeholder));
      this.editor.view.dom.setAttribute('aria-label', this.placeholder);
    }

    observePlaceholder() {
      this.placeholderObserver = new MutationObserver(() => {
        const next = this.host.getAttribute('placeholder') || '';
        if (next !== this.placeholder) this.setPlaceholder(next);
      });
      this.placeholderObserver.observe(this.host, { attributes: true, attributeFilter: ['placeholder'] });
    }

    emit(type) {
      if (type === 'focus' || type === 'blur') {
        this.host.dispatchEvent(new FocusEvent(type));
        return;
      }
      this.host.dispatchEvent(new Event(type, { bubbles: true }));
    }

    /**
     * The `<textarea>` contract of the host element (see the module
     * header). `value` writes plain text; formatting is kept only by the
     * rich API.
     */
    installFacade() {
      const composer = this;
      const host = this.host;
      Object.defineProperties(host, {
        value: {
          configurable: true,
          get: () => composer.getText(),
          set: (text) => composer.setText(text),
        },
        selectionStart: {
          configurable: true,
          get: () => composer.getSelection().start,
        },
        selectionEnd: {
          configurable: true,
          get: () => composer.getSelection().end,
        },
        readOnly: {
          configurable: true,
          get: () => !composer.isEditable(),
          set: (value) => composer.setEditable(!value),
        },
      });
      host.setSelectionRange = (start, end) => composer.setSelection(start, end);
      host.setRangeText = (text, start, end, selectMode) => composer.replaceRange(text, start, end, selectMode);
      host.focus = () => composer.focus();
      host.blur = () => composer.blur();
      host.richComposer = composer;
    }

    // -------------------------------------------------------------------
    // Keys
    // -------------------------------------------------------------------

    submit() {
      if (typeof this.options.onSubmit === 'function') this.options.onSubmit();
      return true;
    }

    /**
     * Shift+Enter: a new line. Inside a code block the line stays in the
     * block, and two empty lines at its end leave it; on an empty line of a
     * quote the line leaves the quote.
     */
    breakLine() {
      const { state } = this.editor;
      const { $from, empty } = state.selection;
      const parent = $from.parent;
      if (parent.type.name === 'codeBlock') {
        const atEnd = empty && $from.parentOffset === parent.content.size;
        if (atEnd && /\n\n$/.test(parent.textContent)) {
          return this.editor.chain()
            .command(({ tr }) => {
              tr.delete($from.pos - 2, $from.pos);
              return true;
            })
            .exitCode()
            .run();
        }
        return this.editor.commands.newlineInCode();
      }
      if (empty && parent.content.size === 0 && $from.depth > 1 && $from.node($from.depth - 1).type.name === 'blockquote') {
        return this.editor.commands.lift('blockquote');
      }
      return this.editor.commands.splitBlock();
    }

    escape() {
      if (this.bar && !this.bar.classList.contains('hidden')) {
        this.hideBar();
        return true;
      }
      return typeof this.options.onEscape === 'function' ? !!this.options.onEscape() : false;
    }

    // -------------------------------------------------------------------
    // Formatting
    // -------------------------------------------------------------------

    isActive(format) {
      const editor = this.editor;
      switch (format) {
        case 'quote':
          return editor.isActive('blockquote');
        case 'code':
          return editor.isActive('code') || editor.isActive('codeBlock');
        default:
          return editor.isActive(format);
      }
    }

    /** Apply or remove a format on the selection. Returns true (handled). */
    toggle(format) {
      if (!this.isEditable()) return true;
      const chain = this.editor.chain().focus();
      switch (format) {
        case 'bold':
          chain.toggleBold().run();
          break;
        case 'italic':
          chain.toggleItalic().run();
          break;
        case 'underline':
          chain.toggleUnderline().run();
          break;
        case 'strike':
          chain.toggleStrike().run();
          break;
        case 'spoiler':
          chain.toggleMark('spoiler').run();
          break;
        case 'code':
          this.toggleMonospace();
          break;
        case 'quote':
          if (this.editor.isActive('blockquote')) chain.lift('blockquote').run();
          else chain.wrapIn('blockquote').run();
          break;
        case 'link':
          this.editLink();
          break;
        case 'clear':
          chain.unsetAllMarks().clearNodes().run();
          break;
        default:
          return false;
      }
      this.updateBar();
      return true;
    }

    /**
     * Monospace: a span within a line becomes inline code, a selection over
     * several lines (or a code block) toggles a code block.
     */
    toggleMonospace() {
      const { state } = this.editor;
      const { $from, $to } = state.selection;
      const chain = this.editor.chain().focus();
      if (this.editor.isActive('codeBlock')) {
        chain.toggleCodeBlock().run();
        return;
      }
      if ($from.parent !== $to.parent) {
        chain.setCodeBlock().run();
        return;
      }
      chain.toggleCode().run();
    }

    /** Open the link field of the formatting bar for the selection. */
    editLink() {
      if (this.editor.state.selection.empty && !this.editor.isActive('link')) {
        // A link needs text: select the word under the caret first.
        this.selectWordAtCaret();
        if (this.editor.state.selection.empty) return;
      }
      if (this.editor.isActive('link')) this.editor.commands.extendMarkRange('link');
      this.showBar('link');
    }

    selectWordAtCaret() {
      const { state } = this.editor;
      const { $from } = state.selection;
      const text = $from.parent.textContent;
      let start = $from.parentOffset;
      let end = start;
      while (start > 0 && /\S/.test(text[start - 1])) start -= 1;
      while (end < text.length && /\S/.test(text[end])) end += 1;
      if (end > start) {
        const base = $from.pos - $from.parentOffset;
        this.editor.commands.setTextSelection({ from: base + start, to: base + end });
      }
    }

    applyLink(raw) {
      const url = normalizeUrl(raw);
      const chain = this.editor.chain().focus().extendMarkRange('link');
      if (url) chain.setLink({ href: url }).run();
      else chain.unsetLink().run();
      this.showBar('format');
    }

    // -------------------------------------------------------------------
    // Formatting bar
    // -------------------------------------------------------------------

    ensureBar() {
      if (this.bar) return this.bar;
      const bar = document.createElement('div');
      bar.className = 'composer-format-bar hidden';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', t('composer.format.toolbar'));
      // Clicking the bar never takes the focus (and the selection) away.
      bar.addEventListener('mousedown', (event) => {
        if (!event.target.closest('input')) event.preventDefault();
      });
      bar.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-format], button[data-link]');
        if (!button) return;
        event.preventDefault();
        if (button.dataset.format) this.toggle(button.dataset.format);
        else if (button.dataset.link === 'apply') this.applyLink(bar.querySelector('input').value);
        else if (button.dataset.link === 'cancel') this.showBar('format');
      });
      document.body.appendChild(bar);
      this.bar = bar;
      return bar;
    }

    renderFormatButtons() {
      return BAR_BUTTONS.map((button) => {
        if (button.separator) return '<span class="composer-format-sep" aria-hidden="true"></span>';
        const label = `${t(button.key)} (${button.shortcut})`;
        return `<button type="button" class="composer-format-btn" data-format="${button.format}" ` +
          `aria-label="${escapeAttribute(label)}" data-tooltip="${escapeAttribute(label)}" ` +
          `data-tooltip-placement="top">${ICONS[button.format]}</button>`;
      }).join('');
    }

    renderLinkField() {
      const current = this.editor.getAttributes('link').href || '';
      return `<input type="url" class="composer-link-input" spellcheck="false" ` +
        `placeholder="${escapeAttribute(t('composer.format.link_placeholder'))}" value="${escapeAttribute(current)}" />` +
        `<button type="button" class="composer-format-btn" data-link="cancel" aria-label="${escapeAttribute(t('modals.cancel'))}">${ICONS.cancel}</button>` +
        `<button type="button" class="composer-format-btn is-primary" data-link="apply" aria-label="${escapeAttribute(t('composer.format.link_apply'))}">${ICONS.apply}</button>`;
    }

    showBar(mode) {
      const bar = this.ensureBar();
      if (this.barMode !== mode || !bar.childElementCount) {
        this.barMode = mode;
        bar.classList.toggle('is-link', mode === 'link');
        bar.innerHTML = mode === 'link' ? this.renderLinkField() : this.renderFormatButtons();
        if (mode === 'link') {
          const input = bar.querySelector('input');
          input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              this.applyLink(input.value);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              this.showBar('format');
              this.focus();
            }
          });
          input.addEventListener('blur', () => this.scheduleBar());
          setTimeout(() => {
            input.focus();
            input.select();
          }, 0);
        }
      }
      bar.classList.remove('hidden');
      this.updateBar();
      this.positionBar();
    }

    hideBar() {
      if (!this.bar) return;
      this.bar.classList.add('hidden');
      if (this.barMode === 'link') {
        this.barMode = 'format';
        this.bar.innerHTML = '';
      }
    }

    /** Show the bar while a selection is up, after the selection settles. */
    scheduleBar() {
      clearTimeout(this.barTimer);
      this.barTimer = setTimeout(() => this.syncBar(), 30);
    }

    syncBar() {
      if (this.destroyed) return;
      const linkFieldFocused = this.bar && this.barMode === 'link' && this.bar.contains(document.activeElement);
      if (linkFieldFocused) {
        this.positionBar();
        return;
      }
      const { selection } = this.editor.state;
      const visible = this.editor.isFocused && this.isEditable() && !selection.empty &&
        this.options.formatting !== false;
      if (visible) this.showBar('format');
      else this.hideBar();
    }

    updateBar() {
      if (!this.bar || this.barMode !== 'format') return;
      this.bar.querySelectorAll('button[data-format]').forEach((button) => {
        const format = button.dataset.format;
        button.classList.toggle('is-active', format !== 'clear' && this.isActive(format));
      });
    }

    positionBar() {
      const bar = this.bar;
      if (!bar || bar.classList.contains('hidden')) return;
      const { view, state } = this.editor;
      const { from, to } = state.selection;
      let start;
      let end;
      try {
        start = view.coordsAtPos(from);
        end = view.coordsAtPos(to, -1);
      } catch (_) {
        return;
      }
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const top = Math.min(start.top, end.top);
      const centre = start.top === end.top ? (start.left + end.right) / 2 : view.dom.getBoundingClientRect().left + 120;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, centre - width / 2));
      const above = top - height - BAR_GAP;
      bar.style.left = `${Math.round(left)}px`;
      bar.style.top = `${Math.round(above >= 8 ? above : Math.max(start.bottom, end.bottom) + BAR_GAP)}px`;
    }

    // -------------------------------------------------------------------
    // Paste / drop
    // -------------------------------------------------------------------

    handlePaste(event) {
      const data = event.clipboardData;
      if (!data) return false;
      const text = data.getData('text/plain');
      const html = data.getData('text/html');
      const files = Array.from(data.files || []);
      if (files.length && !text) {
        if (typeof this.options.onFiles === 'function') this.options.onFiles(files);
        return true;
      }
      if (!this.isEditable()) return true;
      const inCode = this.editor.state.selection.$from.parent.type.spec.code;
      const plain = this.plainPasteRequested;
      this.plainPasteRequested = false;
      // A URL pasted over selected text links that text.
      const url = !inCode && !this.editor.state.selection.empty ? normalizeUrl(text) : '';
      if (url && !/\s/.test(text.trim())) {
        this.editor.chain().focus().setLink({ href: url }).run();
        return true;
      }
      if (html && !plain && !inCode && RICH_PASTE.test(html)) {
        this.insertRichHtml(html);
        return true;
      }
      if (text) {
        this.insertText(text.replace(/\r\n?/g, '\n'));
        return true;
      }
      return false;
    }

    handleDrop(event) {
      const files = event.dataTransfer ? Array.from(event.dataTransfer.files || []) : [];
      if (!files.length) return false;
      event.preventDefault();
      if (typeof this.options.onFiles === 'function') this.options.onFiles(files);
      return true;
    }

    destroy() {
      this.destroyed = true;
      clearTimeout(this.barTimer);
      if (this.placeholderObserver) this.placeholderObserver.disconnect();
      if (this.bar) this.bar.remove();
      this.editor.destroy();
    }
  }

  /**
   * Mount a composer into `host` (an empty element; its `placeholder`
   * attribute is followed). Returns the instance, or null when the
   * editor bundle is missing.
   */
  function create(host, options) {
    if (!host) return null;
    try {
      return new Composer(host, options);
    } catch (error) {
      console.error('[RichComposer] could not mount:', error);
      return null;
    }
  }

  // The bar follows its selection while the page scrolls or resizes.
  if (typeof window !== 'undefined') {
    const reposition = () => {
      document.querySelectorAll('.rich-composer').forEach((host) => {
        if (host.richComposer) host.richComposer.positionBar();
      });
    };
    window.addEventListener('resize', reposition, { passive: true });
    document.addEventListener('scroll', reposition, { passive: true, capture: true });
  }

  return { create, FORMATS };
})();

if (typeof window !== 'undefined') {
  window.RichComposer = RichComposer;
}
