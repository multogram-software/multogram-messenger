/**
 * Messenger - Enhanced Main Application
 * Integrated with advanced features like virtual scrolling, themes, debugging, and date navigation
 */

/**
 * Uncaught failures tolerated before the app suggests a reload. A single
 * stray rejection is normal in a long-lived session; a run of them means
 * something is structurally wrong and the user is better served by a
 * fresh start than by one notification per symptom.
 */
const REPEATED_ERROR_THRESHOLD = 5;

const MessengerApp = {
  // Application state
  state: {
    loading: true,
    connected: false,
    initialized: false,
    currentAccount: null,
    currentDialog: null,
    preInitialized: false,
    theme: 'dark',
    isConnected: navigator.onLine,
    lastActivity: Date.now(),
    errorCount: 0,
    // Last state reported by the server socket, mirrored here so the
    // connection strip can be re-rendered without querying the manager.
    socketState: null,
    // Whether the last render found connectivity impaired. Kept so the
    // recovery notification fires on the transition, not on every event.
    connectionImpaired: false,
  },

  // Application components
  components: {},

  // Event system
  events: new EventTarget(),

  // Initialization start time
  initStartTime: null,

  // Application configuration
  config: {
    enableAutoMessages: false,
    initializationTimeout: 10000,
    virtualScrollingEnabled: true,
  },

  // Startup choices the embedding host made in the handshake config. They
  // outrank the saved state for this launch and are never persisted as-is.
  hostPreferences: {
    language: null,
    theme: null,
  },

  /**
   * Initialize the application
   */
  async init() {
    console.log('🚀 Messenger starting with enhanced features...');
    this.initStartTime = Date.now();

    try {
      // Phase 1: Pre-initialization (background processes)
      console.log('📋 Phase 1: Pre-initialization started');
      await this.preInitialize();

      // Phase 2: Show splash and continue with visible initialization
      console.log('📋 Phase 2: Main initialization started');
      await this.mainInitialize();

      // Phase 3: Enhanced features initialization
      console.log('📋 Phase 3: Enhanced features initialization');
      await this.initializeEnhancedFeatures();

      // If we reach here, initialization is successful
      this.state.initialized = true;
      this.state.loading = false;

      await this.hideSplashScreen();

      console.log('✅ Messenger initialized successfully with enhanced features');

      if (this.state.mode === 'launcher') {
        if (this.state.firstRun) {
          this.showNotification({ messageKey: 'notifications.first_account_hint', variant: 'info' });
        }
      } else {
        this.showNotification({ messageKey: 'notifications.app_ready', variant: 'success' });
      }
    } catch (error) {
      console.error('❌ Failed to initialize Messenger:', error);

      // Show error in splash screen - DO NOT hide it
      this.showSplashError(error);

      // Update state to indicate failure
      this.state.loading = false;
      this.state.initialized = false;
      this.state.connected = false;
    }
  },

  /**
   * Pre-initialization phase (background processes)
   * This runs before the main splash screen is shown
   */
  async preInitialize() {
    console.log('🔧 Pre-initialization: Core systems');

    // Initialize core systems (theme, settings, etc.)
    await this.initCore();

    console.log('🧩 Pre-initialization: UI components');

    // Initialize UI components
    await this.initComponents();

    console.log('✅ Pre-initialization completed');
    this.state.preInitialized = true;

    // Hide pre-splash screen with fade effect
    await this.hidePreSplash();
  },

  /**
   * Main initialization phase (visible to user)
   * This runs after pre-splash is hidden and shows progress.
   *
   * Two startup paths converge here:
   *   1. Specific account — a session id is supplied (URL/saved state/
   *      `window.MessengerStartup`); the messenger UI is shown and
   *      that session is activated. On any failure we fall through to
   *      launcher mode.
   *   2. Basic mode — the launcher screen is shown and the user picks
   *      or registers an account.
   */
  async mainInitialize() {
    this.showSplashScreen();

    this.updateProgress(20, { key: 'loading.connecting_to_server' });
    await this.initWebSocket();

    this.updateProgress(60, { key: 'loading.loading_accounts' });
    let loadError = null;
    try {
      // The web_init response may have inlined the session catalogue;
      // hand it to the accounts loader to skip a redundant fetch.
      const preloaded = WebSocketManager.consumeInitialSessions
        ? WebSocketManager.consumeInitialSessions()
        : null;
      await this.loadAccounts({ preloaded });
    } catch (error) {
      console.error('⚠️ Account list could not be loaded — launcher will show empty:', error);
      loadError = error.message || 'Failed to load accounts';
    }

    this.updateProgress(80, { key: 'loading.initializing_chat' });
    await this.initializeEnhancedChat();

    this.updateProgress(90, { key: 'loading.resolving_startup' });
    await this.applyStartupIntent({ loadError });

    this.updateProgress(100, { key: 'app.ready' });
  },

  /**
   * Initialize runtime features (keyboard, responsive, performance,
   * connection, error handling, mode switching).
   */
  async initializeEnhancedFeatures() {
    console.log('⚡ Initializing runtime features...');

    try {
      this.setupKeyboardShortcuts();
      this.setupResponsiveHandling();
      this.setupPerformanceOptimizations();
      this.setupConnectionStatus();
      this.setupErrorHandling();
      this.setupModeSwitching();

      console.log('✅ Runtime features initialized');
    } catch (error) {
      console.error('⚠️ Some runtime features failed to initialize:', error);
    }
  },

  /**
   * Initialize enhanced chat manager
   */
  async initializeEnhancedChat() {
    if (typeof ChatManager === 'undefined') {
      throw new Error('Enhanced ChatManager not available');
    }

    // ChatManager is already initialized in chat.js
    // Just verify it's working with virtual scrolling
    if (ChatManager.scroller) {
      console.log('✅ Enhanced chat manager with virtual scrolling ready');
    } else {
      console.warn('⚠️ Chat manager initialized without virtual scrolling');
    }
  },

  /**
   * Setup keyboard shortcuts
   */
  setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      try {
        this.updateUserActivity();

        // Ctrl/Cmd + Enter sends from anywhere in the window; inside the
        // composer the field sends on its own (and marks the key handled).
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.defaultPrevented) {
          if (ChatManager && ChatManager.sendMessage) {
            ChatManager.sendMessage();
            e.preventDefault();
          }
        }

        // Escape is the composer's own while it has the focus (it cancels
        // an edit or a reply, then clears the draft — `handleComposerEscape`);
        // elsewhere it closes whatever is open and leaves the draft alone.

        // Navigation shortcuts
        if (e.key === 'Home' && e.ctrlKey && ChatManager && ChatManager.scroller) {
          ChatManager.scroller.scrollToTop();
          e.preventDefault();
        }

        if (e.key === 'End' && e.ctrlKey && ChatManager) {
          ChatManager.scrollToBottom();
          e.preventDefault();
        }

        // Page Up/Down for scrolling
        if (e.key === 'PageUp' || e.key === 'PageDown') {
          const messagesList = document.getElementById('messages-list');
          if (messagesList) {
            const scrollAmount = messagesList.clientHeight * 0.8;
            messagesList.scrollBy({
              top: e.key === 'PageUp' ? -scrollAmount : scrollAmount,
              behavior: 'smooth',
            });
            e.preventDefault();
          }
        }
      } catch (error) {
        console.error('Error in keyboard shortcut handler:', error);
      }
    });
  },

  /**
   * Apply a theme to the document and broadcast the change. Persistence
   * happens here; user-facing controls live in the settings modal.
   *
   * The stylesheets key every theme rule on `<html data-theme>`; `auto`
   * clears the attribute so the system-preference rules apply.
   */
  setTheme(theme) {
    try {
      this.state.theme = theme;

      if (theme === CONSTANTS.THEMES.AUTO) {
        document.documentElement.removeAttribute('data-theme');
      } else {
        document.documentElement.setAttribute('data-theme', theme);
      }

      StateStore.set(CONSTANTS.STATE_KEYS.THEME, theme);

      this.events.dispatchEvent(
        new CustomEvent('themeChanged', {
          detail: { theme },
        })
      );
    } catch (error) {
      console.error('Failed to set theme:', error);
    }
  },

  /**
   * Application statistics snapshot — exposed via `getAppStats()`.
   */
  getAppStats() {
    return {
      version: '2.0.0',
      initialized: this.state.initialized,
      state: this.state,
      config: this.config,
      chat: ChatManager ? ChatManager.getStats() : null,
      uptime: Date.now() - this.initStartTime,
    };
  },

  // ... [Rest of the original MessengerApp methods remain the same] ...

  /**
   * Hide pre-splash screen with fade effect
   */
  async hidePreSplash() {
    return new Promise((resolve) => {
      const $preSplash = $('#pre-splash-screen');

      if ($preSplash.length > 0) {
        console.log('🌅 Hiding pre-splash screen');

        $preSplash.fadeOut(800, function () {
          $(this).remove();
          console.log('🗑️ Pre-splash screen removed from DOM');
          resolve();
        });
      } else {
        resolve();
      }
    });
  },

  /**
   * Show main splash screen with progress updates
   */
  showSplashScreen() {
    console.log('💫 Showing main splash screen');

    const $splashScreen = $('#splash-screen');
    const $app = $('#app');

    if ($splashScreen.length > 0) {
      $splashScreen.removeClass('hidden').show();
      $app.addClass('hidden').hide();

      this.updateProgress(0, { key: 'app.loading' });

      console.log('✨ Main splash screen shown');
    }
  },

  /**
   * Update progress bar. `text` can be either a literal string or a
   * `{key, params}` object — when a key is supplied the splash text is
   * tagged via `I18n.setText` so a language switch re-translates it.
   */
  updateProgress(percent, text) {
    const $progressFill = $('#splash-progress-fill');
    const progressTextEl = document.getElementById('splash-progress-text');

    if ($progressFill.length > 0) {
      $progressFill.css('width', `${percent}%`);
    }

    if (progressTextEl && text) {
      if (typeof text === 'object' && text.key) {
        if (typeof I18n !== 'undefined' && I18n.setText) {
          I18n.setText(progressTextEl, text.key, text.params || {});
        } else {
          progressTextEl.textContent = text.key;
        }
      } else {
        if (progressTextEl.hasAttribute('data-i18n')) {
          progressTextEl.removeAttribute('data-i18n');
          progressTextEl.removeAttribute('data-i18n-params');
        }
        progressTextEl.textContent = text;
      }
    }

    const debugText = (text && typeof text === 'object') ? text.key : text;
    console.log(`📊 Progress: ${percent}% - ${debugText || 'No text'}`);
  },

  /**
   * Hide splash screen and reveal whichever surface the startup
   * intent has selected (messenger UI or launcher overlay).
   */
  async hideSplashScreen() {
    const minDuration = CONSTANTS.UI.SPLASH_MIN_DURATION;
    const elapsed = Date.now() - this.initStartTime;
    const delay = Math.max(0, minDuration - elapsed);

    console.log(`⏱️ Splash minimum duration: ${minDuration}ms, elapsed: ${elapsed}ms, delay: ${delay}ms`);

    return new Promise((resolve) => {
      setTimeout(() => {
        const $splashScreen = $('#splash-screen');
        if ($splashScreen.length === 0) {
          resolve();
          return;
        }

        $splashScreen.fadeOut(500, () => {
          $splashScreen.addClass('hidden');

          if (this.state.mode === 'launcher') {
            console.log('🚪 Splash hidden — revealing launcher');
          } else {
            const $app = $('#app');
            if ($app.length > 0 && !$app.hasClass('fade-in')) {
              $app.removeClass('hidden').fadeIn(300);
            }
            console.log('🏠 Main application shown');
          }

          resolve();
        });
      }, delay);
    });
  },

  /**
   * Restore the persisted application state before anything reads it.
   *
   * Embedded, the host owns the state: the window starts from the snapshot
   * the host handed over in the handshake and reports every change back as a
   * `state-changed` event, so nothing lands in the origin storage it shares
   * with the host. Standalone, the state is kept in localStorage.
   */
  restoreState() {
    const client = typeof MessengerClient !== 'undefined' ? MessengerClient : null;
    const embedded = !!(client && client.isReady && client.isReady());
    StateStore.restore(embedded
      ? {
        snapshot: client.getStateSnapshot ? client.getStateSnapshot() : null,
        publish: (snapshot) => client.emit('state-changed', snapshot),
      }
      : null);
  },

  /**
   * Read the host-provided init config (delivered over the SDK handshake) and
   * apply the parts that must be in place before core init runs: window title,
   * language, base theme, custom colors and messenger settings. The account
   * list is consumed later, in applyStartupIntent. Safe with no config.
   */
  applyHostConfig() {
    let cfg = null;
    try {
      cfg = (typeof MessengerClient !== 'undefined' && MessengerClient.getConfig)
        ? MessengerClient.getConfig() : null;
    } catch (e) { /* ignore */ }
    this._hostConfig = cfg || null;
    if (!cfg || typeof cfg !== 'object') return;

    if (cfg.title) {
      try { document.title = String(cfg.title); } catch (e) { /* ignore */ }
    }

    // The server the host runs on.
    if (cfg.serverUrl && !WebSocketManager.setServerUrl(cfg.serverUrl)) {
      console.warn('⚠️ Server URL ignored (not a ws:// URL):', cfg.serverUrl);
    }

    // Language / base theme — the host's choice outranks the saved one; it is
    // handed to I18n.init and initTheme rather than written anywhere.
    if (cfg.language) this.hostPreferences.language = String(cfg.language);
    if (cfg.theme) this.hostPreferences.theme = String(cfg.theme);

    // Custom interface colors — CSS variable overrides. Keys may be given with
    // or without the leading `--`.
    if (cfg.colors && typeof cfg.colors === 'object') {
      const root = document.documentElement;
      Object.keys(cfg.colors).forEach((key) => {
        const name = key.charAt(0) === '-' ? key : '--' + key;
        try { root.style.setProperty(name, cfg.colors[key]); } catch (e) { /* ignore */ }
      });
    }

    // Messenger settings (autoLoadMedia, cacheAutoClearMode/Minutes, ...) —
    // merge into the settings the media loader / cache read, then announce
    // them for any already-live listener.
    if (cfg.settings && typeof cfg.settings === 'object') {
      const key = CONSTANTS.STATE_KEYS.SETTINGS;
      const merged = Object.assign({}, StateStore.get(key, {}), cfg.settings);
      StateStore.set(key, merged);
      try { document.dispatchEvent(new CustomEvent('settings-changed', { detail: merged })); } catch (e) { /* ignore */ }
    }
  },

  /**
   * Start the host-provided accounts (config.accounts) and say which catalogue
   * id to bring to the front (config.activeAccount by session file, else the
   * first opened). Each account is matched to the catalogue by its session
   * file — an existing entry is activated, a new one is added — and goes
   * through the proxy the host names for it (`proxy_url`, none when empty).
   * Runs behind the splash, so the sequential activation is not visible.
   *
   * @returns {Promise<{primaryId: ?string, activeError: ?Error}>} `activeError`
   *   when the account asked for could not be opened — the window then says so
   *   instead of showing another account.
   */
  async openHostAccounts(list, activeFile) {
    const comp = this.components.accounts;
    if (!comp) return { primaryId: null, activeError: null };
    const norm = (v) => (comp.normalizeFile ? comp.normalizeFile(v) : String(v || '').replace(/\\/g, '/').toLowerCase());
    const proxyOf = (entry) => String((entry && entry.proxy_url) || '').trim();
    const wantActive = activeFile ? norm(activeFile) : null;
    let primaryId = null;
    let firstId = null;
    let activeError = null;

    for (const acc of list) {
      if (!acc || !acc.session_file || !acc.api_data) continue;
      const isActive = !!wantActive && norm(acc.session_file) === wantActive;
      // An account the user hid stays off until opened again — unless the
      // host asks for exactly that one (opening it brings it back).
      if (!isActive && comp.isHidden && comp.isHidden(acc)) continue;
      try {
        const existing = comp.getAccounts().find((a) => norm(a.session_file) === norm(acc.session_file));
        let id = null;
        if (existing) {
          id = existing.id;
          if (proxyOf(acc) !== proxyOf(existing)) {
            await comp.updateAccountFields(id, { proxy_url: proxyOf(acc) || null });
          }
          await comp.activateAccount(id);
        } else {
          const added = await comp.addAccount(acc);
          id = added && added.id;
        }
        if (id) {
          if (!firstId) firstId = id;
          if (isActive) primaryId = id;
        }
      } catch (error) {
        if (isActive) activeError = error;
        console.warn('⚠️ Host account failed to open:', (error && error.message) || error);
      }
    }
    return { primaryId: activeError ? null : (primaryId || firstId), activeError };
  },

  /**
   * Initialize core systems
   */
  async initCore() {
    console.log('🔧 Initializing core systems...');

    // Restore the saved state, then seed title / language / theme / colors /
    // settings from the host config, all BEFORE the theme, settings and i18n
    // readers run, so they pick them up.
    this.restoreState();
    this.applyHostConfig();

    await this.initTheme();
    await this.loadSettings();

    if (typeof I18n !== 'undefined') {
      await I18n.init({ language: this.hostPreferences.language });
      console.log('🌐 I18n system initialized');
    }

    console.log('✅ Core systems initialized');
  },

  /**
   * Initialize theme system
   */
  async initTheme() {
    return new Promise((resolve) => {
      console.log('🎨 Initializing theme system...');

      const preferredTheme = this.hostPreferences.theme
        || StateStore.get(CONSTANTS.STATE_KEYS.THEME, null);

      if (preferredTheme && CONSTANTS.THEMES[preferredTheme.toUpperCase()]) {
        this.setTheme(preferredTheme);
      } else {
        this.setTheme(CONSTANTS.THEMES.DARK);
      }

      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        const currentTheme = StateStore.get(CONSTANTS.STATE_KEYS.THEME, null);
        if (!currentTheme || currentTheme === CONSTANTS.THEMES.AUTO) {
          this.setTheme(e.matches ? CONSTANTS.THEMES.DARK : CONSTANTS.THEMES.LIGHT);
        }
      });

      console.log('✅ Theme system initialized');
      resolve();
    });
  },

  /**
   * Load application settings
   */
  async loadSettings() {
    return new Promise((resolve) => {
      console.log('⚙️ Loading application settings...');

      const settings = StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, null);

      if (settings && typeof settings === 'object') {
        this.applySettings(settings);
        console.log('✅ Settings loaded and applied');
      } else {
        console.log('📝 No saved settings found, using defaults');
      }

      resolve();
    });
  },

  /**
   * Apply settings to application
   */
  applySettings(settings) {
    if (settings.virtualScrolling !== undefined) {
      this.config.virtualScrollingEnabled = settings.virtualScrolling;
    }

    console.log('⚙️ Settings applied successfully');
  },

  /**
   * Initialize UI components
   */
  async initComponents() {
    console.log('🧩 Initializing UI components...');

    const components = [
      { name: 'SplashManager', init: () => SplashManager?.init() },
      { name: 'AvatarGenerator', init: () => AvatarGenerator?.init() },
      { name: 'Tooltip', init: () => Tooltip?.setup() },
      {
        name: 'MessageProcessor',
        init: async () => {
          this.components.messageProcessor = MessageProcessor;
          await MessageProcessor?.init();
        },
      },
      {
        name: 'EmojiProcessor',
        init: async () => {
          this.components.emojiProcessor = EmojiProcessor;
          await EmojiProcessor?.init();
        },
      },
      {
        name: 'ModalsComponent',
        init: () => {
          this.components.modals = ModalsComponent;
          ModalsComponent?.setup();
          if (typeof ForwardPicker !== 'undefined' && ForwardPicker.setup) {
            ForwardPicker.setup();
          }
        },
      },
      {
        // After the settings panel: the photo mode is one of its settings.
        name: 'AvatarLoader',
        init: () => {
          if (typeof AvatarLoader !== 'undefined') {
            this.components.avatarLoader = AvatarLoader;
            AvatarLoader.init();
          }
        },
      },
      {
        name: 'AccountsComponent',
        init: () => {
          this.components.accounts = AccountsComponent;
          AccountsComponent?.setup();
        },
      },
      {
        name: 'DialogsComponent',
        init: () => {
          this.components.dialogs = DialogsComponent;
          DialogsComponent?.setup();
        },
      },
      {
        name: 'StoriesComponent',
        init: () => {
          if (typeof StoriesComponent !== 'undefined') {
            this.components.stories = StoriesComponent;
            StoriesComponent.setup();
          }
        },
      },
      {
        name: 'MediaLoaderUI',
        init: () => {
          this.components.mediaLoader = MediaLoaderUI;
          MediaLoaderUI?.init();
        },
      },
      {
        name: 'ChatManager',
        init: () => {
          this.components.chat = ChatManager;
          ChatManager?.init();
        },
      },
      {
        name: 'FileAttach',
        init: () => {
          if (typeof FileAttach !== 'undefined') {
            this.components.fileAttach = FileAttach;
            FileAttach.init();
          }
        },
      },
      {
        name: 'ProfileModal',
        init: () => {
          if (typeof ProfileModal !== 'undefined' && ProfileModal.init) {
            this.components.profileModal = ProfileModal;
            ProfileModal.init();
          }
        },
      },
      {
        name: 'AccountInfoModal',
        init: () => {
          if (typeof AccountInfoModal !== 'undefined' && AccountInfoModal.init) {
            this.components.accountInfoModal = AccountInfoModal;
            AccountInfoModal.init();
          }
        },
      },
      {
        name: 'ContextMenuComponent',
        init: () => {
          this.components.contextMenu = ContextMenuComponent;
          ContextMenuComponent?.init();
        },
      },
      {
        name: 'PopupChatPreview',
        init: () => {
          if (typeof PopupChatPreview !== 'undefined' && PopupChatPreview.init) {
            this.components.popupChatPreview = PopupChatPreview;
            PopupChatPreview.init();
          }
        },
      },
      {
        name: 'PostCounters',
        init: () => {
          if (typeof PostCounters !== 'undefined' && PostCounters.init) {
            this.components.postCounters = PostCounters;
            PostCounters.init();
          }
        },
      },
      {
        name: 'Bots',
        init: () => {
          if (typeof BotActions !== 'undefined' && typeof BotComposer !== 'undefined') {
            this.components.botActions = BotActions;
            this.components.botComposer = BotComposer;
            BotActions.init();
            BotComposer.init();
            if (typeof InlineResults !== 'undefined') {
              this.components.inlineResults = InlineResults;
              InlineResults.init();
            }
          }
        },
      },
      {
        name: 'LauncherComponent',
        init: () => {
          this.components.launcher = LauncherComponent;
          LauncherComponent?.init();
        },
      },
    ];

    for (const component of components) {
      await this.initComponentSafely(component.name, component.init);
    }

    console.log('✅ All UI components initialized');
  },

  /**
   * Safely initialize a component with error handling
   */
  async initComponentSafely(componentName, initFunction) {
    return new Promise((resolve) => {
      try {
        console.log(`🔧 Initializing ${componentName}...`);
        const result = initFunction();

        if (result && typeof result.then === 'function') {
          result
            .then(() => {
              console.log(`✅ ${componentName} initialized successfully`);
              resolve();
            })
            .catch((error) => {
              console.error(`❌ Failed to initialize ${componentName}:`, error);
              resolve();
            });
        } else {
          console.log(`✅ ${componentName} initialized successfully`);
          resolve();
        }
      } catch (error) {
        console.error(`❌ Failed to initialize ${componentName}:`, error);
        resolve();
      }
    });
  },

  /**
   * Initialize WebSocket connection (web_init handshake + dedicated socket)
   *
   * Asks the server to inline the session catalogue in the handshake
   * response (`include_sessions: true`) so `loadAccounts` can render
   * the launcher without a second `web_list_sessions` round-trip.
   */
  async initWebSocket() {
    console.log('🔌 Initializing WebSocket connection...');

    if (typeof WebSocketManager === 'undefined') {
      throw new Error('WebSocket manager is not available');
    }

    this.components.websocket = WebSocketManager;
    this.setupWebSocketEvents();

    try {
      this.updateProgress(25, { key: 'loading.requesting_endpoint' });
      this.updateProgress(35, { key: 'loading.web_init_handshake' });
      await WebSocketManager.connect({ includeSessions: true });

      this.state.connected = true;
      const endpoint = WebSocketManager.dedicatedEndpoint;
      const where = endpoint ? `ws://${endpoint.host}:${endpoint.port}/` : 'dedicated server';
      this.updateProgress(50, { key: 'loading.connected_to', params: { where } });
      console.log('✅ WebSocket connected successfully');
    } catch (error) {
      console.error('❌ WebSocket connection failed:', error);
      throw new Error(
        `Cannot connect to backend at ${WebSocketManager.serverUrl}: ${error.message}`
      );
    }
  },

  /**
   * Setup WebSocket event listeners
   */
  setupWebSocketEvents() {
    const ws = this.components.websocket;

    ws.on('connected', () => {
      this.state.connected = true;
      this.events.dispatchEvent(
        new CustomEvent('connectionStateChanged', {
          detail: { connected: true },
        })
      );
    });

    ws.on('disconnected', () => {
      this.state.connected = false;
      this.events.dispatchEvent(
        new CustomEvent('connectionStateChanged', {
          detail: { connected: false },
        })
      );
    });

    ws.on('error', (e) => {
      this.showError({ messageKey: 'errors.connection_lost' });
    });

    ws.on('event', (e) => {
      this.handleRealtimeEvent(e.detail);
    });
  },

  /**
   * Enhanced real-time event handling
   */
  handleRealtimeEvent(event) {
    switch (event.type) {
      case CONSTANTS.EVENT_TYPES.NEW_MESSAGE:
        this.handleNewMessage(event.data);
        break;
      case CONSTANTS.EVENT_TYPES.EDIT_MESSAGE:
        this.handleEditMessage(event.data);
        break;
      case CONSTANTS.EVENT_TYPES.DELETE_MESSAGES:
        this.handleDeleteMessages(event.data);
        break;
      case CONSTANTS.EVENT_TYPES.ACCOUNT_UPDATE:
        this.handleAccountUpdate(event.data);
        break;
      case CONSTANTS.EVENT_TYPES.DIALOG_UPDATE:
        this.handleDialogUpdate(event.data);
        break;
      case 'media_download_complete':
        this.handleMediaDownloadComplete(event.data);
        break;
      default:
        console.log('Unhandled event type:', event.type);
    }
  },

  /**
   * Handle new message with enhanced features
   */
  handleNewMessage(data) {
    console.log('📨 New message received:', data);

    if (!data.message || !MessageProcessor.shouldDisplayMessage(data.message)) {
      console.log('📨 Message filtered out or invalid');
      return;
    }

    const peerId = data.peer_id ?? data.target_id ?? data.dialog_id;
    const sessionId = data.session_id;

    // Update chat interface if current dialog matches
    if (ChatManager && ChatManager.currentDialog && ChatManager.currentDialog.id === peerId) {
      ChatManager.addNewMessage(data.message);
    }

    // Update dialog preview in dialogs list
    if (typeof DialogsComponent !== 'undefined') {
      const currentAccount = AccountsComponent.getCurrentAccount();
      if (currentAccount && (!sessionId || currentAccount.session_id === sessionId)) {
        DialogsComponent.updateDialog({
          id: peerId,
          last_message: data.message,
          date: data.message.date,
          unread_count: data.unread_count || 0,
        });
      }
    }

    if (document.hidden && data.message && data.message.text) {
      this.showNotification({
        titleKey: 'notifications.new_message',
        message: data.message.text,
        variant: 'info',
      });
    }
  },

  handleEditMessage(data) {
    console.log('✏️ Message edited:', data);

    const peerId = data.peer_id ?? data.target_id ?? data.dialog_id;
    if (ChatManager && ChatManager.currentDialog && ChatManager.currentDialog.id === peerId) {
      ChatManager.updateMessage(data.message);
    }
  },

  handleDeleteMessages(data) {
    console.log('🗑️ Messages deleted:', data);

    const peerId = data.peer_id ?? data.target_id ?? data.dialog_id;
    if (ChatManager && ChatManager.currentDialog && ChatManager.currentDialog.id === peerId) {
      ChatManager.removeMessages(data.message_ids || data.msg_ids);
    }
  },

  handleAccountUpdate(data) {
    if (this.components.accounts) {
      this.components.accounts.updateAccountStatus(data);
    }
  },

  handleDialogUpdate(data) {
    if (this.components.dialogs) {
      this.components.dialogs.updateDialog(data.dialog);
    }
  },

  handleMediaDownloadComplete(data) {
    console.log('📥 Media download completed:', data);

    const mediaElements = document.querySelectorAll(`[data-media-id="${data.media_id}"]`);
    const mediaUrl = data.media_url || data.file_path;

    mediaElements.forEach((element) => {
      element.classList.remove('loading');

      const img = element.querySelector('img');
      const video = element.querySelector('video');
      const audio = element.querySelector('audio');

      if (img && mediaUrl) {
        img.src = mediaUrl;
        img.style.display = 'block';
      }
      if (video && mediaUrl) {
        video.src = mediaUrl;
        video.style.display = 'block';
      }
      if (audio && mediaUrl) {
        audio.src = mediaUrl;
      }
    });
  },

  /**
   * Refresh the catalogue (and merged runtime status) from the backend.
   * Selection is left to `applyStartupIntent` / the launcher.
   *
   * @param {{ preloaded?: Array }} [options] When the catalogue was
   *   inlined into the `web_init` response, pass it here to skip the
   *   redundant `web_list_sessions` fetch.
   */
  async loadAccounts(options = {}) {
    console.log('👥 Loading accounts from server...');

    if (!this.components.accounts) {
      throw new Error('Accounts component is not available');
    }

    if (!document.getElementById('accounts-list')) {
      throw new Error('Accounts list element not found in DOM');
    }

    this.updateProgress(70, { key: 'loading.loading_account_data' });

    try {
      const accounts = await this.components.accounts.loadAccounts(options);
      this.updateProgress(85, { key: 'loading.loaded_accounts', params: { count: accounts.length } });
      console.log(`✅ Successfully loaded ${accounts.length} account(s)`);
      return accounts;
    } catch (error) {
      console.error('❌ Failed to load accounts:', error);
      if (error.message && error.message.includes('WebSocket')) {
        throw new Error(`Connection Error: ${error.message}. Please ensure the WebSocket server is running.`);
      }
      throw new Error(`Account Loading Error: ${error.message || error}`);
    }
  },

  /**
   * Resolve the startup intent (specific session vs launcher) and route
   * the UI accordingly. Falls back to launcher mode whenever the
   * specific session cannot be activated.
   *
   * @param {Object} [options]
   * @param {string} [options.loadError] Error from loadAccounts to surface in launcher.
   */
  async applyStartupIntent(options = {}) {
    if (!this.components.accounts) {
      throw new Error('Accounts component is not available');
    }

    // Host-provided accounts take priority: open the whole set and enter the
    // primary one. Falls through to the normal intent when none opened.
    const hostAccounts = (this._hostConfig && Array.isArray(this._hostConfig.accounts))
      ? this._hostConfig.accounts : null;
    if (hostAccounts && hostAccounts.length && !options.loadError) {
      try {
        const opened = await this.openHostAccounts(hostAccounts, this._hostConfig.activeAccount);
        if (opened.activeError) {
          this.enterLauncherMode({
            accounts: this.components.accounts.getAccounts(),
            error: { error: opened.activeError, titleKey: 'launcher.start_failed' },
          });
          return;
        }
        if (opened.primaryId && (await this.enterMessengerMode(opened.primaryId))) {
          console.log('🚀 Started with host-provided accounts');
          return;
        }
      } catch (error) {
        console.warn('⚠️ Failed to open host-provided accounts:', error.message || error);
      }
    }

    const intent = this.resolveStartupIntent();
    const accounts = this.components.accounts.getAccounts();

    if (intent.mode === 'messenger' && intent.id && !options.loadError) {
      try {
        const ok = await this.enterMessengerMode(intent.id);
        if (ok) {
          console.log('🚀 Started in messenger mode for catalogue', intent.id);
          return;
        }
      } catch (error) {
        console.warn('⚠️ Failed to activate startup session:', error.message || error);
        this.enterLauncherMode({
          accounts,
          error: { error, titleKey: 'launcher.start_failed' },
        });
        return;
      }
      console.warn('⚠️ Requested session is not available, falling back to launcher mode:', intent.id);
      this.enterLauncherMode({
        accounts,
        error: {
          variant: 'warning',
          titleKey: 'launcher.session_unavailable',
          descriptionKey: 'launcher.session_unavailable_hint',
          detail: intent.id,
        },
      });
      return;
    }

    this.enterLauncherMode({
      accounts,
      error: options.loadError || null,
    });
  },

  /**
   * Resolve which catalogue entry (if any) should be activated
   * automatically. Priority: window override → URL query → remembered
   * last catalogue id. Anything else falls back to the launcher.
   */
  resolveStartupIntent() {
    const startup = CONSTANTS.STARTUP || {};
    const params = startup.URL_PARAMS || {};
    const idParam = params.ID || 'id';
    const modeParam = params.MODE || 'mode';

    const accountsComp = this.components.accounts;
    const isKnown = (id) => !!(id && accountsComp && accountsComp.getAccountByCatalogueId && accountsComp.getAccountByCatalogueId(id));

    let mode = startup.DEFAULT_MODE || 'launcher';
    let id = null;

    const intent = typeof window !== 'undefined' ? window.MessengerStartup : null;
    if (intent) {
      // Accept either explicit catalogue `id` or the legacy
      // `session_id` field for compatibility with bookmarked URLs.
      if (intent.id) id = intent.id;
      else if (intent.session_id) id = intent.session_id;
      if (intent.mode) mode = intent.mode;
    }

    if (!id) {
      try {
        const url = new URL(window.location.href);
        const urlId = url.searchParams.get(idParam) || url.searchParams.get('session_id');
        const urlMode = url.searchParams.get(modeParam);
        if (urlId) id = urlId;
        if (urlMode) mode = urlMode;
      } catch (error) {
        // Ignore malformed URLs.
      }
    }

    if (!id && accountsComp && accountsComp.getRememberedCatalogueId) {
      const remembered = accountsComp.getRememberedCatalogueId();
      const hidden = isKnown(remembered) && accountsComp.isHidden &&
        accountsComp.isHidden(accountsComp.getAccountByCatalogueId(remembered));
      if (isKnown(remembered) && !hidden) {
        id = remembered;
        mode = 'messenger';
      }
    }

    if (id && mode !== 'launcher') {
      mode = 'messenger';
    }

    return { mode, id };
  },

  /**
   * Show the messenger UI for the given catalogue entry. Starts the
   * MTProto session on demand (via `web_start_session`) when the entry
   * is not yet running.
   *
   * @returns {Promise<boolean>} `true` on success, `false` when the
   *   catalogue entry does not exist.
   */
  async enterMessengerMode(catalogueId) {
    if (!this.components.accounts) return false;
    if (!catalogueId) return false;

    const known = this.components.accounts.getAccountByCatalogueId(catalogueId);
    if (!known) return false;

    const account = await this.components.accounts.activateAccount(catalogueId);
    if (!account || !account.session_id) return false;

    if (this.components.launcher && this.components.launcher.isVisible()) {
      this.components.launcher.hide();
    }

    const appRoot = document.getElementById('app');
    if (appRoot) {
      appRoot.classList.remove('hidden');
      // `showSplashScreen` calls jQuery `.hide()` which sets inline
      // `display:none`; clearing it here lets the CSS `display:flex`
      // rule for `.app` take over.
      appRoot.style.display = '';
    }

    this.state.firstRun = false;
    this.state.mode = 'messenger';
    return true;
  },

  /**
   * "Hide" from an account's context menu: the account leaves the sidebar
   * and stays in the launcher (see `AccountsComponent.hideAccount`). The
   * notice offers to bring it straight back.
   */
  async hideAccount(catalogueId) {
    const accounts = this.components.accounts;
    if (!accounts || !catalogueId) return false;
    const wasCurrent = this.isCurrentAccount(catalogueId);
    try {
      await accounts.hideAccount(catalogueId);
    } catch (error) {
      console.error('Failed to hide account:', error);
      Toast.fromError(error, { action: CONSTANTS.API_METHODS.STOP_SESSION, titleKey: 'accounts.hide_failed' });
      return false;
    }
    await this.afterAccountLeft(wasCurrent);
    Toast.show({
      messageKey: 'accounts.hidden',
      variant: 'info',
      action: { labelKey: 'accounts.hidden_undo', onClick: () => this.enterMessengerMode(catalogueId) },
    });
    return true;
  },

  /**
   * "Delete" from an account's context menu, after a confirmation: the
   * catalogue entry goes (see `AccountsComponent.deleteAccount`); the
   * `.session` file on disk stays.
   */
  async deleteAccount(catalogueId) {
    const accounts = this.components.accounts;
    if (!accounts || !catalogueId) return false;
    const account = accounts.getAccountByCatalogueId(catalogueId);
    if (!account) return false;
    const label = account.name || [account.first_name, account.last_name].filter(Boolean).join(' ') ||
      (account.username ? `@${account.username}` : '') || account.phone || '';
    const confirmed = await Dialog.confirm(I18n.t('accounts.delete_confirm_message', { name: label }), {
      title: I18n.t('accounts.delete_confirm_title'),
      danger: true,
      okLabel: I18n.t('accounts.delete_confirm_ok'),
    });
    if (!confirmed) return false;

    const wasCurrent = this.isCurrentAccount(catalogueId);
    try {
      await accounts.deleteAccount(catalogueId);
    } catch (error) {
      console.error('Failed to delete account:', error);
      Toast.fromError(error, { action: CONSTANTS.API_METHODS.DELETE_SESSION, titleKey: 'launcher.remove_failed' });
      return false;
    }
    await this.afterAccountLeft(wasCurrent);
    Toast.success({ messageKey: 'accounts.deleted' });
    return true;
  },

  isCurrentAccount(catalogueId) {
    const current = this.components.accounts && this.components.accounts.getCurrentAccount();
    return !!current && current.id === catalogueId;
  },

  /**
   * The open account left the sidebar: the next running one takes its
   * place, or the launcher opens when none is left.
   */
  async afterAccountLeft(wasCurrent) {
    if (!wasCurrent) return;
    const accounts = this.components.accounts;
    const next = accounts.getRunningAccounts()[0];
    if (next && next.id) {
      try {
        if (await this.enterMessengerMode(next.id)) return;
      } catch (error) {
        console.warn('⚠️ Could not open the next account:', (error && error.message) || error);
      }
    }
    if (typeof ChatManager !== 'undefined' && ChatManager.hideChat) ChatManager.hideChat();
    const remaining = accounts.getAccounts();
    this.enterLauncherMode({
      accounts: remaining,
      subtitleKey: remaining.length ? 'accounts.subtitle_switch_or_add' : 'accounts.subtitle_first_session',
      closable: false,
    });
  },

  /**
   * Show the launcher screen and hide the messenger UI.
   * @param {Object} [options]
   * @param {Array}  [options.accounts]      Override list (defaults to current snapshot).
   * @param {null|string|Error|object} [options.error] Optional failure
   *   banner — anything `Banner.set` accepts.
   * @param {string} [options.subtitle]      Optional pre-translated subtitle override.
   * @param {string} [options.subtitleKey]   Optional i18n key — re-translates on language switch.
   * @param {Object} [options.subtitleParams] Optional params for the subtitle key.
   * @param {boolean}[options.closable]      Whether the launcher exposes a close button.
   */
  enterLauncherMode(options = {}) {
    if (!this.components.launcher) {
      console.warn('⚠️ Launcher component is not available');
      return;
    }

    const accounts = options.accounts || (this.components.accounts ? this.components.accounts.getAccounts() : []);

    if (this.components.accounts && this.components.accounts.clearCurrentAccount) {
      this.components.accounts.clearCurrentAccount();
    }

    this.state.firstRun = accounts.length === 0;
    this.state.mode = 'launcher';

    this.components.launcher.show(accounts, {
      error: options.error || null,
      subtitle: options.subtitle || null,
      subtitleKey: options.subtitleKey || null,
      subtitleParams: options.subtitleParams || null,
      closable: options.closable === true,
    });
  },

  /**
   * Re-fetch sessions and refresh the launcher list (used by the
   * "Refresh" button and by `account-list-changed` events).
   */
  async refreshLauncherSessions() {
    if (!this.components.accounts) return;
    try {
      const accounts = await this.components.accounts.loadAccounts();
      if (this.components.launcher && this.components.launcher.isVisible()) {
        this.components.launcher.update(accounts);
      }
    } catch (error) {
      console.error('❌ Failed to refresh launcher sessions:', error);
      if (this.components.launcher) {
        this.components.launcher.setError({
          error,
          titleKey: 'launcher.refresh_failed',
          onRetry: () => this.refreshLauncherSessions(),
          dismissible: true,
        });
      }
    }
  },

  /**
   * Report a startup failure on the splash screen, which stays up: there
   * is no application behind it to fall back to.
   *
   * The presentation belongs to `SplashManager`, which owns that surface;
   * this only decides that the failure is worth showing there.
   *
   * @param {*} error - Any thrown value.
   */
  showSplashError(error) {
    if (typeof SplashManager === 'undefined' || !SplashManager.setError) {
      console.error('Splash manager is not available; startup failure:', error);
      return;
    }
    SplashManager.setError({ error, action: 'initialize' });
  },

  /**
   * Responsive handling — wires up the mobile single-view stack and
   * the slide-out accounts drawer.
   *
   * On viewports ≤ 768px the shell switches between two views (chat
   * vs. dialogs) by toggling `data-view` on `#app`. The drawer state
   * is tracked via `data-drawer`. Both are read by `css/responsive.css`
   * to drive the transforms — JS only owns the state, not the
   * presentation.
   */
  setupResponsiveHandling() {
    const appEl = document.getElementById('app');
    const mql = window.matchMedia('(max-width: 768px)');

    this.mobile = {
      appEl,
      mql,
      isActive: false,
      pendingScrollerKick: null,
    };

    const onBreakpointChange = () => {
      this.mobile.isActive = mql.matches;
      this.refreshMobileViewState();
    };

    mql.addEventListener('change', onBreakpointChange);
    onBreakpointChange();

    this.wireMobileNavigation();

    let resizeTimeout;
    const handleResize = () => {
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => this.handleResize(), 200);
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', () => {
      setTimeout(() => this.handleResize(), 350);
    });
  },

  /**
   * Wire the mobile-only UI controls (back button, hamburger,
   * scrim, Escape key) once at startup. Listeners are no-ops on
   * desktop because the buttons are hidden by `responsive.css`.
   */
  wireMobileNavigation() {
    const backBtn = document.getElementById('chat-back-btn');
    if (backBtn) {
      backBtn.addEventListener('click', () => this.setMobileView('dialogs'));
    }

    const menuBtn = document.getElementById('dialogs-menu-btn');
    if (menuBtn) {
      menuBtn.addEventListener('click', () => this.setMobileDrawer(true));
    }

    const scrim = document.getElementById('left-panel-scrim');
    if (scrim) {
      scrim.addEventListener('click', () => this.setMobileDrawer(false));
    }

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!this.mobile || !this.mobile.appEl) return;
      if (this.mobile.appEl.getAttribute('data-drawer') === 'open') {
        this.setMobileDrawer(false);
        e.stopPropagation();
      }
    });

    document.addEventListener('dialog-changed', (e) => {
      const dialogId = e && e.detail ? e.detail.dialogId : null;
      if (dialogId != null) {
        this.setMobileView('chat');
        this.setMobileDrawer(false);
      }
    });

    // PlaybackController mounts its header on the first played track.
    // We can only reposition it once it actually exists, so we listen
    // for the create event and run the logic both then and on every
    // subsequent view / breakpoint change (handled inside
    // `setMobileView` / `refreshMobileViewState`).
    document.addEventListener('playback-header-mounted', () => {
      this.repositionPlaybackHeader();
    });
  },

  /**
   * Switch the mobile single-view stack. No-op above the mobile
   * breakpoint so desktop never loses both panels.
   */
  setMobileView(view) {
    if (!this.mobile || !this.mobile.appEl) return;
    if (!this.mobile.isActive) return;
    const target = view === 'chat' ? 'chat' : 'dialogs';
    if (this.mobile.appEl.getAttribute('data-view') === target) return;
    this.mobile.appEl.setAttribute('data-view', target);
    this.repositionPlaybackHeader();
    this.kickScrollerOnNextFrame();
  },

  /**
   * Toggle the slide-out accounts drawer. The CSS animation runs for
   * 220ms; the value is set immediately so the transition starts.
   */
  setMobileDrawer(open) {
    if (!this.mobile || !this.mobile.appEl) return;
    this.mobile.appEl.setAttribute('data-drawer', open ? 'open' : 'closed');
  },

  /**
   * Reset the mobile state machine to a sane value for the current
   * viewport. On desktop both `data-view` and `data-drawer` lose
   * relevance (the CSS ignores them) but we still clear `data-drawer`
   * so an open drawer doesn't linger when the window is widened.
   */
  refreshMobileViewState() {
    if (!this.mobile || !this.mobile.appEl) return;
    const appEl = this.mobile.appEl;

    if (this.mobile.isActive) {
      const hasDialog = !!(ChatManager && ChatManager.currentDialog);
      appEl.setAttribute('data-view', hasDialog ? 'chat' : 'dialogs');
    }

    appEl.setAttribute('data-drawer', 'closed');
    this.repositionPlaybackHeader();
    this.kickScrollerOnNextFrame();
  },

  /**
   * Move the global playback header (`#playback-header`) so it sits
   * above whichever panel is currently in front:
   *
   *   - Desktop, OR mobile + chat view → first child of `#right-panel`
   *     (its default home — appears above the chat header).
   *   - Mobile + dialogs view → first child of `#center-panel`
   *     (appears above the dialogs header, since the chat panel is
   *     slid off-screen and the user can't see the default host).
   *
   * Idempotent: the move only happens when the header is in the
   * wrong parent. Safe to call before the header exists — the
   * `PlaybackController` dispatches `playback-header-mounted` on
   * first creation and the listener calls us again at that point.
   */
  repositionPlaybackHeader() {
    const header = document.getElementById('playback-header');
    if (!header) return;

    const rightPanel = document.getElementById('right-panel');
    const centerPanel = document.getElementById('center-panel');
    if (!rightPanel || !centerPanel) return;

    const shouldHostInDialogs =
      this.mobile && this.mobile.isActive &&
      this.mobile.appEl &&
      this.mobile.appEl.getAttribute('data-view') === 'dialogs';

    const targetHost = shouldHostInDialogs ? centerPanel : rightPanel;
    if (header.parentNode === targetHost && targetHost.firstElementChild === header) {
      return;
    }

    targetHost.insertBefore(header, targetHost.firstElementChild);
  },

  /**
   * The center / right panels resize on a view change; the virtual
   * scroller has to recompute slot heights and visible windows. The
   * kick is debounced via rAF so back-to-back attribute writes only
   * fire one update.
   */
  kickScrollerOnNextFrame() {
    if (!ChatManager || !ChatManager.scroller) return;
    if (this.mobile && this.mobile.pendingScrollerKick) return;
    if (this.mobile) this.mobile.pendingScrollerKick = true;
    requestAnimationFrame(() => {
      if (this.mobile) this.mobile.pendingScrollerKick = null;
      if (ChatManager && ChatManager.scroller && !ChatManager.scroller.isUpdating) {
        ChatManager.scroller.scheduleUpdate('viewport-change');
      }
    });
  },

  handleResize() {
    if (!this.state.initialized) return;
    if (ChatManager && ChatManager.scroller && !ChatManager.scroller.isUpdating) {
      ChatManager.scroller.scheduleUpdate('resize-triggered');
    }
  },

  /**
   * Setup performance optimizations
   */
  setupPerformanceOptimizations() {
    try {
      this.setupMemoryManagement();
      this.setupPerformanceMonitoring();
    } catch (error) {
      console.error('Failed to setup performance optimizations:', error);
    }
  },

  setupMemoryManagement() {
    setInterval(() => {
      if (ChatManager && this.state.initialized) {
        try {
          // Cleanup old sections if method exists
          if (ChatManager.scroller && typeof ChatManager.scroller.updateBuffering === 'function') {
            ChatManager.scroller.updateBuffering();
          }
        } catch (error) {
          console.warn('Memory cleanup failed:', error);
        }
      }
    }, 120000);

    if (performance.memory) {
      setInterval(() => {
        const memoryInfo = performance.memory;
        const usedMB = Math.round(memoryInfo.usedJSHeapSize / 1024 / 1024);

        if (usedMB > 100) {
          console.warn(`⚠️ High memory usage: ${usedMB}MB`);
        }
      }, 300000);
    }
  },

  setupPerformanceMonitoring() {
    try {
      let lastTime = performance.now();
      let frameCount = 0;

      const measureFPS = () => {
        frameCount++;
        const currentTime = performance.now();

        if (currentTime >= lastTime + 1000) {
          const fps = Math.round((frameCount * 1000) / (currentTime - lastTime));

          if (fps < 30) {
            console.warn(`⚠️ Low FPS detected: ${fps}`);
          }

          frameCount = 0;
          lastTime = currentTime;
        }

        requestAnimationFrame(measureFPS);
      };

      requestAnimationFrame(measureFPS);
    } catch (error) {
      console.error('Failed to setup performance monitoring:', error);
    }
  },

  /**
   * Track connectivity and keep the shell's connection strip in sync.
   *
   * Two independent signals feed it: the browser's own online/offline
   * events (the machine lost its network) and the server socket's state
   * (the machine is fine but the backend is not). Both end in the same
   * place, because from the user's side they are the same condition —
   * messages are not moving — and the difference belongs in the wording,
   * not in two competing indicators.
   *
   * The strip is a standing condition rather than an event, so it is a
   * `Banner` that persists until the situation changes, not a toast that
   * scrolls away while the app is still offline.
   */
  setupConnectionStatus() {
    window.addEventListener('online', () => {
      this.state.isConnected = true;
      this.renderConnectionState();
    });

    window.addEventListener('offline', () => {
      this.state.isConnected = false;
      this.renderConnectionState();
    });

    if (typeof WebSocketManager !== 'undefined' && WebSocketManager.on) {
      WebSocketManager.on('state', (event) => {
        this.state.socketState = event && event.detail ? event.detail.state : null;
        this.renderConnectionState();
      });
    }

    this.renderConnectionState();
  },

  /**
   * Draw the current connectivity condition, or clear the strip when
   * there is nothing wrong.
   *
   * A brief reconnect is deliberately not announced: the socket retries
   * with backoff and usually wins within a second, and a strip that
   * flickers on every hiccup trains the user to ignore it.
   */
  renderConnectionState() {
    const host = document.getElementById('app-banner');
    if (!host || typeof Banner === 'undefined') return;

    const states = CONSTANTS.CONNECTION_STATES;
    const socketState = this.state.socketState;
    const impaired = !this.state.isConnected
      || socketState === states.RECONNECTING
      || socketState === states.ERROR;

    // Recovery is an event, not a condition, so it is announced once and
    // then gets out of the way — the strip below only carries the
    // problem, and never a "you are fine" line nobody needs to read.
    if (this.state.connectionImpaired && !impaired) {
      this.showNotification({
        messageKey: 'notifications.connection_restored',
        variant: 'success',
        dedupeKey: 'connection-status',
      });
    }
    this.state.connectionImpaired = impaired;

    if (!this.state.isConnected) {
      Banner.warning(host, {
        icon: 'offline',
        titleKey: 'notifications.connection_lost',
        descriptionKey: 'errors.connection_description',
      });
      return;
    }

    if (socketState === states.RECONNECTING) {
      Banner.warning(host, {
        icon: 'offline',
        titleKey: 'errors.connection_title',
        descriptionKey: 'errors.connection_description',
      });
      return;
    }

    if (socketState === states.ERROR) {
      Banner.error(host, {
        icon: 'offline',
        titleKey: 'errors.connection_title',
        descriptionKey: 'errors.connection_unrecoverable',
        actions: [{
          labelKey: 'errors.reload',
          variant: 'primary',
          icon: 'refresh',
          onClick: () => window.location.reload(),
        }],
      });
      return;
    }

    Banner.clear(host);
  },

  /**
   * Wire interactions for switching between launcher mode and messenger
   * mode. Listens to launcher events and the in-messenger
   * "switch account" button.
   */
  setupModeSwitching() {
    document.addEventListener('launcher-session-selected', async (e) => {
      const id = e.detail && e.detail.id;
      if (!id) return;

      const launcher = this.components.launcher;
      launcher && launcher.setError(null);
      launcher && launcher.setBusy(id, true);

      try {
        const ok = await this.enterMessengerMode(id);
        if (!ok) {
          launcher && launcher.setBusy(null, false);
          launcher && launcher.setError({
            variant: 'warning',
            titleKey: 'launcher.session_unavailable',
            descriptionKey: 'launcher.session_unavailable_hint',
            actions: [{
              labelKey: 'launcher.refresh',
              icon: 'refresh',
              onClick: () => this.refreshLauncherSessions(),
            }],
          });
        }
      } catch (error) {
        console.error('Failed to start session from launcher:', error);
        launcher && launcher.setBusy(null, false);
        launcher && launcher.setError({
          error,
          action: CONSTANTS.API_METHODS.START_SESSION,
          titleKey: 'launcher.start_failed',
          onRetry: () => document.dispatchEvent(
            new CustomEvent('launcher-session-selected', { detail: { id } })
          ),
        });
      }
    });

    document.addEventListener('launcher-add-account', async (e) => {
      const detail = e.detail || {};
      const respond = typeof detail.respond === 'function' ? detail.respond : () => {};

      // Backward compatibility: an empty event simply opens the add view.
      if (!detail.data) {
        if (this.components.launcher && this.components.launcher.openAddView) {
          this.components.launcher.openAddView();
        }
        return;
      }

      if (!this.components.accounts) {
        respond(new Error('Accounts component is unavailable'));
        return;
      }

      try {
        const account = await this.components.accounts.addAccount(detail.data);
        respond(null);
        // Auto-activate the new session for a smooth onboarding flow.
        if (account && account.id) {
          await this.enterMessengerMode(account.id);
        }
      } catch (error) {
        console.error('Failed to register session from launcher:', error);
        respond(error);
      }
    });

    document.addEventListener('launcher-edit-account', async (e) => {
      const detail = e.detail || {};
      const respond = typeof detail.respond === 'function' ? detail.respond : () => {};
      const id = detail.id;
      const data = detail.data || {};

      if (!id || !this.components.accounts) {
        respond('Accounts component is unavailable');
        return;
      }

      try {
        await this.components.accounts.updateAccountFields(id, data);
        respond(null);
        if (this.components.launcher && this.components.launcher.isVisible()) {
          this.components.launcher.update(this.components.accounts.getAccounts());
        }
      } catch (error) {
        console.error('Failed to update session from launcher:', error);
        respond(error && error.message ? error.message : 'Failed to save changes');
      }
    });

    document.addEventListener('launcher-session-remove', async (e) => {
      const id = e.detail && e.detail.id;
      if (!id || !this.components.accounts) return;

      const confirmed =
        typeof Dialog !== 'undefined' && Dialog.confirm
          ? await Dialog.confirm(I18n.t('launcher.remove_confirm_message'), {
              title: I18n.t('launcher.remove_confirm_title'),
              danger: true,
              okLabel: I18n.t('launcher.remove_confirm_ok'),
            })
          : window.confirm(I18n.t('launcher.remove_confirm_message'));
      if (!confirmed) return;

      try {
        this.components.launcher && this.components.launcher.setBusy(id, true);
        await this.components.accounts.removeAccount(id);
        if (this.components.launcher && this.components.launcher.isVisible()) {
          const accounts = this.components.accounts.getAccounts();
          this.components.launcher.update(accounts);
        }
      } catch (error) {
        console.error('Failed to remove session:', error);
        this.components.launcher && this.components.launcher.setBusy(id, false);
        this.components.launcher && this.components.launcher.setError({
          error,
          action: CONSTANTS.API_METHODS.DELETE_SESSION,
          titleKey: 'launcher.remove_failed',
          dismissible: true,
        });
      }
    });

    document.addEventListener('launcher-refresh', () => {
      this.refreshLauncherSessions();
    });

    document.addEventListener('launcher-close', async () => {
      if (!this.components.launcher) return;
      const accountsComp = this.components.accounts;
      const current = accountsComp && accountsComp.getCurrentAccount && accountsComp.getCurrentAccount();
      if (current && current.id) {
        await this.enterMessengerMode(current.id);
        return;
      }
      const accounts = accountsComp ? accountsComp.getAccounts() : [];
      const running = accounts.find((a) => a.session_id) || accounts[0];
      if (running && running.id) {
        await this.enterMessengerMode(running.id);
      }
    });

    document.addEventListener('account-list-changed', () => {
      if (this.components.launcher && this.components.launcher.isVisible()) {
        const accounts = this.components.accounts ? this.components.accounts.getAccounts() : [];
        this.components.launcher.update(accounts);
      }
    });

    const savedBtn = document.getElementById('saved-messages-btn');
    if (savedBtn) {
      savedBtn.addEventListener('click', () => {
        this.setMobileDrawer(false);
        DialogsComponent.openSavedMessages();
      });
    }

    const switchBtn = document.getElementById('switch-account-btn');
    if (switchBtn) {
      switchBtn.addEventListener('click', () => {
        const accounts = this.components.accounts ? this.components.accounts.getAccounts() : [];
        this.enterLauncherMode({
          accounts,
          subtitleKey: 'launcher.switch_subtitle',
          closable: accounts.length > 0,
        });
      });
    }
  },

  /**
   * Setup error handling
   */
  setupErrorHandling() {
    window.addEventListener('error', (event) => {
      this.handleGlobalError(event.error, event);
    });

    window.addEventListener('unhandledrejection', (event) => {
      this.handleGlobalError(event.reason, event);
    });
  },

  handleGlobalError(error, event) {
    this.state.errorCount++;

    if (this.isKnownNonCriticalError(error)) {
      return;
    }

    console.error('Global error caught:', {
      error: error,
      message: error?.message,
      stack: error?.stack,
      event: event,
    });

    if (this.state.errorCount > REPEATED_ERROR_THRESHOLD) {
      this.showNotification({
        titleKey: 'errors.multiple_errors_title',
        messageKey: 'errors.multiple_errors_description',
        variant: 'error',
        dedupeKey: 'multi-error',
        action: {
          labelKey: 'errors.reload',
          onClick: () => window.location.reload(),
        },
      });
    }
  },

  isKnownNonCriticalError(error) {
    if (!error || !error.message) return false;

    const nonCriticalPatterns = [
      'ResizeObserver loop limit exceeded',
      'ResizeObserver loop completed',
      'Non-Error promise rejection captured',
      'Script error.',
    ];

    return nonCriticalPatterns.some((pattern) => error.message.includes(pattern));
  },

  /**
   * Update user activity
   */
  updateUserActivity() {
    this.state.lastActivity = Date.now();
  },

  /**
   * Surface an error to the user through the shared Toast component.
   * Accepts a plain string, an i18n key bundle, or a full Toast options
   * object. `context` is logged for diagnostics and used as the toast
   * title when no explicit title is supplied.
   */
  showError(message, context = null) {
    console.error('Application error:', message, context ? `(${context})` : '');
    if (typeof Toast === 'undefined' || !Toast || typeof Toast.error !== 'function') {
      console.error('Toast component is not available');
      return null;
    }
    const opts = (message && typeof message === 'object' && !Array.isArray(message))
      ? Object.assign({}, message)
      : { message };
    if (context && !opts.title && !opts.titleKey) opts.title = context;
    return Toast.error(opts);
  },

  /**
   * Show notification. Thin wrapper around the Toast component so
   * legacy callsites (`showNotification('text', 'success')`) and new
   * option-object callsites both route to the same component. The
   * variant arg accepts info/success/warning/error.
   */
  showNotification(message, type) {
    if (typeof Toast === 'undefined' || !Toast || typeof Toast.show !== 'function') {
      console.error('Toast component is not available');
      return null;
    }
    if (message && typeof message === 'object' && !Array.isArray(message)) {
      return Toast.show(message);
    }
    return Toast.show(message, { variant: typeof type === 'string' ? type : 'info' });
  },

  /**
   * Request notification permission
   */
  async requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      return permission === 'granted';
    }
    return Notification.permission === 'granted';
  },

  /**
   * Set current account
   */
  setCurrentAccount(account) {
    this.state.currentAccount = account;
    this.events.dispatchEvent(
      new CustomEvent('currentAccountChanged', {
        detail: { account },
      })
    );
  },

  /**
   * Set current dialog
   */
  setCurrentDialog(dialog) {
    this.state.currentDialog = dialog;
    this.events.dispatchEvent(
      new CustomEvent('currentDialogChanged', {
        detail: { dialog },
      })
    );
  },

  /**
   * Get current state
   */
  getState() {
    return { ...this.state };
  },

  /**
   * Cleanup and destroy application
   */
  destroy() {
    if (this.components.websocket) {
      this.components.websocket.disconnect();
    }

    Object.values(this.components).forEach((component) => {
      if (component && typeof component.destroy === 'function') {
        component.destroy();
      }
    });

    if (this.components.contextMenu) {
      this.components.contextMenu.hideContextMenu();
    }

    // Hand the last unsaved change over before the window goes away.
    if (StateStore.isRestored()) StateStore.flush();

    console.log('🔌 Messenger destroyed');
  },
};

