/**
 * Messenger - Splash Screen Manager
 * Manages splash screen display and progress tracking
 */

const SplashManager = {
  // DOM elements
  elements: {
    splash: null,
    progressFill: null,
    progressText: null,
    error: null,
    logo: null,
  },

  // State
  isVisible: false,
  currentProgress: 0,
  startTime: null,
  minDuration: CONSTANTS.UI.SPLASH_MIN_DURATION,

  // Animation tracking
  progressAnimationId: null,
  fadeAnimationId: null,

  /**
   * Initialize splash manager
   */
  init() {
    this.findElements();
    this.setupAnimations();

    if (CONSTANTS.APP.DEBUG) {
      console.log('🎬 Splash Manager initialized');
    }
  },

  /**
   * Find DOM elements
   */
  findElements() {
    this.elements.splash = document.getElementById('splash-screen');
    this.elements.progressFill = document.getElementById('splash-progress-fill');
    this.elements.progressText = document.getElementById('splash-progress-text');
    this.elements.error = document.getElementById('splash-error');
    this.elements.logo = this.elements.splash?.querySelector('.logo-icon');

    if (!this.elements.splash) {
      console.warn('Splash screen element not found');
    }
  },

  /**
   * Setup animations
   */
  setupAnimations() {
    if (this.elements.logo) {
    }
  },

  /**
   * Show splash screen
   * @param {boolean} immediate - Show immediately without animation
   */
  show(immediate = false) {
    if (!this.elements.splash || this.isVisible) {
      return;
    }

    this.isVisible = true;
    this.startTime = Date.now();
    this.currentProgress = 0;

    // Reset styles
    this.elements.splash.style.opacity = '1';
    this.elements.splash.classList.remove('hidden');

    // Reset progress
    this.updateProgress(0, { key: 'app.loading' });

    if (immediate) {
      this.elements.splash.style.display = 'flex';
    } else {
      // Fade in animation
      this.elements.splash.style.display = 'flex';
      this.animateFadeIn();
    }

    if (CONSTANTS.APP.DEBUG) {
      console.log('🎬 Splash screen shown');
    }
  },

  /**
   * Hide splash screen
   * @param {boolean} immediate - Hide immediately without animation
   * @returns {Promise} Hide completion promise
   */
  hide(immediate = false) {
    if (!this.elements.splash || !this.isVisible) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      // Calculate remaining time to meet minimum duration
      const elapsed = Date.now() - this.startTime;
      const remaining = Math.max(0, this.minDuration - elapsed);

      const doHide = () => {
        if (immediate) {
          this.elements.splash.classList.add('hidden');
          this.elements.splash.style.display = 'none';
          this.isVisible = false;
          resolve();
        } else {
          this.animateFadeOut().then(() => {
            this.elements.splash.classList.add('hidden');
            this.elements.splash.style.display = 'none';
            this.isVisible = false;
            resolve();
          });
        }
      };

      if (remaining > 0) {
        if (CONSTANTS.APP.DEBUG) {
          console.log(`🎬 Waiting ${remaining}ms to meet minimum splash duration`);
        }
        setTimeout(doHide, remaining);
      } else {
        doHide();
      }
    });
  },

  /**
   * Update progress bar and text
   * @param {number} progress - Progress percentage (0-100)
   * @param {string|{key:string,params?:object}} text - Progress text. Pass
   *   either the literal string (for one-off labels) or an object with a
   *   translation key so the splash text re-renders on language switch.
   * @param {boolean} animate - Whether to animate the progress
   */
  updateProgress(progress, text = null, animate = true) {
    if (!this.elements.progressFill) {
      return;
    }

    // Clamp progress between 0 and 100
    progress = Math.max(0, Math.min(100, progress));

    if (animate && progress > this.currentProgress) {
      this.animateProgress(this.currentProgress, progress);
    } else {
      this.setProgress(progress);
    }

    this.currentProgress = progress;

    // Update text if provided
    if (text && this.elements.progressText) {
      this.updateProgressText(text);
    }

    if (CONSTANTS.APP.DEBUG) {
      const debugText = (text && typeof text === 'object') ? text.key : text;
      console.log(`🎬 Progress: ${progress}% - ${debugText || 'No text'}`);
    }
  },

  /**
   * Set progress without animation
   * @param {number} progress - Progress percentage
   */
  setProgress(progress) {
    if (this.elements.progressFill) {
      this.elements.progressFill.style.width = `${progress}%`;
    }
  },

  /**
   * Animate progress bar
   * @param {number} from - Starting progress
   * @param {number} to - Target progress
   */
  animateProgress(from, to) {
    if (this.progressAnimationId) {
      cancelAnimationFrame(this.progressAnimationId);
    }

    const duration = 300; // milliseconds
    const startTime = performance.now();

    const animate = (currentTime) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / duration, 1);

      // Easing function (ease-out)
      const eased = 1 - Math.pow(1 - progress, 3);
      const currentProgress = from + (to - from) * eased;

      this.setProgress(currentProgress);

      if (progress < 1) {
        this.progressAnimationId = requestAnimationFrame(animate);
      } else {
        this.progressAnimationId = null;
      }
    };

    this.progressAnimationId = requestAnimationFrame(animate);
  },

  /**
   * Update progress text with typewriter effect.
   * @param {string|{key:string,params?:object}} text - Either a literal
   *   string or a `{key, params}` object. When a key is provided we tag
   *   the element via `I18n.setText` so the text re-renders on language
   *   switch instead of getting clobbered to the static HTML fallback.
   */
  updateProgressText(text) {
    if (!this.elements.progressText) {
      return;
    }

    const element = this.elements.progressText;
    const isKey = text && typeof text === 'object' && text.key;
    const nextText = isKey
      ? (typeof I18n !== 'undefined' && I18n.t ? I18n.t(text.key, text.params || {}) : text.key)
      : text;
    const currentText = element.textContent;

    // If text is the same, don't animate
    if (currentText === nextText) {
      return;
    }

    // Simple fade transition
    element.style.opacity = '0.5';

    setTimeout(() => {
      if (isKey && typeof I18n !== 'undefined' && I18n.setText) {
        I18n.setText(element, text.key, text.params || {});
      } else {
        // Literal string — drop any prior key marker so a future
        // language switch does not overwrite it.
        if (element.hasAttribute('data-i18n')) {
          element.removeAttribute('data-i18n');
          element.removeAttribute('data-i18n-params');
        }
        element.textContent = nextText;
      }
      element.style.opacity = '1';
    }, 150);
  },

  /**
   * Animate splash screen fade in
   */
  animateFadeIn() {
    if (!this.elements.splash) return;

    this.elements.splash.style.opacity = '0';
    this.elements.splash.style.transform = 'scale(0.9)';

    // Force reflow
    this.elements.splash.offsetHeight;

    this.elements.splash.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
    this.elements.splash.style.opacity = '1';
    this.elements.splash.style.transform = 'scale(1)';
  },

  /**
   * Animate splash screen fade out
   * @returns {Promise} Animation completion promise
   */
  animateFadeOut() {
    return new Promise((resolve) => {
      if (!this.elements.splash) {
        resolve();
        return;
      }

      this.elements.splash.style.transition = 'opacity 0.5s ease, transform 0.5s ease';
      this.elements.splash.style.opacity = '0';
      this.elements.splash.style.transform = 'scale(1.1)';

      setTimeout(resolve, 500);
    });
  },

  /**
   * Set custom splash content
   * @param {string} title - Splash title
   * @param {string} subtitle - Splash subtitle
   */
  setContent(title, subtitle) {
    const titleElement = this.elements.splash?.querySelector('.splash-logo h1');
    const subtitleElement = this.elements.splash?.querySelector('.splash-subtitle');

    if (titleElement && title) {
      titleElement.textContent = title;
    }

    if (subtitleElement && subtitle) {
      subtitleElement.textContent = subtitle;
    }
  },

  /**
   * Add loading step
   * @param {string} stepName - Step name
   * @param {number} progress - Progress value for this step
   */
  addLoadingStep(stepName, progress) {
    this.updateProgress(progress, { key: `loading.${stepName}` });
  },

  /**
   * Simulate loading progress
   * @param {Array} steps - Array of loading steps
   * @returns {Promise} Loading completion promise
   */
  async simulateLoading(steps = []) {
    const defaultSteps = [
      { name: 'core', progress: 20, delay: 200 },
      { name: 'components', progress: 40, delay: 300 },
      { name: 'websocket', progress: 60, delay: 400 },
      { name: 'data', progress: 80, delay: 300 },
      { name: 'ready', progress: 100, delay: 200 },
    ];

    const loadingSteps = steps.length > 0 ? steps : defaultSteps;

    for (const step of loadingSteps) {
      // Step names map to `loading.*` / `app.ready` keys; pass the key
      // through so the splash text re-renders on language switch.
      const stepKey = step.name === 'ready' ? 'app.ready' : `loading.${step.name}`;
      this.updateProgress(step.progress, { key: stepKey });

      if (step.delay) {
        await new Promise((resolve) => setTimeout(resolve, step.delay));
      }
    }
  },

  /**
   * Report that startup failed, and stop pretending it is still running.
   *
   * The progress line switches to a short headline while the specifics —
   * what broke, and the raw technical line behind a disclosure — go to a
   * `Banner` below the bar. Startup failures are the ones users screenshot
   * for support, so the detail has to survive without shouting at the
   * person who just wanted the app to open.
   *
   * @param {null|string|Error|object} state - Anything `Banner.set` accepts;
   *   null restores the splash to its neutral loading appearance.
   */
  setError(state) {
    if (state == null) {
      this.clearError();
      return;
    }

    if (this.elements.progressText) {
      this.elements.progressText.classList.add('is-error');
      if (typeof I18n !== 'undefined' && I18n.setText) {
        I18n.setText(this.elements.progressText, 'errors.startup_title');
      } else {
        this.elements.progressText.textContent = 'The messenger could not start';
      }
    }

    if (this.elements.progressFill) {
      this.elements.progressFill.classList.add('is-error');
    }

    // Stop the logo animation — a surface that keeps breathing reads as
    // "still working on it" when nothing is happening any more.
    if (this.elements.logo) {
      this.elements.logo.style.animation = 'none';
    }

    if (this.elements.error && typeof Banner !== 'undefined') {
      Banner.set(this.elements.error, state, {
        descriptionKey: 'errors.startup_description',
        actions: [{
          labelKey: 'errors.reload',
          label: 'Reload',
          variant: 'primary',
          icon: 'refresh',
          onClick: () => window.location.reload(),
        }],
      });
    }
  },

  /**
   * Drop the failure presentation and return the splash to its neutral
   * loading appearance.
   */
  clearError() {
    if (this.elements.progressText) {
      this.elements.progressText.classList.remove('is-error');
    }
    if (this.elements.progressFill) {
      this.elements.progressFill.classList.remove('is-error');
    }
    if (this.elements.error && typeof Banner !== 'undefined') {
      Banner.clear(this.elements.error);
    }
  },

  /**
   * Reset splash screen to initial state
   */
  reset() {
    this.currentProgress = 0;
    this.startTime = null;

    if (this.progressAnimationId) {
      cancelAnimationFrame(this.progressAnimationId);
      this.progressAnimationId = null;
    }

    if (this.fadeAnimationId) {
      cancelAnimationFrame(this.fadeAnimationId);
      this.fadeAnimationId = null;
    }

    // Reset styles
    if (this.elements.splash) {
      this.elements.splash.style.transition = '';
      this.elements.splash.style.opacity = '1';
      this.elements.splash.style.transform = '';
    }

    this.clearError();

    if (this.elements.progressFill) {
      this.elements.progressFill.style.width = '0%';
    }

    if (this.elements.progressText) {
      I18n.setText(this.elements.progressText, 'app.loading');
    }

    if (this.elements.logo) {
      this.elements.logo.style.animation = 'pulse 2s infinite ease-in-out';
    }
  },

  /**
   * Check if splash is visible
   * @returns {boolean} Is visible
   */
  isActive() {
    return this.isVisible;
  },

  /**
   * Get current progress
   * @returns {number} Current progress percentage
   */
  getProgress() {
    return this.currentProgress;
  },

  /**
   * Get elapsed time since splash was shown
   * @returns {number} Elapsed time in milliseconds
   */
  getElapsedTime() {
    return this.startTime ? Date.now() - this.startTime : 0;
  },

  /**
   * Set minimum display duration
   * @param {number} duration - Duration in milliseconds
   */
  setMinimumDuration(duration) {
    this.minDuration = duration;
  },

  /**
   * Destroy splash manager
   */
  destroy() {
    // Cancel animations
    if (this.progressAnimationId) {
      cancelAnimationFrame(this.progressAnimationId);
    }

    if (this.fadeAnimationId) {
      cancelAnimationFrame(this.fadeAnimationId);
    }

    // Hide splash if visible
    if (this.isVisible) {
      this.hide(true);
    }

    // Clear references
    this.elements = {
      splash: null,
      progressFill: null,
      progressText: null,
      logo: null,
    };

    this.isVisible = false;
    this.currentProgress = 0;
    this.startTime = null;

    if (CONSTANTS.APP.DEBUG) {
      console.log('🎬 Splash Manager destroyed');
    }
  },
};

// Auto-initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    SplashManager.init();
  });
} else {
  SplashManager.init();
}
