/**
 * Messenger - Enhanced Message Processor
 * Fast markdown processing and media card generation
 */

const MessageProcessor = {
  // Configuration
  config: {
    enableMarkdown: true,
    enableEmoji: true,
    maxPreviewLength: 100,
    mediaPath: 'img/media/',
    debugMode: false,
  },

  // Cache for performance
  cache: new Map(),

  /**
   * Chronological order, for `sort`. Dates are whole seconds and a bot often
   * answers within the second of the command, so ids settle a tie; a message
   * still being sent has no server id and goes last.
   */
  inOrder(a, b) {
    const place = (message) => {
      const id = Number(message.id);
      return Number.isFinite(id) ? id : Number.MAX_SAFE_INTEGER;
    };
    return a.date - b.date || place(a) - place(b);
  },

  // List of domains to detect as links
  domains: [
    '.com',
    '.de',
    '.net',
    '.org',
    '.uk',
    '.cn',
    '.ga',
    '.nl',
    '.cf',
    '.ml',
    '.tk',
    '.ru',
    '.br',
    '.gq',
    '.xyz',
    '.fr',
    '.eu',
    '.info',
    '.co',
    '.au',
    '.ca',
    '.it',
    '.in',
    '.ch',
    '.pl',
    '.es',
    '.online',
    '.us',
    '.top',
    '.jp',
    '.biz',
    '.se',
    '.at',
    '.dk',
    '.cz',
    '.za',
    '.me',
    '.ir',
    '.icu',
    '.shop',
    '.kr',
    '.site',
    '.mx',
    '.hu',
    '.io',
    '.cc',
    '.club',
    '.no',
    '.cyou',
    '.store',
    '.ai',
  ],

  /**
   * Initialize message processor
   * @param {Object} options - Configuration options
   */
  init(options = {}) {
    Object.assign(this.config, options);

    if (this.config.debugMode) {
      console.log('📝 MessageProcessor initialized with config:', this.config);
    }
  },

  /**
   * Generate cache key hash for better performance
   * @param {string} text - Input text
   * @returns {string} Hash key
   */
  generateCacheHash(text) {
    if (!text) return 'empty';

    // Simple hash function for caching
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }

    return Math.abs(hash).toString(36) + '_' + text.length;
  },

  /**
   * Detect and extract domain names from text
   * @param {string} text - Input text
   * @returns {Array} Array of domain objects with positions and URLs
   */
  detectDomains(text) {
    if (!text) return [];

    const domainRegex = new RegExp(
      `\\b([a-zA-Z0-9][a-zA-Z0-9-]*\\.)*[a-zA-Z0-9][a-zA-Z0-9-]*(${this.domains
        .map((d) => d.replace('.', '\\.'))
        .join('|')})\\b`,
      'gi'
    );

    const domains = [];
    let match;

    while ((match = domainRegex.exec(text)) !== null) {
      const domain = match[0];
      // Skip domains that are clearly not meant to be links
      if (domain.startsWith('.') || domain.endsWith('.')) continue;

      // Format the URL properly
      let url = domain;
      if (!url.match(/^https?:\/\//i)) {
        url = 'https://' + url;
      }

      domains.push({
        domain: domain,
        index: match.index,
        length: domain.length,
        url: url,
      });
    }

    return domains;
  },

  /**
   * Complete text processing function with improved formatting handling
   * @param {string} text - Raw text
   * @returns {Object} Complete processing result
   */
  /**
   * Complete text processing function with improved formatting handling
   * @param {string} text - Raw text
   * @returns {Object} Complete processing result
   */
  processText(text) {
    if (!text || typeof text !== 'string') {
      return {
        html: '',
        preview: '',
        hasMarkdown: false,
        emojiCount: 0,
      };
    }

    // Canonicalise emoji glyphs first — restores missing VS16 / repairs
    // ZWJ sequences so the system's emoji font can match
    // ligature glyphs (e.g. `❤<ZWJ>🔥` → `❤️‍🔥`).
    let html =
      this.config.enableEmoji && window.EmojiProcessor && EmojiProcessor.canonicalizeEmoji
        ? EmojiProcessor.canonicalizeEmoji(text)
        : text;
    let hasMarkdown = false;
    let emojiCount = 0;

    // Helper functions
    const escapeHtml = (str) => {
      if (!str) return '';
      return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    // Step 1: Get emoji metrics before any processing
    if (this.config.enableEmoji && window.EmojiProcessor) {
      emojiCount = EmojiProcessor.getEmojiCount(html);
    }

    // Step 2: Extract and protect all URLs, mentions, and markdown links BEFORE escaping HTML
    const protectedElements = new Map();
    let placeholderIndex = 0;

    // First, protect markdown links [text](url)
    html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, linkText, url) => {
      const placeholder = `MDLINK_${placeholderIndex++}`;
      protectedElements.set(placeholder, { type: 'mdlink', text: linkText, url: url });
      hasMarkdown = true;
      return placeholder;
    });

    // Improved regex for mentions - key fix: handle mentions with or without markdown formatting
    // This will also properly handle mentions at the end of the text with markdown
    html = html.replace(/@([a-zA-Z0-9_*]{3,}[a-zA-Z0-9_]*)/g, (match, username) => {
      // Clean username from markdown characters
      const cleanUsername = username.replace(/[*_~`]/g, '');

      // New: Additional validation for Telegram username rules
      if (/^[a-zA-Z0-9_]{5,32}$/.test(cleanUsername)) {
        const placeholder = `_MENTION_${placeholderIndex++}`;
        protectedElements.set(placeholder, {
          type: 'mention',
          username: cleanUsername,
          original: `@${cleanUsername}`,
        });
        return placeholder;
      }
      return match;
    });

    // Protect plain URLs
    html = html.replace(
      /(https?:\/\/[^\s<>&"()\[\]{},]+|(?:^|\s)(?:t\.me|telegram\.me)\/[^\s<>&"()\[\]{},]+)/gi,
      (match) => {
        let cleanUrl = match.trim();
        const placeholder = `___URL_${placeholderIndex++}___`;
        protectedElements.set(placeholder, { type: 'url', url: cleanUrl });
        return match.startsWith(' ') ? ' ' + placeholder : placeholder;
      }
    );

    // Detect domain names and convert them to links
    const domains = this.detectDomains(html);
    // Process domains in reverse order to avoid affecting positions
    for (let i = domains.length - 1; i >= 0; i--) {
      const domain = domains[i];
      // Check that we're not inside another placeholder
      // Skip if the domain is inside a placeholder
      let insidePlaceholder = false;
      for (const [placeholder] of protectedElements.entries()) {
        const index = html.indexOf(placeholder);
        if (index !== -1 && domain.index >= index && domain.index < index + placeholder.length) {
          insidePlaceholder = true;
          break;
        }
      }
      if (!insidePlaceholder) {
        const placeholder = `___DOMAIN_${placeholderIndex++}___`;
        const beforeText = html.substring(0, domain.index);
        const afterText = html.substring(domain.index + domain.length);
        html = beforeText + placeholder + afterText;
        protectedElements.set(placeholder, { type: 'domain', url: domain.url, text: domain.domain });
      }
    }

    // Step 3: Escape HTML
    html = escapeHtml(html);

    // Step 4: Process markdown formatting
    if (this.config.enableMarkdown) {
      // Code blocks first
      html = html.replace(/```([\s\S]*?)```/g, (match, code) => {
        hasMarkdown = true;
        const cleanCode = code.trim();
        return cleanCode ? `<pre><code>${cleanCode}</code></pre>` : '';
      });

      // Inline code
      html = html.replace(/`([^`\n]+)`/g, (match, code) => {
        hasMarkdown = true;
        return `<code class="inline-code">${code}</code>`;
      });

      // Spoilers
      html = html.replace(/\|\|([^|]+?)\|\|/g, (match, content) => {
        hasMarkdown = true;
        return `<tg-spoiler>${content}</tg-spoiler>`;
      });

      // Strikethrough
      html = html.replace(/~~([^~\n]+?)~~/g, (match, content) => {
        hasMarkdown = true;
        return `<del>${content}</del>`;
      });

      // Bold (must be before italic)
      html = html.replace(/\*\*([^*\n]+?)\*\*/g, (match, content) => {
        hasMarkdown = true;
        return `<strong>${content}</strong>`;
      });

      // Underline
      html = html.replace(/__([^_\n]+?)__/g, (match, content) => {
        hasMarkdown = true;
        return `<u>${content}</u>`;
      });

      // Italic (single asterisk, but not at word boundaries to avoid catching ** remainders)
      html = html.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, (match, content) => {
        hasMarkdown = true;
        return `<em>${content}</em>`;
      });
    }

    // Step 5: Convert newlines
    html = html.replace(/\n/g, '<br>');

    // Step 6: Restore protected elements with proper HTML
    // Process each placeholder with its replacements
    protectedElements.forEach((data, placeholder) => {
      let replacement = '';

      switch (data.type) {
        case 'mdlink':
          // Process the link text for any remaining markdown
          let processedLinkText = data.text;
          if (this.config.enableMarkdown) {
            processedLinkText = processedLinkText
              .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
              .replace(/__([^_]+?)__/g, '<u>$1</u>')
              .replace(/\*([^*]+?)\*/g, '<em>$1</em>')
              .replace(/~~([^~]+?)~~/g, '<del>$1</del>');
          }
          replacement = `<a href="${data.url}" target="_blank" rel="noopener noreferrer" class="message-link">${processedLinkText}</a>`;
          break;

        case 'mention':
          // Fixed mention formatting to handle markdown-wrapped mentions properly
          replacement = `<strong><a href="https://t.me/${data.username}" target="_blank" rel="noopener noreferrer" class="message-link mention">@${data.username}</a></strong>`;
          break;

        case 'domain':
          // Handle domain links
          replacement = `<a href="${data.url}" target="_blank" rel="noopener noreferrer" class="message-link">${data.text}</a>`;
          break;

        case 'url':
          let url = data.url;
          let displayUrl = url;
          if (!/^https?:\/\//.test(url)) {
            url = `https://${url}`;
          }
          const cssClass =
            url.includes('t.me') || url.includes('telegram.me') ? 'message-link telegram-link' : 'message-link';
          replacement = `<a href="${url}" target="_blank" rel="noopener noreferrer" class="${cssClass}">${displayUrl}</a>`;
          break;
      }

      // Use a more reliable placeholder replacement approach
      // Make sure to escape regex special characters in the placeholder
      const safePattern = placeholder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(safePattern, 'g');
      html = html.replace(regex, replacement);

      // Also check for variations with underscores (fix for MDLINK_0_ patterns)
      if (placeholder.startsWith('MDLINK_')) {
        const altPattern1 = `${placeholder}_`;
        const altPattern2 = `_${placeholder}`;
        html = html.replace(new RegExp(altPattern1, 'g'), replacement);
        html = html.replace(new RegExp(altPattern2, 'g'), replacement);
      }
    });

    // Emoji glyphs in `html` are rendered natively via the bundled
    // The system's emoji font — no extra wrapping pass is needed here.

    // Step 7: Clean up any remaining markdown artifacts and placeholder issues
    html = html
      .replace(/<(strong|em|del|u|tg-spoiler)>\s*<\/\1>/g, '') // Remove empty tags
      .replace(/\*{2,}/g, '') // Remove leftover asterisks
      .replace(/_{2,}/g, '') // Remove leftover underscores
      // Fix for specific pattern in error case
      .replace(/MDLINK_(\d+)_<u>\s*\|\s*<\/u>_MDLINK_(\d+)/g, (match, index1, index2) => {
        const link1 = protectedElements.get(`MDLINK_${index1}`);
        const link2 = protectedElements.get(`MDLINK_${index2}`);
        if (link1 && link2) {
          return `<a href="${link1.url}" target="_blank" rel="noopener noreferrer" class="message-link">${link1.text}</a> | <a href="${link2.url}" target="_blank" rel="noopener noreferrer" class="message-link">${link2.text}</a>`;
        }
        return match;
      })
      .trim();

    // Generate preview
    const preview = this.generatePreview(text);

    return {
      html,
      preview,
      hasMarkdown,
      emojiCount,
    };
  },

  /**
   * Render a Telegram-flavoured `text_html` payload safely.
   *
   * The backend exposes pre-formatted HTML (entities applied) for
   * every parsed message via `text_html`. Using it directly keeps
   * formatting (bold/italic/links/code/blockquote/spoilers/custom
   * emoji) consistent with the source message instead of re-deriving
   * it from raw `text` + `entities`. The input is sanitised against
   * an allowlist of Telegram tags before being injected back into
   * the DOM.
   *
   * @param {string} html - `message.text_html` value from the backend.
   * @returns {{html: string, emojiCount: number, hasMarkdown: boolean}}
   */
  processHtml(html) {
    const cleaned = this.cleanText(html);
    if (!cleaned) {
      return { html: '', emojiCount: 0, hasMarkdown: false };
    }

    const cacheKey = 'html_' + this.generateCacheHash(cleaned);
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const sanitized = this.sanitizeMessageHtml(cleaned);

    const tmp = document.createElement('div');
    tmp.innerHTML = sanitized;
    const plain = tmp.textContent || '';

    let emojiCount = 0;
    if (this.config.enableEmoji && window.EmojiProcessor) {
      emojiCount = EmojiProcessor.getEmojiCount(plain);
    }

    const result = {
      html: sanitized,
      emojiCount,
      hasMarkdown: /<(b|i|u|s|code|pre|blockquote|a)(?![a-z-])/i.test(sanitized),
    };

    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(cacheKey, result);

    return result;
  },

  /**
   * Strip the byte-level garbage occasionally produced by upstream
   * decoding bugs (forwarded messages with embedded protobuf, broken
   * UTF-8, etc.). Removes:
   *   - C0 control characters except `\t \n \r`
   *   - C1 control characters (U+0080–U+009F)
   *   - DEL (U+007F)
   *   - Soft hyphen (U+00AD) — invisible artifact, not Spanish punctuation
   *   - BOM (U+FEFF)
   *   - Unicode replacement char (U+FFFD)
   *
   * Zero-width chars (ZWJ U+200D, ZWNJ U+200C) are preserved because
   * they're load-bearing inside emoji sequences.
   */
  cleanText(value) {
    if (value == null) return '';
    if (typeof value !== 'string') value = String(value);
    if (!MessageProcessor._garbageRegex) {
      MessageProcessor._garbageRegex = new RegExp(
        '[' +
          '\u0000-\u0008' +
          '\u000B\u000C\u000E-\u001F' +
          '\u007F' +
          '\u0080-\u009F' +
          '\u00AD' +
          '\uFEFF' +
          '\uFFFD' +
          ']+',
        'g'
      );
    }
    return value.replace(MessageProcessor._garbageRegex, '').trim();
  },

  /**
   * Allowlist-based sanitiser for Telegram message HTML. Walks the
   * parsed DOM and keeps only tags/attributes that are part of the
   * Telegram formatting spec; everything else is replaced with its
   * text content. `<tg-emoji>` is unwrapped to its inner emoji
   * character so `EmojiProcessor` can post-process it the same way
   * it handles regular emoji in plain text. Newlines in inline text
   * are converted to `<br>` so visual line breaks survive.
   */
  sanitizeMessageHtml(input) {
    const ALLOWED_TAGS = new Set([
      'b', 'strong',
      'i', 'em',
      'u', 'ins',
      's', 'strike', 'del',
      'code', 'pre',
      'a',
      'br',
      'blockquote',
      'tg-spoiler', 'spoiler',
      'span',
    ]);

    // The backend gives a `url` entity's href as the text was typed
    // (`t.me/name_bot`, `crypto.com`), a text link its target. Every href
    // is kept in its absolute form (`Links.normalize`), so a Telegram link
    // is recognised as one wherever it is clicked; anything that is
    // neither a Telegram link nor a page / mail / phone link — or carries
    // whitespace, control characters or the replacement char, which a
    // mis-resolved entity of corrupted text does — renders as plain text.
    const sanitizeHref = (raw) => {
      const href = Links.normalize(raw);
      if (!href) return null;
      return Links.isTelegram(href) || Links.isExternal(href) ? href : null;
    };

    const escapeAttr = (value) =>
      String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const escapeText = (value) =>
      String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // Text nodes are HTML-escaped — Unicode emoji glyphs are rendered
    // natively by the system's emoji font, so no extra
    // markup is needed.
    const renderText = (textValue) => {
      if (this.config.enableEmoji && window.EmojiProcessor && EmojiProcessor.processTextForElement) {
        return EmojiProcessor.processTextForElement(textValue, 'message').replace(/\n/g, '<br>');
      }
      return escapeText(textValue).replace(/\n/g, '<br>');
    };

    const template = document.createElement('template');
    template.innerHTML = input;

    const render = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return renderText(node.textContent || '');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';

      const tag = node.tagName.toLowerCase();
      const childrenHtml = Array.from(node.childNodes).map(render).join('');

      // Custom emoji: drop the wrapper, keep the textual emoji so
      // EmojiProcessor can render it with the chosen pack.
      if (tag === 'tg-emoji') return childrenHtml;

      // Map a couple of synonyms onto their canonical tag.
      const canonical =
        tag === 'spoiler'
          ? 'tg-spoiler'
          : tag === 'strong'
          ? 'b'
          : tag === 'em'
          ? 'i'
          : tag === 'ins'
          ? 'u'
          : tag === 'strike' || tag === 'del'
          ? 's'
          : tag;

      if (!ALLOWED_TAGS.has(canonical)) {
        return childrenHtml || escapeText(node.textContent || '');
      }

      if (canonical === 'br') return '<br>';

      if (canonical === 'a') {
        const safeHref = sanitizeHref(node.getAttribute('href'));
        if (!safeHref) {
          return childrenHtml;
        }
        return `<a href="${escapeAttr(safeHref)}" target="_blank" rel="noopener noreferrer">${childrenHtml}</a>`;
      }

      if (canonical === 'pre' || canonical === 'code') {
        const language = node.getAttribute && node.getAttribute('class');
        const safeClass = language && /^language-[\w-]+$/i.test(language) ? ` class="${escapeAttr(language)}"` : '';
        return `<${canonical}${safeClass}>${childrenHtml}</${canonical}>`;
      }

      if (canonical === 'tg-spoiler') {
        return `<span class="message-spoiler">${childrenHtml}</span>`;
      }

      return `<${canonical}>${childrenHtml}</${canonical}>`;
    };

    return Array.from(template.content.childNodes).map(render).join('');
  },

  /**
   * Enhanced message processing with new structure support
   * @param {Object} message - Message object with new structure
   * @returns {Object} Processed message data
   */
  processMessage(text) {
    const cleaned = this.cleanText(text);
    if (!cleaned) {
      return {
        html: '',
        preview: '',
        emojiCount: 0,
        hasMarkdown: false,
      };
    }

    // Generate optimized cache key
    const cacheKey = this.generateCacheHash(cleaned);
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    // Process the message with unified function
    const result = this.processText(cleaned);

    // Cache result with size limit
    if (this.cache.size > 200) {
      this.cache.clear();
    }
    this.cache.set(cacheKey, result);

    return result;
  },

  /**
   * Enhanced message content generation (deprecated - use MediaProcessor instead)
   * @param {Object} message - Message object
   * @returns {string} Message content HTML
   */
  generateMessageContent(message) {
    console.warn(
      'MessageProcessor.generateMessageContent is deprecated. Use MediaProcessor.generateMessageContent instead.'
    );

    // Fallback to MediaProcessor if available
    if (typeof MediaProcessor !== 'undefined' && MediaProcessor.generateMessageContent) {
      return MediaProcessor.generateMessageContent(message, null);
    }

    // Legacy fallback
    return this.generateLegacyMessageContent(message);
  },

  /**
   * Legacy message content generation for backward compatibility
   * @param {Object} message - Message object
   * @returns {string} Legacy message content HTML
   */
  generateLegacyMessageContent(message) {
    if (!message) return '';

    let contentHTML = '';

    // Process text content
    if (message.text && message.text.trim()) {
      const processed = this.processMessage(message.text);
      contentHTML += `<div class="message-text">${processed.html}</div>`;
    }

    // Handle legacy media_type (single media)
    if (message.media_type && message.media_details) {
      contentHTML += this.generateMediaCard(message);
    }

    // Format time
    const formattedTime = DateFormatter.clock(message.date);

    // Message status for outgoing messages
    let statusIcon = '';
    if (message.out) {
      if (message.pending) {
        statusIcon = '🕐';
      } else if (message.read) {
        statusIcon = '✓✓';
      } else if (message.delivered) {
        statusIcon = '✓✓';
      } else {
        statusIcon = '✓';
      }
    }

    contentHTML += `
    <div class="message-meta">
      <span class="message-time" data-datetime="${message.date || ''}" data-datetime-style="clock">${formattedTime}</span>
      ${statusIcon ? `<span class="message-status">${statusIcon}</span>` : ''}
    </div>
  `;

    return contentHTML;
  },

  /**
   * Enhanced media card generation with support for new media types
   * @param {Object} message - Message object with media
   * @returns {string} Media card HTML
   */
  generateMediaCard(message) {
    if (!message.media_type || !message.media_details) {
      return '';
    }

    const { media_type, media_details } = message;
    const mediaId = media_details.id || 'unknown';

    // Handle new media types
    switch (media_type) {
      case 'photo':
        return this.generatePhotoCard(message, mediaId);
      case 'video':
        return this.generateVideoCard(message, mediaId);
      case 'round-video':
        return this.generateRoundVideoCard(message, mediaId);
      case 'audio':
      case 'voice':
        return this.generateAudioCard(message, mediaId);
      case 'document':
        return this.generateDocumentCard(message, mediaId);
      case 'sticker':
        return this.generateStickerCard(message, mediaId);
      default:
        return this.generateGenericMediaCard(message, mediaId);
    }
  },

  /**
   * Generate round video card (new media type)
   * @param {Object} message - Message object
   * @param {string} mediaId - Media ID
   * @returns {string} Round video card HTML
   */
  generateRoundVideoCard(message, mediaId) {
    return `
    <div class="round-video-card" data-media-type="round-video" data-media-id="${mediaId}">
      <div class="round-video-placeholder">
        <div class="round-video-icon">🎥</div>
        <button class="round-video-load-btn" onclick="MediaLoader.loadRoundVideo('${mediaId}', ${message.id})">
          <span class="load-icon">⬇️</span>
          <span class="load-text" data-i18n="media_controls.load_round_video">${I18n.t('media_controls.load_round_video')}</span>
        </button>
      </div>
      <div class="round-video-container" style="display: none;">
        <video class="round-video" loop muted></video>
        <div class="round-video-controls">
          <button class="round-video-play">▶</button>
        </div>
      </div>
    </div>
  `;
  },

  /**
   * Enhanced audio card generation with voice message support
   * @param {Object} message - Message object
   * @param {string} mediaId - Media ID
   * @returns {string} Audio card HTML
   */
  generateAudioCard(message, mediaId) {
    const { media_details, media_type } = message;
    const isVoice = media_type === 'voice';
    const icon = isVoice ? '🎤' : '🔊';
    const duration = media_details.duration || 0;

    if (isVoice) {
      return `
      <div class="voice-message" data-media-type="voice" data-media-id="${mediaId}">
        <div class="voice-placeholder">
          <div class="voice-icon">${icon}</div>
          <button class="voice-load-btn" onclick="MediaLoader.loadVoiceMessage('${mediaId}', ${message.id})">
            <span class="load-icon">⬇️</span>
            <span class="load-text" data-i18n="media_controls.load_voice">${I18n.t('media_controls.load_voice')}</span>
          </button>
        </div>
        <div class="audio-player" style="display: none;">
          <button class="play-pause-btn">
            <svg class="play-icon" viewBox="0 0 24 24" width="25" height="25">
              <path d="M16.6582 9.28638C18.098 10.1862 18.8178 10.6361 19.0647 11.2122C19.2803 11.7152 19.2803 12.2847 19.0647 12.7878C18.8178 13.3638 18.098 13.8137 16.6582 14.7136L9.896 18.94C8.29805 19.9387 7.49907 20.4381 6.83973 20.385C6.26501 20.3388 5.73818 20.0469 5.3944 19.584C5 19.053 5 18.1108 5 16.2264V7.77357C5 5.88919 5 4.94701 5.3944 4.41598C5.73818 3.9531 6.26501 3.66111 6.83973 3.6149C7.49907 3.5619 8.29805 4.06126 9.896 5.05998L16.6582 9.28638Z" stroke-width="2" stroke-linejoin="round"></path>
            </svg>
            <svg class="pause-icon" viewBox="0 0 24 24" width="25" height="25" style="display: none">
              <path d="M8 5V19M16 5V19" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"></path>
            </svg>
          </button>
          <div class="audio-wave">
            <svg class="waveform waveform-svg" preserveAspectRatio="none">
              ${this.generateWaveformBars()}
            </svg>
            <div class="time-display">0:00 / ${this.formatDuration(duration)}</div>
          </div>
          <audio class="voice-audio" preload="none"></audio>
        </div>
      </div>
    `;
    }

    // Regular audio card
    return `
    <div class="media-card audio-card" data-media-type="${media_type}" data-media-id="${mediaId}">
      <div class="audio-player">
        <button class="audio-play-btn" data-audio-id="${mediaId}" onclick="MediaLoader.loadAudio('${mediaId}', '${
      this.config.mediaPath
    }audio/${mediaId}.mp3')">
          <span class="play-icon">▶️</span>
        </button>
        <div class="audio-info">
          <div class="audio-title" data-i18n="media.audio">${I18n.t('media.audio')}</div>
          <div class="audio-meta">
            <span class="audio-duration">${this.formatDuration(duration)}</span>
            ${media_details.size ? `<span class="audio-size">${this.formatFileSize(media_details.size)}</span>` : ''}
          </div>
        </div>
        <div class="audio-waveform">
          <div class="waveform-bar" style="height: 20%"></div>
          <div class="waveform-bar" style="height: 40%"></div>
          <div class="waveform-bar" style="height: 60%"></div>
          <div class="waveform-bar" style="height: 30%"></div>
          <div class="waveform-bar" style="height: 50%"></div>
        </div>
        <div class="media-type-icon">${icon}</div>
      </div>
      <audio class="hidden" data-audio-id="${mediaId}"></audio>
    </div>
  `;
  },

  /**
   * Generate waveform bars for voice messages
   * @returns {string} SVG bars HTML
   */
  generateWaveformBars() {
    const bars = [];
    for (let i = 0; i < 80; i++) {
      const x = i * 5;
      const height = Math.random() * 20 + 5;
      const y = 20 - height / 2;
      bars.push(`<rect x="${x}" y="${y}" width="3" height="${height}" rx="1" ry="1"></rect>`);
    }
    return bars.join('');
  },

  /**
   * Enhanced photo card with new loading system
   * @param {Object} message - Message object
   * @param {string} mediaId - Media ID
   * @returns {string} Photo card HTML
   */
  generatePhotoCard(message, mediaId) {
    const { media_details } = message;

    return `
    <div class="media-card photo-card" data-media-type="photo" data-media-id="${mediaId}">
      <div class="media-preview">
        <div class="media-placeholder">
          <div class="media-icon">📷</div>
          <div class="media-info">
            <div class="media-title" data-i18n="media.photo">${I18n.t('media.photo')}</div>
            ${media_details.size ? `<div class="media-size">${this.formatFileSize(media_details.size)}</div>` : ''}
          </div>
        </div>
        <button class="media-download-btn" onclick="MediaLoader.loadGalleryItem('${mediaId}', 'photo', ${message.id})">
          <span class="download-icon">⬇️</span>
          <span class="download-text" data-i18n="media_controls.load_photo">${I18n.t('media_controls.load_photo')}</span>
        </button>
      </div>
      <img class="media-image hidden" alt="${I18n.t('media.photo')}">
    </div>
  `;
  },

  /**
   * Enhanced video card with new loading system
   * @param {Object} message - Message object
   * @param {string} mediaId - Media ID
   * @returns {string} Video card HTML
   */
  generateVideoCard(message, mediaId) {
    const { media_details } = message;
    const duration = media_details.duration || 0;

    return `
    <div class="media-card video-card" data-media-type="video" data-media-id="${mediaId}">
      <div class="media-preview">
        <div class="media-placeholder">
          <div class="media-icon">🎥</div>
          <div class="media-info">
            <div class="media-title" data-i18n="media.video">${I18n.t('media.video')}</div>
            <div class="media-meta">
              ${this.formatDuration(duration)}
              ${media_details.size ? ` • ${this.formatFileSize(media_details.size)}` : ''}
            </div>
          </div>
        </div>
        <button class="media-download-btn" onclick="MediaLoader.loadGalleryItem('${mediaId}', 'video', ${message.id})">
          <span class="download-icon">⬇️</span>
          <span class="download-text" data-i18n="media_controls.load_video">${I18n.t('media_controls.load_video')}</span>
        </button>
      </div>
      <video class="media-video hidden" controls></video>
    </div>
  `;
  },

  /**
   * Enhanced document card with new loading system
   * @param {Object} message - Message object
   * @param {string} mediaId - Media ID
   * @returns {string} Document card HTML
   */
  generateDocumentCard(message, mediaId) {
    const { media_details } = message;
    const fileName = media_details.filename || I18n.t('media.document');

    return `
    <div class="media-card document-card" data-media-type="document" data-media-id="${mediaId}">
      <div class="document-content">
        <div class="document-icon">📄</div>
        <div class="document-info">
          <div class="document-name">${fileName}</div>
          <div class="document-meta">
            ${media_details.size ? this.formatFileSize(media_details.size) : I18n.t('media.document')}
            ${media_details.mime_type ? ` • ${media_details.mime_type}` : ''}
          </div>
        </div>
        <button class="document-download" onclick="MediaLoader.loadDocument('${mediaId}', '${fileName}', ${
      message.id
    })">
          <div class="download-icon">⬇️</div>
        </button>
      </div>
    </div>
  `;
  },
  /**
   * Generate generic media card
   */
  generateGenericMediaCard(message, mediaId) {
    const { media_type, media_details } = message;
    // Try to map raw `media_type` to a translated label; fall back to
    // the capitalised type string if no translation exists.
    const fallback = media_type.charAt(0).toUpperCase() + media_type.slice(1);
    const typeLabel = (typeof I18n !== 'undefined' && I18n.t)
      ? I18n.t(`media.${media_type}`, fallback)
      : fallback;

    return `
      <div class="media-card generic-card" data-media-type="${media_type}" data-media-id="${mediaId}">
        <div class="generic-content">
          <div class="generic-icon">📎</div>
          <div class="generic-info">
            <div class="generic-type">${typeLabel}</div>
            ${media_details.size ? `<div class="generic-size">${this.formatFileSize(media_details.size)}</div>` : ''}
          </div>
        </div>
      </div>
    `;
  },

  /**
   * Generate preview text from original text
   * @param {string} text - Original text
   * @returns {string} Preview text
   */
  generatePreview(text) {
    if (!text) return '';

    let preview = text
      // Remove markdown
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Links
      .replace(/\|\|([^|]+)\|\|/g, '$1') // Spoilers
      .replace(/```[\s\S]*?```/g, I18n.t('messages.code_block_preview')) // Code blocks
      .replace(/`([^`]+)`/g, '$1') // Inline code
      .replace(/\*\*([^*]+)\*\*/g, '$1') // Bold
      .replace(/__([^_]+)__/g, '$1') // Underline
      .replace(/\*([^*]+)\*/g, '$1') // Italic
      .replace(/~~([^~]+)~~/g, '$1') // Strikethrough
      // Clean up
      .replace(/\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Truncate if too long (before emoji processing to avoid cutting emoji codes)
    if (preview.length > this.config.maxPreviewLength) {
      preview = preview.substring(0, this.config.maxPreviewLength - 3) + '...';
    }

    return preview;
  },

  /**
   * Check if message should be displayed (enhanced)
   * @param {Object} message - Message object
   * @returns {boolean} True if message should be displayed
   */
  shouldDisplayMessage(message) {
    if (!message) return false;

    // Skip system / service messages (chat_add_user, pinned_message,
    // chat_create, ...). The new API surfaces them as `type: 'service'`
    // alongside `action_type` / `action`; legacy paths used `service`
    // or a bare `action` flag.
    if (message.type === 'service' || message.action || message.service || message.action_type) return false;

    // Skip deleted messages
    if (message.deleted) return false;

    // Skip messages without content
    if (!message.text && (!message.content || message.content.length === 0) && !message.media_type) {
      return false;
    }

    // Skip duplicate messages (can happen during real-time updates)
    if (message._processed) return false;

    return true;
  },

  /**
   * Generate date separator
   * @param {Date|number} date - Date object or Unix timestamp
   * @returns {string} Date separator HTML
   */
  generateDateSeparator(date) {
    const resolved = DateFormatter.toDate(date);
    const timestamp = resolved ? Math.floor(resolved.getTime() / 1000) : '';

    return `
      <div class="date-separator">
        <div class="date-separator-line"></div>
        <div class="date-separator-text" data-datetime="${timestamp}" data-datetime-style="day">${DateFormatter.dayLabel(resolved)}</div>
        <div class="date-separator-line"></div>
      </div>
    `;
  },

  /**
   * Format file size
   */
  formatFileSize(bytes) {
    if (!bytes || bytes === 0) return '0 B';

    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  },

  /**
   * Format duration in seconds
   */
  formatDuration(seconds) {
    if (!seconds || seconds === 0) return '0:00';

    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);

    return `${mins}:${secs.toString().padStart(2, '0')}`;
  },

  /**
   * Escape HTML characters
   */
  escapeHtml(text) {
    if (!text) return '';

    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  },

  /**
   * Get message stats for analytics
   */
  getMessageStats(text) {
    if (!text) return { chars: 0, words: 0, lines: 0 };

    return {
      chars: text.length,
      words: text.split(/\s+/).filter((word) => word.length > 0).length,
      lines: text.split('\n').length,
    };
  },

  /**
   * Clear cache
   */
  clearCache() {
    this.cache.clear();
  },
};

// Initialize on load
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    MessageProcessor.init();
    console.log('📝 MessageProcessor ready');
  });
}

// Export for use
window.MessageProcessor = MessageProcessor;