// Global error handler
window.addEventListener('error', (event) => {
  console.error('Global error:', event.error);
  MessengerApp.showError('An unexpected error occurred');
});

// Unhandled promise rejection handler
window.addEventListener('unhandledrejection', (event) => {
  console.error('Unhandled promise rejection:', event.reason);
  MessengerApp.showError('An unexpected error occurred');
  event.preventDefault();
});

// Initialize application when DOM is loaded.
//
// When the SDK client guard is present (the standard library boot path)
// we wait for it to complete the host handshake before booting the
// application. The guard rejects the promise when the host cannot be
// trusted, in which case the splash retains its fatal-error state and
// `MessengerApp.init` is intentionally never called.
$(document).ready(() => {
  console.log('📄 DOM loaded, waiting for SDK handshake before initializing Messenger');
  const guard = window.MessengerClient && typeof window.MessengerClient.ready === 'function'
    ? window.MessengerClient.ready()
    : Promise.resolve();
  guard
    .then(() => MessengerApp.init())
    .catch((error) => {
      console.error('SDK guard rejected boot:', error && error.message ? error.message : error);
    });
});

// Cleanup on page unload
$(window).on('beforeunload', () => {
  MessengerApp.destroy();
});

// Export for debugging
window.MessengerApp = MessengerApp;
