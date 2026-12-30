/**
 * Messenger - Emoji Processor
 *
 * Unicode emoji glyphs are rendered natively by the browser using the
 * system's emoji font, so
 * this module no longer rewrites text into `<img>` tags. It now serves
 * three responsibilities:
 *   1. Lazy-load the emoji-mart dataset and expose lookup tables
 *      (`emojiMap`, `unifiedToNative`, `variantMap`).
 *   2. Host the emoji-mart picker (open/close, position, insert).
 *   3. Provide thin utilities for callers that still need them
 *      (`getEmojiHTML`, `processText`, emoji counting / extraction).
 */

const EmojiProcessor = {
  config: {
    dataUrl: 'js/lib/emoji.json',
    debugMode: false,
    getTranslation: null,
    picker: {
      enabled: true,
      container: '#emoji-picker',
      trigger: '.emoji-btn',
      positioning: {
        preferredSide: 'auto',
        offset: 10,
        adaptToScale: true,
        margin: 20,
      },
      colors: {
        accent: '#2266ed',
        background: '#ffffff',
        color: '#222427',
        input: '#ffffff',
        border: 'rgba(0,0,0,0.05)',
        borderHover: 'rgba(0,0,0,0.1)',
        dark: {
          accent: '#3a82f7',
          background: '#15161a',
          color: '#dededd',
          input: '#000000',
          border: 'rgba(255,255,255,0.1)',
          borderHover: 'rgba(255,255,255,0.2)',
        },
      },
      emojiMart: {
        set: 'native',
        previewPosition: 'none',
        skinTonePosition: 'none',
        emojiSize: 32,
        theme: 'auto',
      },
    },
  },

  emojiMap: new Map(),
  unifiedToNative: new Map(),
  variantMap: new Map(),
  initialized: false,
  initializationPromise: null,

  emojiPicker: null,
  pickerInitialized: false,
  pickerElement: null,
  currentTriggerElement: null,
  // Text field the open picker inserts into (see `resolveTargetInput`).
  targetInput: null,

  // Saved textarea selection captured when the picker opens. Survives
  // focus moves into the picker's shadow DOM so subsequent picks insert
  // at the original caret position.
  savedSelection: null,

  cache: new Map(),

  ZWJ: 0x200d,
  VS15: 0xfe0e,
  VS16: 0xfe0f,
  KEYCAP: 0x20e3,

  emojiRegex:
    /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[\u{1F600}-\u{1F64F}]|[\u{1F300}-\u{1F5FF}]|[\u{1F680}-\u{1F6FF}]|[\u{1F700}-\u{1F77F}]|[\u{1F780}-\u{1F7FF}]|[\u{1F800}-\u{1F8FF}]|[\u{1F900}-\u{1F9FF}]|[\u{1FA00}-\u{1FA6F}]|[\u{1FA70}-\u{1FAFF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]|[\u{1F018}-\u{1F270}]|[\u{238C}-\u{2454}]|[\u{20D0}-\u{20FF}]|[\u{FE00}-\u{FE0F}]|[\u{1F004}]|[\u{1F0CF}]|[\u{1F170}-\u{1F251}])[\u{FE00}-\u{FE0F}\u{E0020}-\u{E007F}]*|[0-9]\u{FE0F}?\u{20E3}|#\u{FE0F}?\u{20E3}|\*\u{FE0F}?\u{20E3}|[\u{1F004}\u{1F0CF}\u{1F170}-\u{1F251}\u{1F300}-\u{1F5FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}][\u{FE00}-\u{FE0F}]?/gu,

  // ZWJ-aware emoji matcher used during canonicalisation. Captures a
  // base pictographic glyph followed by any number of `ZWJ + base`
  // continuations, regional-indicator flag pairs, and keycap triples
  // — exactly the shapes that need VS16 normalisation before the font
  // can match a ligature glyph.
  compoundEmojiRegex:
    /(?:\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?(?:\u{200D}\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?)+|\p{Extended_Pictographic}[\u{FE0E}\u{FE0F}]?|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9*#]\u{FE0F}?\u{20E3})/gu,

  currentScale: 1,
  scaleObserver: null,

  debug(message, data = null) {
    if (!this.config.debugMode) return;
    if (data) {
      console.log(`%c[EmojiProcessor] ${message}`, 'color: #9c27b0', data);
    } else {
      console.log(`%c[EmojiProcessor] ${message}`, 'color: #9c27b0');
    }
  },

  getEmojiData() {
    if (typeof window === 'undefined' || typeof window.EmojiMart === 'undefined' || !window.EmojiMart.Data) {
      return null;
    }
    return window.EmojiMart.Data;
  },

  /**
   * Keep the picker's own memory (frequently used, last pick, skin tone)
   * in the application state. emoji-mart writes it straight into
   * localStorage otherwise — the origin storage an embedding host shares.
   * Its `Store` is a plain object the library looks up on every call, so
   * replacing the two accessors redirects all of it.
   */
  bindPickerStore() {
    const store = window.EmojiMart && window.EmojiMart.Store;
    if (!store || store.boundToState) return;
    const key = CONSTANTS.STATE_KEYS.EMOJI_PICKER;
    store.get = (name) => StateStore.get(key, {})[name];
    store.set = (name, value) => {
      StateStore.set(key, Object.assign(StateStore.get(key, {}), { [name]: value }));
    };
    store.boundToState = true;
  },

  setConfig(options = {}) {
    if (options.picker) {
      this.config.picker = Object.assign({}, this.config.picker, options.picker);
      if (options.picker.positioning) {
        this.config.picker.positioning = Object.assign({}, this.config.picker.positioning, options.picker.positioning);
      }
      if (options.picker.colors) {
        this.config.picker.colors = Object.assign({}, this.config.picker.colors, options.picker.colors);
      }
      if (options.picker.emojiMart) {
        this.config.picker.emojiMart = Object.assign({}, this.config.picker.emojiMart, options.picker.emojiMart);
      }
      delete options.picker;
    }

    Object.assign(this.config, options);

    if (typeof window !== 'undefined') {
      window.EmojiProcessorConfig = this.config;
    }
  },

  async init(options = {}) {
    this.setConfig(options);

    if (this.config.picker.enabled && this.config.picker.positioning.adaptToScale) {
      this.initScaleObserver();
    }

    try {
      await this.initializeEmojiData();

      if (this.config.picker.enabled) {
        await this.initializePicker();
        this.setupPickerEventHandlers();
      }

      return true;
    } catch (error) {
      console.error('EmojiProcessor init failed:', error);
      this.initialized = true;
      return false;
    }
  },

  initScaleObserver() {
    if (typeof ResizeObserver === 'undefined') return;

    this.currentScale = window.devicePixelRatio || 1;

    this.scaleObserver = new ResizeObserver(() => {
      const newScale = window.devicePixelRatio || 1;
      if (Math.abs(newScale - this.currentScale) > 0.01) {
        this.currentScale = newScale;
        if (this.isPickerVisible()) this.repositionPicker();
      }
    });

    this.scaleObserver.observe(document.body);

    $(window)
      .off('resize.emojiProcessorScale')
      .on('resize.emojiProcessorScale', () => {
        if (this.isPickerVisible()) this.repositionPicker();
      });
  },

  async initializeEmojiData() {
    if (this.initialized) return true;
    if (this.initializationPromise) return this.initializationPromise;

    this.initializationPromise = (async () => {
      try {
        if (typeof window.EmojiMart === 'undefined' || typeof window.EmojiMart.init !== 'function') {
          this.debug('EmojiMart.init not available');
          this.initialized = true;
          return false;
        }

        this.bindPickerStore();

        const emojiMartConfig = Object.assign({}, this.config.picker.emojiMart);
        if (this.config.dataUrl) {
          emojiMartConfig.data = async () => {
            const response = await fetch(this.config.dataUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
          };
        }

        await window.EmojiMart.init(emojiMartConfig);

        if (this.checkEmojiMartData()) {
          this.buildIndexes();
          this.initialized = true;
          // Any earlier renders happened before the index was built and
          // would have skipped canonicalisation — drop their entries so
          // the next call recomputes against the populated tables.
          this.cache.clear();
          return true;
        }
        this.initialized = true;
        return false;
      } catch (error) {
        console.error('Failed to initialize emoji data:', error);
        this.initializationPromise = null;
        this.initialized = true;
        return false;
      }
    })();

    return this.initializationPromise;
  },

  checkEmojiMartData() {
    try {
      const data = this.getEmojiData();
      if (!data) return false;
      if (data.native2unified && data.native2unified instanceof Map && data.native2unified.size > 0) return true;
      if (data.emojis && typeof data.emojis === 'object' && Object.keys(data.emojis).length > 0) return true;
      return false;
    } catch (error) {
      console.error('Error checking EmojiMart.Data:', error);
      return false;
    }
  },

  buildIndexes() {
    try {
      this.emojiMap.clear();
      this.unifiedToNative.clear();
      this.variantMap.clear();

      const emojiData = this.getEmojiData();
      if (!emojiData) return;

      if (emojiData.native2unified && emojiData.native2unified instanceof Map) {
        for (const [native, unified] of emojiData.native2unified.entries()) {
          if (!native || !unified) continue;
          const normalized = this.normalizeUnified(unified);
          this.emojiMap.set(native, normalized);
          this.unifiedToNative.set(normalized, native);
          this.addVariants(native, normalized);
        }
        return;
      }

      if (emojiData.emojis && typeof emojiData.emojis === 'object') {
        for (const emojiId in emojiData.emojis) {
          const emoji = emojiData.emojis[emojiId];
          if (!emoji) continue;

          if (emoji.skins && Array.isArray(emoji.skins)) {
            for (const skin of emoji.skins) {
              if (!skin.unified || !skin.native) continue;
              const unified = this.normalizeUnified(skin.unified);
              this.emojiMap.set(skin.native, unified);
              this.unifiedToNative.set(unified, skin.native);
              this.addVariants(skin.native, unified);
            }
          } else if (emoji.unified && emoji.native) {
            const unified = this.normalizeUnified(emoji.unified);
            this.emojiMap.set(emoji.native, unified);
            this.unifiedToNative.set(unified, emoji.native);
            this.addVariants(emoji.native, unified);
          }
        }

        if (emojiData.aliases && typeof emojiData.aliases === 'object') {
          for (const alias in emojiData.aliases) {
            const targetId = emojiData.aliases[alias];
            const targetEmoji = emojiData.emojis[targetId];
            if (!targetEmoji) continue;
            const skin =
              targetEmoji.skins && targetEmoji.skins.length > 0
                ? targetEmoji.skins[0]
                : targetEmoji.unified && targetEmoji.native
                ? targetEmoji
                : null;
            if (skin && skin.unified && skin.native) {
              const unified = this.normalizeUnified(skin.unified);
              this.emojiMap.set(skin.native, unified);
              this.unifiedToNative.set(unified, skin.native);
            }
          }
        }
      }
    } catch (error) {
      console.error('Error building emoji indexes:', error);
    }
  },

  async initializePicker() {
    try {
      if (typeof window.EmojiMart === 'undefined' || typeof window.EmojiMart.Picker !== 'function') {
        this.debug('EmojiMart.Picker not available');
        return false;
      }

      const emojiData = this.getEmojiData();
      if (!emojiData) return false;

      const pickerConfig = Object.assign(
        {
          data: emojiData,
          onEmojiSelect: (emoji) => this.handleEmojiSelect(emoji),
        },
        this.config.picker.emojiMart
      );

      this.emojiPicker = new window.EmojiMart.Picker(pickerConfig);

      const $pickerContainer = $(this.config.picker.container);
      if ($pickerContainer.length === 0) {
        this.debug('Picker container not found:', this.config.picker.container);
        return false;
      }

      $pickerContainer.empty().append(this.emojiPicker).hide().addClass('emoji-mart-container');
      this.pickerElement = $pickerContainer;
      this.pickerInitialized = true;
      return true;
    } catch (error) {
      console.error('Failed to initialize EmojiMart.Picker:', error);
      return false;
    }
  },

  showPicker(triggerElement) {
    if (!this.pickerInitialized) return;
    const $pickerContainer = $(this.config.picker.container);
    if ($pickerContainer.length === 0) return;

    this.targetInput = this.resolveTargetInput(triggerElement);
    this.captureInputRange();
    this.currentTriggerElement = triggerElement;

    $pickerContainer.stop(true, true);
    this.positionPicker($pickerContainer, $(triggerElement));
    $pickerContainer.fadeIn(300);
  },

  /**
   * The text field a trigger feeds. A trigger names its field through
   * `data-emoji-target` (an element id), so a second composer — the
   * comments thread — shares the one picker; a trigger without it feeds
   * the chat composer.
   */
  resolveTargetInput(triggerElement) {
    const targetId = triggerElement && triggerElement.dataset ? triggerElement.dataset.emojiTarget : '';
    return document.getElementById(targetId || 'message-input');
  },

  /**
   * Capture the target input's caret as a `{start, end}` pair so that
   * subsequent emoji picks insert at the same position even after focus
   * leaves the textarea for the picker shadow DOM.
   */
  captureInputRange() {
    const input = this.targetInput || document.getElementById('message-input');
    if (!input) {
      this.savedSelection = null;
      return;
    }
    if (typeof input.selectionStart === 'number') {
      this.savedSelection = {
        start: input.selectionStart,
        end: input.selectionEnd,
      };
      return;
    }
    const length = (input.value || '').length;
    this.savedSelection = { start: length, end: length };
  },

  setupPickerEventHandlers() {
    // Delegated, so triggers mounted after init (the comments composer)
    // open the same picker as the chat composer's button.
    $(document)
      .off('click.emojiProcessorTrigger')
      .on('click.emojiProcessorTrigger', this.config.picker.trigger, (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.togglePicker(e.currentTarget);
      });

    $(document)
      .off('click.emojiProcessor')
      .on('click.emojiProcessor', (e) => {
        const $target = $(e.target);
        const $pickerContainer = $(this.config.picker.container);
        const $emojiBtn = $(this.config.picker.trigger);

        if (
          !$pickerContainer.is($target) &&
          !$pickerContainer.has($target).length &&
          !$emojiBtn.is($target) &&
          !$emojiBtn.has($target).length &&
          this.isPickerVisible()
        ) {
          this.hidePicker();
        }
      });

    $(window)
      .off('resize.emojiProcessor')
      .on('resize.emojiProcessor', () => {
        if (this.isPickerVisible()) this.debounceRepositionPicker();
      });

    const escHandler = (e) => {
      if (e.key === 'Escape' && this.isPickerVisible()) {
        this.hidePicker();
        e.stopPropagation();
        e.preventDefault();
      }
    };
    if (this._escHandler) document.removeEventListener('keydown', this._escHandler, true);
    this._escHandler = escHandler;
    document.addEventListener('keydown', escHandler, true);
  },

  debounceRepositionPicker: (() => {
    let timeout;
    return function () {
      clearTimeout(timeout);
      timeout = setTimeout(() => this.repositionPicker(), 100);
    };
  })(),

  handleEmojiSelect(emoji) {
    const messageInput =
      this.targetInput && this.targetInput.isConnected
        ? this.targetInput
        : document.getElementById('message-input');
    if (!messageInput) return;

    const emojiChar = (emoji && (emoji.native || emoji.shortcodes)) || '😀';
    this.insertEmojiAtCursor(messageInput, emojiChar);
    messageInput.dispatchEvent(new Event('input', { bubbles: true }));
  },

  togglePicker(triggerElement) {
    if (!this.pickerInitialized) return;
    // A click on another composer's trigger moves the picker there
    // instead of closing it.
    if (this.isPickerVisible() && this.currentTriggerElement === triggerElement) this.hidePicker();
    else this.showPicker(triggerElement);
  },

  hidePicker() {
    if (!this.pickerInitialized) return;
    const $pickerContainer = $(this.config.picker.container);
    if ($pickerContainer.length === 0) return;
    $pickerContainer.stop(true, true).fadeOut(300);
    this.currentTriggerElement = null;
  },

  isPickerVisible() {
    const $pickerContainer = $(this.config.picker.container);
    return $pickerContainer.length > 0 && $pickerContainer.is(':visible');
  },

  repositionPicker() {
    if (!this.isPickerVisible() || !this.currentTriggerElement) return;
    const $pickerContainer = $(this.config.picker.container);
    this.positionPicker($pickerContainer, $(this.currentTriggerElement));
  },

  /**
   * Anchor the picker to the trigger button. Prefer above; if the
   * preferred picker height does not fit, shrink the picker on the
   * side with more room. Horizontally right-align to the trigger and
   * clamp into the viewport with a `margin` buffer.
   */
  positionPicker($pickerContainer, $triggerElement) {
    if ($triggerElement.length === 0) return;
    const container = $pickerContainer[0];
    const trigger = $triggerElement[0];
    if (!container || !trigger) return;

    const innerPicker = container.querySelector('em-emoji-picker');
    if (innerPicker) innerPicker.style.height = '';

    const wasHidden = container.style.display === 'none' || !$pickerContainer.is(':visible');
    let snapshot = null;
    if (wasHidden) {
      snapshot = { display: container.style.display, visibility: container.style.visibility };
      container.style.position = 'fixed';
      container.style.right = 'auto';
      container.style.bottom = 'auto';
      container.style.visibility = 'hidden';
      container.style.display = 'block';
      container.style.left = '-10000px';
      container.style.top = '-10000px';
    }

    const pickerWidth = container.offsetWidth || 352;
    const preferredHeight = container.offsetHeight || 420;
    const triggerRect = trigger.getBoundingClientRect();
    const offset = this.config.picker.positioning.offset;
    const margin = this.config.picker.positioning.margin;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minHeight = 240;

    const spaceAbove = triggerRect.top - offset - margin;
    const spaceBelow = vh - triggerRect.bottom - offset - margin;

    let height = preferredHeight;
    let top;
    if (spaceAbove >= preferredHeight) {
      top = triggerRect.top - offset - preferredHeight;
    } else if (spaceBelow >= preferredHeight) {
      top = triggerRect.bottom + offset;
    } else if (spaceAbove >= spaceBelow) {
      height = Math.max(minHeight, spaceAbove);
      top = triggerRect.top - offset - height;
    } else {
      height = Math.max(minHeight, spaceBelow);
      top = triggerRect.bottom + offset;
    }

    if (top < margin) top = margin;
    if (top + height > vh - margin) top = Math.max(margin, vh - height - margin);

    let left = triggerRect.right - pickerWidth;
    if (left + pickerWidth > vw - margin) left = vw - pickerWidth - margin;
    if (left < margin) left = margin;

    if (wasHidden && snapshot) {
      container.style.display = snapshot.display;
      container.style.visibility = snapshot.visibility;
    }

    container.style.position = 'fixed';
    container.style.left = Math.round(left) + 'px';
    container.style.top = Math.round(top) + 'px';
    container.style.zIndex = '10000';

    if (innerPicker) {
      innerPicker.style.height = height < preferredHeight ? Math.round(height) + 'px' : '';
    }
  },

  normalizeUnified(unified) {
    return unified.toLowerCase();
  },

  addVariants(emoji, unified) {
    const parts = unified.split('-');

    if (unified.includes('fe0f')) {
      const withoutFE0F = this.normalizeUnified(parts.filter((p) => p !== 'fe0f').join('-'));
      if (!this.unifiedToNative.has(withoutFE0F)) this.variantMap.set(withoutFE0F, unified);
    }

    if (unified.includes('20e3')) {
      const keycapIndex = parts.findIndex((p) => p === '20e3');
      if (keycapIndex > 0) {
        const digitParts = parts.slice(0, keycapIndex);
        const withVS16 = this.normalizeUnified([...digitParts, 'fe0f', '20e3'].join('-'));
        const withoutVS16 = this.normalizeUnified([...digitParts, '20e3'].join('-'));
        if (!this.unifiedToNative.has(withVS16) && unified !== withVS16) this.variantMap.set(withVS16, unified);
        if (!this.unifiedToNative.has(withoutVS16) && unified !== withoutVS16) this.variantMap.set(withoutVS16, unified);
      }
    }

    if (!unified.includes('fe0f') && !unified.includes('20e3')) {
      for (let i = 0; i < parts.length; i++) {
        const withFE0F = this.normalizeUnified([...parts.slice(0, i), 'fe0f', ...parts.slice(i)].join('-'));
        if (this.unifiedToNative.has(withFE0F)) this.variantMap.set(unified, withFE0F);
      }
    }
  },

  parseEmojiCodePoints(emoji) {
    const result = {
      codePoints: [],
      rawCodePoints: [],
      hasVS15: false,
      hasVS16: false,
      hasZWJ: false,
      hasKeycap: false,
    };

    [...emoji].forEach((char) => {
      const cp = char.codePointAt(0);
      const cpHex = cp.toString(16).padStart(4, '0');
      result.rawCodePoints.push(cpHex);
      if (cp === this.ZWJ) result.hasZWJ = true;
      else if (cp === this.VS15) result.hasVS15 = true;
      else if (cp === this.VS16) result.hasVS16 = true;
      else if (cp === this.KEYCAP) result.hasKeycap = true;
      result.codePoints.push(cpHex);
    });

    return result;
  },

  generateUnifiedVariants(codePoints, rawCodePoints, flags) {
    const variants = [];
    const fullUnified = this.normalizeUnified(codePoints.join('-'));
    variants.push(fullUnified);

    const exactUnified = this.normalizeUnified(rawCodePoints.join('-'));
    if (exactUnified !== fullUnified) variants.push(exactUnified);

    if (flags.hasVS16) {
      const withoutVS16 = this.normalizeUnified(codePoints.filter((cp) => cp !== 'fe0f').join('-'));
      if (!variants.includes(withoutVS16)) variants.push(withoutVS16);
    }

    if (flags.hasKeycap) {
      const digit = codePoints[0];
      const withVS16 = this.normalizeUnified(`${digit}-fe0f-20e3`);
      if (!variants.includes(withVS16)) variants.push(withVS16);
      const withoutVS16 = this.normalizeUnified(`${digit}-20e3`);
      if (!variants.includes(withoutVS16)) variants.push(withoutVS16);
    }

    if (!flags.hasVS16 && !flags.hasKeycap) {
      const withVS16 = this.normalizeUnified([codePoints[0], 'fe0f', ...codePoints.slice(1)].join('-'));
      if (!variants.includes(withVS16)) variants.push(withVS16);
    }

    return variants;
  },

  findBestUnifiedSync(emoji) {
    if (!emoji) return '';
    if (this.emojiMap.has(emoji)) return this.emojiMap.get(emoji);

    const parsed = this.parseEmojiCodePoints(emoji);
    const variants = this.generateUnifiedVariants(parsed.codePoints, parsed.rawCodePoints, {
      hasVS15: parsed.hasVS15,
      hasVS16: parsed.hasVS16,
      hasZWJ: parsed.hasZWJ,
      hasKeycap: parsed.hasKeycap,
    });

    for (const variant of variants) {
      if (this.unifiedToNative.has(variant)) return variant;
    }
    for (const variant of variants) {
      if (this.variantMap.has(variant)) return this.variantMap.get(variant);
    }

    if (emoji.match(/[0-9][\u{FE0F}\u{20E3}]/u)) {
      const digitCode = emoji.codePointAt(0).toString(16).padStart(4, '0');
      return `${digitCode}-fe0f-20e3`;
    }

    const baseCodePoints = parsed.codePoints.filter((cp) => cp !== 'fe0f' && cp !== 'fe0e');
    const baseCodeString = this.normalizeUnified(baseCodePoints.join('-'));
    if (this.variantMap.has(baseCodeString)) return this.variantMap.get(baseCodeString);

    return baseCodeString;
  },

  async findBestUnified(emoji) {
    await this.initializeEmojiData();
    return this.findBestUnifiedSync(emoji);
  },

  async getUnifiedCode(emoji) {
    return await this.findBestUnified(emoji);
  },

  containsEmoji(text) {
    if (!text || typeof text !== 'string') return false;
    return this.emojiRegex.test(text);
  },

  getEmojiCount(text) {
    if (!text) return 0;
    const matches = text.match(this.emojiRegex);
    return matches ? matches.length : 0;
  },

  extractEmoji(text) {
    if (!text) return [];
    const matches = text.match(this.emojiRegex);
    return matches ? [...new Set(matches)] : [];
  },

  /**
   * Rewrite every emoji span in `text` to its canonical native form
   * as stored by emoji-mart (VS16 placed wherever the font expects it).
   *
   * Inputs from the backend frequently omit U+FE0F: lone glyphs like
   * `❤` or default-text symbols (`☃`, `✍`, `🕊`), and compound ZWJ
   * sequences such as `❤<ZWJ>🔥` or `🤷<ZWJ>♂`. The emoji
   * font only matches its ligature glyphs against the exact canonical
   * codepoint sequence, so without this step those inputs collapse
   * into two side-by-side base glyphs instead of one composite emoji.
   *
   * Strategy per span:
   *   1. Direct hit in `emojiMap` → already canonical, return as-is.
   *   2. Strip every variation selector, then try the bare sequence,
   *      every single-FE0F insertion, and the "FE0F before each ZWJ
   *      and/or appended" shape against `unifiedToNative`.
   *   3. First match wins; otherwise the original span is left alone.
   */
  canonicalizeEmoji(text) {
    if (!text || typeof text !== 'string') return text;
    if (!this.initialized || this.unifiedToNative.size === 0) return text;

    return text.replace(this.compoundEmojiRegex, (match) => {
      if (this.emojiMap.has(match)) return match;

      const codepoints = [];
      for (const ch of match) {
        codepoints.push(ch.codePointAt(0).toString(16).padStart(4, '0'));
      }
      const stripped = codepoints.filter((c) => c !== 'fe0f' && c !== 'fe0e');
      if (stripped.length === 0) return match;

      const candidates = new Set();
      candidates.add(stripped.join('-'));

      // Single-FE0F insertion at every slot.
      for (let i = 1; i <= stripped.length; i++) {
        candidates.add([...stripped.slice(0, i), 'fe0f', ...stripped.slice(i)].join('-'));
      }

      // FE0F before each ZWJ, with and without a trailing FE0F. This
      // produces the canonical shape used by ZWJ sequences such as
      // `1f937-200d-2642-fe0f` (man shrugging).
      const withFE0FBeforeZWJ = [];
      for (let i = 0; i < stripped.length; i++) {
        if (stripped[i] === '200d') {
          const prev = withFE0FBeforeZWJ[withFE0FBeforeZWJ.length - 1];
          if (prev && prev !== 'fe0f' && prev !== '200d') withFE0FBeforeZWJ.push('fe0f');
        }
        withFE0FBeforeZWJ.push(stripped[i]);
      }
      candidates.add(withFE0FBeforeZWJ.join('-'));
      const tail = withFE0FBeforeZWJ[withFE0FBeforeZWJ.length - 1];
      if (tail && tail !== 'fe0f' && tail !== '200d') {
        candidates.add([...withFE0FBeforeZWJ, 'fe0f'].join('-'));
      }

      for (const candidate of candidates) {
        const native = this.unifiedToNative.get(candidate);
        if (native) return native;
      }
      return match;
    });
  },

  /**
   * Escape-only text pipeline. Emoji glyphs are first canonicalised
   * (VS16 placement, ZWJ sequence repair) and then HTML-escaped — the
   * font renders the resulting characters natively, no extra markup
   * is produced. Cached so repeated calls on the same string (common
   * during virtual scrolling) skip the work.
   */
  processText(text) {
    if (!text || typeof text !== 'string') return '';

    const cacheKey = `t_${text}`;
    if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

    const result = this.escapeHtml(this.canonicalizeEmoji(text));
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(cacheKey, result);
    return result;
  },

  processTextForElement(text /* , elementType */) {
    return this.processText(text);
  },

  /**
   * Strip markdown decoration for dialog previews and notification
   * snippets. Emoji are left intact so the font renders them in place.
   */
  processPreview(text) {
    if (!text) return '';
    const cleaned = String(text)
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/\n+/g, ' ')
      .trim();
    return this.processText(cleaned);
  },

  getEmojiHTML(emoji) {
    return emoji ? this.escapeHtml(this.canonicalizeEmoji(emoji)) : '';
  },

  /**
   * Insert an emoji at the caret of a text field — a `<textarea>` or the
   * rich composer, which speaks the same contract. `setRangeText`
   * replaces just the selected range, so the rest of the field (and the
   * composer's formatting) stays as it is; the caret lands past the glyph.
   * Falls back to the saved selection, then to the end, when the field
   * reports no caret.
   */
  insertEmojiAtCursor(element, emoji) {
    if (!element || !emoji) return;

    if (typeof element.value !== 'string') return;

    element.focus();

    let start;
    let end;
    if (typeof element.selectionStart === 'number') {
      start = element.selectionStart;
      end = element.selectionEnd;
    } else if (this.savedSelection) {
      start = this.savedSelection.start;
      end = this.savedSelection.end;
    } else {
      start = end = element.value.length;
    }

    const caret = start + emoji.length;
    if (typeof element.setRangeText === 'function') {
      element.setRangeText(emoji, start, end, 'end');
    } else {
      element.value = element.value.slice(0, start) + emoji + element.value.slice(end);
      try {
        element.setSelectionRange(caret, caret);
      } catch (_) {
        /* Some browsers throw when the element is not focusable yet. */
      }
    }
    this.savedSelection = { start: caret, end: caret };
  },

  extractTextFromElement(element) {
    if (!element) return '';
    if (typeof element.value === 'string') return element.value;
    return element.textContent || '';
  },

  escapeHtml(text) {
    if (!text) return '';
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  },

  isInitialized() {
    return this.initialized;
  },

  isPickerInitialized() {
    return this.pickerInitialized;
  },

  destroy() {
    if (this.isPickerVisible()) this.hidePicker();

    if (this.config.picker.enabled) {
      $(document).off('.emojiProcessorTrigger');
      $(document).off('.emojiProcessor');
      $(window).off('.emojiProcessor');
    }

    if (this._escHandler) {
      document.removeEventListener('keydown', this._escHandler, true);
      this._escHandler = null;
    }

    if (this.scaleObserver) {
      this.scaleObserver.disconnect();
      this.scaleObserver = null;
    }

    this.cache.clear();
    this.emojiMap.clear();
    this.unifiedToNative.clear();
    this.variantMap.clear();

    this.initialized = false;
    this.pickerInitialized = false;
    this.initializationPromise = null;
    this.emojiPicker = null;
    this.pickerElement = null;
    this.currentTriggerElement = null;
    this.savedSelection = null;
  },
};

window.EmojiProcessor = EmojiProcessor;
