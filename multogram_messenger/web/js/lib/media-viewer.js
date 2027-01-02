/**
 * MediaViewer Library v2.0 - Optimized
 * Universal media viewer with gallery support, voice messages, and video components
 * Telegram-style UI/UX with modern design
 */

const MediaViewer = (() => {
  'use strict';

  // ==========================================
  // CONFIGURATION & CONSTANTS
  // ==========================================

  const CONFIG = {
    CLASSES: {
      ACTIVE: 'active',
      FULLSCREEN: 'fullscreen',
      HIDDEN: 'hidden',
      VISIBLE: 'visible',
      LOADING: 'loading',
      ERROR: 'error',
      PLAYING: 'is-playing',
      PAUSED: 'is-paused',
      ZOOMABLE: 'zoomable',
      DRAGGING: 'dragging',
      RETRY_LOADING: 'retry-loading',
    },
    KEYS: { ESC: 27, LEFT_ARROW: 37, RIGHT_ARROW: 39, SPACE: 32, F: 70, PLUS: 187, MINUS: 189 },
    ZOOM: { MAX_SCALE: 5, MIN_SCALE: 1, STEP: 0.3 },
    WAVEFORM: { MAX_HEIGHT: 24, MIN_HEIGHT: 3, BAR_WIDTH: 3, SPACING: 2, MAX_BARS: 48 },
    INTERVALS: { PROGRESS_UPDATE: 16, WAVEFORM_ANIMATION: 150 },
    SELECTORS: {
      GALLERY_ITEM: '.gallery-item',
      IMAGE_GALLERY: '.image-gallery',
      IMAGE_GALLERY_ITEM: '.image-gallery-item',
      VOICE_MESSAGE: 'voice-message',
      VIDEO_ROUND: 'video-round',
      MEDIA_VIEWER: '.media-viewer',
      MEDIA_CONTENT: '.media-content',
    },
    ICONS: {
      PLAY: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M16.6582 9.28638C18.098 10.1862 18.8178 10.6361 19.0647 11.2122C19.2803 11.7152 19.2803 12.2847 19.0647 12.7878C18.8178 13.3638 18.098 13.8137 16.6582 14.7136L9.896 18.94C8.29805 19.9387 7.49907 20.4381 6.83973 20.385C6.26501 20.3388 5.73818 20.0469 5.3944 19.584C5 19.053 5 18.1108 5 16.2264V7.77357C5 5.88919 5 4.94701 5.3944 4.41598C5.73818 3.9531 6.26501 3.66111 6.83973 3.6149C7.49907 3.5619 8.29805 4.06126 9.896 5.05998L16.6582 9.28638Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>`,
      PAUSE: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M8 5V19M16 5V19" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      RESTART: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M12 20.75C10.078 20.7474 8.23546 19.9827 6.8764 18.6236C5.51733 17.2645 4.75265 15.422 4.75 13.5C4.75 13.3011 4.82902 13.1103 4.96967 12.9697C5.11032 12.829 5.30109 12.75 5.5 12.75C5.69891 12.75 5.88968 12.829 6.03033 12.9697C6.17098 13.1103 6.25 13.3011 6.25 13.5C6.25 14.6372 6.58723 15.7489 7.21905 16.6945C7.85087 17.6401 8.74889 18.3771 9.79957 18.8123C10.8502 19.2475 12.0064 19.3614 13.1218 19.1395C14.2372 18.9177 15.2617 18.37 16.0659 17.5659C16.87 16.7617 17.4177 15.7372 17.6395 14.6218C17.8614 13.5064 17.7475 12.3502 17.3123 11.2996C16.8771 10.2489 16.1401 9.35087 15.1945 8.71905C14.2489 8.08723 13.1372 7.75 12 7.75H9.5C9.30109 7.75 9.11032 7.67098 8.96967 7.53033C8.82902 7.38968 8.75 7.19891 8.75 7C8.75 6.80109 8.82902 6.61032 8.96967 6.46967C9.11032 6.32902 9.30109 6.25 9.5 6.25H12C13.9228 6.25 15.7669 7.01384 17.1265 8.37348C18.4862 9.73311 19.25 11.5772 19.25 13.5C19.25 15.4228 18.4862 17.2669 17.1265 18.6265C15.7669 19.9862 13.9228 20.75 12 20.75Z" fill="currentColor"/><path d="M12 10.75C11.9015 10.7505 11.8038 10.7313 11.7128 10.6935C11.6218 10.6557 11.5393 10.6001 11.47 10.53L8.47001 7.53003C8.32956 7.38941 8.25067 7.19878 8.25067 7.00003C8.25067 6.80128 8.32956 6.61066 8.47001 6.47003L11.47 3.47003C11.5387 3.39634 11.6215 3.33724 11.7135 3.29625C11.8055 3.25526 11.9048 3.23322 12.0055 3.23144C12.1062 3.22966 12.2062 3.24819 12.2996 3.28591C12.393 3.32363 12.4778 3.37977 12.549 3.45099C12.6203 3.52221 12.6764 3.60705 12.7141 3.70043C12.7519 3.79382 12.7704 3.89385 12.7686 3.99455C12.7668 4.09526 12.7448 4.19457 12.7038 4.28657C12.6628 4.37857 12.6037 4.46137 12.53 4.53003L10.06 7.00003L12.53 9.47003C12.6705 9.61066 12.7494 9.80128 12.7494 10C12.7494 10.1988 12.6705 10.3894 12.53 10.53C12.4608 10.6001 12.3782 10.6557 12.2872 10.6935C12.1962 10.7313 12.0986 10.7505 12 10.75Z" fill="currentColor"/></svg>`,
      ZOOM_IN: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M21 21L16.514 16.506M19 10.5C19 15.194 15.194 19 10.5 19S2 15.194 2 10.5 5.806 2 10.5 2 19 5.806 19 10.5ZM13.5 10.5H7.5M10.5 7.5V13.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      ZOOM_OUT: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M21 21L16.514 16.506M19 10.5C19 15.194 15.194 19 10.5 19S2 15.194 2 10.5 5.806 2 10.5 2 19 5.806 19 10.5ZM13.5 10.5H7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      ZOOM_RESET: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M21 21L16.514 16.506M19 10.5C19 15.194 15.194 19 10.5 19S2 15.194 2 10.5 5.806 2 10.5 2 19 5.806 19 10.5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><text x="10.5" y="12" text-anchor="middle" font-size="6" fill="currentColor">1:1</text></svg>`,
      CLOSE: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6L18 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      PREV: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M15 18L9 12L15 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      NEXT: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M9 18L15 12L9 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      FULLSCREEN: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M8 3H5C3.89543 3 3 3.89543 3 5V8M21 8V5C21 3.89543 20.1046 3 19 3H16M16 21H19C20.1046 21 21 20.1046 21 19V16M3 16V19C3 20.1046 3.89543 21 5 21H8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      ERROR: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path><line x1="12" y1="9" x2="12" y2="13" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></line><circle cx="12" cy="17" r="1" fill="currentColor"></circle></svg>`,
      RETRY: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M1 4v6h6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>`,
    },
  };

  // ==========================================
  // GLOBAL STATE & UTILITIES
  // ==========================================

  let isInitialized = false,
    $container = null,
    activeInstance = null;
  let currentIndex = 0,
    isFullscreen = false,
    isPipActive = false,
    currentVideoElement = null;
  let scale = 1,
    dragOffsetX = 0,
    dragOffsetY = 0,
    isDragging = false,
    lastMouseX = 0,
    lastMouseY = 0;
  const activeComponents = new Map();
  // File-card download memory — keyed by `media_id` so the saved-to-disk
  // path survives re-renders / virtual-scroller restores even when the
  // host `<file-card>` element is rebuilt from scratch.
  const savedFilePaths = new Map();

  const utils = {
    formatTime: (seconds) =>
      `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60)
        .toString()
        .padStart(2, '0')}`,
    generateId: () => `media-viewer-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    throttle: (func, limit) => {
      let inThrottle;
      return function () {
        if (!inThrottle) {
          func.apply(this, arguments);
          inThrottle = true;
          setTimeout(() => (inThrottle = false), limit);
        }
      };
    },
    debounce: (func, wait) => {
      let timeout;
      return (...args) => {
        clearTimeout(timeout);
        timeout = setTimeout(() => func(...args), wait);
      };
    },
    /**
     * Failure overlay for a media surface that could not load.
     *
     * The viewer runs over its own dark scrim rather than the app's
     * panels, so it keeps a local overlay instead of mounting a
     * `Banner` — but the wording comes from the same i18n bundle, and
     * the `data-i18n` markers keep it correct across a language switch.
     */
    createErrorOverlay: (type) => {
      const label = (key, fallback) => {
        if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
          const value = I18n.t(key);
          if (value && value !== key) return value;
        }
        return fallback;
      };
      return $(`
      <div class="media-error-overlay" role="alert">
        <div class="media-error-content">
          <div class="media-error-icon" aria-hidden="true">${CONFIG.ICONS.ERROR}</div>
          <div class="media-error-text" data-i18n="media_controls.media_load_failed">${
            label('media_controls.media_load_failed', 'This media could not be loaded')
          }</div>
          <button class="media-retry-btn" type="button">${CONFIG.ICONS.RETRY}<span data-i18n="errors.retry">${
            label('errors.retry', 'Try again')
          }</span></button>
        </div>
      </div>
    `);
    },
    waitForDuration: (startTime, minDuration = 1200) => {
      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, minDuration - elapsed);
      return remaining > 0 ? new Promise((resolve) => setTimeout(resolve, remaining)) : Promise.resolve();
    },
    /**
     * Trigger `<video>.play()` and quietly absorb the two non-fatal
     * rejections it can produce:
     *   - `AbortError`: media was removed from the document before
     *     the play attempt settled. Happens whenever the user closes
     *     the lightbox or navigates while the autoplay was still in
     *     flight — completely benign, but if we don't claim the
     *     Promise the rejection bubbles to the global handler and
     *     surfaces as "Application error" in `app.js`.
     *   - `NotAllowedError`: browser autoplay policy refused the
     *     play. Also benign — the user just needs to click the
     *     centre play button. We surface it via the optional
     *     `$centerPlay` jQuery handle so the click target is visible.
     * Real codec / source failures fire `<video>.on('error')` which
     * is handled separately in `bindVideoEvents`.
     */
    safePlay: (video, $centerPlay) => {
      if (!video || typeof video.play !== 'function') return;
      let promise;
      try { promise = video.play(); } catch (_) { return; }
      if (!promise || typeof promise.catch !== 'function') return;
      promise.catch((error) => {
        if (error && error.name === 'NotAllowedError' && $centerPlay && $centerPlay.length) {
          $centerPlay.show();
        }
        // AbortError and any other transient rejection: silenced on
        // purpose. Logging would just spam the console with benign
        // navigation interrupts.
      });
    },
  };

  // ==========================================
  // UNIVERSAL MEDIA LOADER
  // ==========================================

  const MediaLoader = {
    async retryMedia(element, mediaType) {
      const $element = $(element);
      $element.removeClass('error').addClass('loading retry-loading');
      $element.find('.media-error-overlay').remove();

      const startTime = Date.now();
      try {
        await this[`load${mediaType.charAt(0).toUpperCase() + mediaType.slice(1)}`]($element, startTime);
        await utils.waitForDuration(startTime);
        $element.removeClass('loading retry-loading');
      } catch (error) {
        await utils.waitForDuration(startTime);
        $element.removeClass('loading retry-loading').addClass('error');
        this.showError($element, mediaType);
      }
    },

    loadImage($element, startTime = Date.now()) {
      return new Promise((resolve, reject) => {
        const $img = $element.find('img');
        const src = $img.attr('src') || $element.data('src');
        if (!src) return reject(new Error('No source'));

        const timeout = setTimeout(() => reject(new Error('Timeout')), 15000);
        $img
          .off('load error')
          .on('load', () => {
            clearTimeout(timeout);
            $img.css({ visibility: 'visible', opacity: '1' });
            resolve();
          })
          .on('error', () => {
            clearTimeout(timeout);
            reject(new Error('Load failed'));
          });

        const newSrc = `${src}${src.includes('?') ? '&' : '?'}_retry=${Date.now()}`;
        $img.attr('src', '');
        setTimeout(() => $img.attr('src', newSrc), 100);
      });
    },

    loadVideo($element, startTime = Date.now()) {
      return new Promise((resolve, reject) => {
        const $video = $element.find('video');
        const src = $video.attr('src') || $element.data('src');
        if (!src) return reject(new Error('No source'));

        const timeout = setTimeout(() => reject(new Error('Timeout')), 20000);
        $video
          .off('loadeddata error canplaythrough')
          .on('loadeddata canplaythrough', () => {
            clearTimeout(timeout);
            $video.css({ visibility: 'visible', opacity: '1' });
            resolve();
          })
          .on('error', () => {
            clearTimeout(timeout);
            reject(new Error('Load failed'));
          });

        const video = $video[0];
        video.src = '';
        video.load();
        setTimeout(() => {
          const newSrc = `${src}${src.includes('?') ? '&' : '?'}_retry=${Date.now()}`;
          video.src = newSrc;
          video.load();
        }, 100);
      });
    },

    showError($element, mediaType) {
      $element.addClass('error');
      const $overlay = utils.createErrorOverlay(mediaType);
      $element.append($overlay);
      $overlay.find('.media-retry-btn').on('click', (e) => {
        e.stopPropagation();
        this.retryMedia($element[0], mediaType);
      });
      setTimeout(() => $overlay.addClass('show'), 100);
    },

    initializeAll($container) {
      $container.find('.image-gallery-item, .gallery-item').each((_, element) => {
        const $item = $(element);
        const $img = $item.find('img'),
          $video = $item.find('video');

        if ($img.length) this.initializeElement($item, $img, 'image');
        if ($video.length) this.initializeElement($item, $video, 'video');
      });
    },

    initializeElement($item, $media, type) {
      const media = $media[0];
      const isLoaded = type === 'image' ? media.complete : media.readyState >= 3;
      const hasError = type === 'image' ? media.naturalWidth === 0 : media.error;

      if (hasError) {
        this.showError($item, type);
      } else if (!isLoaded) {
        $item.addClass('loading');
        const startTime = Date.now();

        const events = type === 'image' ? 'load error' : 'loadeddata error';
        $media
          .off(`${events}.mediaLoader`)
          .on(`load.mediaLoader loadeddata.mediaLoader`, async () => {
            await utils.waitForDuration(startTime);
            $item.removeClass('loading');
            $media.off(`${events}.mediaLoader`);
          })
          .on('error.mediaLoader', async () => {
            await utils.waitForDuration(startTime);
            $item.removeClass('loading');
            this.showError($item, type);
            $media.off(`${events}.mediaLoader`);
          });
      }
    },
  };

  // ==========================================
  // WAVEFORM GENERATOR
  // ==========================================

  const WaveformGenerator = {
    /**
     * Synthetic fallback shape — used when the wire payload doesn't
     * carry a real waveform (some voice notes ship without one) and
     * decoding the audio buffer is overkill. Deterministic per call
     * count is not required — a fresh pseudo-pattern each time is
     * fine since the only purpose is to fill the rail with bars.
     */
    generateFallback(sampleCount = 48) {
      return Array.from({ length: sampleCount }, (_, i) => {
        const t = i / sampleCount;
        const envelope = t < 0.08 ? t / 0.08 : t > 0.92 ? (1 - t) / 0.08 : 1;
        const wave = Math.sin(t * Math.PI * 6) * 0.35 + 0.45;
        const noise = (Math.random() - 0.5) * 0.25;
        return Math.max(0.12, Math.min(1, (wave + noise) * envelope));
      });
    },

    /**
     * Telegram packs voice-note waveforms as 5 bits per sample (range
     * 0..31), little-endian inside each byte. Decode the hex payload
     * back into normalised 0..1 heights so the player can paint them.
     */
    decodeFromHex(hex) {
      if (!hex || typeof hex !== 'string') return null;
      const clean = hex.replace(/[^0-9a-fA-F]/g, '');
      const bytes = new Uint8Array(clean.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.substring(i * 2, i * 2 + 2), 16);
      const total = Math.floor((bytes.length * 8) / 5);
      const samples = new Array(total);
      let bitPos = 0;
      for (let i = 0; i < total; i++) {
        const byteIdx = bitPos >> 3;
        const bitOffset = bitPos & 7;
        let value;
        if (bitOffset + 5 <= 8) {
          value = (bytes[byteIdx] >> bitOffset) & 0x1F;
        } else {
          const lowBits = 8 - bitOffset;
          const highBits = 5 - lowBits;
          value = ((bytes[byteIdx] >> bitOffset) & ((1 << lowBits) - 1))
            | ((bytes[byteIdx + 1] & ((1 << highBits) - 1)) << lowBits);
        }
        samples[i] = Math.max(0.1, value / 31);
        bitPos += 5;
      }
      return samples.length ? samples : null;
    },

    /**
     * Resample a waveform array down (or up) to a target bar count.
     * Used so the visible rail always has the same number of bars
     * regardless of how many 5-bit samples Telegram packed into the
     * source — `paintBars` then draws each bar at fixed pixel size.
     */
    resample(samples, target) {
      if (!samples || !samples.length) return [];
      if (samples.length === target) return samples;
      const out = new Array(target);
      const step = samples.length / target;
      for (let i = 0; i < target; i++) {
        const start = Math.floor(i * step);
        const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * step)));
        let sum = 0, count = 0;
        for (let j = start; j < end; j++) { sum += samples[j]; count++; }
        out[i] = count > 0 ? sum / count : (samples[start] || 0);
      }
      return out;
    },

    /**
     * Paint waveform bars at FIXED pixel dimensions — `width` /
     * `height` attributes are written directly on the SVG element so
     * it renders at its natural size and never scales with the
     * container. Combined with `.audio-waveform-fake { overflow:
     * hidden; width: <progress>% }`, the same-sized fake SVG bleeds
     * past its container's clip and only the leading portion shows
     * — same trick the reference uses to drive the progress reveal
     * without distorting the bars.
     *
     * `BAR_COUNT` matches the reference's effective rail count so
     * the rail looks identical regardless of the source sample size.
     */
    paintBars(svgElement, samples, options = {}) {
      if (!svgElement || !samples || !samples.length) return;
      const barCount = options.barCount || CONFIG.WAVEFORM.MAX_BARS;
      const barWidth = options.barWidth || CONFIG.WAVEFORM.BAR_WIDTH;
      const gap = options.gap || CONFIG.WAVEFORM.SPACING;
      const containerH = options.height || 32;
      const maxH = options.maxHeight || CONFIG.WAVEFORM.MAX_HEIGHT;
      const minH = options.minHeight || CONFIG.WAVEFORM.MIN_HEIGHT;

      const bars = this.resample(samples, barCount);
      const totalWidth = barCount * barWidth + (barCount - 1) * gap;

      svgElement.setAttribute('width', totalWidth);
      svgElement.setAttribute('height', containerH);
      svgElement.setAttribute('viewBox', `0 0 ${totalWidth} ${containerH}`);
      // Default `xMidYMid meet` keeps aspect ratio when the host CSS
      // sizes the SVG explicitly; we want neither stretch nor scale,
      // so we both leave the attribute off AND match the SVG's CSS
      // dimensions to the natural width/height below.
      svgElement.removeAttribute('preserveAspectRatio');

      while (svgElement.firstChild) svgElement.removeChild(svgElement.firstChild);
      const fragment = document.createDocumentFragment();
      bars.forEach((ratio, i) => {
        const h = Math.max(minH, Math.min(maxH, ratio * maxH));
        const x = i * (barWidth + gap);
        const y = (containerH - h) / 2;
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', x);
        rect.setAttribute('y', y);
        rect.setAttribute('width', barWidth);
        rect.setAttribute('height', h);
        rect.setAttribute('rx', barWidth / 2);
        rect.setAttribute('ry', barWidth / 2);
        fragment.appendChild(rect);
      });
      svgElement.appendChild(fragment);
    },
  };

  // ==========================================
  // MEDIA RESOLVE HELPER
  // ==========================================

  /**
   * Build the descriptor the controller needs to start playback.
   * Returns `null` when prerequisites aren't met — caller should
   * silently abort the playback request in that case.
   */
  function _buildPlaybackDescriptor(element, kind) {
    if (!element) return null;
    const opts = buildMediaResolveOptions(element, 'full');
    if (!opts) return null;
    const key = (typeof PlaybackController !== 'undefined' && PlaybackController.buildKey)
      ? PlaybackController.buildKey(element)
      : '';
    if (!key) return null;
    const ds = element.dataset;
    const durationHint = Number(ds.duration);
    const i18nKey = kind === 'voice' ? 'playback.voice_message'
      : kind === 'audio' ? 'playback.audio_track'
      : 'playback.video_message';
    const fallbackTitle = kind === 'voice' ? 'Voice message'
      : kind === 'audio' ? (ds.title || ds.fileName || 'Audio')
      : 'Video message';
    const i18nTitle = (typeof I18n !== 'undefined' && I18n.t) ? I18n.t(i18nKey) : fallbackTitle;
    const senderName = ds.senderName || (typeof I18n !== 'undefined' && I18n.t ? I18n.t('playback.unknown_sender') : 'Unknown');
    // Audio (music) cards have meaningful title / performer metadata
    // baked into the dataset by the chat renderer. Voice / video-note
    // borrow the sender name as the primary title and use the kind
    // label as the subtitle so the header reads like Telegram does.
    let title;
    let subtitle;
    if (kind === 'audio') {
      title = ds.title || ds.fileName || i18nTitle;
      subtitle = ds.performer || senderName;
    } else {
      title = senderName;
      subtitle = i18nTitle;
    }
    let thumb = null;
    if (kind === 'video_note') {
      const img = element.querySelector && element.querySelector('img.video-round-thumb');
      if (img && img.getAttribute('src')) thumb = img.getAttribute('src');
    }
    return {
      key,
      kind,
      title,
      subtitle,
      thumb,
      durationHint: Number.isFinite(durationHint) && durationHint > 0 ? durationHint : 0,
      resolveOpts: opts,
      subId: ds.itemId ? `${ds.itemId}:playback` : undefined,
      // Prefer the numeric `dialogId` written by `applyMediaDataset`;
      // `parentTargetId` is the username-or-id form used for the
      // backend resolve and won't match the dialogs cache keys.
      dialogId: ds.dialogId || ds.parentTargetId || '',
      messageId: ds.parentMessageId || '',
      mediaId: ds.mediaId || '',
    };
  }

  /**
   * Inline players (voice / audio / video-note) share the same
   * resolve-options shape as gallery tiles. We rebuild it from the
   * element's dataset so the same MediaCache session can collapse
   * concurrent attaches (e.g. a voice message visible inside the
   * bubble *and* opened in the lightbox).
   *
   * Returns `null` when the dataset doesn't carry enough information
   * to resolve a media — typically a transient pre-init state.
   */
  function buildMediaResolveOptions(element, thumbSize = 'full') {
    if (!element || !element.dataset) return null;
    const ds = element.dataset;
    const account = (typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount)
      ? AccountsComponent.getCurrentAccount()
      : null;
    const sessionId = account && account.session_id;
    if (!sessionId) return null;

    const numeric = (v) => (v == null || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined));
    const str = (v) => (v == null || v === '' ? undefined : String(v));

    const descriptor = {
      type: ds.mediaType || undefined,
      id: str(ds.mediaId),
      access_hash: str(ds.accessHash),
      file_reference: ds.fileReference || undefined,
      dc_id: numeric(ds.dcId),
      mime_type: ds.mime || undefined,
      size: numeric(ds.size),
      duration: numeric(ds.duration),
      width: numeric(ds.width),
      height: numeric(ds.height),
      file_name: ds.fileName || undefined,
    };
    if (ds.thumbs) {
      try {
        const parsed = JSON.parse(ds.thumbs);
        if (Array.isArray(parsed) && parsed.length) descriptor.thumbs = parsed;
      } catch (_) { /* */ }
    }
    Object.keys(descriptor).forEach((k) => descriptor[k] === undefined && delete descriptor[k]);

    const opts = { sessionId, thumbSize };
    if (descriptor.id != null) {
      opts.media = descriptor;
    } else {
      opts.target = ds.targetId || ds.parentTargetId;
      opts.msgId = ds.parentMessageId ? Number(ds.parentMessageId) : undefined;
      opts.mediaIndex = ds.index ? Number(ds.index) : 0;
    }
    return opts;
  }

  // ==========================================
  // UNIVERSAL MEDIA COMPONENT
  // ==========================================

  class MediaComponent {
    constructor(element, type) {
      this.$element = $(element);
      this.type = type;
      this.isPlaying = false;
      this.hasError = false;
      this.duration = null;
      this.progressInterval = null;
      this.retryDebouncer = null;
    }

    async loadWithTiming(loadFunction) {
      const startTime = Date.now();

      try {
        this.$element.removeClass('error retry-loading').addClass('loading');

        await loadFunction();

        // Wait out the shortest animation (1.2 seconds)
        await utils.waitForDuration(startTime, 1200);

        if (this.$errorOverlay) {
          this.$errorOverlay.addClass('fade-out');
          setTimeout(() => this.$errorOverlay?.remove(), 300);
          this.$errorOverlay = null;
        }

        this.$element.removeClass('loading');
        this.$playButton?.prop('disabled', false).show();
      } catch (error) {
        // Wait out the shortest animation even after an error
        await utils.waitForDuration(startTime, 1200);

        this.$element.removeClass('loading');
        this.handleError();
      }
    }

    handleError() {
      console.log(`❌ [${this.type}] base handleError() START`);
      console.log(`❌ [${this.type}] base handleError() classes before changes:`, this.$element.attr('class'));

      this.hasError = true;
      this.$element.removeClass('loading retry-loading').addClass('error');
      console.log(`❌ [${this.type}] base handleError() classes after adding error:`, this.$element.attr('class'));

      this.$playButton?.hide();

      this.$errorOverlay?.remove();
      this.$errorOverlay = utils.createErrorOverlay(this.type);
      this.$element.append(this.$errorOverlay);

      // A new button starts with a fresh debouncer
      if (this.retryDebouncer) {
        clearTimeout(this.retryDebouncer);
        this.retryDebouncer = null;
      }

      this.$errorOverlay.find('.media-retry-btn').on('click', (e) => {
        e.stopPropagation();

        // Debounce: ignore repeated clicks
        if (this.retryDebouncer) return;

        this.retryDebouncer = setTimeout(() => {
          this.retryDebouncer = null;
        }, 1000); // 1 second

        console.log(`❌ [${this.type}] retry button clicked, calling retry()`);
        this.retry();
      });

      setTimeout(() => this.$errorOverlay.addClass('show'), 100);
      console.log(`❌ [${this.type}] base handleError() COMPLETED`);
    }

    async retry() {
      console.log(`🔄 [${this.type}] retry() START, classes:`, this.$element.attr('class'));

      this.$errorOverlay?.remove();
      this.$errorOverlay = null;
      this.isPlaying = false;
      this.hasError = false;

      console.log(`🔄 [${this.type}] retry() adding loading states`);
      this.$element.removeClass('error ' + CONFIG.CLASSES.PLAYING).addClass('loading retry-loading');
      console.log(`🔄 [${this.type}] retry() classes after adding loading:`, this.$element.attr('class'));

      const startTime = Date.now();

      try {
        console.log(`🔄 [${this.type}] retry() calling reloadMedia()`);
        await this.reloadMedia();

        console.log(`🔄 [${this.type}] retry() reloadMedia succeeded, waiting for duration...`);
        // Wait out the shortest animation
        await utils.waitForDuration(startTime, 1200);

        console.log(`🔄 [${this.type}] retry() removing loading states`);
        console.log(`🔄 [${this.type}] retry() classes before removal:`, this.$element.attr('class'));
        this.$element.removeClass('loading retry-loading');
        console.log(`🔄 [${this.type}] retry() classes after removal:`, this.$element.attr('class'));
        console.log(`🔄 [${this.type}] retry() SUCCESS completed`);
      } catch (error) {
        console.log(`🔄 [${this.type}] retry() ERROR caught:`, error.message);
        // Wait out the shortest animation even after an error
        await utils.waitForDuration(startTime, 1200);

        console.log(`🔄 [${this.type}] retry() removing loading states before error`);
        console.log(`🔄 [${this.type}] retry() classes before removal:`, this.$element.attr('class'));
        this.$element.removeClass('loading retry-loading');
        console.log(`🔄 [${this.type}] retry() classes after removal:`, this.$element.attr('class'));

        console.log(`🔄 [${this.type}] retry() calling handleError()`);
        this.handleError();
      }
    }

    bindEvents() {
      // Error states only, NOT ordinary clicks
      // Clicks are handled by the components themselves
    }

    startProgressUpdates() {
      this.stopProgressUpdates();
      this.progressInterval = setInterval(() => this.updateProgress(), CONFIG.INTERVALS.PROGRESS_UPDATE);
    }

    stopProgressUpdates() {
      if (this.progressInterval) {
        clearInterval(this.progressInterval);
        this.progressInterval = null;
      }
    }

    pause() {
      if (this.mediaElement) {
        console.log('🎥 Pausing video');
        this.mediaElement.pause();
        this.isPlaying = false;
        this.$element.removeClass(CONFIG.CLASSES.PLAYING).addClass('is-paused');
        this.stopProgressUpdates();

        // On pause, RESUME the background mode of all the others (position kept)
        activeComponents.forEach((comp) => {
          if (comp !== this && comp.type === 'video' && !comp.isPlaying && !comp.isBackgroundMode) {
            console.log(`🎥 Restarting background mode for other video after pause (from current position)`);
            comp.resumeBackgroundMode(); // resumes from the current position
          }
        });
      }
    }

    cleanup() {
      this.pause();
      this.stopProgressUpdates();

      // Clear the debouncer
      if (this.retryDebouncer) {
        clearTimeout(this.retryDebouncer);
        this.retryDebouncer = null;
      }

      this.$element.off();
      activeComponents.delete(this.$element[0]);
    }

    // Abstract methods
    async reloadMedia() {
      throw new Error('Must implement reloadMedia');
    }
    handleClick() {
      throw new Error('Must implement handleClick');
    }
    updateProgress() {
      throw new Error('Must implement updateProgress');
    }
  }

  // ==========================================
  // INLINE AUDIO BASE COMPONENT
  // ==========================================

  /**
   * Shared behaviour for voice / audio inline players. The inline
   * controller is a thin view over `PlaybackController` — it never
   * owns an `<audio>` element of its own. Click forwards to the
   * controller, controller state arrives via a subscription, and the
   * subclasses paint whatever the current snapshot reports.
   *
   * Decoupling lifetime from visibility is what makes playback
   * survive virtual-scroller tear-down and dialog switches.
   */
  class InlineAudioBase extends MediaComponent {
    constructor(element, kind) {
      super(element, 'audio');
      this.kind = kind;
      this.duration = parseFloat(this.$element.attr('data-duration')) || 0;
      this._dragging = false;
      this._unsubscribe = null;
      this._lastState = null;
    }

    /** Cached track key for this inline element. */
    trackKey() {
      if (typeof PlaybackController === 'undefined' || !PlaybackController.buildKey) return '';
      return PlaybackController.buildKey(this.$element[0]);
    }

    /**
     * Subscribe to controller updates for our track key. Idempotent —
     * re-entering during a virtual-scroller restore is safe because
     * `subscribe` returns a fresh unsubscribe each call and the prior
     * one was disposed in `cleanup`.
     */
    _bindController() {
      if (typeof PlaybackController === 'undefined') return;
      if (this._unsubscribe) return;
      const key = this.trackKey();
      if (!key) return;
      this._unsubscribe = PlaybackController.subscribe(key, (state) => {
        this._lastState = state;
        this._renderState(state);
      });
    }

    _unbindController() {
      if (this._unsubscribe) {
        try { this._unsubscribe(); } catch (_) { /* */ }
        this._unsubscribe = null;
      }
    }

    /** Override in subclasses to project controller state into UI. */
    _renderState(/* state */) { /* */ }

    /**
     * Resolve current playback state from the controller (active or
     * idle). Useful for subclasses that want to paint paused progress
     * when the inline element re-mounts mid-playback.
     */
    _currentState() {
      if (typeof PlaybackController === 'undefined') return null;
      if (!PlaybackController.isActive(this.trackKey())) return null;
      return PlaybackController.getState();
    }

    isActive() {
      return typeof PlaybackController !== 'undefined' && PlaybackController.isActive(this.trackKey());
    }

    /**
     * Ask the controller to start playback of this track, or toggle
     * if it's already the active one. Returns the controller promise
     * so callers can chain a follow-up (e.g. seek-after-drag).
     */
    requestPlay() {
      if (typeof PlaybackController === 'undefined') return Promise.resolve();
      if (this.isActive()) {
        PlaybackController.resume();
        return Promise.resolve();
      }
      const descriptor = _buildPlaybackDescriptor(this.$element[0], this.kind);
      if (!descriptor) return Promise.resolve();
      this._bindController();
      return PlaybackController.play(descriptor) || Promise.resolve();
    }

    requestToggle() {
      if (typeof PlaybackController === 'undefined') return;
      if (this.isActive()) {
        PlaybackController.toggle();
      } else {
        this.requestPlay();
      }
    }

    requestPause() {
      if (this.isActive()) PlaybackController.pause();
    }

    requestSeekFraction(fraction) {
      if (this.isActive()) PlaybackController.seekFraction(fraction);
    }

    togglePlay() { this.requestToggle(); return Promise.resolve(); }

    play() { this.requestPlay(); }

    pause() { this.requestPause(); }

    seekToFraction(fraction) {
      const clamped = Math.max(0, Math.min(1, fraction));
      if (this.isActive()) {
        PlaybackController.seekFraction(clamped);
      } else {
        // Pre-empt the next play: store the requested fraction so the
        // subclass can apply it once the controller settles. This is
        // a soft hint — most callers play() right after, so a single
        // `seekFraction` round-trip from `_renderState` covers it.
        this._pendingSeek = clamped;
      }
    }

    async reloadMedia() {
      // Reload is owned by the controller now — restart playback by
      // requesting a fresh play call.
      this.requestPlay();
    }

    handleClick() { this.requestToggle(); }

    cleanup() {
      this._unbindController();
      this.$element.off();
      activeComponents.delete(this.$element[0]);
    }
  }

  // ==========================================
  // VOICE MESSAGE COMPONENT
  // ==========================================

  class VoiceMessage extends InlineAudioBase {
    constructor(element) {
      super(element, 'voice');
      this.init();
    }

    init() {
      this.$playButton = this.$element.find('.audio-toggle');
      this.$playIcon = this.$element.find('.audio-play-icon');
      this.$waveformContainer = this.$element.find('.audio-waveform-container');
      this.$waveformBackground = this.$element.find('.audio-waveform-background .audio-waveform-bars');
      this.$waveformFake = this.$element.find('.audio-waveform-fake .audio-waveform-bars');
      this.$waveformFakeContainer = this.$element.find('.audio-waveform-fake');
      this.$timeDisplay = this.$element.find('.audio-time');
      this.$element.addClass(CONFIG.CLASSES.PAUSED);

      // Paint the waveform from the wire data when available.
      // Telegram's 5-bit packed waveform is exact, so we prefer it
      // over a synthetic shape. When the document didn't ship one
      // (rare — usually re-uploaded voice notes) we fall back to a
      // pleasant placeholder pattern.
      const hex = this.$element.attr('data-waveform');
      const samples = WaveformGenerator.decodeFromHex(hex) || WaveformGenerator.generateFallback();
      this.waveformData = samples;
      if (this.$waveformBackground[0]) WaveformGenerator.paintBars(this.$waveformBackground[0], samples);
      if (this.$waveformFake[0]) WaveformGenerator.paintBars(this.$waveformFake[0], samples);

      this.bindEvents();

      // Virtual-scroller restore path — if the controller is already
      // playing our track when the inline element comes back, bind
      // immediately so the waveform paints the live progress.
      if (this.isActive()) {
        this._bindController();
        const state = this._currentState();
        if (state) this._renderState(state);
      } else if (this.$timeDisplay.length && this.duration) {
        this.$timeDisplay.text(utils.formatTime(this.duration));
      }
    }

    /**
     * Bounce the play/pause icon when the user toggles state. Visual
     * acknowledgment that the input was registered — Telegram does
     * the same micro-animation on the button.
     */
    animateIcon() {
      if (!this.$playIcon || !this.$playIcon.length) return;
      const node = this.$playIcon[0];
      this.$playIcon.removeClass('icon-transform');
      void node.offsetWidth;
      this.$playIcon.addClass('icon-transform');
      setTimeout(() => this.$playIcon && this.$playIcon.removeClass('icon-transform'), 320);
    }

    bindEvents() {
      this.$playButton.on('click', (e) => {
        e.stopPropagation();
        this.animateIcon();
        this.requestToggle();
      });

      const startDrag = (e) => {
        if (this.hasError) return;
        if (e.button !== undefined && e.button !== 0) return;
        this._dragging = true;
        this._dragMoved = false;
        this._dragStart = Date.now();
        this._wasPlaying = this.isActive() && this._lastState && this._lastState.isPlaying;
        this.$waveformContainer.addClass(CONFIG.CLASSES.DRAGGING);
        applyDrag(e);
      };
      const applyDrag = (e) => {
        const rect = this.$waveformContainer[0].getBoundingClientRect();
        const x = (e.clientX - rect.left);
        const fraction = Math.max(0, Math.min(1, x / rect.width));
        this.$waveformFakeContainer.css('width', `${fraction * 100}%`);
        const dur = (this._lastState && this._lastState.duration) || this.duration;
        if (dur && this.$timeDisplay.length) {
          this.$timeDisplay.text(utils.formatTime(fraction * dur));
        }
        this._dragFraction = fraction;
      };
      const endDrag = () => {
        if (!this._dragging) return;
        this._dragging = false;
        this.$waveformContainer.removeClass(CONFIG.CLASSES.DRAGGING);
        const fraction = this._dragFraction || 0;
        const quickTap = !this._dragMoved && (Date.now() - this._dragStart < 220);
        // Tap-to-seek-and-play: route through the controller. A drag
        // that started during playback resumes after the seek; a tap
        // on a not-yet-active track triggers a fresh play.
        if (this.isActive()) {
          this.requestSeekFraction(fraction);
          if (quickTap || this._wasPlaying) PlaybackController.resume();
        } else if (quickTap) {
          this._pendingSeek = fraction;
          this.requestPlay();
        }
      };

      this.$waveformContainer.on('mousedown', startDrag);
      const namespace = `voice-${utils.generateId()}`;
      this._dragNamespace = namespace;
      $(document)
        .on(`mousemove.${namespace}`, (e) => {
          if (this._dragging) { this._dragMoved = true; applyDrag(e); }
        })
        .on(`mouseup.${namespace}`, () => endDrag());
    }

    cleanup() {
      if (this._dragNamespace) $(document).off(`.${this._dragNamespace}`);
      super.cleanup();
    }

    /**
     * Project a controller state snapshot onto the waveform fill and
     * the time chip. State `null` (idle) resets both. The drag flow
     * suppresses live updates while the user is scrubbing so the
     * cursor reflects intent rather than the playhead.
     */
    _renderState(state) {
      if (this._dragging) return;
      if (!state) {
        this.$waveformFakeContainer.css('width', '0%');
        this.$element.removeClass(CONFIG.CLASSES.PLAYING).addClass(CONFIG.CLASSES.PAUSED);
        if (this.$timeDisplay.length && this.duration) {
          this.$timeDisplay.text(utils.formatTime(this.duration));
        }
        return;
      }
      // Pending-seek applied as soon as the controller carries a
      // valid duration — keeps tap-on-waveform → play flow honest.
      if (this._pendingSeek != null && state.duration > 0) {
        const pending = this._pendingSeek;
        this._pendingSeek = null;
        PlaybackController.seekFraction(pending);
      }
      const dur = state.duration || this.duration;
      const cur = state.currentTime || 0;
      const fraction = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
      this.$waveformFakeContainer.css('width', `${fraction * 100}%`);
      if (this.$timeDisplay.length && dur > 0) {
        this.$timeDisplay.text(utils.formatTime(state.isPlaying || cur > 0 ? cur : dur));
      }
      this.$element.toggleClass(CONFIG.CLASSES.PLAYING, !!state.isPlaying);
      this.$element.toggleClass(CONFIG.CLASSES.PAUSED, !state.isPlaying);
      this.$element.toggleClass('loading', !!state.loading);
      this.$element.toggleClass('error', !!state.error);
    }
  }

  // ==========================================
  // AUDIO (MUSIC) MESSAGE COMPONENT
  // ==========================================

  /**
   * Audio (music) card. Same load / playback pipeline as a voice
   * message but the UI is a horizontal player card — accent play
   * button, title + performer line and a thin seek bar instead of a
   * waveform.
   */
  class AudioMessage extends InlineAudioBase {
    constructor(element) {
      super(element, 'audio');
      this.init();
    }

    init() {
      this.$playButton = this.$element.find('.audio-toggle');
      this.$playIcon = this.$element.find('.audio-play-icon');
      this.$progress = this.$element.find('.audio-progress');
      this.$progressFill = this.$element.find('.audio-progress-fill');
      this.$timeCurrent = this.$element.find('.audio-card-time-current');
      this.$timeTotal = this.$element.find('.audio-card-time-total');
      this.$element.addClass(CONFIG.CLASSES.PAUSED);
      this._lastCurrentTime = 0;
      this.bindEvents();

      if (this.isActive()) {
        this._bindController();
        const state = this._currentState();
        if (state) this._renderState(state);
      } else {
        this._renderTime();
      }
    }

    animateIcon() {
      if (!this.$playIcon || !this.$playIcon.length) return;
      const node = this.$playIcon[0];
      this.$playIcon.removeClass('icon-transform');
      void node.offsetWidth;
      this.$playIcon.addClass('icon-transform');
      setTimeout(() => this.$playIcon && this.$playIcon.removeClass('icon-transform'), 320);
    }

    bindEvents() {
      this.$playButton.on('click', (e) => {
        e.stopPropagation();
        this.animateIcon();
        this.requestToggle();
      });

      const seek = (e) => {
        const rect = this.$progress[0].getBoundingClientRect();
        const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        this.$progressFill.css('width', `${fraction * 100}%`);
        this._pendingFraction = fraction;
        const dur = (this._lastState && this._lastState.duration) || this.duration;
        if (dur && this.$timeCurrent.length) {
          this.$timeCurrent.text(utils.formatTime(fraction * dur));
        }
      };
      const namespace = `audio-${utils.generateId()}`;
      this._dragNamespace = namespace;
      this.$progress.on('mousedown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        this._dragging = true;
        seek(e);
        $(document).on(`mousemove.${namespace}`, seek);
        $(document).on(`mouseup.${namespace}`, () => {
          $(document).off(`mousemove.${namespace} mouseup.${namespace}`);
          this._dragging = false;
          const fraction = this._pendingFraction;
          if (this.isActive()) {
            if (fraction != null) PlaybackController.seekFraction(fraction);
            PlaybackController.resume();
          } else {
            if (fraction != null) this._pendingSeek = fraction;
            this.requestPlay();
          }
        });
      });
    }

    cleanup() {
      if (this._dragNamespace) $(document).off(`.${this._dragNamespace}`);
      super.cleanup();
    }

    /**
     * Project controller state onto the linear progress bar + time
     * line. Drag updates the fill speculatively so the cursor follows
     * the user, then commits on mouse-up via `PlaybackController.seekFraction`.
     */
    _renderState(state) {
      if (this._dragging) return;
      if (!state) {
        this._lastCurrentTime = 0;
        this.$progressFill.css('width', '0%');
        this.$element.removeClass(CONFIG.CLASSES.PLAYING).addClass(CONFIG.CLASSES.PAUSED);
        this._renderTime();
        return;
      }
      if (this._pendingSeek != null && state.duration > 0) {
        const pending = this._pendingSeek;
        this._pendingSeek = null;
        PlaybackController.seekFraction(pending);
      }
      const dur = state.duration || this.duration;
      const cur = state.currentTime || 0;
      this._lastCurrentTime = cur;
      this.duration = dur || this.duration;
      const fraction = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
      this.$progressFill.css('width', `${fraction * 100}%`);
      this._renderTime();
      this.$element.toggleClass(CONFIG.CLASSES.PLAYING, !!state.isPlaying);
      this.$element.toggleClass(CONFIG.CLASSES.PAUSED, !state.isPlaying);
      this.$element.toggleClass('loading', !!state.loading);
      this.$element.toggleClass('error', !!state.error);
    }

    _renderTime() {
      if (this.$timeTotal.length && this.duration) {
        this.$timeTotal.text(utils.formatTime(this.duration));
      }
      if (this.$timeCurrent.length) {
        this.$timeCurrent.text(utils.formatTime(this._lastCurrentTime || 0));
      }
    }
  }

  // ==========================================
  // FILE CARD COMPONENT (document attachments)
  // ==========================================

  /**
   * File card. The whole row is the click target — left-click runs the
   * download (backend `save_to_disk` persists the file to the user's
   * library) and graduates the card to `is-done`. A second click on
   * a downloaded card reveals the saved file in the OS file manager
   * via `shellAPI.showItemInFolder`. The right-click context menu
   * (handled in `context-menu.js`) surfaces the same actions.
   *
   * Saved-path memory lives in a module-level `Map` keyed by media id
   * so the state survives virtual-scroller restores even when the
   * host element is rebuilt from scratch.
   */
  class FileCard {
    constructor(element) {
      this.$element = $(element);
      this.kind = 'document';
      this.busy = false;
      this.mediaKey = FileCard.mediaKeyFor(this.$element[0]);
      this._savedPath = this.mediaKey ? savedFilePaths.get(this.mediaKey) || null : null;
      if (this._savedPath) {
        this.$element.removeClass('is-idle').addClass('is-done');
      }
      this.init();
    }

    init() {
      this.$element.on('click.filecard', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        this.activate();
      });
    }

    /**
     * Left-click entry point. Either kicks off the save (idle) or
     * reveals the saved file (done). Re-clicking during an in-flight
     * download is a no-op so we don't issue duplicate `save_to_disk`
     * requests for the same card.
     */
    activate() {
      if (this.busy) return;
      if (this._savedPath) {
        this.showInFolder();
      } else {
        this.download();
      }
    }

    async download() {
      if (this.busy) return;
      if (typeof AccountsComponent === 'undefined' || typeof Utils === 'undefined') return;
      const account = AccountsComponent.getCurrentAccount();
      if (!account || !account.session_id) return;

      const descriptor = this.readDescriptor();
      const defaultName = this.$element.attr('data-file-name')
        || (descriptor && descriptor.file_name)
        || (descriptor && descriptor.id != null ? `file_${descriptor.id}` : 'file');

      this.busy = true;
      this.$element.removeClass('is-idle is-done is-error').addClass('is-loading');
      try {
        const path = await Utils.saveMediaWithDialog({
          sessionId: account.session_id,
          descriptor,
          target: this.$element.attr('data-parent-target-id') || null,
          msgId: Number(this.$element.attr('data-parent-message-id')) || null,
          mediaIndex: Number(this.$element.attr('data-index')) || 0,
          defaultName,
        });
        if (path) {
          this._savedPath = path;
          this.$element.attr('data-saved-path', path);
          if (this.mediaKey) savedFilePaths.set(this.mediaKey, path);
          this.$element.removeClass('is-loading').addClass('is-done');
        } else {
          // User cancelled the save dialog — return to the idle state
          // so the next click re-prompts.
          this.$element.removeClass('is-loading').addClass('is-idle');
        }
      } catch (error) {
        if (error && error.cancelled) {
          this.$element.removeClass('is-loading').addClass('is-idle');
        } else {
          console.warn('File-card download failed:', error);
          this.$element.removeClass('is-loading').addClass('is-error');
        }
      } finally {
        this.busy = false;
      }
    }

    async showInFolder() {
      if (!this._savedPath) return;
      const api = typeof window !== 'undefined' ? window.shellAPI : null;
      if (!api || typeof api.showItemInFolder !== 'function') return;
      try { await api.showItemInFolder(this._savedPath); } catch (error) {
        console.warn('Show in folder failed:', error);
      }
    }

    /**
     * Read-only access to the saved location — used by the right-click
     * context menu to gate the "Show in folder" entry.
     */
    getSavedPath() { return this._savedPath || null; }

    readDescriptor() {
      const ds = this.$element[0].dataset;
      const numeric = (v) => (v == null || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined));
      const str = (v) => (v == null || v === '' ? undefined : String(v));
      const descriptor = {
        type: ds.mediaType || undefined,
        id: str(ds.mediaId),
        access_hash: str(ds.accessHash),
        file_reference: ds.fileReference || undefined,
        dc_id: numeric(ds.dcId),
        mime_type: ds.mime || undefined,
        size: numeric(ds.size),
        file_name: ds.fileName || undefined,
      };
      Object.keys(descriptor).forEach((k) => descriptor[k] === undefined && delete descriptor[k]);
      return descriptor.id ? descriptor : null;
    }

    static mediaKeyFor(element) {
      if (!element || !element.dataset) return '';
      const id = element.dataset.mediaId;
      const hash = element.dataset.accessHash;
      if (!id) return '';
      return hash ? `${id}::${hash}` : String(id);
    }

    cleanup() {
      this.$element.off('.filecard');
      if (this._subId && this._resolveOpts
          && typeof MediaCache !== 'undefined' && MediaCache.cancel) {
        try { MediaCache.cancel(this._resolveOpts, this._subId); } catch (_) { /* */ }
        this._subId = null;
      }
      activeComponents.delete(this.$element[0]);
    }
  }

  // ==========================================
  // VIDEO ROUND COMPONENT
  // ==========================================

  class VideoRound extends MediaComponent {
    constructor(element) {
      super(element, 'video');
      this.kind = 'video_note';
      // Draws a message that is more than a circle (`VideoFace`).
      this.face = null;
      this.previewObserver = null;
      // Preview-thumb (first-frame poster) state. The poster is the
      // only thing we fetch on scroll — the full MP4 is gated behind
      // the user's first play tap. See `loadPreview`.
      this._previewSubId = null;
      this._previewOpts = null;
      this._previewTimer = null;
      this._previewToken = 0;
      this._previewLoaded = false;
      this._unsubscribe = null;
      this._lastState = null;
      this.duration = parseFloat(this.$element.attr('data-duration')) || 0;
      this.init();
    }

    init() {
      this.$video = this.$element.find('.media-video');
      this.$progressCircle = this.$element.find('.progress-ring-circle');
      this.$timeDisplay = this.$element.find('.video-time');
      this.$playButton = this.$element.find('.video-round-play-btn');

      // Hide the inline placeholder `<video>` — the PlaybackController
      // owns the real one and parks it inside our element when this
      // round is the active track. The placeholder stays in the DOM
      // so legacy CSS selectors (`.media-video`) don't drop their
      // size hints, but it never receives a source.
      if (this.$video && this.$video.length) {
        this.$video.attr('preload', 'none');
      }

      // The ring's whole length is 1 (`pathLength`), whatever its shape.
      this.$progressCircle.css({ 'stroke-dasharray': '1 1', 'stroke-dashoffset': 1 });
      if (typeof VideoFace !== 'undefined') this.face = VideoFace.attach(this.$element[0]);

      this._currentTime = 0;
      this.$element.addClass(CONFIG.CLASSES.PAUSED);
      this.paintInlineThumb();
      this.bindVideoEvents();
      this.setupIntersectionObserver();

      // Virtual-scroller restore — adopt the controller's video and
      // paint the live state if this round is the active track.
      if (this.isActive()) {
        this._bindController();
        const state = this._currentState();
        if (state) this._renderState(state);
      } else {
        this.updateTimeDisplay();
      }
    }

    trackKey() {
      if (typeof PlaybackController === 'undefined' || !PlaybackController.buildKey) return '';
      return PlaybackController.buildKey(this.$element[0]);
    }

    isActive() {
      return typeof PlaybackController !== 'undefined' && PlaybackController.isActive(this.trackKey());
    }

    _currentState() {
      if (typeof PlaybackController === 'undefined') return null;
      if (!PlaybackController.isActive(this.trackKey())) return null;
      return PlaybackController.getState();
    }

    _bindController() {
      if (typeof PlaybackController === 'undefined') return;
      if (this._unsubscribe) return;
      const key = this.trackKey();
      if (!key) return;
      // Hand the live video element back into this round so the user
      // sees frames while audio plays globally. Idempotent — moving
      // the same element to the same parent is a no-op.
      PlaybackController.bindVideoSlot(key, this.$element[0]);
      this._unsubscribe = PlaybackController.subscribe(key, (state) => {
        this._lastState = state;
        this._renderState(state);
      });
    }

    _unbindController() {
      if (this._unsubscribe) {
        try { this._unsubscribe(); } catch (_) { /* */ }
        this._unsubscribe = null;
      }
      if (typeof PlaybackController !== 'undefined') {
        PlaybackController.unbindVideoSlot(this.trackKey());
      }
    }

    /**
     * Paint the Telegram-supplied stripped JPEG into the placeholder
     * `<img class="video-round-thumb">` — same blur-then-sharpen
     * pattern `MediaLoaderUI` uses for gallery tiles. The placeholder
     * sits above the `<video>` element via CSS so the round never
     * shows the empty black `<video>` background while the preview
     * round-trip is in flight. The `preview-loaded` class lifts the
     * blur once the higher-quality preview JPEG settles; the
     * `video-loaded` class fades the placeholder out the moment the
     * `<video>` element starts producing frames.
     */
    paintInlineThumb() {
      this.$thumbImg = this.$element.find('.video-round-thumb');
      if (!this.$thumbImg.length) return;
      if (this.face) this.face.still(this.$thumbImg[0]);
      const hex = this.$element.attr('data-inline-thumb');
      if (!hex) return;
      if (typeof MediaUtils === 'undefined' || !MediaUtils.inlineThumbToDataUrl) return;
      const url = MediaUtils.inlineThumbToDataUrl(hex);
      if (url) this.$thumbImg.attr('src', url);
    }

    setupIntersectionObserver() {
      if (!window.IntersectionObserver) return;
      // Preview-load gate — generous root-margin so the poster fetch
      // starts slightly before the round enters the viewport. The
      // debounce timer filters out fast-scroll fly-bys so we don't
      // queue a `download_media` round-trip for every round the user
      // scrolls past on the way to their actual target. Playback
      // lifecycle is owned by PlaybackController now, so no second
      // observer is needed to pause off-screen rounds.
      this.previewObserver = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              this.schedulePreviewLoad();
            } else {
              this.cancelScheduledPreview();
              if (!this._previewLoaded && this._previewSubId && this._previewOpts
                  && typeof MediaCache !== 'undefined' && MediaCache.detach) {
                try { MediaCache.detach(this._previewOpts, this._previewSubId); } catch (_) { /* */ }
                this._previewSubId = null;
              }
            }
          });
        },
        { threshold: 0.01, rootMargin: '300px 0px' }
      );
      this.previewObserver.observe(this.$element[0]);
    }

    /**
     * Arm the deferred preview-thumb fetch. Only fires after the
     * round has lingered in the viewport for the settle window, so
     * fast scrolls past it never produce a `download_media` request.
     * Idempotent — re-entering while a timer is pending is a no-op.
     */
    schedulePreviewLoad() {
      if (this._previewLoaded || this._videoLoaded) return;
      if (this._previewTimer) return;
      const delay = VideoRound.PREVIEW_DEBOUNCE_MS;
      this._previewTimer = setTimeout(() => {
        this._previewTimer = null;
        if (!this.$element[0] || !this.$element[0].isConnected) return;
        if (this._previewLoaded || this._videoLoaded) return;
        this.loadPreview();
      }, delay);
    }

    cancelScheduledPreview() {
      if (this._previewTimer) {
        clearTimeout(this._previewTimer);
        this._previewTimer = null;
      }
    }

    /**
     * Fetch the round's first-frame poster via MediaCache. Uses
     * `thumb_size: 'preview'` — the smallest concrete server thumb
     * — so the cost is a single small JPEG instead of the full MP4.
     * The full video is still fetched only when the user taps play
     * (see `togglePlay`).
     */
    async loadPreview() {
      if (this._previewLoaded || this._videoLoaded) return;
      if (typeof MediaCache === 'undefined') return;
      const opts = buildMediaResolveOptions(this.$element[0], 'preview');
      if (!opts) return;
      this._previewOpts = opts;
      const subId = (this.$element.attr('data-item-id') || `vr-${utils.generateId()}`) + ':preview';
      this._previewSubId = subId;
      const token = ++this._previewToken;
      try {
        const entry = await MediaCache.attach(opts, subId);
        if (token !== this._previewToken) return;
        if (!this.$element[0] || !this.$element[0].isConnected) return;
        if (this._videoLoaded) return;
        if (entry && entry.url && this.$thumbImg && this.$thumbImg.length) {
          // Swap the stripped-JPEG src for the sharper preview JPEG.
          // The CSS `preview-loaded` modifier lifts the blur filter
          // so the round transitions from "fuzzy placeholder" to
          // "crisp first frame" in one motion.
          this.$thumbImg.attr('src', entry.url);
          this.$element.addClass('preview-loaded');
          this._previewLoaded = true;
        }
      } catch (_) {
        // Preview is a visual nicety — the inline stripped JPEG
        // (or the empty placeholder) carries the UI in the failure
        // case. The full-video path will still work when the user
        // taps play.
      }
    }

    bindVideoEvents() {
      const toggleHandler = (e) => {
        if (e) e.stopPropagation();
        if (this.hasError) return this.retry();
        this.requestToggle();
      };
      this.$element.on('click', (e) => {
        // Skip clicks that land on a button (play button or retry) —
        // their own handlers route them; double-firing would cancel
        // the retry mid-flight.
        if (!$(e.target).closest('button').length) toggleHandler(e);
      });
      this.$playButton.on('click', toggleHandler);
      // Delegated retry handler — survives the error-overlay being
      // detached and re-attached on every error/retry cycle.
      this.$element.on('click', '.media-retry-btn', (e) => {
        e.stopPropagation();
        e.preventDefault();
        this.retry();
      });
      this.$element.on('contextmenu', '.media-video, .playback-video-slot', (e) => e.preventDefault());
      this.$element.on('keydown', (e) => {
        if ([' ', 'Enter'].includes(e.key)) { e.preventDefault(); toggleHandler(e); }
      });
    }

    requestToggle() {
      if (typeof PlaybackController === 'undefined') return;
      if (this.isActive()) {
        PlaybackController.toggle();
        return;
      }
      const descriptor = _buildPlaybackDescriptor(this.$element[0], 'video_note');
      if (!descriptor) return;
      // Hand the round's host element in as the slot so the controller
      // mounts the live `<video>` synchronously inside the bubble. The
      // subscription is wired afterwards because `play()` activates the
      // track up-front so `isActive()` flips to true on the next read.
      descriptor.slot = this.$element[0];
      PlaybackController.play(descriptor);
      this._bindController();
    }

    handleClick() { this.requestToggle(); }

    /**
     * Paint the progress ring + remaining-time chip from a controller
     * state snapshot. Null snapshots (idle / closed) reset both back
     * to the initial frame. The `video-loaded` class is the cue for
     * the inline placeholder to fade out — same trick the old direct
     * path used; it just sources from the controller now.
     */
    _renderState(state) {
      if (!state) {
        if (this.face) this.face.rest();
        this._currentTime = 0;
        this.$element.removeClass(CONFIG.CLASSES.PLAYING + ' video-loaded').addClass(CONFIG.CLASSES.PAUSED);
        if (this.$playButton.length) this.$playButton.show();
        this.paintRing(0);
        this.updateTimeDisplay();
        return;
      }
      this.duration = state.duration || this.duration;
      this._currentTime = state.currentTime || 0;
      const isPlaying = !!state.isPlaying;
      this.$element.toggleClass(CONFIG.CLASSES.PLAYING, isPlaying);
      this.$element.toggleClass(CONFIG.CLASSES.PAUSED, !isPlaying);
      this.$element.toggleClass('loading', !!state.loading);
      this.$element.toggleClass('error', !!state.error);
      if (this.face) this.face.follow(this.$element.find('.playback-video-slot')[0]);
      if (isPlaying) {
        this.$element.addClass('video-loaded');
        if (this.$playButton.length) this.$playButton.hide();
      } else {
        if (this.$playButton.length) this.$playButton.show();
      }
      this.paintRing(this._currentTime);
      this.updateTimeDisplay();
    }

    paintRing(currentTime) {
      if (!this.duration || !this.$progressCircle.length || !this.$progressCircle[0]) return;
      const fraction = Math.max(0, Math.min(1, currentTime / this.duration));
      this.$progressCircle[0].style.strokeDashoffset = 1 - fraction;
    }

    updateTimeDisplay() {
      if (!this.$timeDisplay.length || !this.duration) return;
      const remaining = Math.max(0, this.duration - (this._currentTime || 0));
      this.$timeDisplay.text(utils.formatTime(remaining));
    }

    async reloadMedia() {
      // Reload is a retry-via-controller: tear the active track down
      // if present and request playback again.
      if (this.isActive()) PlaybackController.close();
      this.requestToggle();
    }

    handleError() {
      super.handleError();
    }

    cleanup() {
      this.cancelScheduledPreview();
      if (this.previewObserver) {
        this.previewObserver.disconnect();
        this.previewObserver = null;
      }
      // Leave audio playing — only release the visual slot so the
      // controller can park the `<video>` back into the off-screen
      // holder. The track stays alive in the header and the listener
      // is dropped because this view is going away.
      this._unbindController();
      if (this.face) this.face.destroy();
      if (this._previewSubId && this._previewOpts
          && typeof MediaCache !== 'undefined' && MediaCache.cancel) {
        try { MediaCache.cancel(this._previewOpts, this._previewSubId); } catch (_) { /* */ }
        this._previewSubId = null;
      }
      super.cleanup();
    }
  }

  // Settle window for the preview-thumb fetch. Matches MediaLoaderUI's
  // gallery-tile debounce so video rounds and image tiles feel
  // consistent when the user scrolls past them. A round that lingers
  // in the viewport longer than this triggers a single preview-size
  // `download_media` round-trip; faster scroll-bys never hit the
  // network.
  VideoRound.PREVIEW_DEBOUNCE_MS = 220;

  // ==========================================
  // MAIN MEDIA VIEWER CLASS
  // ==========================================

  class MediaViewerCore {
    constructor(options = {}) {
      this.options = {
        container: 'body',
        autoInit: true,
        enableKeyboard: true,
        enableTouch: true,
        enableZoom: true,
        enableFullscreen: true,
        enablePip: true,
        debugMode: false,
        ...options,
      };

      this.isActive = false;
      this.mediaItems = [];
      this.currentIndex = 0;
      this.isGalleryMode = false;
      this.currentGallery = null;
      // `cache_key` of the media currently mounted in the lightbox.
      // Closing the viewer or navigating to another slide fires
      // `cancel_download` for it so the backend stops streaming the
      // bytes the user is no longer watching.
      this._activeCacheKey = null;

      if (this.options.autoInit) this.init();
    }

    init() {
      if (isInitialized) return console.warn('MediaViewer already initialized'), this;

      $container = $(this.options.container);
      if (!$container.length) return console.error('Container not found'), this;

      this.createViewerHTML();
      this.bindEvents();
      this.initializeComponents();

      isInitialized = true;
      activeInstance = this;
      return this;
    }

    createViewerHTML() {
      const html = `
        <div class="media-viewer">
          <div class="media-viewer-overlay"></div>
          <div class="media-viewer-container">
            <div class="media-content"></div>
            <div class="zoom-controls" style="display: none;">
              <button class="zoom-btn zoom-in">${CONFIG.ICONS.ZOOM_IN}</button>
              <button class="zoom-btn zoom-out">${CONFIG.ICONS.ZOOM_OUT}</button>
              <button class="zoom-btn zoom-reset">${CONFIG.ICONS.ZOOM_RESET}</button>
            </div>
          </div>
          <div class="gallery-slider-controls" style="display: none;">
            <button class="gallery-prev-btn">${CONFIG.ICONS.PREV}</button>
            <button class="gallery-next-btn">${CONFIG.ICONS.NEXT}</button>
          </div>
          <div class="gallery-counter" style="display: none;">1/1</div>
          <button class="close-btn">${CONFIG.ICONS.CLOSE}</button>
          <div class="media-controls" style="display: none;">
            <button class="prev-btn">${CONFIG.ICONS.PREV}</button>
            <button class="next-btn">${CONFIG.ICONS.NEXT}</button>
            <button class="fullscreen-btn">${CONFIG.ICONS.FULLSCREEN}</button>
          </div>
        </div>
      `;

      if (!$container.find('.media-viewer').length) $container.append(html);

      // Cache elements
      this.$viewer = $container.find('.media-viewer');
      this.$overlay = this.$viewer.find('.media-viewer-overlay');
      this.$content = this.$viewer.find('.media-content');
      this.$closeBtn = this.$viewer.find('.close-btn');
      this.$controls = this.$viewer.find('.media-controls');
      this.$zoomControls = this.$viewer.find('.zoom-controls');
      this.$galleryControls = this.$viewer.find('.gallery-slider-controls');
      this.$galleryCounter = this.$viewer.find('.gallery-counter');
    }

    bindEvents() {
      // Close and navigation
      this.$closeBtn.on('click', () => this.close());
      this.$overlay.on('click', () => this.close());

      this.$controls.find('.prev-btn').on('click', () => this.prev());
      this.$controls.find('.next-btn').on('click', () => this.next());
      this.$controls.find('.fullscreen-btn').on('click', () => this.toggleFullscreen());

      this.$galleryControls.find('.gallery-prev-btn').on('click', () => this.prev());
      this.$galleryControls.find('.gallery-next-btn').on('click', () => this.next());

      // Zoom controls
      this.$zoomControls.find('.zoom-in').on('click', () => this.zoomIn());
      this.$zoomControls.find('.zoom-out').on('click', () => this.zoomOut());
      this.$zoomControls.find('.zoom-reset').on('click', () => this.resetZoom());

      // Keyboard
      if (this.options.enableKeyboard) {
        $(document).on('keydown.mediaviewer', (e) => this.handleKeyboard(e));
      }

      $(document).on('fullscreenchange.mediaviewer', () => {
        if (!document.fullscreenElement) {
          isFullscreen = false;
          this.$viewer.removeClass(CONFIG.CLASSES.FULLSCREEN);
        }
      });

      // Gallery item clicks are driven by `MediaLoaderUI` so we can:
      //   1. Skip clicks that landed on the inner load button.
      //   2. Skip tiles that haven't been downloaded yet (`.loaded`
      //      class missing — the library would otherwise try to load
      //      a missing `data-src` and immediately show its error
      //      overlay).
      //   3. Pre-resolve every sibling tile's full-size URL through
      //      the `MediaCache` LRU so prev/next navigation works.
      // The loader calls `viewer.openGallery($gallery, index)` /
      // `viewer.openSingleItem($item)` on the active instance once
      // those preconditions are met.

      // PiP handling
      $(document).on('enterpictureinpicture', (e) => {
        isPipActive = true;
        currentVideoElement = e.target;
        e.target.setAttribute('data-pip-active', 'true');

        const pipClickHandler = (event) => {
          if (isPipActive) {
            event.preventDefault();
            event.stopPropagation();
            this.handlePipClick(e.target);
          }
        };

        e.target.addEventListener('click', pipClickHandler);
        e.target.addEventListener(
          'leavepictureinpicture',
          () => {
            e.target.removeEventListener('click', pipClickHandler);
            e.target.removeAttribute('data-pip-active');
            isPipActive = false;
          },
          { once: true }
        );
      });
    }

    initializeComponents() {
      this.initializeIn($container);
      MediaLoader.initializeAll($container);
    }

    /**
     * Scan `root` for inline media players (voice / audio / video-note)
     * and instantiate their controllers. Idempotent — already-tracked
     * elements are skipped, so callers can fire-and-forget after
     * mutations. Used by `MediaLoaderUI`'s MutationObserver to wire
     * players the moment the virtual scroller paints them.
     */
    initializeIn(root) {
      const $root = root && root.jquery ? root : $(root);
      if (!$root || !$root.length) return;

      const wire = (element, ctor) => {
        if (!element || activeComponents.has(element)) return;
        try { activeComponents.set(element, new ctor(element)); } catch (error) {
          console.warn('Inline player init failed:', error);
        }
      };
      // What is said in it can be read (js/voice).
      const transcribable = (element) => {
        if (typeof VoiceTranscripts !== 'undefined') VoiceTranscripts.mount(element);
      };
      $root.find(CONFIG.SELECTORS.VOICE_MESSAGE).each((_, el) => { wire(el, VoiceMessage); transcribable(el); });
      $root.find('audio-message').each((_, el) => wire(el, AudioMessage));
      $root.find(CONFIG.SELECTORS.VIDEO_ROUND).each((_, el) => { wire(el, VideoRound); transcribable(el); });
      $root.find('file-card').each((_, el) => wire(el, FileCard));
    }

    /**
     * Drop the controller bound to an inline player element. The
     * MutationObserver routes here when the virtual scroller evicts
     * a section so we stop pulling bytes the user can't see.
     */
    teardownIn(root) {
      const $root = root && root.jquery ? root : $(root);
      if (!$root || !$root.length) return;
      const collect = (selector) => {
        $root.find(selector).each((_, el) => {
          const comp = activeComponents.get(el);
          if (comp && typeof comp.cleanup === 'function') {
            try { comp.cleanup(); } catch (_) { /* */ }
          }
          activeComponents.delete(el);
        });
      };
      collect(CONFIG.SELECTORS.VOICE_MESSAGE);
      collect('audio-message');
      collect(CONFIG.SELECTORS.VIDEO_ROUND);
      collect('file-card');
    }

    /**
     * Open a single media item in the lightbox.
     *
     * `prebuilt` is an optional descriptor produced by
     * `MediaLoaderUI.buildViewerItem` that carries a `getFull`
     * resolver — when present the lightbox first paints the preview
     * thumbnail (cheap, already in cache) and then swaps in the
     * original-quality bytes the moment `getFull()` settles.
     * Without `prebuilt` we fall back to the legacy `data-src`
     * lookup so older callers keep working.
     */
    openSingleItem($item, prebuilt = null) {
      this.closePictureInPicture();

      const item = prebuilt || {
        src: $item.data('src'),
        type: $item.data('type') || 'photo',
        element: $item,
      };
      this.mediaItems = [item];
      this.currentIndex = 0;
      this.isGalleryMode = false;
      this.currentGallery = null;

      this.$galleryCounter.hide();
      this.$galleryControls.hide();
      this.show();
      this.loadCurrentMedia();
    }

    /**
     * Open a gallery in the lightbox.
     *
     * `prebuilt` is an optional array of descriptors (one per gallery
     * tile) produced by `MediaLoaderUI.buildViewerItem`. Each entry
     * carries the preview src, the media type, and a `getFull`
     * resolver — see `loadImage`/`loadVideo` for how the swap-in is
     * staged. Without `prebuilt` the lightbox reads `data-src` /
     * `data-media-type` straight off the DOM, but those URLs are
     * preview-quality so the experience is degraded.
     */
    openGallery($gallery, startIndex = 0, prebuilt = null) {
      this.closePictureInPicture();

      if (Array.isArray(prebuilt) && prebuilt.length) {
        this.mediaItems = prebuilt;
      } else {
        const $items = $gallery.find(CONFIG.SELECTORS.IMAGE_GALLERY_ITEM);
        this.mediaItems = $items
          .map((i, el) => {
            const $item = $(el);
            return { src: $item.data('src'), type: $item.data('media-type') || 'photo', element: $item };
          })
          .get();
      }

      this.currentIndex = startIndex;
      this.isGalleryMode = true;
      this.currentGallery = $gallery;

      this.show();
      this.loadCurrentMedia();
      this.updateGalleryControls();
    }

    show() {
      this.isActive = true;
      this.$viewer.removeClass(CONFIG.CLASSES.HIDDEN).addClass(CONFIG.CLASSES.ACTIVE);
      this.pauseAllMedia();
      $('body').css('overflow', 'hidden');
    }

    close() {
      this.isActive = false;
      this.$viewer.removeClass(CONFIG.CLASSES.ACTIVE).addClass(CONFIG.CLASSES.HIDDEN);
      this.resetState();
      // Empty the content first so any mounted `<video>` is detached
      // (the browser stops issuing Range requests on `emptied`).
      // The explicit cancel below tears the backend stream down too.
      this.$content.empty();
      this._activeFullToken = (this._activeFullToken || 0) + 1;
      this._releaseActiveStream();
      $('body').css('overflow', '');

      // Resume any GIF tiles that `show()` paused. They are looping
      // animated images, conceptually closer to `<img>` than `<video>`,
      // so the chat surface expects them running at all times.
      $container.find('video.gallery-video').each((_, video) => {
        if (video.paused && video.loop) {
          const promise = video.play();
          if (promise && typeof promise.catch === 'function') {
            promise.catch(() => { /* autoplay block — visible frame is fine */ });
          }
        }
      });
    }

    loadCurrentMedia() {
      const media = this.mediaItems[this.currentIndex];
      if (!media) return;

      // Drop any in-flight full-quality wait from a previous slide so
      // a late-arriving entry doesn't paint into the new item.
      this._activeFullToken = (this._activeFullToken || 0) + 1;

      // Releasing the previous slide's backend stream is essential —
      // a long-running video the user just navigated away from would
      // otherwise keep its lazy-range proxy alive on the server.
      this._releaseActiveStream();

      this.$content.empty();
      const isVideo =
        media.type === 'video'
        || media.type === 'gif'
        || media.type === 'video_note'
        || media.type === 'video-round';
      isVideo ? this.loadVideo(media) : this.loadImage(media);
      this.updateControls();
    }

    /**
     * Cancel the upstream stream attached to the currently-mounted
     * media. Fires `cancel_download(cache_key)` and drops the local
     * cache entry, so the next attach for the same descriptor issues
     * a fresh `download_media` call.
     *
     * Skipped when an inline element in the chat surface (e.g. an
     * autoplaying GIF tile via `video.gallery-video`) is still using
     * the same backend URL — cancelling the stream there would 404
     * the next Range request the looping element issues and the
     * chat surface would visibly freeze.
     *
     * Idempotent: safe to call multiple times, safe to call when no
     * stream is active.
     */
    _releaseActiveStream() {
      const cacheKey = this._activeCacheKey;
      this._activeCacheKey = null;
      if (!cacheKey) return;
      // Any inline `<video>` / `<img>` currently pointing at the same
      // cache URL is a live consumer of the stream — leave it alone.
      // Match by substring because the backend URL embeds the cache
      // key verbatim (`/media/<cache_key>`).
      const escaped = cacheKey.replace(/"/g, '\\"');
      const stillInUse =
        document.querySelector(`video[src*="${escaped}"], img[src*="${escaped}"]`);
      if (stillInUse) return;
      if (typeof MediaCache !== 'undefined' && typeof MediaCache.cancelByCacheKey === 'function') {
        try { MediaCache.cancelByCacheKey(cacheKey); } catch (_) { /* */ }
      }
    }

    /**
     * Paint a soft placeholder sized to the original media aspect
     * ratio, with the Telegram stripped-JPEG (`inlineThumbUrl`) or
     * the small preview thumb rendered as a blurred backdrop.
     *
     * Used as the visual anchor while the real `<img>` is decoding
     * or the `<video>` is fetching its first frame — there is no
     * spinner and no progress bar by design: a fade is enough,
     * additional chrome only feels noisy. The mid-stream buffer
     * spinner inside `<video>` controls (`bindVideoEvents`) handles
     * later stalls.
     *
     * Returns the placeholder so callers can detach it after the
     * real content is ready.
     */
    _paintPlaceholder(media) {
      const $frame = $('<div class="media-frame" aria-hidden="true"></div>');
      // Always emit an inline aspect-ratio. Without one the frame
      // collapses to height 0 (its children are absolutely positioned
      // and `width: 100%` resolves through a flex parent that has no
      // intrinsic width either). 16:9 is a safe default for video;
      // chat photos almost always come back with concrete dimensions.
      const w = (Number.isFinite(media.width) && media.width > 0) ? media.width : 16;
      const h = (Number.isFinite(media.height) && media.height > 0) ? media.height : 9;
      $frame.css('aspect-ratio', `${w} / ${h}`);

      const blurSrc = media.inlineThumbUrl || media.src || null;
      if (blurSrc) {
        const $blur = $('<img class="media-frame-blur" alt="">').attr('src', blurSrc);
        $frame.append($blur);
      }

      this.$content.append($frame);
      return $frame;
    }

    /**
     * Render an image. The lightbox first paints a blurred placeholder
     * sized to the original aspect ratio (so layout never shifts),
     * pre-decodes the full-quality URL off-screen, and then atomically
     * swaps the placeholder for a `.media-stage` that holds both the
     * `<img>` (in normal flow, defines size) and the blur (absolute,
     * full-bleed) — image fades in, blur fades out as a true crossfade,
     * with no flex side-by-side layout glitch.
     */
    loadImage(media) {
      const token = this._activeFullToken;
      const $placeholder = this._paintPlaceholder(media);

      const mountImage = (src) => {
        if (token !== this._activeFullToken) return;
        if (!src) { this.showError(media); return; }
        // Pre-decode so the swap from blur → final image is a single
        // paint with no flash of an empty `<img>`. Any synchronous
        // failure inside the swap (DOM op, jQuery wrapping, zoom
        // bind) is caught here so the placeholder can't get stuck.
        const probe = new Image();
        probe.onload = () => {
          if (token !== this._activeFullToken) return;
          try {
            const $stage = $('<div class="media-stage"></div>');
            const $img = $('<img class="media-image">').attr({ alt: 'Media image', src });
            if (this.options.enableZoom) {
              this.initializeImageZoom($img);
              this.$zoomControls.show();
            }
            $img.on('error', () => this.showError(media));
            $stage.append($img);

            // Carry the placeholder's blur over as a cover stacked
            // above the image. Atomic `replaceWith` removes the
            // placeholder and inserts the stage in one DOM op, so
            // there is never a window where both occupy the flex flow.
            let $blurCover = null;
            if ($placeholder && $placeholder.length) {
              $blurCover = $placeholder.find('.media-frame-blur').detach();
              if ($blurCover && $blurCover.length) {
                $blurCover.removeClass('media-frame-blur').addClass('media-stage-blur');
                $stage.append($blurCover);
              }
              $placeholder.replaceWith($stage);
            } else {
              this.$content.append($stage);
            }

            // Fade-in: rAF lets the initial opacity:0 commit before
            // we toggle to the visible state, so the transition runs.
            requestAnimationFrame(() => {
              if (token !== this._activeFullToken) return;
              $img.addClass('media-shown');
              if ($blurCover && $blurCover.length) {
                $blurCover.addClass('media-stage-blur-hidden');
                setTimeout(() => $blurCover.remove(), 360);
              }
            });
          } catch (error) {
            console.warn('Image swap-in failed:', error);
            this.showError(media);
          }
        };
        probe.onerror = () => {
          if (token === this._activeFullToken) this.showError(media);
        };
        probe.src = src;
      };

      // Legacy path: caller already pointed `media.src` at a final
      // (full-quality) URL and there's nothing further to fetch.
      if (typeof media.getFull !== 'function') {
        if (media.src) {
          mountImage(media.src);
        } else {
          this.showError(media);
        }
        return;
      }

      Promise.resolve()
        .then(() => media.getFull())
        .then((entry) => {
          if (token !== this._activeFullToken) return;
          if (!entry || !entry.url) {
            this.showError(media);
            return;
          }
          // Track the active stream so close / navigation can release
          // it via `cancel_download` (see `_releaseActiveStream`).
          this._activeCacheKey = entry.cacheKey || null;
          mountImage(entry.url);
        })
        .catch((error) => {
          if (token !== this._activeFullToken) return;
          if (error && error.cancelled) return;
          console.warn('Full-quality fetch failed:', error);
          this.showError(media);
        });
    }

    /**
     * Render a video.
     *
     * The backend exposes the file as a same-origin HTTP URL with
     * `Accept-Ranges: bytes` support — `<video>` consumes that URL
     * natively. The browser issues Range requests as the playhead
     * advances, grows `video.buffered` as bytes arrive, and seeks
     * anywhere in `[0, duration]` by re-issuing a Range at the new
     * offset. No MSE / mp4box scaffolding is needed.
     *
     * Visual flow:
     *   1. Paint the blurred placeholder at the original aspect ratio
     *      (instant, no spinner, no progress bar).
     *   2. Once `getFull()` resolves with the URL, mount `<video>` and
     *      keep the blur on top of it as a soft cover.
     *   3. When the decoder produces its first frame, fade the blur
     *      out — the swap from "loading" to "playing" is a single
     *      crossfade with no jolt to black.
     *
     * Mid-stream waits (decoder buffer drained, seek into unbuffered
     * region) are handled by the buffer spinner inside the player
     * controls (`bindVideoEvents`), independently of this initial
     * crossfade.
     */
    loadVideo(media) {
      const token = this._activeFullToken;
      this.$zoomControls.hide();
      const $placeholder = this._paintPlaceholder(media);

      // Legacy path — caller already supplied a final URL.
      if (typeof media.getFull !== 'function') {
        if (media.src) {
          this._renderVideoElement(media, media.src, token, $placeholder);
        } else {
          this.showError(media);
        }
        return;
      }

      Promise.resolve()
        .then(() => media.getFull())
        .then((entry) => {
          if (token !== this._activeFullToken) return;
          if (!entry || !entry.url) {
            this.showError(media);
            return;
          }
          // Track the active stream so close / navigation can release
          // it via `cancel_download` (see `_releaseActiveStream`).
          this._activeCacheKey = entry.cacheKey || null;
          this._renderVideoElement(media, entry.url, token, $placeholder);
        })
        .catch((error) => {
          if (token !== this._activeFullToken) return;
          if (error && error.cancelled) return;
          console.warn('Video URL fetch failed:', error);
          this.showError(media);
        });
    }

    /**
     * Mount a `<video>` element pointing at the backend's HTTP media
     * URL. The browser drives the byte pipeline natively via Range
     * requests against `src`; we only own the controls and the
     * play-state UI.
     *
     * `preload="metadata"` keeps the upfront fetch bounded to the
     * MP4 moov box (~hundreds of KB at most). Real frames are pulled
     * progressively as the playhead advances — exactly the lazy
     * pattern the backend's Range proxy is built for. Seeking into
     * an unbuffered region issues a fresh Range at the new offset,
     * so jumping to minute 30 of a long video does *not* backfill
     * minutes 0..30.
     *
     * The blurred placeholder is moved inside the video container
     * and stacked above the `<video>` so the user never sees the
     * black metadata-loading state. `loadeddata`/`canplay` fades the
     * blur out, revealing the first decoded frame underneath.
     */
    _renderVideoElement(media, src, token, $placeholder) {
      if (token !== this._activeFullToken) return;
      if (!src) { this.showError(media); return; }
      const isGif = media && media.type === 'gif';
      const isRound = media && (media.type === 'video_note' || media.type === 'video-round');
      try {
        // No `autoplay` attribute — its internal play() Promise
        // can't be caught from JS, so an AbortError fires when the
        // user closes the lightbox before the play settles. We start
        // playback ourselves via `utils.safePlay`, which opens the
        // first Range request on demand.
        const $video = $('<video>').attr({ src, preload: 'metadata' });
        if (isGif) {
          // GIFs have no audio track and conceptually represent an
          // animated image — autoplay forever, no controls, no
          // playhead. Building the regular controls bar would only
          // confuse the user.
          $video.attr({ loop: 'loop', muted: 'muted', playsinline: 'playsinline' });
          $video[0].muted = true;
        }
        if (isRound) {
          // Round videos play with audio in the lightbox.
          $video.attr({ playsinline: 'playsinline' });
        }
        const $container = isGif
          ? $('<div class="video-container video-container-gif"></div>').append($video)
          : this.createVideoControls($video[0]);

        // Pin the container to the original aspect ratio while the
        // metadata round-trip is in flight. Without this the `<video>`
        // element falls back to its default 300×150 box, the container
        // shrinks to match, and the blur cover collapses with it —
        // visible as a small panel snapping to size when the first
        // frame paints. Once the decoder reports intrinsic dimensions
        // the inline ratio still matches and the layout is stable.
        const w = (Number.isFinite(media.width) && media.width > 0) ? media.width : 16;
        const h = (Number.isFinite(media.height) && media.height > 0) ? media.height : 9;
        $container.css({ 'aspect-ratio': `${w} / ${h}`, width: 'min(96vw, 1100px)' });

        // Reuse the placeholder's blur as a soft cover sitting above
        // the `<video>`. The video element renders black until the
        // first frame is decoded; the blur hides that gap so the
        // transition feels like a single crossfade.
        let $blurCover = null;
        if ($placeholder && $placeholder.length) {
          $blurCover = $placeholder.find('.media-frame-blur').detach();
          $placeholder.remove();
        }

        this.$content.empty();
        this.$content.append($container);
        if ($blurCover && $blurCover.length) {
          $blurCover.removeClass('media-frame-blur').addClass('video-frame-blur');
          $container.append($blurCover);
        }

        const fadeBlurOut = () => {
          if (!$blurCover || !$blurCover.length) return;
          const node = $blurCover;
          $blurCover = null;
          node.addClass('video-frame-blur-hidden');
          setTimeout(() => node.remove(), 360);
        };
        // First decoded frame is the cue to drop the blur. `loadeddata`
        // is the canonical event; `playing` covers browsers that
        // delay the data event until the first decode.
        $video.one('loadeddata canplay playing', fadeBlurOut);

        utils.safePlay($video[0], $container.find('.center-play-btn'));
      } catch (error) {
        console.warn('Video swap-in failed:', error);
        this.showError(media);
      }
    }

    showError(media) {
      const $overlay = utils.createErrorOverlay(media.type).addClass('show');
      // Bind the retry handler *before* adding to the DOM. Use a
      // direct DOM addEventListener — `.html($overlay)` was previously
      // serialising the jQuery wrapper into a string, dropping any
      // jQuery-attached `.on('click')` handler. The plain listener
      // survives the empty + append round-trip.
      const $btn = $overlay.find('.media-retry-btn');
      const onRetry = (e) => {
        if (e) e.stopPropagation();
        $overlay.remove();
        // Drop the cached blob for this descriptor so retry forces a
        // fresh `download_media` call. Useful when an earlier attempt
        // left a corrupt entry behind (e.g. truncated chunk bytes).
        if (media && typeof media.forgetFull === 'function') {
          try { media.forgetFull(); } catch (_) { /* */ }
        }
        const isVideo = media && (
          media.type === 'video'
          || media.type === 'gif'
          || media.type === 'video_note'
          || media.type === 'video-round'
        );
        isVideo ? this.loadVideo(media) : this.loadImage(media);
      };
      if ($btn.length) $btn[0].addEventListener('click', onRetry);
      // `empty().append()` (rather than `.html()`) keeps the handler
      // bound to the same DOM node we attached it to.
      this.$content.empty().append($overlay);
    }

    // Image zoom functionality
    initializeImageZoom($img) {
      scale = 1;
      dragOffsetX = dragOffsetY = 0;
      isDragging = false;
      $img.addClass('zoomable');
      this.updateImageTransform($img);

      $img
        .on('dblclick', (e) => {
          scale > 1 ? this.resetZoom() : this.zoomImage($img, CONFIG.ZOOM.STEP * 3, e.clientX, e.clientY);
        })
        .on('wheel', (e) => {
          e.preventDefault();
          const delta = e.originalEvent.deltaY || e.originalEvent.wheelDelta;
          const zoomAmount = delta > 0 ? -CONFIG.ZOOM.STEP : CONFIG.ZOOM.STEP;
          this.zoomImage($img, zoomAmount, e.clientX, e.clientY);
        })
        .on('mousedown', (e) => {
          if (scale > 1) {
            e.preventDefault();
            isDragging = true;
            lastMouseX = e.clientX;
            lastMouseY = e.clientY;
            $img.css('cursor', 'grabbing');

            $(document)
              .on('mousemove.imageDrag', (e) => this.handleImageMouseMove(e))
              .on('mouseup.imageDrag mouseleave.imageDrag', () => {
                isDragging = false;
                $img.css('cursor', scale > 1 ? 'grab' : 'default');
                $(document).off('mousemove.imageDrag mouseup.imageDrag mouseleave.imageDrag');
              });
          }
        })
        .on('contextmenu', (e) => scale > 1 && e.preventDefault());
    }

    zoomImage($img, zoomAmount, centerX, centerY) {
      const oldScale = scale;
      scale = Math.max(CONFIG.ZOOM.MIN_SCALE, Math.min(CONFIG.ZOOM.MAX_SCALE, scale + zoomAmount));

      if (scale !== oldScale) {
        const rect = $img[0].getBoundingClientRect();
        const imgCenterX = rect.left + rect.width / 2;
        const imgCenterY = rect.top + rect.height / 2;
        const offsetX = centerX - imgCenterX;
        const offsetY = centerY - imgCenterY;
        const scaleRatio = scale / oldScale;

        dragOffsetX = dragOffsetX - offsetX * (scaleRatio - 1);
        dragOffsetY = dragOffsetY - offsetY * (scaleRatio - 1);

        this.updateImageTransform($img, true);
        $img.css('cursor', scale > 1 ? 'grab' : 'default');
      }

      if (scale === CONFIG.ZOOM.MIN_SCALE) this.resetZoom();
    }

    updateImageTransform($img, smooth = true) {
      const containerWidth = this.$content.width();
      const containerHeight = this.$content.height();
      const imgWidth = $img.width() * scale;
      const imgHeight = $img.height() * scale;

      const maxDragX = Math.max(0, (imgWidth - containerWidth) / 2);
      const maxDragY = Math.max(0, (imgHeight - containerHeight) / 2);

      dragOffsetX = Math.max(-maxDragX, Math.min(maxDragX, dragOffsetX));
      dragOffsetY = Math.max(-maxDragY, Math.min(maxDragY, dragOffsetY));

      $img.css({
        transform: `translate(${dragOffsetX}px, ${dragOffsetY}px) scale(${scale})`,
        transition: smooth && !isDragging ? 'transform 0.2s ease' : 'none',
        'transform-origin': 'center center',
      });
    }

    zoomIn() {
      const $img = this.$content.find('img');
      if ($img.length) this.zoomImage($img, CONFIG.ZOOM.STEP, 0, 0);
    }
    zoomOut() {
      const $img = this.$content.find('img');
      if ($img.length) this.zoomImage($img, -CONFIG.ZOOM.STEP, 0, 0);
    }

    resetZoom() {
      scale = 1;
      dragOffsetX = dragOffsetY = 0;
      isDragging = false;
      const $img = this.$content.find('img');
      if ($img.length) {
        this.updateImageTransform($img, true);
        $img.css('cursor', 'default');
      }
    }

    handleImageMouseMove(e) {
      if (!isDragging) return;
      dragOffsetX += e.clientX - lastMouseX;
      dragOffsetY += e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      const $img = this.$content.find('img');
      if ($img.length) this.updateImageTransform($img, false);
    }

    // Video controls creation (simplified)
    createVideoControls(videoElement) {
      const $video = $(videoElement);
      const $container = $('<div>').addClass('video-container');
      const $centerPlay = $('<div>')
        .addClass('center-play-btn')
        .attr({ tabindex: '0', role: 'button', 'aria-label': 'Play video' })
        .html(CONFIG.ICONS.PLAY)
        .hide();
      // Buffering spinner — shown while the video is in `waiting` /
      // `stalled` / seeking-to-unbuffered states. Replaces the
      // centre play button so the user understands the pause is
      // network-bound, not user-initiated. Same visual language as
      // the loading frame so the swap from "downloading" to "playing
      // but buffering" feels continuous.
      const $bufferSpinner = $(
        '<div class="video-buffer-spinner" aria-hidden="true">'
        + '  <svg viewBox="0 0 50 50">'
        + '    <circle class="track" cx="25" cy="25" r="20" fill="none" stroke-width="3"/>'
        + '    <circle class="arc"   cx="25" cy="25" r="20" fill="none" stroke-width="3" stroke-linecap="round"/>'
        + '  </svg>'
        + '</div>'
      ).hide();

      const $controls = $('<div>').addClass('video-controls');
      // Three layered bars inside `progress-container`:
      //   - `.buffer-bar`   — buffered byte range (browser-reported).
      //   - `.progress-bar` — playhead position.
      // Same `--progress` custom property pattern; the buffer bar's
      // colour is dimmer so the playhead stays the visual focus.
      const $progress = $('<div>').addClass('progress-container').append(
        $('<div>').addClass('buffer-bar'),
        $('<div>').addClass('progress-bar')
      );
      const $controlsRow = $('<div>').addClass('controls-row');

      const $leftControls = $('<div>').addClass('left-controls');
      const $playPause = $('<button>').addClass('video-control-btn play-pause-btn').html(CONFIG.ICONS.PLAY);
      const $timeDisplay = $('<span>').addClass('time-display').text('0:00 / 0:00');
      $leftControls.append($playPause, $timeDisplay);

      const $rightControls = $('<div>').addClass('right-controls');
      const $volume = this.createVolumeControls();
      const $pip = $('<button>')
        .addClass('video-control-btn pip-btn')
        .html(
          `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M8 3H5C3.89543 3 3 3.89543 3 5V19C3 20.1046 3.89543 21 5 21H19C20.1046 21 21 20.1046 21 19V16M11 11H21V3H11V11Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
        );
      const $fullscreen = $('<button>').addClass('video-control-btn fullscreen-btn').html(CONFIG.ICONS.FULLSCREEN);
      $rightControls.append($volume, $pip, $fullscreen);

      $controlsRow.append($leftControls, $rightControls);
      $controls.append($progress, $controlsRow);
      $container.append($video, $centerPlay, $bufferSpinner, $controls);

      this.bindVideoEvents(
        $video, $centerPlay, $playPause, $timeDisplay,
        $progress, $pip, $fullscreen, $container, $bufferSpinner
      );
      return $container;
    }

    createVolumeControls() {
      const $volumeContainer = $('<div>').addClass('volume-container');
      const $volumeBtn = $('<button>')
        .addClass('video-control-btn volume-btn')
        .html(
          `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M15.54 8.46C16.4774 9.39764 17.0039 10.6692 17.0039 12C17.0039 13.3308 16.4774 14.6024 15.54 15.54" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`
        );
      const $volumeSliderContainer = $('<div>').addClass('volume-slider-container');
      const $volumeProgress = $('<div>')
        .addClass('volume-progress')
        .append($('<div>').addClass('volume-progress-bar').css('--progress', 1));
      const $volumeSlider = $('<input>')
        .attr({ type: 'range', min: 0, max: 1, step: 0.1, value: 1 })
        .addClass('volume-slider');

      $volumeSliderContainer.append($volumeProgress, $volumeSlider);
      $volumeContainer.append($volumeBtn, $volumeSliderContainer);
      return $volumeContainer;
    }

    bindVideoEvents(
      $video, $centerPlay, $playPause, $timeDisplay,
      $progress, $pip, $fullscreen, $container, $bufferSpinner
    ) {
      let isDraggingProgress = false;
      const video = $video[0];
      const $bufferBar = $progress.find('.buffer-bar');

      // `userPaused` reflects an EXPLICIT user pause action (click on
      // play/pause button, click on video element while playing,
      // space key). It is the single source of truth for "should the
      // centre play button be visible". The DOM `pause` event also
      // fires when the decoder runs out of data — that case keeps
      // `userPaused` false, so the spinner shows instead of the
      // centre play button.
      let userPaused = false;

      const showSpinner = () => {
        if ($bufferSpinner) $bufferSpinner.show();
        $centerPlay.hide();
      };
      const hideSpinner = () => {
        if ($bufferSpinner) $bufferSpinner.hide();
      };

      const renderPlaying = () => {
        hideSpinner();
        $playPause.html(CONFIG.ICONS.PAUSE);
        $centerPlay.hide();
        startProgressTicker();
      };
      const renderUserPaused = () => {
        hideSpinner();
        $playPause.html(CONFIG.ICONS.PLAY);
        $centerPlay.show();
        stopProgressTicker();
      };
      const renderBuffering = () => {
        // Decoder is paused waiting for bytes — replace the centre
        // play button with the spinner so the user reads the freeze
        // as "still loading", not "I clicked pause". The inline
        // play/pause button mirrors the actual media state (PLAY
        // glyph) so a deliberate click still resumes playback.
        $playPause.html(CONFIG.ICONS.PLAY);
        showSpinner();
        stopProgressTicker();
      };
      const renderEnded = () => {
        hideSpinner();
        $playPause.html(CONFIG.ICONS.RESTART);
        $centerPlay.show();
        stopProgressTicker();
      };

      // rAF-driven playhead repaint. The native `timeupdate` event
      // fires at irregular 4–6Hz, which is fine for the time text
      // but produces visible stutter on the bar — especially on
      // short clips where each tick maps to a sizeable percentage
      // jump. Reading `currentTime` once per animation frame lets
      // the browser interpolate the playhead position smoothly and
      // keeps the bar locked to display refresh rate. The CSS
      // transition on `.progress-bar` is suppressed via the
      // `.is-playing` class while the ticker is active so frame
      // updates don't queue successive 80ms transitions.
      let progressFrame = null;
      const stopProgressTicker = () => {
        if (progressFrame) {
          cancelAnimationFrame(progressFrame);
          progressFrame = null;
        }
        $progress.removeClass('is-playing');
      };
      const startProgressTicker = () => {
        stopProgressTicker();
        $progress.addClass('is-playing');
        const step = () => {
          if (!video || video.paused || video.ended) {
            progressFrame = null;
            $progress.removeClass('is-playing');
            return;
          }
          if (!isDraggingProgress) {
            const dur = video.duration;
            if (Number.isFinite(dur) && dur > 0) {
              $progress.find('.progress-bar').css('--progress', video.currentTime / dur);
              $timeDisplay.text(`${utils.formatTime(video.currentTime)} / ${utils.formatTime(dur)}`);
            }
          }
          progressFrame = requestAnimationFrame(step);
        };
        progressFrame = requestAnimationFrame(step);
      };

      // Buffered-range bar — the playable region around the playhead,
      // sourced from `video.buffered`. The browser populates that
      // range as Range responses land, so the bar grows naturally
      // without any external feed.
      const updateBufferBar = () => {
        if (!$bufferBar.length) return;
        const dur = video.duration;
        if (!Number.isFinite(dur) || dur <= 0) {
          $bufferBar.css('--progress', 0);
          return;
        }
        let end = 0;
        try {
          const ranges = video.buffered;
          if (ranges && ranges.length) {
            for (let i = 0; i < ranges.length; i++) {
              const s = ranges.start(i);
              const e = ranges.end(i);
              if (video.currentTime >= s - 0.25 && video.currentTime <= e + 0.25) {
                end = e;
                break;
              }
              if (e > end) end = e;
            }
          }
        } catch (_) { /* */ }
        $bufferBar.css('--progress', Math.max(0, Math.min(1, end / dur)));
      };

      const togglePlay = () => {
        if (video.ended) {
          userPaused = false;
          try { video.currentTime = 0; } catch (_) { /* */ }
          renderPlaying();
          utils.safePlay(video, $centerPlay);
          return;
        }
        if (video.paused) {
          userPaused = false;
          // Optimistically render playing — the `play`/`playing` event
          // will reaffirm. If the decoder is still buffering it'll
          // hand off to `renderBuffering` via the `waiting` event.
          renderPlaying();
          utils.safePlay(video, $centerPlay);
        } else {
          userPaused = true;
          video.pause();
          renderUserPaused();
        }
      };
      // Stash the toggler on the container so the keyboard handler
      // (lives outside this closure) can drive the same code path,
      // keeping `userPaused` consistent with the click flow.
      $container[0]._togglePlay = togglePlay;

      $centerPlay.on('click keydown', (e) => {
        if (e.type === 'click' || [13, 32].includes(e.keyCode)) {
          e.preventDefault();
          // Centre button is only meaningful in paused/ended states.
          // Calling `togglePlay` here is idempotent for the playing
          // case (it would pause), so guard against accidental clicks
          // while the spinner happens to overlap the click target.
          if (video.paused || video.ended) togglePlay();
        }
      });

      $playPause.on('click', togglePlay);
      $video
        .on('click', (e) => {
          e.stopPropagation();
          togglePlay();
        })
        .on('dblclick', (e) => {
          e.stopPropagation();
          this.toggleVideoFullscreen($container[0]);
        })
        .on('contextmenu', (e) => e.preventDefault());

      // Track whether the video ever managed to surface usable data.
      // Used by the error handler below to distinguish a genuine
      // codec / source failure (no data ever decoded) from transient
      // hiccups during scrubbing or autoplay throttling, which fire
      // `error` in some browsers but recover on the next frame.
      let hasLoadedData = false;

      // Video events
      $video
        .on('loadeddata loadedmetadata canplay canplaythrough', () => {
          hasLoadedData = true;
          updateBufferBar();
          // Decoder has confirmed enough data to play — if the user
          // hasn't paused, ensure the playing UI is settled. Catches
          // the rare browser path where `playing` doesn't fire after
          // a buffer-empty → buffer-refilled transition.
          if (!userPaused && !video.paused && !video.ended) renderPlaying();
        })
        .on('progress', updateBufferBar)
        .on('play playing', () => {
          hasLoadedData = true;
          renderPlaying();
        })
        .on('pause', () => {
          if (video.ended) return;
          if (userPaused) {
            renderUserPaused();
          } else {
            // The browser paused playback because the decoder ran out
            // of data (MSE buffer drained, or the blob source's read
            // stalled). Surface a spinner — the centre play button
            // would lie about why the video is frozen.
            renderBuffering();
          }
        })
        .on('waiting stalled', () => {
          // Decoder explicitly signalled it's starved. Always show the
          // spinner unless the user has deliberately paused.
          if (!userPaused) renderBuffering();
        })
        .on('seeking', () => {
          // Seeking into an unbuffered region: the browser will fire
          // `waiting` once playback can't continue. Pre-arm the
          // spinner so the user sees motion immediately rather than
          // waiting for the decoder transition.
          if (!userPaused) renderBuffering();
        })
        .on('seeked', () => {
          updateBufferBar();
          if (!userPaused && video.paused && !video.ended) {
            // After a successful seek the browser sometimes leaves
            // the element paused; resume playback to honour the
            // pre-seek intent.
            utils.safePlay(video, $centerPlay);
          }
        })
        .on('ended', () => {
          userPaused = false;
          renderEnded();
        })
        .on('timeupdate', () => {
          if (!isDraggingProgress) {
            const dur = video.duration;
            if (!Number.isFinite(dur) || dur <= 0) return;
            const progress = video.currentTime / dur;
            $progress.find('.progress-bar').css('--progress', progress);
            $timeDisplay.text(`${utils.formatTime(video.currentTime)} / ${utils.formatTime(dur)}`);
          }
          updateBufferBar();
        })
        .on('error', () => {
          // Filter the runtime media-error events. Once the video has
          // surfaced data (`loadeddata` / `play`) we treat further
          // errors as transient — typical with rapid seek scrubs that
          // briefly outpace the decoder. Replacing the player with a
          // retry overlay in that state was the source of the earlier
          // "Failed to render video" complaints.
          //
          // `MEDIA_ERR_DECODE` (3) / `MEDIA_ERR_SRC_NOT_SUPPORTED` (4)
          // before any data has been read remain terminal — the file
          // really is unplayable and we should show the retry UI.
          // We add a short grace window so a single transient error
          // during the initial autoplay→metadata race doesn't tear the
          // player down before the browser gets a chance to recover.
          const err = video.error;
          const code = err ? err.code : 0;
          if (hasLoadedData) {
            if (CONFIG && CONFIG.DEBUG) {
              console.warn('Video error (post-load, ignored):', code, err);
            }
            return;
          }
          if (code !== 3 && code !== 4) {
            // Aborted / network errors aren't terminal for a blob URL.
            if (CONFIG && CONFIG.DEBUG) {
              console.warn('Video error (non-terminal, ignored):', code, err);
            }
            return;
          }
          if (CONFIG && CONFIG.DEBUG) {
            console.warn('Video error (pre-load, awaiting grace):', code, err);
          }
          // Wait one frame and re-check `hasLoadedData`. Some browsers
          // emit an error then immediately recover with a `loadeddata`
          // when the autoplay attempt resolves; only escalate to a
          // retry overlay when no recovery happens.
          setTimeout(() => {
            if (hasLoadedData) return;
            const media = this.mediaItems[this.currentIndex];
            if (media) this.showError(media);
          }, 250);
        });

      // Progress bar
      $progress.on('mousedown', (e) => {
        isDraggingProgress = true;
        this.updateVideoProgress(e, $progress, $timeDisplay, video);
        $(document)
          .on('mousemove.progressDrag', (e) => this.updateVideoProgress(e, $progress, $timeDisplay, video))
          .on('mouseup.progressDrag', () => {
            isDraggingProgress = false;
            $(document).off('mousemove.progressDrag mouseup.progressDrag');
          });
      });

      // Volume controls
      const $volumeSlider = $container.find('.volume-slider');
      const $volumeBtn = $container.find('.volume-btn');

      $volumeSlider.on('input', () => {
        const volume = parseFloat($volumeSlider.val());
        video.volume = volume;
        $container.find('.volume-progress-bar').css('--progress', volume);
        this.updateVolumeIcon($volumeBtn, volume);
      });

      $volumeBtn.on('click', () => {
        if (video.volume > 0) {
          $video.data('previousVolume', video.volume);
          video.volume = 0;
          $volumeSlider.val(0);
          $container.find('.volume-progress-bar').css('--progress', 0);
        } else {
          const prevVol = $video.data('previousVolume') || 1;
          video.volume = prevVol;
          $volumeSlider.val(prevVol);
          $container.find('.volume-progress-bar').css('--progress', prevVol);
        }
        this.updateVolumeIcon($volumeBtn, video.volume);
      });

      // PiP and fullscreen
      $pip.on('click', () => this.togglePictureInPicture(video));
      $fullscreen.on('click', (e) => {
        e.stopPropagation();
        this.toggleVideoFullscreen($container[0]);
      });
    }

    updateVideoProgress(e, $progress, $timeDisplay, video) {
      const rect = $progress[0].getBoundingClientRect();
      const progress = Math.max(0, Math.min(e.clientX - rect.left, rect.width)) / rect.width;
      const duration = video && video.duration;
      // Bail out if the video hasn't reported a finite duration yet —
      // assigning `currentTime = NaN` / `Infinity` triggers a media
      // error in some browsers, which used to wipe the player out.
      if (!Number.isFinite(duration) || duration <= 0) return;

      let seekTime = duration * progress;
      // Clamp into the seekable range. With MSE-backed sources the
      // seekable end advances as bytes arrive (`buffered.end`), and
      // for blob-backed videos this is normally `[0, duration]`. A
      // damaged container can expose a smaller window and seeking
      // past it errors hard, so we always clamp.
      if (video.seekable && video.seekable.length) {
        const seekStart = video.seekable.start(0);
        const seekEnd = video.seekable.end(video.seekable.length - 1);
        seekTime = Math.max(seekStart, Math.min(seekEnd, seekTime));
      } else {
        seekTime = Math.max(0, Math.min(duration, seekTime));
      }
      if (!Number.isFinite(seekTime)) return;

      $progress.find('.progress-bar').css('--progress', progress);
      try {
        video.currentTime = seekTime;
      } catch (_) {
        // Browser refused the seek (e.g. mid-readyState transition).
        // Drop it silently — a subsequent move will land the seek.
        return;
      }
      $timeDisplay.text(`${utils.formatTime(seekTime)} / ${utils.formatTime(duration)}`);
    }

    updateVolumeIcon($btn, volume) {
      const icons = {
        mute: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><line x1="23" y1="9" x2="17" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><line x1="17" y1="9" x2="23" y2="15" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
        low: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M15.54 8.46C16.4774 9.39764 17.0039 10.6692 17.0039 12C17.0039 13.3308 16.4774 14.6024 15.54 15.54" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
        high: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none"><path d="M11 5L6 9H2V15H6L11 19V5Z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M19.07 4.93C20.9447 6.80528 21.9979 9.34835 21.9979 12C21.9979 14.6516 20.9447 17.1947 19.07 19.07M15.54 8.46C16.4774 9.39764 17.0039 10.6692 17.0039 12C17.0039 13.3308 16.4774 14.6024 15.54 15.54" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      };
      $btn.html(volume === 0 ? icons.mute : volume < 0.5 ? icons.low : icons.high);
    }

    // Navigation and controls
    prev() {
      if (this.mediaItems.length <= 1) return;
      this.currentIndex = (this.currentIndex - 1 + this.mediaItems.length) % this.mediaItems.length;
      this.loadCurrentMedia();
      if (this.isGalleryMode) this.updateGalleryControls();
    }

    next() {
      if (this.mediaItems.length <= 1) return;
      this.currentIndex = (this.currentIndex + 1) % this.mediaItems.length;
      this.loadCurrentMedia();
      if (this.isGalleryMode) this.updateGalleryControls();
    }

    updateControls() {
      if (this.mediaItems.length > 1) {
        if (this.isGalleryMode) {
          this.$galleryControls.show();
          this.$controls.hide();
        } else {
          this.$controls.show();
          this.$galleryControls.hide();
        }
      } else {
        this.$controls.hide();
        this.$galleryControls.hide();
      }
    }

    updateGalleryControls() {
      if (!this.isGalleryMode || !this.mediaItems) {
        this.$galleryCounter.hide();
        this.$galleryControls.hide();
        return;
      }

      this.$galleryControls.show();
      this.$galleryCounter.show();
      this.$galleryControls.find('.gallery-prev-btn').prop('disabled', this.currentIndex === 0);
      this.$galleryControls
        .find('.gallery-next-btn')
        .prop('disabled', this.currentIndex === this.mediaItems.length - 1);
      this.$galleryCounter.text(`${this.currentIndex + 1}/${this.mediaItems.length}`);
    }

    // Fullscreen and PiP
    toggleFullscreen() {
      isFullscreen ? this.exitFullscreen() : this.enterFullscreen();
    }

    enterFullscreen() {
      if (this.$viewer[0].requestFullscreen) this.$viewer[0].requestFullscreen();
      isFullscreen = true;
      this.$viewer.addClass(CONFIG.CLASSES.FULLSCREEN);
    }

    exitFullscreen() {
      if (document.exitFullscreen) document.exitFullscreen();
      isFullscreen = false;
      this.$viewer.removeClass(CONFIG.CLASSES.FULLSCREEN);
    }

    toggleVideoFullscreen(element) {
      if (!document.fullscreenElement) {
        $(element).addClass('fullscreen');
        if (element.requestFullscreen) {
          element.requestFullscreen().catch(() => $(element).removeClass('fullscreen'));
        }
      } else {
        if (document.exitFullscreen) document.exitFullscreen().catch(console.error);
        $(element).removeClass('fullscreen');
      }
    }

    togglePictureInPicture(videoElement) {
      if (!videoElement) return;

      if (document.pictureInPictureElement) {
        document
          .exitPictureInPicture()
          .then(() => {
            isPipActive = false;
            videoElement.removeAttribute('data-pip-active');
            this.$viewer.removeClass(CONFIG.CLASSES.HIDDEN);
          })
          .catch(console.error);
      } else if (document.pictureInPictureEnabled) {
        videoElement
          .requestPictureInPicture()
          .then(() => {
            isPipActive = true;
            videoElement.setAttribute('data-pip-active', 'true');
            this.$viewer.addClass(CONFIG.CLASSES.HIDDEN);
            currentVideoElement = videoElement;

            videoElement.addEventListener(
              'leavepictureinpicture',
              () => {
                isPipActive = false;
                videoElement.removeAttribute('data-pip-active');
                this.$viewer.removeClass(CONFIG.CLASSES.HIDDEN);
              },
              { once: true }
            );
          })
          .catch(console.error);
      }
    }

    async handlePipClick(videoElement) {
      if (!isPipActive) return;

      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();

        isPipActive = false;
        videoElement.removeAttribute('data-pip-active');
        this.$viewer.removeClass(CONFIG.CLASSES.HIDDEN);

        isFullscreen = true;
        this.$viewer.addClass(CONFIG.CLASSES.FULLSCREEN);

        if (this.$viewer[0].requestFullscreen) await this.$viewer[0].requestFullscreen();

        $(document).one('fullscreenchange', () => {
          if (!document.fullscreenElement) {
            isFullscreen = false;
            this.$viewer.removeClass(CONFIG.CLASSES.FULLSCREEN);
          }
        });
      } catch (error) {
        console.error('PIP to fullscreen error:', error);
        isPipActive = false;
        videoElement.removeAttribute('data-pip-active');
        this.$viewer.removeClass(CONFIG.CLASSES.HIDDEN);
      }
    }

    closePictureInPicture() {
      if (isPipActive && document.pictureInPictureElement) {
        document.exitPictureInPicture().catch(console.error);
        isPipActive = false;
      }
    }

    // Keyboard handling
    handleKeyboard(e) {
      if (!this.isActive || isPipActive) return;

      const actions = {
        [CONFIG.KEYS.ESC]: () => (isFullscreen ? this.exitFullscreen() : this.close()),
        [CONFIG.KEYS.LEFT_ARROW]: () => this.prev(),
        [CONFIG.KEYS.RIGHT_ARROW]: () => this.next(),
        [CONFIG.KEYS.F]: () => this.options.enableFullscreen && this.toggleFullscreen(),
        [CONFIG.KEYS.PLUS]: () => this.$content.find('img').length && this.zoomIn(),
        [CONFIG.KEYS.MINUS]: () => this.$content.find('img').length && this.zoomOut(),
        [CONFIG.KEYS.SPACE]: () => {
          const $video = this.$content.find('video');
          if (!$video.length) return;
          // Route through the container's `togglePlay` so the
          // `userPaused` flag stays consistent with the click flow.
          // Falls back to a direct play/pause toggle for legacy paths
          // that didn't get a container helper attached.
          const $container = this.$content.find('.video-container');
          const toggler = $container.length && $container[0]._togglePlay;
          if (typeof toggler === 'function') {
            toggler();
            return;
          }
          const video = $video[0];
          if (video.paused || video.ended) {
            utils.safePlay(video, this.$content.find('.center-play-btn'));
          } else {
            video.pause();
          }
        },
      };

      if (actions[e.keyCode]) {
        e.preventDefault();
        actions[e.keyCode]();
      }
    }

    // Utility methods
    pauseAllMedia() {
      // `activeComponents` mixes player controllers (voice / audio /
      // video-round) with non-player ones (file-card), so guard the
      // call — only the player kinds expose `pause()`.
      activeComponents.forEach((comp) => {
        if (comp && typeof comp.pause === 'function') comp.pause();
      });
      // Pause every visible `<video>` — including GIF tiles
      // (`.gallery-video`). The lightbox is the user's focus while
      // open; chat-surface GIFs should freeze, then resume on close
      // (see `close()` and the gallery resume hook there).
      $container.find('video').each((_, video) => {
        if (!video.paused) {
          try { video.pause(); } catch (_) { /* */ }
        }
      });
    }

    resetState() {
      this.resetZoom();
      this.isGalleryMode = false;
      this.currentGallery = null;
      $(document).off('mousemove.zoom mouseup.zoom');
    }

    destroy() {
      if (!isInitialized) return;

      activeComponents.forEach((comp) => comp.cleanup());
      activeComponents.clear();

      $(document).off('keydown.mediaviewer fullscreenchange.mediaviewer');
      $container.off('click');
      this.$viewer.remove();

      isInitialized = false;
      activeInstance = null;
    }
  }

  // ==========================================
  // PUBLIC API
  // ==========================================

  return {
    init: (options = {}) =>
      isInitialized ? (console.warn('Already initialized'), activeInstance) : new MediaViewerCore(options),
    destroy: () => activeInstance?.destroy(),
    getInstance: () => activeInstance,
    isInitialized: () => isInitialized,
    /**
     * Resolve the live controller bound to a DOM element. Used by
     * the context menu to invoke `download` / `showInFolder` on a
     * `<file-card>` instead of duplicating that logic across modules.
     */
    getComponent: (element) => (element ? activeComponents.get(element) || null : null),
    utils: {
      formatTime: utils.formatTime,
      generateId: utils.generateId,
      throttle: utils.throttle,
      debounce: utils.debounce,
    },
    config: CONFIG,
    version: '2.0.3-optimized',
    /**
     * Public surface of the internal waveform helper. Exposed so other
     * modules (e.g. the popup-chat preview) can repaint a voice-note's
     * SVG bars when the host bubble resizes — same code path the
     * voice-message custom element uses on init, so the rail always
     * stays consistent across surfaces.
     */
    /** What `MediaCache.resolve` needs to fetch an inline player's media. */
    resolveOptions: (element) => buildMediaResolveOptions(element, 'full'),
    waveform: {
      paintBars: (svg, samples, options) => WaveformGenerator.paintBars(svg, samples, options),
      decodeFromHex: (hex) => WaveformGenerator.decodeFromHex(hex),
      generateFallback: (sampleCount) => WaveformGenerator.generateFallback(sampleCount),
      resample: (samples, target) => WaveformGenerator.resample(samples, target),
    },
  };
})();

// Auto-initialize
if (typeof $ !== 'undefined') {
  $(document).ready(() => {
    if (typeof window.mediaViewerAutoInit === 'undefined' || window.mediaViewerAutoInit) {
      MediaViewer.init();
    }
  });
}

// Export
if (typeof module !== 'undefined' && module.exports) {
  module.exports = MediaViewer;
} else if (typeof define === 'function' && define.amd) {
  define([], () => MediaViewer);
} else {
  window.MediaViewer = MediaViewer;
}
