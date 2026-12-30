/**
 * Messenger - Core Utilities
 * Contains utility functions for common operations
 */

const Utils = {
  /**
   * Generate unique message ID
   * @returns {string} Unique ID
   */
  generateId() {
    return `${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  },

  /**
   * Debounce function execution
   * @param {Function} func - Function to debounce
   * @param {number} wait - Wait time in milliseconds
   * @returns {Function} Debounced function
   */
  debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
      const later = () => {
        clearTimeout(timeout);
        func(...args);
      };
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    };
  },

  /**
   * Throttle function execution
   * @param {Function} func - Function to throttle
   * @param {number} limit - Time limit in milliseconds
   * @returns {Function} Throttled function
   */
  throttle(func, limit) {
    let inThrottle;
    return function executedFunction(...args) {
      if (!inThrottle) {
        func.apply(this, args);
        inThrottle = true;
        setTimeout(() => (inThrottle = false), limit);
      }
    };
  },

  // ---------------------------------------------------------------------
  // Date / time
  //
  // The formatting itself lives in `DateFormatter`, which owns locale
  // resolution and the re-localization sweep. These aliases keep the
  // long-standing `Utils.formatX` call sites working and give callers
  // that already hold a `Utils` reference one less global to reach for.
  // ---------------------------------------------------------------------

  /**
   * Age-aware timestamp: clock inside the last day, weekday + clock
   * inside the last week, absolute date beyond that.
   * @param {number} timestamp - Unix seconds
   * @param {boolean} showSeconds - Include seconds in the clock form
   * @returns {string} Formatted time
   */
  formatTime(timestamp, showSeconds = false) {
    return DateFormatter.autoTime(timestamp, showSeconds);
  },

  /**
   * Format a timestamp as a strict `HH:MM` clock string regardless of
   * how old the message is. Used for the in-bubble timestamp where
   * the date context is already provided by the date separators.
   * @param {number} timestamp - Unix seconds
   * @returns {string} `HH:MM` (24h)
   */
  formatClockTime(timestamp) {
    return DateFormatter.clock(timestamp);
  },

  /**
   * Format relative time (e.g., "2 minutes ago")
   * @param {number} timestamp - Unix timestamp
   * @returns {string} Relative time string
   */
  formatRelativeTime(timestamp) {
    return DateFormatter.relativeTime(timestamp);
  },

  /**
   * Prompt the user for a save location through Electron's native
   * Save dialog and persist the chosen media item via the backend
   * `save_to_disk` action. Centralises the dialog → save round-trip
   * so every download surface (file-card, gallery Save As, audio /
   * voice / video-note Download) routes through one place.
   *
   * Returns the final on-disk path, or `null` when the user cancels
   * or the dialog API isn't available. Failures bubble out as
   * exceptions — callers surface their own toast / state.
   */
  async saveMediaWithDialog(options) {
    const opts = options || {};
    const sessionId = opts.sessionId;
    if (!sessionId || typeof WebSocketManager === 'undefined') return null;
    if (typeof window === 'undefined'
        || !window.dialogAPI
        || typeof window.dialogAPI.saveFile !== 'function') {
      return null;
    }

    const defaultName = opts.defaultName || 'file';
    const dialogResponse = await window.dialogAPI.saveFile({
      defaultPath: defaultName,
      filters: Utils._saveDialogFilters(defaultName),
    });
    const data = dialogResponse && dialogResponse.data ? dialogResponse.data : null;
    if (!data || data.canceled || !data.filePath) return null;
    const filePath = data.filePath;
    const fileName = filePath.split(/[\\/]/).pop() || defaultName;

    const payload = { sessionId, fileName, path: filePath, overwrite: true };
    if (opts.descriptor && opts.descriptor.id != null) {
      payload.media = opts.descriptor;
    } else {
      if (opts.target) payload.target = opts.target;
      if (opts.msgId != null) payload.msgId = opts.msgId;
      if (opts.mediaIndex != null) payload.mediaIndex = opts.mediaIndex;
    }
    if (opts.cacheKey) payload.cacheKey = opts.cacheKey;

    const response = await WebSocketManager.saveToDisk(sessionId, payload);
    const result = (response && response.result) || response || {};
    return result.path || result.file_path || filePath;
  },

  /**
   * Build a small `dialog.showSaveDialog` filter list from a default
   * file name's extension. Falls back to `All Files` when the name
   * carries no extension hint so the dialog still opens with a
   * sensible default.
   */
  _saveDialogFilters(name) {
    const m = /\.([a-z0-9]{1,6})$/i.exec(name || '');
    if (!m) return [{ name: 'All Files', extensions: ['*'] }];
    const ext = m[1].toLowerCase();
    return [
      { name: `${ext.toUpperCase()} files`, extensions: [ext] },
      { name: 'All Files', extensions: ['*'] },
    ];
  },

  /**
   * Format file size in human readable format
   * @param {number} bytes - Size in bytes
   * @returns {string} Formatted size
   */
  formatFileSize(bytes) {
    if (bytes === 0) return '0 B';

    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));

    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
  },

  /**
   * Escape HTML to prevent XSS
   * @param {string} text - Text to escape
   * @returns {string} Escaped text
   */
  escapeHtml(text) {
    const map = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return text.replace(/[&<>"']/g, (m) => map[m]);
  },

  /**
   * Parse markdown to HTML
   * @param {string} text - Text with markdown
   * @returns {string} HTML string
   */
  parseMarkdown(text) {
    let html = this.escapeHtml(text);

    // Bold
    html = html.replace(CONSTANTS.REGEX.MARKDOWN_BOLD, '<strong>$1</strong>');

    // Italic
    html = html.replace(CONSTANTS.REGEX.MARKDOWN_ITALIC, '<em>$1</em>');

    // Code
    html = html.replace(CONSTANTS.REGEX.MARKDOWN_CODE, '<code>$1</code>');

    // Code blocks
    html = html.replace(CONSTANTS.REGEX.MARKDOWN_CODE_BLOCK, '<pre><code>$1</code></pre>');

    // Markdown links [text](url)
    html = html.replace(
      CONSTANTS.REGEX.MARKDOWN_LINK,
      '<a href="$2" target="_blank" rel="noopener noreferrer" class="message-link">$1</a>'
    );

    // Plain URLs - only match URLs that aren't already part of a markdown link
    html = html.replace(CONSTANTS.REGEX.URL, function (match) {
      // Check if this URL is already part of a link
      const prevChar = html.charAt(html.indexOf(match) - 1);
      const isInLink = prevChar === '"' || prevChar === '=';
      return isInLink ? match : '<a href="' + match + '" target="_blank" rel="noopener">' + match + '</a>';
    });

    // Mentions
    html = html.replace(CONSTANTS.REGEX.MENTION, '<span class="mention">@$1</span>');

    // Hashtags
    html = html.replace(CONSTANTS.REGEX.HASHTAG, '<span class="hashtag">#$1</span>');

    return html;
  },

  /**
   * Generate color from string (for avatars)
   * @param {string} str - Input string
   * @returns {string} Hex color
   */
  getColorFromString(str) {
    if (!str) return CONSTANTS.AVATAR_COLORS[0];

    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }

    const index = Math.abs(hash) % CONSTANTS.AVATAR_COLORS.length;
    return CONSTANTS.AVATAR_COLORS[index];
  },

  /**
   * Get a consistent palette index (0..6) for an entity by id. The
   * algorithm is intentionally identical to the one
   * `AvatarGenerator` uses for dialog/account avatars so the same
   * entity gets the same colour in every UI surface (dialog list,
   * launcher, search result, message header, reply header).
   *
   * @param {string|number} entityId
   * @returns {number} integer in range [0, 6]
   */
  getColorFromId(entityId) {
    let id = typeof entityId === 'string' ? parseInt(entityId, 10) : entityId;
    if (typeof id !== 'number' || isNaN(id)) return 0;
    return Math.abs(id) % 7;
  },

  /**
   * Backwards-compatible alias for `getColorFromId`. Some call sites
   * use this name (e.g. older `AvatarGenerator` code paths).
   */
  getColorIndexFromId(entityId) {
    return this.getColorFromId(entityId);
  },

  /**
   * Get initials from name
   * @param {string} name - Full name
   * @returns {string} Initials (max 2 characters)
   */
  getInitials(name) {
    if (!name) return '?';

    const words = name.trim().split(/\s+/);
    if (words.length === 1) {
      return words[0].charAt(0).toUpperCase();
    }

    return (words[0].charAt(0) + words[1].charAt(0)).toUpperCase();
  },

  /**
   * Validate phone number
   * @param {string} phone - Phone number
   * @returns {boolean} Is valid
   */
  isValidPhone(phone) {
    return CONSTANTS.REGEX.PHONE.test(phone);
  },

  /**
   * Validate username
   * @param {string} username - Username
   * @returns {boolean} Is valid
   */
  isValidUsername(username) {
    return CONSTANTS.REGEX.USERNAME.test(username);
  },

  /**
   * Validate email
   * @param {string} email - Email address
   * @returns {boolean} Is valid
   */
  isValidEmail(email) {
    return CONSTANTS.REGEX.EMAIL.test(email);
  },

  /**
   * Deep clone an object
   * @param {any} obj - Object to clone
   * @returns {any} Cloned object
   */
  deepClone(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (obj instanceof Date) return new Date(obj.getTime());
    if (obj instanceof Array) return obj.map((item) => this.deepClone(item));
    if (typeof obj === 'object') {
      const cloned = {};
      for (const key in obj) {
        if (obj.hasOwnProperty(key)) {
          cloned[key] = this.deepClone(obj[key]);
        }
      }
      return cloned;
    }
    return obj;
  },

  /**
   * Merge objects deeply
   * @param {object} target - Target object
   * @param {...object} sources - Source objects
   * @returns {object} Merged object
   */
  deepMerge(target, ...sources) {
    if (!sources.length) return target;
    const source = sources.shift();

    if (this.isObject(target) && this.isObject(source)) {
      for (const key in source) {
        if (this.isObject(source[key])) {
          if (!target[key]) Object.assign(target, { [key]: {} });
          this.deepMerge(target[key], source[key]);
        } else {
          Object.assign(target, { [key]: source[key] });
        }
      }
    }

    return this.deepMerge(target, ...sources);
  },

  /**
   * Check if value is object
   * @param {any} item - Value to check
   * @returns {boolean} Is object
   */
  isObject(item) {
    return item && typeof item === 'object' && !Array.isArray(item);
  },

  /**
   * Get nested object property safely
   * @param {object} obj - Object
   * @param {string} path - Property path (e.g., 'user.profile.name')
   * @param {any} defaultValue - Default value if not found
   * @returns {any} Property value or default
   */
  getNestedProperty(obj, path, defaultValue = null) {
    const keys = path.split('.');
    let current = obj;

    for (const key of keys) {
      if (current && typeof current === 'object' && key in current) {
        current = current[key];
      } else {
        return defaultValue;
      }
    }

    return current;
  },

  /**
   * Set nested object property
   * @param {object} obj - Object
   * @param {string} path - Property path
   * @param {any} value - Value to set
   */
  setNestedProperty(obj, path, value) {
    const keys = path.split('.');
    let current = obj;

    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      if (!(key in current) || typeof current[key] !== 'object') {
        current[key] = {};
      }
      current = current[key];
    }

    current[keys[keys.length - 1]] = value;
  },

  /**
   * Convert string to kebab-case
   * @param {string} str - Input string
   * @returns {string} Kebab-case string
   */
  kebabCase(str) {
    return str
      .replace(/([a-z])([A-Z])/g, '$1-$2')
      .replace(/\s+/g, '-')
      .toLowerCase();
  },

  /**
   * Convert string to camelCase
   * @param {string} str - Input string
   * @returns {string} CamelCase string
   */
  camelCase(str) {
    return str.replace(/[-_\s]+(.)?/g, (_, c) => (c ? c.toUpperCase() : '')).replace(/^[A-Z]/, (c) => c.toLowerCase());
  },

  /**
   * Truncate text with ellipsis
   * @param {string} text - Text to truncate
   * @param {number} maxLength - Maximum length
   * @returns {string} Truncated text
   */
  truncate(text, maxLength) {
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength - 3) + '...';
  },

  /**
   * Check if element is in viewport
   * @param {HTMLElement} element - Element to check
   * @returns {boolean} Is in viewport
   */
  isInViewport(element) {
    const rect = element.getBoundingClientRect();
    return (
      rect.top >= 0 &&
      rect.left >= 0 &&
      rect.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
      rect.right <= (window.innerWidth || document.documentElement.clientWidth)
    );
  },

  /**
   * Scroll element into view smoothly
   * @param {HTMLElement} element - Element to scroll to
   * @param {string} behavior - Scroll behavior ('smooth' or 'auto')
   */
  scrollIntoView(element, behavior = 'smooth') {
    if (element && element.scrollIntoView) {
      element.scrollIntoView({
        behavior,
        block: 'nearest',
        inline: 'nearest',
      });
    }
  },

  /**
   * Throttle tuned for scrolling
   * @param {Function} func - Function to throttle
   * @param {number} limit - Time limit in milliseconds
   * @returns {Function} Throttled function
   */
  throttleScroll(func, limit) {
    let inThrottle;
    let lastFunc;
    let lastRan;

    return function executedFunction(...args) {
      const context = this;

      if (!lastRan) {
        func.apply(context, args);
        lastRan = Date.now();
      } else {
        clearTimeout(lastFunc);
        lastFunc = setTimeout(() => {
          if (Date.now() - lastRan >= limit) {
            func.apply(context, args);
            lastRan = Date.now();
          }
        }, limit - (Date.now() - lastRan));
      }
    };
  },

  /**
   * Cancel the previous requests
   * @param {Object} requestObj - Request object with cancelled flag
   * @returns {boolean} True if request was cancelled
   */
  isRequestCancelled(requestObj) {
    return requestObj && requestObj.cancelled === true;
  },

  /**
   * Create a request that can be cancelled
   * @returns {Object} Request object with cancel method
   */
  createCancellableRequest() {
    const request = {
      id: Date.now() + Math.random(),
      cancelled: false,
      cancel() {
        this.cancelled = true;
      },
    };

    return request;
  },

  /**
   * Whether Intersection Observer is available
   * @returns {boolean} Support status
   */
  supportsIntersectionObserver() {
    return 'IntersectionObserver' in window;
  },

  /**
   * Scroll smoothly to an element
   * @param {HTMLElement} element - Target element
   * @param {Object} options - Scroll options
   */
  smoothScrollTo(element, options = {}) {
    if (!element) return;

    const defaultOptions = {
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    };

    const scrollOptions = { ...defaultOptions, ...options };

    // Use the modern API when there is one
    if (element.scrollIntoView) {
      element.scrollIntoView(scrollOptions);
    } else {
      // Fallback for older browsers
      element.scrollTop = element.scrollHeight;
    }
  },

  /**
   * Whether an element is visible in its container
   * @param {HTMLElement} element - Element to check
   * @param {HTMLElement} container - Container element
   * @returns {boolean} Is element visible in container
   */
  isElementVisible(element, container) {
    if (!element || !container) return false;

    const elementRect = element.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();

    return elementRect.top >= containerRect.top && elementRect.bottom <= containerRect.bottom;
  },

  /**
   * Direction of the scroll
   * @param {number} currentScrollTop - Current scroll position
   * @param {number} previousScrollTop - Previous scroll position
   * @returns {string} 'up', 'down', or 'none'
   */
  getScrollDirection(currentScrollTop, previousScrollTop) {
    if (currentScrollTop > previousScrollTop) {
      return 'down';
    } else if (currentScrollTop < previousScrollTop) {
      return 'up';
    }
    return 'none';
  },

  /**
   * Run a DOM operation without letting it throw
   * @param {Function} operation - DOM operation function
   * @param {string} context - Context for debugging
   */
  safelyExecuteDOM(operation, context = 'DOM operation') {
    try {
      if (typeof operation === 'function') {
        return operation();
      }
    } catch (error) {
      console.warn(`Safe DOM execution failed for ${context}:`, error);
      return null;
    }
  },

  /**
   * Get device pixel ratio
   * @returns {number} Device pixel ratio
   */
  getDevicePixelRatio() {
    return window.devicePixelRatio || 1;
  },

  /**
   * Check if device supports touch
   * @returns {boolean} Supports touch
   */
  isTouchDevice() {
    return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  },

  /**
   * Get browser information
   * @returns {object} Browser info
   */
  getBrowserInfo() {
    const ua = navigator.userAgent;
    const isChrome = /Chrome/.test(ua) && /Google Inc/.test(navigator.vendor);
    const isFirefox = /Firefox/.test(ua);
    const isSafari = /Safari/.test(ua) && /Apple Computer/.test(navigator.vendor);
    const isEdge = /Edg/.test(ua);

    return {
      chrome: isChrome,
      firefox: isFirefox,
      safari: isSafari,
      edge: isEdge,
      mobile: /Mobi/.test(ua),
      version: this.getBrowserVersion(),
    };
  },

  /**
   * Get browser version
   * @returns {string} Browser version
   */
  getBrowserVersion() {
    const ua = navigator.userAgent;
    const match = ua.match(/(Chrome|Firefox|Safari|Edg)\/(\d+)/);
    return match ? match[2] : 'unknown';
  },

  /**
   * Performance measurement wrapper
   * @param {string} name - Operation name
   * @param {Function} func - Function to measure
   * @returns {any} Function result
   */
  async measurePerformance(name, func) {
    const start = performance.now();
    try {
      const result = await func();
      const duration = performance.now() - start;

      if (CONSTANTS.APP.DEBUG) {
        console.log(`⏱️ ${name}: ${duration.toFixed(2)}ms`);
      }

      return result;
    } catch (error) {
      const duration = performance.now() - start;
      console.error(`❌ ${name} failed after ${duration.toFixed(2)}ms:`, error);
      throw error;
    }
  },

  /**
   * Request animation frame with timeout
   * @param {Function} callback - Callback function
   * @param {number} timeout - Timeout in milliseconds
   * @returns {number} Request ID
   */
  requestAnimationFrameWithTimeout(callback, timeout = 16) {
    const startTime = performance.now();

    function frame() {
      if (performance.now() - startTime >= timeout) {
        callback();
      } else {
        requestAnimationFrame(frame);
      }
    }

    return requestAnimationFrame(frame);
  },

  /**
   * Create element with attributes
   * @param {string} tag - HTML tag
   * @param {object} attributes - Element attributes
   * @param {string} content - Element content
   * @returns {HTMLElement} Created element
   */
  createElement(tag, attributes = {}, content = '') {
    const element = document.createElement(tag);

    Object.entries(attributes).forEach(([key, value]) => {
      if (key === 'className') {
        element.className = value;
      } else if (key === 'dataset') {
        Object.entries(value).forEach(([dataKey, dataValue]) => {
          element.dataset[dataKey] = dataValue;
        });
      } else {
        element.setAttribute(key, value);
      }
    });

    if (content) {
      element.innerHTML = content;
    }

    return element;
  },

  /**
   * Add CSS class with animation support
   * @param {HTMLElement} element - Element
   * @param {string} className - Class name
   * @param {number} duration - Animation duration
   */
  addClassWithAnimation(element, className, duration = 300) {
    element.classList.add(className);

    if (duration > 0) {
      setTimeout(() => {
        element.classList.add(`${className}-active`);
      }, 10);
    }
  },

  /**
   * Remove CSS class with animation support
   * @param {HTMLElement} element - Element
   * @param {string} className - Class name
   * @param {number} duration - Animation duration
   */
  removeClassWithAnimation(element, className, duration = 300) {
    element.classList.remove(`${className}-active`);

    setTimeout(() => {
      element.classList.remove(className);
    }, duration);
  },

  /**
   * Check if account/dialog is deleted
   * @param {Object} entity - Account or dialog object
   * @returns {boolean} True if deleted
   */
  isDeletedAccount(entity) {
    return (
      entity &&
      (entity.deleted === true ||
        entity.is_deleted === true ||
        entity.title === 'Deleted Account' ||
        (entity.id && entity.id < 0 && !entity.title) ||
        (!entity.title && !entity.name && !entity.username))
    );
  },

  /**
   * Generate deleted account SVG icon (just the SVG part)
   * @returns {string} SVG HTML
   */
  generateDeletedAccountIcon() {
    return `
    <svg class="deleted-account-icon" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M9 10H9.009M15 10H15.009M5 10C5 6.13401 8.13401 3 12 3C15.866 3 19 6.13401 19 10V21L18.1828 20.4552C17.4052 19.9368 17.0165 19.6777 16.605 19.6045C16.2421 19.54 15.8685 19.577 15.5253 19.7114C15.1362 19.8638 14.8058 20.1942 14.145 20.855V20.855C14.0649 20.9351 13.9351 20.935 13.8549 20.855C13.4039 20.4052 13.1548 20.1686 12.888 20.0364C12.3285 19.7591 11.6715 19.7591 11.112 20.0364C10.8452 20.1686 10.5961 20.4052 10.1451 20.855C10.0649 20.935 9.93508 20.9351 9.855 20.855V20.855C9.19423 20.1942 8.86384 19.8638 8.47469 19.7114C8.13152 19.577 7.75788 19.54 7.39501 19.6045C6.98352 19.6777 6.59475 19.9368 5.81722 20.4552L5 21V10Z" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
  },
};

// Freeze the Utils object to prevent modification
Object.freeze(Utils);
``;
