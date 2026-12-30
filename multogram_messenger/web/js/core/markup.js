/**
 * Messenger - Message Markup
 *
 * Turns what the user wrote into the formatted message Telegram receives.
 * A message is modelled as styled text — the plain text plus, for every
 * UTF-16 unit of it, the set of Telegram styles applied there — which is
 * the shape Telegram itself uses (text + entities) without offsets to keep
 * in step: removing a Markdown marker removes its units, and the styles of
 * every other unit stay where they are.
 *
 * Styles (`Style` objects, shared and never mutated):
 *   bold, italic, underline, strike, spoiler, code   — `true` when present
 *   pre    — the code block's language ('' for none)
 *   link   — the URL of a text link
 *   quote  — 'quote' or 'expandable'
 *   emoji  — the document id of a custom emoji
 *
 * Sources:
 *   - the composer's rich text (formatting applied with the toolbar /
 *     shortcuts), handed in as styled text;
 *   - Markdown in the text — both the Telegram flavour (`*bold*`,
 *     `_italic_`, `__italic__`, `~strike~`, `||spoiler||`) and CommonMark
 *     (`**bold**`, `*italic*`, headings, lists, tables). Which one a text
 *     speaks is told from the text: a `**` pair marks CommonMark;
 *   - HTML — Telegram's own tag set and whole documents (paragraphs,
 *     headings, lists, tables), folded onto what Telegram can show.
 *
 * Markup modes (`MODES`): `auto` converts the Markdown / HTML found in the
 * text, `markdown` / `html` always read the text as that language, `plain`
 * sends the text exactly as typed (composer formatting is kept in every
 * mode).
 *
 * Output: Telegram HTML (the Bot API tag set the server parses into
 * entities with `html: true`) and the plain text.
 *
 *   const styled = Markup.StyledText.plain('*Hello* world');
 *   Markup.render(styled, Markup.MODES.AUTO)
 *     → { text: 'Hello world', html: '<b>Hello</b> world', formatted: true }
 */
