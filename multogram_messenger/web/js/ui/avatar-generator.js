/**
 * Messenger - Avatar Generator
 * Generates colorful avatars for users without profile photos
 */

const AvatarGenerator = {
  // Canvas cache for performance
  canvasCache: new Map(),

  // Default settings
  defaultSettings: {
    size: 64,
    fontSize: 24,
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    textColor: '#FFFFFF',
    backgroundColor: null, // Will be generated
    borderRadius: '50%',
    quality: 1,
  },

  // Avatar colors
  avatarColors: [
    '#FF6B6B', // Red
    '#4ECDC4', // Teal
    '#45B7D1', // Blue
    '#96CEB4', // Green
    '#FFEAA7', // Yellow
    '#DDA0DD', // Plum
    '#98D8C8', // Mint
  ],

  /**
   * Initialize avatar generator
   */
  init() {
    // Create canvas if needed
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d');
    }

    if (CONSTANTS.APP.DEBUG) {
      console.log('🎨 Avatar Generator initialized');
    }
  },

  /**
   * Generate avatar for user
   * @param {string} name - User name
   * @param {object} options - Generation options
   * @returns {string} Base64 data URL
   */
  generateAvatar(name, options = {}) {
    const settings = { ...this.defaultSettings, ...options };

    // Generate cache key
    const cacheKey = this.generateCacheKey(name, settings);

    // Check cache first
    if (this.canvasCache.has(cacheKey)) {
      return this.canvasCache.get(cacheKey);
    }

    // Generate new avatar
    const dataURL = this.createAvatar(name, settings);

    // Cache result
    this.canvasCache.set(cacheKey, dataURL);

    // Limit cache size
    if (this.canvasCache.size > 100) {
      const firstKey = this.canvasCache.keys().next().value;
      this.canvasCache.delete(firstKey);
    }

    return dataURL;
  },

  /**
   * Create avatar image
   * @param {string} name - User name
   * @param {object} settings - Avatar settings
   * @returns {string} Base64 data URL
   */
  createAvatar(name, settings) {
    if (!this.canvas || !this.ctx) {
      this.init();
    }

    const { size, fontSize, fontFamily, textColor } = settings;
    const backgroundColor = settings.backgroundColor || this.getColorFromString(name);

    // Set canvas size
    this.canvas.width = size * settings.quality;
    this.canvas.height = size * settings.quality;

    // Scale context for quality
    if (settings.quality !== 1) {
      this.ctx.scale(settings.quality, settings.quality);
    }

    // Clear canvas
    this.ctx.clearRect(0, 0, size, size);

    // Draw background
    this.ctx.fillStyle = backgroundColor;
    this.ctx.fillRect(0, 0, size, size);

    // Get initials
    const initials = this.getInitials(name);

    // Setup text
    this.ctx.fillStyle = textColor;
    this.ctx.font = `${fontSize}px ${fontFamily}`;
    this.ctx.textAlign = 'center';
    this.ctx.textBaseline = 'middle';

    // Draw text
    this.ctx.fillText(initials, size / 2, size / 2);

    // Convert to data URL
    return this.canvas.toDataURL('image/png');
  },

  /**
   * Get initials from a name (proper version)
   * @param {string} name - Name to get initials from
   * @returns {string} - Initials (1-2 characters)
   */
  getInitials(name) {
    if (!name || typeof name !== 'string') return '?';

    try {
      // Remove non-letter characters and trim
      const alphaOnly = name.replace(/[^\p{L}\p{N}]/gu, ' ').trim();
      const words = alphaOnly.split(/\s+/).filter((word) => word.length > 0);

      if (words.length >= 2 && words[0].length && words[words.length - 1].length) {
        // First letter of first and last word
        const firstLetter = words[0].charAt(0).toUpperCase();
        const lastLetter = words[words.length - 1].charAt(0).toUpperCase();

        // Check if letters are valid for display
        if (/^[\p{L}]$/u.test(firstLetter) && /^[\p{L}]$/u.test(lastLetter)) {
          return firstLetter + lastLetter;
        } else if (/^[\p{L}]$/u.test(firstLetter)) {
          return firstLetter;
        } else if (words[0].length > 1) {
          return words[0].substring(0, 2).toUpperCase();
        } else {
          return name.substring(0, 1).toUpperCase();
        }
      } else if (words.length === 1 && words[0].length) {
        // First letter of the only word
        const firstLetter = words[0].charAt(0).toUpperCase();
        if (/^[\p{L}]$/u.test(firstLetter)) {
          return firstLetter;
        } else if (words[0].length > 1) {
          return words[0].substring(0, 2).toUpperCase();
        } else {
          return name.substring(0, 1).toUpperCase();
        }
      }

      // Fallback to first character
      return name.charAt(0).toUpperCase();
    } catch (e) {
      console.error('Error generating initials:', e);
      return '?';
    }
  },

  /**
   * Get a consistent color index (0..6) for an entity by id.
   *
   * Delegates to `Utils.getColorFromId` so the avatar (dialog list,
   * launcher, search) and the message-header / reply-header share
   * exactly the same colour for a given entity. Plain `id % 7`
   * was producing collisions on Telegram channel ids that happen
   * to be multiples of 7 (everything bucketed to colour 0).
   *
   * @param {string|number} entityId
   * @returns {number} integer in range [0, 6]
   */
  getColorIndexFromId(entityId) {
    if (typeof Utils !== 'undefined' && typeof Utils.getColorFromId === 'function') {
      return Utils.getColorFromId(entityId);
    }
    if (entityId === null || entityId === undefined || entityId === '') return 0;
    const id = String(entityId);
    let hash = 0;
    for (let i = 0; i < id.length; i++) {
      hash = (hash * 31 + id.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 7;
  },

  /**
   * Get a consistent color based on a name
   * @param {string} name - Name to generate color for
   * @returns {string} - Hex color code
   */
  getColorFromString(name) {
    if (!name) return this.avatarColors[0];

    // Generate a consistent index based on the name
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
      hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }

    // Use the hash to pick a color
    const index = Math.abs(hash) % this.avatarColors.length;
    return this.avatarColors[index];
  },

  /**
   * Get color by index
   * @param {number} index - Color index
   * @returns {string} - Hex color code
   */
  getColorByIndex(index) {
    if (index < 0 || index >= this.avatarColors.length) {
      return this.avatarColors[0];
    }
    return this.avatarColors[index];
  },

  /**
   * Generate HTML for an avatar.
   *
   * The initials tile is the avatar; when the entity carries an `avatar`
   * descriptor (its Telegram profile photo) and photos are enabled, the
   * tile is marked for `AvatarLoader`, which lays the photo over it. The
   * markup is compact and depends on the entity alone, so a renderer that
   * compares it with what is on screen (the dialog list does) repaints only
   * on a real change.
   *
   * @param {Object} entityData - Account or dialog data
   * @param {string} avatarClass - Additional CSS class for the avatar
   * @param {string} phoneNumber - Optional phone number for additional identification
   * @returns {string} - HTML string for the avatar
   */
  generateHTML(entityData, avatarClass = '', phoneNumber = '') {
    // Validate entity data
    if (!entityData || typeof entityData !== 'object') {
      return this.generateDefaultAvatarHTML(avatarClass);
    }

    // Extract name or title from entity data
    const name = entityData.name || entityData.title || entityData.first_name || 'Unknown';
    const photoSrc = entityData.photo || null;
    const entityId = entityData.id || entityData.peer_id || phoneNumber;

    // If there's a photo, use it
    if (photoSrc) {
      return `<img src="${this.escapeAttribute(photoSrc)}" alt="${this.escapeAttribute(name)}" class="avatar-img ${avatarClass}" data-phone="${this.escapeAttribute(phoneNumber)}">`;
    }

    // Otherwise generate a colored avatar with initials
    const initials = this.getInitials(name);
    const colorIndex = this.getColorIndexFromId(entityId);
    const photoAttribute =
      typeof AvatarLoader !== 'undefined' ? AvatarLoader.attributesFor(entityData.avatar) : '';

    return (
      `<div class="avatar-initial ${avatarClass}" data-color="${colorIndex}" ` +
      `data-phone="${this.escapeAttribute(phoneNumber)}"${photoAttribute}>` +
      `<span>${this.escapeText(initials)}</span></div>`
    );
  },

  /**
   * Generate default avatar HTML
   * @param {string} avatarClass - CSS class
   * @returns {string} HTML
   */
  generateDefaultAvatarHTML(avatarClass = '') {
    return `<div class="avatar-initial ${avatarClass}" data-color="0"><span>?</span></div>`;
  },

  /**
   * Escape text the way the browser serialises it back (`&`, `<`, `>`), so
   * generated markup and the live `outerHTML` stay comparable.
   */
  escapeText(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  /** Escape an attribute value the way the browser serialises it back. */
  escapeAttribute(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
  },

  /**
   * Generate gradient avatar
   * @param {string} name - User name
   * @param {object} options - Generation options
   * @returns {string} Base64 data URL
   */
  generateGradientAvatar(name, options = {}) {
    const settings = { ...this.defaultSettings, ...options };

    if (!this.canvas || !this.ctx) {
      this.init();
    }

    const { size, fontSize, fontFamily, textColor } = settings;
    const color1 = this.getColorFromString(name);
    const color2 = this.getColorFromString(name + 'gradient');

    // Set canvas size
    this.canvas.width = size * settings.quality;
    this.canvas.height = size * settings.quality;

    // Scale context for quality
    if (settings.quality !== 1) {
      this.ctx.scale(settings.quality, settings.quality);
    }

    // Clear canvas
    this.ctx.clearRect(0, 0, size, size);

    // Create gradient
    const gradient = this.ctx.createLinearGradient(0, 0, size, size);
    gradient.addColorStop(0, color1);
    gradient.addColorStop(1, color2);

    // Draw gradient background
    this.ctx.fillStyle = gradient;
    this.ctx.fillRect(0, 0, size, size);

    // Get initials
    const initials = this.getInitials(name);

    // Setup text
    this.ctx.fillStyle = textColor;
    this.ctx.font = `${fontSize}px ${fontFamily}`;
    this.ctx.textAlign = 'center';
    this.ctx.textBaseline = 'middle';

    // Add text shadow for better readability
    this.ctx.shadowColor = 'rgba(0, 0, 0, 0.3)';
    this.ctx.shadowBlur = 2;
    this.ctx.shadowOffsetX = 1;
    this.ctx.shadowOffsetY = 1;

    // Draw text
    this.ctx.fillText(initials, size / 2, size / 2);

    // Convert to data URL
    return this.canvas.toDataURL('image/png');
  },

  /**
   * Generate cache key
   * @param {string} name - User name
   * @param {object} settings - Avatar settings
   * @returns {string} Cache key
   */
  generateCacheKey(name, settings) {
    return `${name}_${settings.size}_${settings.fontSize}_${settings.backgroundColor || 'auto'}`;
  },

  /**
   * Create avatar element
   * @param {string} name - User name
   * @param {object} options - Avatar options
   * @returns {HTMLElement} Avatar image element
   */
  createAvatarElement(name, options = {}) {
    const img = document.createElement('img');
    img.className = 'avatar-generated';
    img.src = this.generateAvatar(name, options);
    img.alt = this.getInitials(name);
    img.title = name;

    // Add loading placeholder
    img.style.backgroundColor = options.backgroundColor || this.getColorFromString(name);

    return img;
  },

  /**
   * Update existing avatar element
   * @param {HTMLElement} element - Avatar element
   * @param {string} name - User name
   * @param {object} options - Avatar options
   */
  updateAvatarElement(element, name, options = {}) {
    if (!element) return;

    element.src = this.generateAvatar(name, options);
    element.alt = this.getInitials(name);
    element.title = name;
  },

  /**
   * Generate avatar for different sizes
   * @param {string} name - User name
   * @param {Array} sizes - Array of sizes
   * @returns {object} Object with size keys and data URLs
   */
  generateMultiSizeAvatars(name, sizes = [32, 48, 64, 96]) {
    const avatars = {};

    for (const size of sizes) {
      avatars[size] = this.generateAvatar(name, { size });
    }

    return avatars;
  },

  /**
   * Create SVG avatar (for better scalability)
   * @param {string} name - User name
   * @param {object} options - Avatar options
   * @returns {string} SVG string
   */
  generateSVGAvatar(name, options = {}) {
    const settings = { ...this.defaultSettings, ...options };
    const backgroundColor = settings.backgroundColor || this.getColorFromString(name);
    const initials = this.getInitials(name);

    return `
      <svg width="${settings.size}" height="${settings.size}" xmlns="http://www.w3.org/2000/svg">
        <rect width="100%" height="100%" fill="${backgroundColor}" rx="${
      settings.borderRadius === '50%' ? settings.size / 2 : 0
    }"/>
        <text x="50%" y="50%" text-anchor="middle" dy="0.35em" 
              fill="${settings.textColor}" 
              font-size="${settings.fontSize}" 
              font-family="${settings.fontFamily}" 
              font-weight="500">
          ${initials}
        </text>
      </svg>
    `;
  },

  /**
   * Create blob URL from avatar
   * @param {string} name - User name
   * @param {object} options - Avatar options
   * @returns {string} Blob URL
   */
  createAvatarBlob(name, options = {}) {
    const dataURL = this.generateAvatar(name, options);

    // Convert data URL to blob
    const byteString = atob(dataURL.split(',')[1]);
    const mimeString = dataURL.split(',')[0].split(':')[1].split(';')[0];

    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);

    for (let i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }

    const blob = new Blob([ab], { type: mimeString });
    return URL.createObjectURL(blob);
  },

  /**
   * Preload avatars for users
   * @param {Array} users - Array of user objects
   * @param {object} options - Avatar options
   */
  preloadAvatars(users, options = {}) {
    users.forEach((user) => {
      if (user.name && !user.photo) {
        this.generateAvatar(user.name, options);
      }
    });
  },

  /**
   * Clear cache
   */
  clearCache() {
    this.canvasCache.clear();
  },

  /**
   * Get cache statistics
   * @returns {object} Cache stats
   */
  getCacheStats() {
    return {
      size: this.canvasCache.size,
      memoryUsage: this.canvasCache.size * 4, // Rough estimate in KB
    };
  },

  /**
   * Destroy avatar generator
   */
  destroy() {
    this.clearCache();

    if (this.canvas) {
      this.canvas = null;
      this.ctx = null;
    }

    if (CONSTANTS.APP.DEBUG) {
      console.log('🎨 Avatar Generator destroyed');
    }
  },
};

// Initialize avatar generator
AvatarGenerator.init();