const Markup = (function () {
  'use strict';

  const MODES = Object.freeze({
    AUTO: 'auto',
    MARKDOWN: 'markdown',
    HTML: 'html',
    PLAIN: 'plain',
  });

  // Languages a text can be detected as.
  const FORMATS = Object.freeze({
    MARKDOWN: 'markdown',
    HTML: 'html',
  });

  // Line a horizontal rule (`---`, `<hr>`) becomes: Telegram has no divider.
  const DIVIDER = '──────────';

  // Styles in nesting order, outermost first. Block styles wrap inline ones;
  // a custom emoji wraps exactly its glyph, so it goes innermost.
  const STYLE_ORDER = ['quote', 'pre', 'link', 'bold', 'italic', 'underline', 'strike', 'spoiler', 'code', 'emoji'];

  // Styles a code span / code block keeps: Telegram code holds no formatting.
  const CODE_KEEPS = new Set(['quote', 'pre', 'code']);

  const EMPTY_STYLE = Object.freeze({});

  const SAFE_URL = /^(https?:\/\/|tg:\/\/|mailto:|tel:|ton:\/\/)/i;
  const BARE_LINK = /^(t\.me|telegram\.me|www\.)[^\s]*$/i;

  // =====================================================================
  // Styles
  // =====================================================================

  /** A style with `patch` applied; `null` values remove a style. */
  function patchStyle(style, patch) {
    const next = Object.assign({}, style);
    Object.keys(patch).forEach((key) => {
      if (patch[key] === null || patch[key] === undefined || patch[key] === false) delete next[key];
      else next[key] = patch[key];
    });
    return Object.keys(next).length ? Object.freeze(next) : EMPTY_STYLE;
  }

  /** The styles a unit really carries: code / pre drop the inline ones. */
  function effectiveStyle(style) {
    if (style.code === undefined && style.pre === undefined) return style;
    const kept = {};
    Object.keys(style).forEach((key) => {
      if (CODE_KEEPS.has(key)) kept[key] = style[key];
    });
    // A code span inside a code block is the block.
    if (kept.pre !== undefined) delete kept.code;
    return kept;
  }

  function isProtected(style) {
    return !!style && (style.code !== undefined || style.pre !== undefined);
  }

  function hasStyle(style) {
    return !!style && Object.keys(style).length > 0;
  }

  // =====================================================================
  // Styled text
  // =====================================================================

  /**
   * Plain text plus one style per UTF-16 unit. Immutable by convention:
   * every operation returns a new instance.
   */
  class StyledText {
    constructor(text, styles) {
      this.text = text || '';
      this.styles = styles && styles.length === this.text.length
        ? styles
        : new Array(this.text.length).fill(EMPTY_STYLE);
    }

    static plain(text) {
      return new StyledText(String(text == null ? '' : text));
    }

    static empty() {
      return new StyledText('');
    }

    get length() {
      return this.text.length;
    }

    /** Whether any unit carries a style. */
    hasFormatting() {
      return this.styles.some(hasStyle);
    }

    /** The text without leading / trailing whitespace. */
    trim() {
      let start = 0;
      let end = this.text.length;
      while (start < end && /\s/.test(this.text[start]) && !isProtected(this.styles[start])) start += 1;
      while (end > start && /\s/.test(this.text[end - 1]) && !isProtected(this.styles[end - 1])) end -= 1;
      if (start === 0 && end === this.text.length) return this;
      return new StyledText(this.text.slice(start, end), this.styles.slice(start, end));
    }

    /** The same text with every unit restyled through `fn(style, index)`. */
    mapStyles(fn) {
      return new StyledText(this.text, this.styles.map(fn));
    }
  }

  /** Builds a styled text piece by piece. */
  class StyledTextBuilder {
    constructor() {
      this.parts = [];
      this.styles = [];
    }

    append(text, style) {
      const value = String(text == null ? '' : text);
      if (!value) return this;
      const applied = style && hasStyle(style) ? Object.freeze(Object.assign({}, style)) : EMPTY_STYLE;
      this.parts.push(value);
      for (let i = 0; i < value.length; i += 1) this.styles.push(applied);
      return this;
    }

    appendStyled(styled) {
      if (!styled || !styled.length) return this;
      this.parts.push(styled.text);
      for (let i = 0; i < styled.styles.length; i += 1) this.styles.push(styled.styles[i]);
      return this;
    }

    /** The last unit appended, or '' when empty. */
    lastChar() {
      for (let i = this.parts.length - 1; i >= 0; i -= 1) {
        const part = this.parts[i];
        if (part) return part[part.length - 1];
      }
      return '';
    }

    /** The trailing run of line breaks. */
    trailingBreaks() {
      const text = this.parts.join('');
      const match = /\n*$/.exec(text);
      return match ? match[0].length : 0;
    }

    isEmpty() {
      return this.styles.length === 0;
    }

    build() {
      return new StyledText(this.parts.join(''), this.styles.slice());
    }
  }

  /**
   * An edit plan over a styled text: units to remove, ranges to restyle and
   * text to insert, all addressed by the original indices so a parser can
   * record them in any order and apply them at once.
   */
  class EditPlan {
    constructor(styled) {
      this.source = styled;
      this.styles = styled.styles.slice();
      this.removed = new Uint8Array(styled.length);
      this.inserts = new Map();
    }

    isRemoved(index) {
      return this.removed[index] === 1;
    }

    remove(start, end) {
      for (let i = Math.max(0, start); i < Math.min(end, this.removed.length); i += 1) this.removed[i] = 1;
    }

    style(start, end, patch) {
      for (let i = Math.max(0, start); i < Math.min(end, this.styles.length); i += 1) {
        this.styles[i] = patchStyle(this.styles[i], patch);
      }
    }

    /** Insert `text` before the unit at `index`, styled as `style`. */
    insert(index, text, style) {
      if (!text) return;
      if (!this.inserts.has(index)) this.inserts.set(index, []);
      this.inserts.get(index).push({ text, style: style || EMPTY_STYLE });
    }

    /** Replace the units of [start, end) with `text`, keeping the first unit's style. */
    replace(start, end, text, style) {
      const kept = style || this.styles[start] || EMPTY_STYLE;
      this.remove(start, end);
      this.insert(start, text, kept);
    }

    apply() {
      const builder = new StyledTextBuilder();
      const text = this.source.text;
      for (let i = 0; i <= text.length; i += 1) {
        const inserted = this.inserts.get(i);
        if (inserted) inserted.forEach((part) => builder.append(part.text, part.style));
        if (i < text.length && !this.removed[i]) builder.append(text[i], this.styles[i]);
      }
      return builder.build();
    }
  }

  // =====================================================================
  // Character classes
  // =====================================================================

  const PUNCTUATION = /[\p{P}\p{S}]/u;
  const WORD = /[\p{L}\p{N}]/u;
  const ESCAPABLE = /[!-/:-@[-`{-~]/;

  function isWhitespace(ch) {
    return !ch || /\s/.test(ch);
  }

  function isPunctuation(ch) {
    return !!ch && PUNCTUATION.test(ch);
  }

  function isWord(ch) {
    return !!ch && WORD.test(ch);
  }

  // =====================================================================
  // Lines
  // =====================================================================

  /** `[{ start, end }]` of every line (end excludes the line break). */
  function splitLines(text) {
    const lines = [];
    let start = 0;
    for (let i = 0; i <= text.length; i += 1) {
      if (i === text.length || text[i] === '\n') {
        lines.push({ start, end: i });
        start = i + 1;
      }
    }
    return lines;
  }

  function lineProtected(plan, line) {
    for (let i = line.start; i < line.end; i += 1) {
      if (isProtected(plan.styles[i])) return true;
    }
    return false;
  }

  // =====================================================================
  // Markdown
  // =====================================================================

  const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w+#.-]*)[ \t]*$/;
  const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
  const QUOTE = /^ {0,3}>[ \t]?/;
  const BULLET = /^([ \t]*)([-*+])[ \t]+(\[[ xX]\][ \t]+)?(?=\S)/;
  const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const TABLE_ROW = /^[ \t]*\|.*\|[ \t]*$/;
  const TABLE_DIVIDER = /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/;

  /**
   * The flavour of Markdown a text is written in. A `**` pair is
   * CommonMark's strong emphasis, and there a single `*` is italic and
   * `__` bold; in Telegram's own flavour a single `*` is bold and `__`
   * italic.
   */
  function detectDialect(text) {
    return /\*\*(?=\S)[\s\S]*?\S\*\*/.test(text) ? 'commonmark' : 'telegram';
  }

  /**
   * Plan the block constructs: code fences, tables, headings, quotes,
   * lists and rules. Returns the number of constructs that are Markdown
   * beyond doubt (lists and rules alone are common in plain text).
   */
  function planBlocks(plan) {
    const text = plan.source.text;
    const lines = splitLines(text);
    let signals = 0;
    let index = 0;

    while (index < lines.length) {
      const line = lines[index];
      if (plan.isRemoved(line.start) && line.end > line.start) {
        index += 1;
        continue;
      }
      const content = text.slice(line.start, line.end);

      // Code fence: the lines up to the matching closing fence become a block.
      const fence = lineProtected(plan, line) ? null : FENCE_OPEN.exec(content);
      if (fence) {
        const marker = fence[1];
        const closing = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}[ \\t]*$');
        let close = index + 1;
        while (close < lines.length && !closing.test(text.slice(lines[close].start, lines[close].end))) close += 1;
        if (close < lines.length) {
          const first = lines[index + 1];
          const last = lines[close - 1];
          const closeLine = lines[close];
          if (close > index + 1) {
            plan.style(first.start, last.end, { pre: fence[2] || '' });
            // Opening fence with its line break; closing fence with the break before it.
            plan.remove(line.start, Math.min(line.end + 1, text.length));
            plan.remove(last.end, closeLine.end);
          } else {
            plan.remove(line.start, closeLine.end);
          }
          signals += 1;
          index = close + 1;
          continue;
        }
      }

      if (lineProtected(plan, line)) {
        index += 1;
        continue;
      }

      // Table: a header row, a divider row and its body rows.
      if (TABLE_ROW.test(content) && index + 1 < lines.length) {
        const divider = text.slice(lines[index + 1].start, lines[index + 1].end);
        if (TABLE_DIVIDER.test(divider) && divider.includes('-')) {
          let end = index + 2;
          while (end < lines.length && TABLE_ROW.test(text.slice(lines[end].start, lines[end].end))) end += 1;
          const rows = [];
          for (let r = index; r < end; r += 1) {
            if (r === index + 1) continue;
            rows.push(splitTableRow(text.slice(lines[r].start, lines[r].end)));
          }
          plan.replace(lines[index].start, lines[end - 1].end, formatTable(rows), { pre: '' });
          signals += 1;
          index = end;
          continue;
        }
      }

      const heading = HEADING.exec(content);
      if (heading) {
        const contentStart = line.start + content.indexOf(heading[2], heading[1].length);
        const contentEnd = contentStart + heading[2].length;
        plan.remove(line.start, contentStart);
        plan.remove(contentEnd, line.end);
        if (contentEnd > contentStart) plan.style(contentStart, contentEnd, { bold: true });
        signals += 1;
        index += 1;
        continue;
      }

      if (QUOTE.test(content)) {
        let end = index;
        while (end < lines.length && !lineProtected(plan, lines[end]) &&
          QUOTE.test(text.slice(lines[end].start, lines[end].end))) {
          const quoted = lines[end];
          const prefix = QUOTE.exec(text.slice(quoted.start, quoted.end))[0].length;
          plan.remove(quoted.start, quoted.start + prefix);
          end += 1;
        }
        plan.style(line.start, lines[end - 1].end, { quote: 'quote' });
        signals += 1;
        index = end;
        continue;
      }

      if (RULE.test(content)) {
        plan.replace(line.start, line.end, DIVIDER, EMPTY_STYLE);
        index += 1;
        continue;
      }

      const bullet = BULLET.exec(content);
      if (bullet) {
        const markerStart = line.start + bullet[1].length;
        const task = bullet[3];
        const glyph = task ? (/x/i.test(task) ? '☑ ' : '☐ ') : '• ';
        plan.replace(markerStart, line.start + bullet[0].length, glyph, EMPTY_STYLE);
      }
      index += 1;
    }

    return signals;
  }

  function splitTableRow(row) {
    let body = row.trim();
    if (body.startsWith('|')) body = body.slice(1);
    if (body.endsWith('|')) body = body.slice(0, -1);
    return body.split(/(?<!\\)\|/).map((cell) => cell.trim()
      .replace(/\\\|/g, '|')
      .replace(/(\*\*|__|~~|`)(.+?)\1/g, '$2'));
  }

  function formatTable(rows) {
    const columns = rows.reduce((count, row) => Math.max(count, row.length), 0);
    const widths = new Array(columns).fill(0);
    rows.forEach((row) => row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i], Array.from(cell).length);
    }));
    const pad = (cell, width) => cell + ' '.repeat(Math.max(0, width - Array.from(cell).length));
    const render = (row) => widths.map((width, i) => pad(row[i] || '', width)).join(' │ ').replace(/\s+$/, '');
    const out = [render(rows[0] || [])];
    out.push(widths.map((width) => '─'.repeat(width)).join('─┼─'));
    rows.slice(1).forEach((row) => out.push(render(row)));
    return out.join('\n');
  }

  /** Paragraph number of every unit: a blank line starts the next one. */
  function paragraphIds(text) {
    const ids = new Uint32Array(text.length + 1);
    let id = 0;
    let lineStart = 0;
    for (let i = 0; i < text.length; i += 1) {
      ids[i] = id;
      if (text[i] === '\n') {
        if (/^[ \t]*$/.test(text.slice(lineStart, i))) id += 1;
        lineStart = i + 1;
      }
    }
    ids[text.length] = id;
    return ids;
  }

  // Runs whose characters are never markup: URLs, @mentions, #hashtags,
  // e-mail addresses — an underscore or asterisk in them is part of them.
  const LITERAL_RUNS = /(?:https?:\/\/|tg:\/\/|www\.|t\.me\/)[^\s<>]+|[\w.+-]+@[\w-]+\.[\w.-]+|(?:^|(?<=[\s(]))[@#][\p{L}\p{N}_]+/gu;

  function markLiterals(text, literal) {
    LITERAL_RUNS.lastIndex = 0;
    let match;
    while ((match = LITERAL_RUNS.exec(text)) !== null) {
      let end = match.index + match[0].length;
      // Closing punctuation is the sentence's, not the URL's.
      while (end > match.index && /[).,;:!?*_~|]/.test(text[end - 1])) end -= 1;
      for (let i = match.index; i < end; i += 1) literal[i] = 1;
    }
  }

  function linkTarget(raw) {
    const url = String(raw || '').trim().replace(/^<|>$/g, '');
    if (!url || /\s/.test(url)) return null;
    if (SAFE_URL.test(url)) return url;
    if (BARE_LINK.test(url)) return 'https://' + url;
    return null;
  }

  /**
   * Plan the inline constructs: escapes, code spans, links and emphasis
   * delimiters. Returns the number of constructs found.
   */
  function planInline(plan, options) {
    const text = plan.source.text;
    const paragraphs = paragraphIds(text);
    const literal = new Uint8Array(text.length);
    markLiterals(text, literal);
    const delimiters = [];
    let signals = 0;

    const skip = (i) => plan.isRemoved(i) || isProtected(plan.styles[i]) || literal[i] === 1;

    let i = 0;
    while (i < text.length) {
      if (skip(i)) {
        i += 1;
        continue;
      }
      const ch = text[i];

      if (ch === '\\' && i + 1 < text.length && ESCAPABLE.test(text[i + 1]) && !skip(i + 1)) {
        plan.remove(i, i + 1);
        literal[i + 1] = 1;
        i += 2;
        continue;
      }

      if (ch === '`') {
        let run = 1;
        while (text[i + run] === '`') run += 1;
        const close = findCodeClose(text, i + run, run, paragraphs[i], paragraphs, plan);
        if (close !== -1) {
          let start = i + run;
          let end = close;
          // One space padding on both sides is CommonMark's way to code a backtick.
          if (end - start >= 2 && text[start] === ' ' && text[end - 1] === ' ' && /\S/.test(text.slice(start, end))) {
            start += 1;
            end -= 1;
          }
          plan.remove(i, start);
          plan.remove(end, close + run);
          if (run >= 3) {
            // ```lang code``` on one line: a code block with its language.
            const language = /^([\w+#.-]+)\n/.exec(text.slice(start, end));
            if (language) {
              plan.remove(start, start + language[0].length);
              start += language[0].length;
            }
            plan.style(start, end, { pre: language ? language[1] : '' });
          } else {
            plan.style(start, end, { code: true });
          }
          for (let k = start; k < end; k += 1) literal[k] = 1;
          signals += 1;
          i = close + run;
          continue;
        }
        i += run;
        continue;
      }

      if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
        const open = ch === '!' ? i + 1 : i;
        const link = findLink(text, open, plan);
        if (link) {
          plan.remove(i, open + 1);
          plan.remove(link.labelEnd, link.end);
          plan.style(open + 1, link.labelEnd, { link: link.url });
          signals += 1;
          i = open + 1;
          continue;
        }
      }

      if (ch === '*' || ch === '_' || ch === '~' || ch === '|') {
        let run = 1;
        while (text[i + run] === ch && !skip(i + run)) run += 1;
        const prev = i > 0 ? text[i - 1] : '';
        const next = i + run < text.length ? text[i + run] : '';
        const delimiter = describeDelimiter(ch, run, prev, next);
        if (delimiter) {
          delimiters.push(Object.assign(delimiter, {
            start: i,
            count: run,
            consumed: 0,
            paragraph: paragraphs[i],
          }));
        }
        i += run;
        continue;
      }

      i += 1;
    }

    signals += matchDelimiters(plan, delimiters, options);
    return signals;
  }

  function findCodeClose(text, from, run, paragraph, paragraphs, plan) {
    let i = from;
    while (i < text.length) {
      if (paragraphs[i] !== paragraph) return -1;
      if (text[i] === '`' && !plan.isRemoved(i)) {
        let length = 1;
        while (text[i + length] === '`') length += 1;
        if (length === run) return i;
        i += length;
        continue;
      }
      i += 1;
    }
    return -1;
  }

  /** `[label](url)` starting at `open` (the '['), or null. */
  function findLink(text, open, plan) {
    let depth = 0;
    let i = open;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\n' && text[i + 1] === '\n') return null;
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (i >= text.length || text[i + 1] !== '(' || i === open + 1) return null;
    const labelEnd = i;
    const close = text.indexOf(')', labelEnd + 2);
    if (close === -1) return null;
    const destination = text.slice(labelEnd + 2, close).trim().split(/\s+/)[0];
    const url = linkTarget(destination);
    if (!url) return null;
    for (let k = labelEnd; k <= close; k += 1) {
      if (isProtected(plan.styles[k])) return null;
    }
    return { labelEnd, end: close + 1, url };
  }

  /**
   * Whether a run of `ch` can open and / or close a span, after the
   * CommonMark flanking rules. Underscores and single asterisks never act
   * inside a word (`snake_case`, `2*3*4`); `~` and `|` only in the run
   * lengths Telegram gives them a meaning (`~`, `~~`, `||`).
   */
  function describeDelimiter(ch, run, prev, next) {
    if (ch === '|' && run !== 2) return null;
    if (ch === '~' && run > 2) return null;
    if ((ch === '*' || ch === '_') && run > 3) return null;

    const leftFlanking = !isWhitespace(next) &&
      (!isPunctuation(next) || isWhitespace(prev) || isPunctuation(prev));
    const rightFlanking = !isWhitespace(prev) &&
      (!isPunctuation(prev) || isWhitespace(next) || isPunctuation(next));

    let canOpen = leftFlanking;
    let canClose = rightFlanking;
    const intraword = isWord(prev) && isWord(next);
    if (ch === '_' || (ch === '*' && run === 1)) {
      if (intraword) return null;
      canOpen = leftFlanking && (!rightFlanking || isPunctuation(prev));
      canClose = rightFlanking && (!leftFlanking || isPunctuation(next));
    }
    if (!canOpen && !canClose) return null;
    return { char: ch, canOpen, canClose };
  }

  /** The style a matched pair gives its content, by char and length. */
  function emphasisStyle(ch, length, dialect) {
    if (ch === '|') return { spoiler: true };
    if (ch === '~') return { strike: true };
    if (ch === '*') {
      if (length === 2) return { bold: true };
      return dialect === 'commonmark' ? { italic: true } : { bold: true };
    }
    if (length === 2) return dialect === 'commonmark' ? { bold: true } : { italic: true };
    return { italic: true };
  }

  /** Pair the delimiters (CommonMark "process emphasis", simplified). */
  function matchDelimiters(plan, delimiters, options) {
    let signals = 0;
    for (let c = 0; c < delimiters.length; c += 1) {
      const closer = delimiters[c];
      if (!closer.canClose) continue;
      while (closer.count - closer.consumed > 0) {
        let opener = null;
        let o = c - 1;
        for (; o >= 0; o -= 1) {
          const candidate = delimiters[o];
          if (candidate.char !== closer.char || !candidate.canOpen || candidate.count <= 0) continue;
          if (candidate.paragraph !== closer.paragraph) continue;
          if (closer.char === '~' || closer.char === '|') {
            if (candidate.count !== closer.count - closer.consumed) continue;
          }
          opener = candidate;
          break;
        }
        if (!opener) break;

        const available = closer.count - closer.consumed;
        const use = closer.char === '~' || closer.char === '|'
          ? available
          : (opener.count >= 2 && available >= 2 ? 2 : 1);
        const contentStart = opener.start + opener.count;
        const contentEnd = closer.start + closer.consumed;
        plan.remove(contentStart - use, contentStart);
        plan.remove(contentEnd, contentEnd + use);
        if (contentEnd > contentStart) {
          plan.style(contentStart, contentEnd, emphasisStyle(closer.char, use, options.dialect));
        }
        signals += 1;
        opener.count -= use;
        closer.consumed += use;
        // Delimiters between the pair can no longer pair across it.
        for (let k = o + 1; k < c; k += 1) {
          delimiters[k].canOpen = false;
          delimiters[k].canClose = false;
        }
      }
      if (closer.count - closer.consumed > 0 && closer.canOpen) {
        // The rest of the run may still open a later span.
        closer.start += closer.consumed;
        closer.count -= closer.consumed;
        closer.consumed = 0;
      } else {
        closer.canOpen = false;
      }
    }
    return signals;
  }

  /**
   * Read the Markdown of a styled text. Returns the converted text and the
   * number of constructs found (0 when the text holds no Markdown).
   */
  function parseMarkdown(styled) {
    const options = { dialect: detectDialect(styled.text) };
    const plan = new EditPlan(styled);
    let signals = planBlocks(plan);
    signals += planInline(plan, options);
    return { styled: plan.apply(), signals };
  }

  // =====================================================================
  // HTML
  // =====================================================================

  // Tags whose presence makes a text HTML; paired ones must be closed.
  const HTML_PAIRED = [
    'b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'code', 'pre', 'a', 'blockquote',
    'tg-spoiler', 'tg-emoji', 'span', 'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
    'table', 'tr', 'td', 'th', 'mark', 'sub', 'sup', 'section', 'article',
  ];
  const HTML_VOID = ['br', 'hr', 'img'];
  const DOCUMENT_TAGS = /<(p|div|h[1-6]|ul|ol|li|table|tr|section|article|header|footer)\b/i;
  const BLOCK_TAGS = new Set([
    'p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'figure',
    'figcaption', 'address', 'dl', 'dt', 'dd', 'ul', 'ol', 'table', 'thead', 'tbody', 'tfoot',
  ]);
  const SKIPPED_TAGS = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'iframe', 'object', 'svg']);

  /** Whether a text is HTML: it holds a closed pair of a known tag, or line breaks. */
  function detectHtml(text) {
    if (!text || text.indexOf('<') === -1) return false;
    for (const tag of HTML_PAIRED) {
      const open = new RegExp('<' + tag + '(\\s[^<>]*)?>', 'i');
      const close = new RegExp('</' + tag + '\\s*>', 'i');
      const opened = open.exec(text);
      if (opened && close.test(text.slice(opened.index))) return true;
    }
    const voids = text.match(new RegExp('<(' + HTML_VOID.join('|') + ')(\\s[^<>]*)?/?>', 'gi'));
    return !!voids && voids.length >= 2;
  }

  /**
   * Read HTML into styled text. Telegram's own HTML keeps its line breaks
   * as they are written; a document (paragraphs, lists, …) is laid out the
   * way a browser would show it, its whitespace collapsed.
   *
   * @param {string} source
   * @param {{document?: boolean}} [options] - force the document layout.
   */
  function parseHtml(source, options = {}) {
    const html = String(source == null ? '' : source);
    const documentLayout = options.document != null ? !!options.document : DOCUMENT_TAGS.test(html);
    const doc = new DOMParser().parseFromString('<!doctype html><body>' + html + '</body>', 'text/html');
    const out = new StyledTextBuilder();

    const blockBreak = (blank) => {
      if (out.isEmpty()) return;
      const wanted = blank ? 2 : 1;
      const have = out.trailingBreaks();
      if (have < wanted) out.append('\n'.repeat(wanted - have), EMPTY_STYLE);
    };

    const appendText = (value, style, preserve) => {
      let text = value;
      if (!preserve && documentLayout) {
        text = text.replace(/[\t\n\r\f ]+/g, ' ');
        const last = out.lastChar();
        if (text.startsWith(' ') && (out.isEmpty() || last === '\n' || last === ' ')) text = text.slice(1);
      }
      out.append(text, style);
    };

    const walk = (node, style, ctx) => {
      if (node.nodeType === 3) {
        appendText(node.data, style, ctx.preserve);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (SKIPPED_TAGS.has(tag)) return;

      const children = (nextStyle, nextCtx) => {
        Array.from(node.childNodes).forEach((child) => walk(child, nextStyle, nextCtx || ctx));
      };

      switch (tag) {
        case 'br':
          out.append('\n', style.quote ? patchStyle(EMPTY_STYLE, { quote: style.quote }) : EMPTY_STYLE);
          return;
        case 'hr':
          blockBreak(false);
          out.append(DIVIDER, EMPTY_STYLE);
          blockBreak(false);
          return;
        case 'img': {
          const alt = node.getAttribute('alt');
          if (alt) appendText(alt, style, ctx.preserve);
          return;
        }
        case 'b':
        case 'strong':
          children(patchStyle(style, { bold: true }));
          return;
        case 'i':
        case 'em':
        case 'cite':
        case 'dfn':
        case 'var':
          children(patchStyle(style, { italic: true }));
          return;
        case 'u':
        case 'ins':
          children(patchStyle(style, { underline: true }));
          return;
        case 's':
        case 'strike':
        case 'del':
          children(patchStyle(style, { strike: true }));
          return;
        case 'tg-spoiler':
          children(patchStyle(style, { spoiler: true }));
          return;
        case 'span': {
          const classes = (node.getAttribute('class') || '').split(/\s+/);
          const spoiler = classes.includes('tg-spoiler') || classes.includes('message-spoiler');
          children(spoiler ? patchStyle(style, { spoiler: true }) : style);
          return;
        }
        case 'tg-emoji': {
          const id = node.getAttribute('emoji-id');
          children(/^\d+$/.test(id || '') ? patchStyle(style, { emoji: id }) : style);
          return;
        }
        case 'code': {
          if (style.pre !== undefined) {
            children(style);
            return;
          }
          children(patchStyle(style, { code: true }), Object.assign({}, ctx, { preserve: true }));
          return;
        }
        case 'pre': {
          const code = node.querySelector('code[class*="language-"]');
          const language = code ? ((/language-([\w+#.-]+)/.exec(code.className) || [])[1] || '') : '';
          if (documentLayout) blockBreak(false);
          children(patchStyle(style, { pre: language, code: null }), Object.assign({}, ctx, { preserve: true }));
          if (documentLayout) blockBreak(false);
          return;
        }
        case 'a': {
          const url = linkTarget(node.getAttribute('href'));
          children(url ? patchStyle(style, { link: url }) : style);
          return;
        }
        case 'blockquote': {
          if (documentLayout) blockBreak(true);
          const quote = node.hasAttribute('expandable') ? 'expandable' : 'quote';
          children(patchStyle(style, { quote }));
          if (documentLayout) blockBreak(true);
          return;
        }
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6':
          blockBreak(true);
          children(patchStyle(style, { bold: true }));
          blockBreak(true);
          return;
        case 'li': {
          blockBreak(false);
          const list = node.parentElement ? node.parentElement.tagName.toLowerCase() : 'ul';
          const depth = Math.max(0, (ctx.listDepth || 1) - 1);
          let marker = '• ';
          const box = node.querySelector(':scope > input[type="checkbox"]');
          if (box) marker = box.hasAttribute('checked') ? '☑ ' : '☐ ';
          else if (list === 'ol') {
            ctx.counters[ctx.listDepth] = (ctx.counters[ctx.listDepth] || 0) + 1;
            marker = ctx.counters[ctx.listDepth] + '. ';
          }
          out.append('  '.repeat(depth) + marker, EMPTY_STYLE);
          children(style);
          blockBreak(false);
          return;
        }
        case 'ul':
        case 'ol': {
          blockBreak(!ctx.listDepth);
          const depth = (ctx.listDepth || 0) + 1;
          const counters = Object.assign({}, ctx.counters);
          const start = parseInt(node.getAttribute('start') || '1', 10);
          counters[depth] = Number.isFinite(start) ? start - 1 : 0;
          children(style, Object.assign({}, ctx, { listDepth: depth, counters }));
          blockBreak(!ctx.listDepth);
          return;
        }
        case 'tr':
          blockBreak(false);
          Array.from(node.children).forEach((cell, index) => {
            if (index > 0) out.append(' │ ', EMPTY_STYLE);
            walk(cell, cell.tagName.toLowerCase() === 'th' ? patchStyle(style, { bold: true }) : style, ctx);
          });
          blockBreak(false);
          return;
        case 'input':
          return;
        default:
          if (documentLayout && BLOCK_TAGS.has(tag)) {
            blockBreak(tag === 'p');
            children(style);
            blockBreak(tag === 'p');
            return;
          }
          children(style);
      }
    };

    Array.from(doc.body.childNodes).forEach((node) => walk(node, EMPTY_STYLE, { preserve: false, listDepth: 0, counters: {} }));
    const parsed = out.build();
    return documentLayout ? trimBreaks(parsed) : parsed;
  }

  function trimBreaks(styled) {
    let start = 0;
    let end = styled.length;
    while (start < end && styled.text[start] === '\n') start += 1;
    while (end > start && styled.text[end - 1] === '\n') end -= 1;
    return new StyledText(styled.text.slice(start, end), styled.styles.slice(start, end));
  }

  // =====================================================================
  // Telegram HTML output
  // =====================================================================

  function escapeText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escapeAttribute(text) {
    return escapeText(text).replace(/"/g, '&quot;');
  }

  /** The ordered `[name, value]` pairs a unit's tags are opened from. */
  function styleTokens(style) {
    const effective = effectiveStyle(style);
    const tokens = [];
    STYLE_ORDER.forEach((name) => {
      if (effective[name] !== undefined) tokens.push([name, effective[name]]);
    });
    return tokens;
  }

  const TELEGRAM_TAGS = {
    quote: (value) => [value === 'expandable' ? '<blockquote expandable>' : '<blockquote>', '</blockquote>'],
    pre: (value) => (value
      ? ['<pre><code class="language-' + escapeAttribute(value) + '">', '</code></pre>']
      : ['<pre>', '</pre>']),
    link: (value) => ['<a href="' + escapeAttribute(value) + '">', '</a>'],
    bold: () => ['<b>', '</b>'],
    italic: () => ['<i>', '</i>'],
    underline: () => ['<u>', '</u>'],
    strike: () => ['<s>', '</s>'],
    spoiler: () => ['<tg-spoiler>', '</tg-spoiler>'],
    code: () => ['<code>', '</code>'],
    emoji: (value) => ['<tg-emoji emoji-id="' + escapeAttribute(value) + '">', '</tg-emoji>'],
  };

  /**
   * Serialize styled text, opening and closing tags so they nest: for each
   * unit, the open tags it shares with the previous one stay open, the
   * rest are closed innermost first and its own are opened.
   */
  function serialize(styled, tags, options = {}) {
    const skip = options.skip || null;
    const open = [];
    let html = '';
    const close = (depth) => {
      while (open.length > depth) html += open.pop().close;
    };
    for (let i = 0; i < styled.length; i += 1) {
      let tokens = styleTokens(styled.styles[i]);
      if (skip) tokens = tokens.filter(([name]) => !skip.has(name));
      let shared = 0;
      while (shared < open.length && shared < tokens.length &&
        open[shared].name === tokens[shared][0] && open[shared].value === tokens[shared][1]) {
        shared += 1;
      }
      close(shared);
      for (let t = shared; t < tokens.length; t += 1) {
        const [name, value] = tokens[t];
        const [openTag, closeTag] = tags[name](value);
        html += openTag;
        open.push({ name, value, close: closeTag });
      }
      html += escapeText(styled.text[i]);
    }
    close(0);
    return html;
  }

  /** Telegram HTML of styled text (the `html: true` send format). */
  function toTelegramHtml(styled) {
    return serialize(styled, TELEGRAM_TAGS);
  }

  /**
   * Styled text written as HTML source: the text goes as it is (it already
   * is HTML), formatting the composer applied is wrapped around it.
   */
  function toHtmlSource(styled) {
    const open = [];
    let html = '';
    const close = (depth) => {
      while (open.length > depth) html += open.pop().close;
    };
    for (let i = 0; i < styled.length; i += 1) {
      const tokens = styleTokens(styled.styles[i]);
      let shared = 0;
      while (shared < open.length && shared < tokens.length &&
        open[shared].name === tokens[shared][0] && open[shared].value === tokens[shared][1]) {
        shared += 1;
      }
      close(shared);
      for (let t = shared; t < tokens.length; t += 1) {
        const [name, value] = tokens[t];
        const [openTag, closeTag] = TELEGRAM_TAGS[name](value);
        html += openTag;
        open.push({ name, value, close: closeTag });
      }
      html += styled.text[i];
    }
    close(0);
    return html;
  }

  // =====================================================================
  // Editor HTML (the composer's document)
  // =====================================================================

  const EDITOR_TAGS = Object.assign({}, TELEGRAM_TAGS, {
    bold: () => ['<strong>', '</strong>'],
    italic: () => ['<em>', '</em>'],
  });

  /**
   * HTML the composer loads styled text from: a paragraph per line, quoted
   * lines grouped in a blockquote, a code block per `pre` run.
   */
  function toEditorHtml(styled) {
    const text = styled.text;
    const styles = styled.styles;
    const quoted = (index) => !!styles[index] && styles[index].quote !== undefined;
    const inlineOnly = new Set(['quote']);
    const blocks = [];
    let quote = null;
    const flushQuote = () => {
      if (quote) blocks.push('<blockquote>' + quote.join('') + '</blockquote>');
      quote = null;
    };
    const pushParagraph = (start, end) => {
      const line = new StyledText(text.slice(start, end), styles.slice(start, end));
      const inQuote = end > start
        ? line.styles.some((style) => style.quote !== undefined)
        : quoted(start - 1) && quoted(end);
      const paragraph = '<p>' + serialize(line, EDITOR_TAGS, { skip: inlineOnly }) + '</p>';
      if (inQuote) {
        if (!quote) quote = [];
        quote.push(paragraph);
      } else {
        flushQuote();
        blocks.push(paragraph);
      }
    };

    let i = 0;
    for (;;) {
      if (i < text.length && styles[i].pre !== undefined) {
        // A code block: the maximal run of one language's `pre` units.
        const language = styles[i].pre;
        let end = i;
        while (end < text.length && styles[end].pre === language) end += 1;
        flushQuote();
        const code = escapeText(text.slice(i, end));
        blocks.push(language
          ? '<pre><code class="language-' + escapeAttribute(language) + '">' + code + '</code></pre>'
          : '<pre><code>' + code + '</code></pre>');
        i = end;
        if (i >= text.length) break;
        if (text[i] === '\n') {
          i += 1;
          if (i >= text.length) break;
        }
        continue;
      }
      let end = i;
      while (end < text.length && text[end] !== '\n' && styles[end].pre === undefined) end += 1;
      pushParagraph(i, end);
      if (end >= text.length) break;
      if (text[end] !== '\n') {
        i = end;
        continue;
      }
      i = end + 1;
      if (i >= text.length) {
        // A trailing line break opens an empty last paragraph.
        pushParagraph(i, i);
        break;
      }
    }
    flushQuote();
    return blocks.join('') || '<p></p>';
  }

  // =====================================================================
  // Public pipeline
  // =====================================================================

  /**
   * The language a text is written in: 'html', 'markdown' or null.
   * Markdown counts only with constructs no plain text has by accident.
   */
  function detect(text) {
    const value = String(text || '');
    if (!value.trim()) return null;
    if (detectHtml(value)) return FORMATS.HTML;
    if (parseMarkdown(StyledText.plain(value)).signals > 0) return FORMATS.MARKDOWN;
    return null;
  }

  function normalizeMode(mode) {
    return Object.values(MODES).includes(mode) ? mode : MODES.AUTO;
  }

  /**
   * Convert styled text under a markup mode.
   *
   * @param {StyledText} styled - the composer's content.
   * @param {string} mode - one of `MODES`.
   * @returns {{styled: StyledText, format: string|null}} the converted text
   *   and the language that was read ('markdown', 'html', 'html+markdown'
   *   or null when the text was taken as it is).
   */
  function convert(styled, mode) {
    const source = styled || StyledText.empty();
    const chosen = normalizeMode(mode);
    if (chosen === MODES.PLAIN) return { styled: source, format: null };

    let result = source;
    const formats = [];
    const readHtml = chosen === MODES.HTML || (chosen === MODES.AUTO && detectHtml(source.text));
    if (readHtml) {
      result = parseHtml(toHtmlSource(result));
      formats.push(FORMATS.HTML);
    }
    if (chosen === MODES.MARKDOWN || chosen === MODES.AUTO) {
      const parsed = parseMarkdown(result);
      if (chosen === MODES.MARKDOWN || parsed.signals > 0) {
        result = parsed.styled;
        if (parsed.signals > 0 || chosen === MODES.MARKDOWN) formats.push(FORMATS.MARKDOWN);
      }
    }
    return { styled: result, format: formats.length ? formats.join('+') : null };
  }

  /**
   * What a message is sent as.
   *
   * @returns {{text: string, html: string, formatted: boolean, format: string|null}}
   *   `text` — the plain text; `html` — Telegram HTML; `formatted` — whether
   *   any formatting survived (send `html` with `html: true` then, `text`
   *   otherwise).
   */
  function render(styled, mode) {
    const converted = convert(styled, mode);
    const result = converted.styled.trim();
    return {
      text: result.text,
      html: toTelegramHtml(result),
      formatted: result.hasFormatting(),
      format: converted.format,
    };
  }

  /** Styled text of Telegram HTML (a received message's `text_html`). */
  function fromTelegramHtml(html) {
    return parseHtml(html, { document: false });
  }

  return {
    MODES,
    FORMATS,
    StyledText,
    StyledTextBuilder,
    detect,
    detectHtml,
    convert,
    render,
    parseMarkdown: (styled) => parseMarkdown(styled).styled,
    parseHtml,
    fromTelegramHtml,
    toTelegramHtml,
    toEditorHtml,
    normalizeMode,
  };
})();

if (typeof window !== 'undefined') {
  window.Markup = Markup;
}
