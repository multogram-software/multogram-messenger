/**
 * MediaLoaderUI
 *
 * Drives media tile loading inside the virtualized chat list. The
 * tiles themselves are produced by `MessageRenderer.createGalleryItem`
 * with metadata embedded in `data-*` attributes — this module is the
 * runtime that turns those placeholders into rendered images / videos.
 *
 * Loading rules:
 *   - Only tiles inside the current viewport are downloaded. A
 *     dedicated `IntersectionObserver` with a generous root-margin
 *     starts the request slightly before the tile scrolls into view
 *     so the user sees the image already settled in place.
 *   - When the user disables "Auto-load media" in settings, the
 *     observer stops triggering downloads — the user must click the
 *     central `.media-load-btn`. The button itself stays connected
 *     through delegation so subsequent clicks always work.
 *   - Concurrent loads of the same media collapse onto a single
 *     promise via `MediaCache.resolve`, so an album showing the same
 *     photo at multiple zoom levels doesn't re-issue traffic.
 *   - Inline thumbs (`inline_thumb_hex` from `parse_messages`) are
 *     painted instantly as a blurred placeholder, so even when the
 *     full image is still in flight the layout looks finished.
 *   - The shimmer overlay is held for a minimum window so cached
 *     hits don't flash and feel jittery.
 */
const MediaLoaderUI = {
  config: {
    autoLoadMedia: true,
    loadOnIntersection: true,
    // List rows fetch the smallest concrete server thumb — enough to
    // dismiss the blur placeholder, never enough to bust Telegram's
    // per-account download budget. The full asset is only pulled when
    // the user opens the lightbox (see `handleOpen`).
    listThumbSize: 'preview',
    fullThumbSize: 'full',
    intersectionThreshold: 0.05,
    rootMargin: '300px 0px',
    minShimmerMs: 750,
    // How long a tile must remain in the viewport before we issue
    // its `download_media` request. Filters out tiles the user just
    // scrolls past — without this, a fast scroll through 200 photos
    // queues 200 round-trips that immediately get cancelled.
    intersectionDebounceMs: 220,
  },

  // Map<itemId, AbortController-like { aborted: boolean }>
  // Used to cancel a load when the tile is removed before its
  // download settles, so we don't paint into a detached element.
  loadingTokens: new WeakMap(),

  // tile → setTimeout handle that will fire `loadMedia` once the
  // settle window elapses. Cleared the moment the tile leaves the
  // viewport (or the tile itself is torn down).
  pendingTimers: new WeakMap(),

  // Last failure per tile, as the human-readable sentence surfaced by
  // the load button's tooltip when the retry glyph is shown. Stored
  // rather than recomputed so the tooltip and the log agree on what
  // went wrong.
  errors: new WeakMap(),

  intersectionObserver: null,
  mutationObserver: null,
  initialized: false,

  init() {
    if (this.initialized) return;
    this.initialized = true;

    this.setupIntersectionObserver();
    this.bindEvents();
    // The saved settings come with the restored state, which can land after
    // this module set itself up — its DOMContentLoaded fallback runs ahead of
    // the boot. `updateSettings` re-arms the observer for them.
    StateStore.whenRestored(() => this.updateSettings(this.readSavedSettings()));

    if (typeof MediaViewer !== 'undefined' && MediaViewer.init) {
      MediaViewer.init({
        container: 'body',
        enableKeyboard: true,
        enableZoom: true,
        enableFullscreen: true,
      });
    }

    // The chat surface mounts after `DOMContentLoaded`, so we keep
    // re-checking until the messages list exists, then set up the
    // mutation observer that picks up new tiles as they're rendered.
    const wireList = () => {
      const list = document.getElementById('messages-list');
      if (!list) {
        return false;
      }
      this.attachMutationObserver(list);
      this.setupTilesIn(list);
      return true;
    };
    if (!wireList()) {
      const ready = () => {
        if (wireList()) {
          document.removeEventListener('DOMContentLoaded', ready);
        }
      };
      document.addEventListener('DOMContentLoaded', ready);
      // Some component-init flows attach the list later; poll briefly.
      let tries = 0;
      const poll = setInterval(() => {
        if (wireList() || ++tries > 50) clearInterval(poll);
      }, 100);
    }

    if (CONSTANTS.APP.DEBUG) {
      console.log('📸 MediaLoaderUI initialized');
    }
  },

  /**
   * The user-controlled toggles from the saved settings, as an
   * `updateSettings` patch. Absent fields keep the defaults, which match
   * Telegram Web — auto-download is on, viewport-only is on.
   */
  readSavedSettings() {
    const settings = StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, null);
    if (!settings || typeof settings !== 'object') return {};
    return {
      autoLoadMedia: typeof settings.autoLoadMedia === 'boolean'
        ? settings.autoLoadMedia
        : settings.autoDownloadMedia,
      loadOnIntersection: settings.loadOnIntersection,
      listThumbSize: settings.listThumbSize,
    };
  },

  setupIntersectionObserver() {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    if (typeof IntersectionObserver === 'undefined') return;
    if (!this.config.loadOnIntersection) return;

    // The observer is responsible for both directions of the
    // viewport transition:
    //   - entering  → start (or auto-start) the download.
    //   - leaving   → cancel any in-flight download so we don't
    //                 spend bandwidth on tiles the user already
    //                 scrolled past. Mirrors the Telegram clients'
    //                 `FileLoadOperation.cancel` semantics.
    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const tile = entry.target;
          if (entry.isIntersecting) {
            if (!this.config.autoLoadMedia) return;
            if (!this.shouldAutoLoad(tile)) return;
            // Debounced schedule — only tiles that linger in the
            // viewport long enough to be considered "settled" trigger
            // a `download_media` round-trip. Fast-scroll fly-bys are
            // filtered out by the leave handler clearing the timer
            // before it fires.
            this.scheduleLoad(tile);
          } else {
            // Cancel the pending settle timer (no request was issued
            // yet, so this is a free, no-RPC abort).
            this.cancelScheduledLoad(tile);
            if (tile.classList.contains('loading')) {
              // Tile slid out while still downloading — pause (detach).
              // The cache layer keeps the partial chunks alive for a
              // short window so a scroll-back resumes instantly. Hard
              // cancel only fires when the tile is removed from the
              // DOM (see `teardownTilesIn`).
              this.cancelLoad(tile, 'detach');
            }
          }
        });
      },
      {
        threshold: this.config.intersectionThreshold,
        rootMargin: this.config.rootMargin,
      }
    );
  },

  /**
   * Schedule a deferred `loadMedia` for a tile that just entered the
   * viewport. The timer is cleared the moment the tile leaves the
   * viewport again (`cancelScheduledLoad`), so a fast scroll never
   * actually issues a `download_media` request for tiles the user
   * never paused on. Idempotent — re-entering while a timer is still
   * pending is a no-op.
   */
  scheduleLoad(tile) {
    if (!tile) return;
    if (this.pendingTimers.has(tile)) return;
    if (!this.shouldAutoLoad(tile)) return;
    const delay = Math.max(0, this.config.intersectionDebounceMs | 0);
    if (delay === 0) {
      this.loadMedia(tile);
      return;
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(tile);
      if (!tile.isConnected) return;
      if (!this.config.autoLoadMedia) return;
      if (!this.shouldAutoLoad(tile)) return;
      this.loadMedia(tile);
    }, delay);
    this.pendingTimers.set(tile, timer);
  },

  /**
   * Drop the pending settle timer for a tile (if any). Called from
   * the intersection-observer leave path and from `teardownTilesIn`
   * when the tile is removed from the DOM.
   */
  cancelScheduledLoad(tile) {
    if (!tile) return;
    const timer = this.pendingTimers.get(tile);
    if (timer != null) {
      clearTimeout(timer);
      this.pendingTimers.delete(tile);
    }
  },

  /**
   * Watch the messages list for newly inserted gallery tiles. The
   * virtual scroller appends/prepends sections directly without
   * dispatching a custom event, so a `MutationObserver` is the
   * cheapest hook into that pipeline.
   */
  attachMutationObserver(root) {
    if (this.mutationObserver) return;
    this.mutationObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          this.setupTilesIn(node);
          this.setupInlinePlayersIn(node);
          // Restored sections re-create sticker host elements from
          // cached `innerHTML` — re-arm the placeholder + fallback
          // wiring so the bubble still reads as a sticker even
          // though we no longer have the original descriptor.
          if (typeof StickerRenderer !== 'undefined' && StickerRenderer.setupIn) {
            StickerRenderer.setupIn(node);
          }
        });
        mutation.removedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE) return;
          // `MutationObserver` fires `removedNodes` for any node that
          // changes parent — including nodes that were *moved* via
          // `appendChild` to another location. The
          // `quick-reaction-trigger` reparents across message bubbles
          // when the user sweeps their cursor from one message to
          // another; tearing down its Lottie players here would leave
          // the picks as blank `<span class="custom-emoji-stage">`
          // husks at the destination. `node.isConnected` is the
          // canonical "still in the document tree" probe: `true` when
          // the node was moved (= present at a new location), `false`
          // when it was actually destroyed. Skip every cleanup pass
          // in the moved case so the destination keeps the live
          // players intact.
          if (node.isConnected) return;
          this.teardownTilesIn(node);
          this.teardownInlinePlayersIn(node);
          // Detach Lottie players inside sticker hosts so their
          // raf hooks stop firing on detached DOM nodes.
          if (typeof StickerRenderer !== 'undefined' && StickerRenderer.teardownIn) {
            StickerRenderer.teardownIn(node);
          }
          // Same cleanup for any custom-emoji hosts (reaction chips,
          // message-body custom emoji).
          if (typeof CustomEmojiRenderer !== 'undefined' && CustomEmojiRenderer.destroy) {
            node.querySelectorAll && node.querySelectorAll('.custom-emoji-host').forEach((host) =>
              CustomEmojiRenderer.destroy(host)
            );
          }
        });
      }
    });
    this.mutationObserver.observe(root, { childList: true, subtree: true });
  },

  /**
   * Wire `MediaViewer` inline-player controllers into freshly-painted
   * sections. The virtual scroller injects raw DOM via `innerHTML`,
   * so element constructors don't fire — we have to drive the init
   * pass ourselves through the library's `initializeIn` hook.
   */
  setupInlinePlayersIn(root) {
    if (typeof MediaViewer === 'undefined' || !MediaViewer.getInstance) return;
    const viewer = MediaViewer.getInstance();
    if (!viewer || typeof viewer.initializeIn !== 'function') return;
    viewer.initializeIn(root);
  },

  teardownInlinePlayersIn(root) {
    if (typeof MediaViewer === 'undefined' || !MediaViewer.getInstance) return;
    const viewer = MediaViewer.getInstance();
    if (!viewer || typeof viewer.teardownIn !== 'function') return;
    viewer.teardownIn(root);
  },

  /**
   * Discover and prepare every loadable tile inside `root`. Called
   * for the initial DOM, for every freshly-inserted section, and from
   * the loaded-state notification when album frames swap in.
   *
   * The virtual scroller stashes section markup as `innerHTML` when
   * buffering and rebuilds it on restore — restored tiles arrive with
   * `data-media-setup="true"` already set on freshly-created DOM
   * nodes that were never registered with the IntersectionObserver.
   * We therefore use the dataset flag only to skip the first-time
   * inline thumb paint and always (re-)observe non-loaded tiles, so
   * scroll-back through restored sections still triggers auto-load.
   * `IntersectionObserver.observe` is idempotent for live targets.
   */
  setupTilesIn(root) {
    if (!root || !root.querySelectorAll) return;
    const tiles = root.matches && root.matches('.image-gallery-item')
      ? [root]
      : Array.from(root.querySelectorAll('.image-gallery-item'));
    tiles.forEach((tile) => {
      if (tile.classList.contains('loaded')) return;
      // Optimistic-send tiles are sourced from a local file path; the
      // download pipeline has no descriptor to resolve, so skip the
      // observer and the inline-thumb hex decode entirely. The
      // preview `<img>` is painted by the chat renderer when the tile
      // is constructed.
      if (tile.dataset.pending === '1') return;
      if (tile.dataset.mediaSetup !== 'true') {
        tile.dataset.mediaSetup = 'true';
        this.paintInlineThumb(tile);
      }
      if (this.config.loadOnIntersection && this.intersectionObserver) {
        this.intersectionObserver.observe(tile);
      } else if (this.config.autoLoadMedia) {
        // Non-IO fallback (older browsers / disabled flag).
        this.loadMedia(tile);
      }
    });
  },

  /**
   * Stop observing tiles inside a section that's about to leave the
   * DOM and abort their in-flight downloads. Mirrors `cancelLoad`
   * for the case where the tile element itself is being removed
   * (chat switch, virtual-scroller eviction).
   */
  teardownTilesIn(root) {
    if (!root || !root.querySelectorAll) return;
    const tiles = root.matches && root.matches('.image-gallery-item')
      ? [root]
      : Array.from(root.querySelectorAll('.image-gallery-item'));
    tiles.forEach((tile) => {
      if (this.intersectionObserver) this.intersectionObserver.unobserve(tile);
      // Drop any pending settle timer so the upcoming detached node
      // doesn't try to issue a `download_media` after teardown.
      this.cancelScheduledLoad(tile);
      if (tile.classList.contains('loading')) {
        // The tile element itself is going away — hard-cancel so the
        // backend worker stops, and skip the DOM reset (the node is
        // about to be detached anyway).
        const token = this.loadingTokens.get(tile);
        if (token) token.aborted = true;
        const opts = tile._loadOpts;
        const subId = tile._subId;
        if (opts && subId && typeof MediaCache !== 'undefined' && MediaCache.cancel) {
          MediaCache.cancel(opts, subId);
        }
        tile._loadOpts = null;
        tile._subId = null;
      }
    });
  },

  /**
   * Paint the Telegram-supplied stripped JPEG as an instant
   * placeholder. Skipped when the tile already has the inline thumb
   * or a fully-loaded image attached. The bytes ship as a stripped
   * photo (version-prefixed, headers removed) — `MediaUtils`
   * reconstructs a full JPEG so the browser can decode it directly.
   */
  paintInlineThumb(tile) {
    if (!tile || tile.classList.contains('loaded')) return;
    if (tile.querySelector('.inline-thumb')) return;
    const hex = tile.dataset.inlineThumb;
    if (!hex) return;
    const url = MediaUtils.inlineThumbToDataUrl(hex);
    if (!url) return;
    const img = document.createElement('img');
    img.className = 'inline-thumb';
    img.src = url;
    img.alt = '';
    img.draggable = false;
    img.setAttribute('aria-hidden', 'true');
    // Inline-first ensures the placeholder paints before any other
    // overlay (load button, shimmer) so the tile never looks empty.
    tile.insertBefore(img, tile.firstChild);
  },

  bindEvents() {
    // Manual load / retry — delegated so it survives virtualisation.
    document.addEventListener('click', (e) => {
      const loadBtn = e.target.closest('.media-load-btn');
      if (!loadBtn || loadBtn.disabled) return;
      const tile = loadBtn.closest('.image-gallery-item');
      if (!tile) return;
      e.preventDefault();
      e.stopPropagation();
      // Manual click overrides any "I gave up" state on the tile.
      tile.classList.remove('error');
      this.loadMedia(tile, { force: true });
    });

    // Click on a loaded tile → open the lightbox if available.
    document.addEventListener('click', (e) => {
      const tile = e.target.closest('.image-gallery-item.loaded');
      if (!tile) return;
      if (e.target.closest('.media-load-btn')) return;
      this.handleOpen(tile);
    });

    // React to settings changes broadcast by the modal.
    document.addEventListener('settings-changed', (e) => {
      const settings = (e && e.detail) || {};
      this.updateSettings({
        autoLoadMedia: settings.autoLoadMedia !== undefined ? settings.autoLoadMedia : settings.autoDownloadMedia,
        loadOnIntersection: settings.loadOnIntersection,
        listThumbSize: settings.listThumbSize,
      });
    });
  },

  shouldAutoLoad(tile) {
    if (!tile || tile.classList.contains('loaded')) return false;
    if (tile.classList.contains('loading')) return false;
    if (tile.classList.contains('error')) return false;
    return true;
  },

  /**
   * Resolve the descriptor object the backend understands from a
   * tile's dataset. Album frames share the photo id but differ by
   * `access_hash` + `file_reference`, so all three must travel.
   *
   * `id` and `access_hash` are 64-bit signed integers — they exceed
   * the JS Number safe range (~2^53), so the backend ships them as
   * decimal strings and we round-trip them as strings. Calling
   * `Number()` on them would silently corrupt the low bits and the
   * server would reject the request.
   */
  buildDescriptor(tile) {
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
        // ignore malformed sizes attribute
      }
    }
    // `thumbs` / `video_thumbs` are the document-side thumbnail
    // catalogue. Forwarding them lets the backend map `thumb_size:
    // 'preview'` / `'small'` to a real JPEG variant (typically ~14 KB)
    // instead of degrading to the original-quality file when the
    // descriptor lacks the variant table.
    if (ds.thumbs) {
      try {
        const parsed = JSON.parse(ds.thumbs);
        if (Array.isArray(parsed) && parsed.length) descriptor.thumbs = parsed;
      } catch (_) {
        // ignore malformed thumbs attribute
      }
    }
    if (ds.videoThumbs) {
      try {
        const parsed = JSON.parse(ds.videoThumbs);
        if (Array.isArray(parsed) && parsed.length) descriptor.video_thumbs = parsed;
      } catch (_) {
        // ignore malformed video-thumbs attribute
      }
    }
    Object.keys(descriptor).forEach((k) => descriptor[k] === undefined && delete descriptor[k]);
    return descriptor;
  },

  buildResolveOptions(tile, overrides = {}) {
    const account = (typeof AccountsComponent !== 'undefined' && AccountsComponent.getCurrentAccount)
      ? AccountsComponent.getCurrentAccount()
      : null;
    if (!account || !account.session_id) {
      throw new Error('No active account');
    }
    const opts = {
      sessionId: account.session_id,
      thumbSize: overrides.thumbSize || this.config.listThumbSize,
    };
    const descriptor = this.buildDescriptor(tile);
    if (descriptor.id != null) {
      opts.media = descriptor;
    } else {
      opts.target = tile.dataset.targetId || tile.dataset.parentTargetId;
      opts.msgId = tile.dataset.parentMessageId ? Number(tile.dataset.parentMessageId) : undefined;
      opts.mediaIndex = tile.dataset.index ? Number(tile.dataset.index) : 0;
    }
    return opts;
  },

  /**
   * Load (or retry) a single tile. Subscribes the tile to a
   * `MediaCache` session — issues a single `download_media`
   * round-trip and uses the resulting `media_url` as the tile image
   * source. The browser fetches the bytes on demand from the same
   * URL via HTTP Range, so off-screen tiles don't waste bandwidth.
   *
   * `tile._loadOpts` and `tile._subId` are stashed for `cancelLoad`,
   * which routes detach (pause) or cancel (hard) to `MediaCache`.
   */
  async loadMedia(tile, options = {}) {
    if (!tile) return;
    if (!options.force && tile.classList.contains('loaded')) return;
    if (tile.classList.contains('loading')) return;
    // Pending-upload tiles have no resolvable descriptor — bail out
    // before `buildResolveOptions` throws on the missing access hash.
    if (tile.dataset.pending === '1') return;

    let resolveOptions;
    try {
      resolveOptions = this.buildResolveOptions(tile);
    } catch (error) {
      this.setErrorState(tile, error);
      return;
    }

    // Fast path: the bytes are already in the in-memory cache from a
    // previous load (e.g. the bubble was just rebuilt by an edit, an
    // optimistic-send graduation, or a buffered section restore). Skip
    // the shimmer flash that `setLoadingState` would otherwise hold for
    // `minShimmerMs` and paint the image straight onto the tile — the
    // user sees no transient `loading` overlay on media that is, from
    // their perspective, already loaded.
    if (!options.force && typeof MediaCache !== 'undefined' && MediaCache.peek) {
      try {
        const cached = MediaCache.peek(resolveOptions);
        if (cached && cached.url) {
          await this.applyEntry(tile, cached);
          tile.classList.add('loaded');
          tile._loadOpts = null;
          tile._subId = null;
          return;
        }
      } catch (_) {
        // Fall through to the standard load path on any peek/apply
        // failure — the resolver below is the canonical source of truth.
      }
    }

    const token = { aborted: false };
    this.loadingTokens.set(tile, token);
    const subId = tile.dataset.itemId || `tile-${++MediaLoaderUI._subSeq}`;
    tile._loadOpts = resolveOptions;
    tile._subId = subId;
    this.setLoadingState(tile, true);

    try {
      const entry = await MediaCache.attach(resolveOptions, subId);
      if (token.aborted || !tile.isConnected) {
        return;
      }
      await this.applyEntry(tile, entry);
      tile.classList.add('loaded');
      tile._loadOpts = null;
      tile._subId = null;
    } catch (error) {
      // Cancellation isn't a failure — viewport leave or DOM removal
      // dropped the subscriber. UI was reset by `cancelLoad`.
      if (error && error.cancelled) {
        if (!token.aborted) this.resetToIdle(tile);
        return;
      }
      console.warn('MediaLoader: load failed', error);
      this.errors.set(tile, ErrorPresenter.summary(error, {
        action: CONSTANTS.API_METHODS.DOWNLOAD_MEDIA,
      }));
      // Stale file-references can be cleared from the local cache so
      // the next attempt re-issues the upstream call. The descriptor
      // itself is still stale until `parse_messages` re-runs, so we
      // surface the error and let the user retry manually.
      if (error && /FILE_REFERENCE/i.test(error.code || error.message || '')) {
        try {
          MediaCache.forget(resolveOptions);
        } catch (_) {
          // ignore
        }
      }
      this.setErrorState(tile, error);
    } finally {
      if (!token.aborted) {
        this.setLoadingState(tile, false);
      }
    }
  },

  /**
   * Subscriber id sequence — only used when the tile renderer
   * forgot to set `data-item-id` (it shouldn't, but defensive).
   */
  _subSeq: 0,

  /**
   * Pause / cancel an in-flight download on `tile`.
   *
   * `mode === 'detach'` (default): ask `MediaCache` to drop our
   *   subscription. The session keeps its partial chunk buffer; if
   *   the tile re-enters the viewport within `AUTO_CANCEL_MS` the
   *   download resumes from the saved offset. Used when the tile
   *   scrolls out of view but stays in the DOM.
   *
   * `mode === 'cancel'`: hard-terminate the session and fire
   *   `cancel_download` so the backend worker stops pulling bytes.
   *   Used when the tile is being removed from the DOM (chat
   *   switch, virtual-scroller eviction, settings cache wipe).
   */
  cancelLoad(tile, mode = 'detach') {
    if (!tile) return;
    const token = this.loadingTokens.get(tile);
    if (token) token.aborted = true;
    const opts = tile._loadOpts;
    const subId = tile._subId;
    if (opts && subId && typeof MediaCache !== 'undefined') {
      if (mode === 'cancel' && MediaCache.cancel) {
        MediaCache.cancel(opts, subId);
      } else if (MediaCache.detach) {
        MediaCache.detach(opts, subId);
      }
    }
    tile._loadOpts = null;
    tile._subId = null;
    this.resetToIdle(tile);
  },

  /**
   * Restore a tile to its pre-load visual state — used when a load
   * is cancelled (viewport leave) so the user can re-trigger it on
   * scroll-back without seeing a stuck spinner.
   */
  resetToIdle(tile) {
    if (!tile) return;
    if (tile._shimmerHide) {
      clearTimeout(tile._shimmerHide);
      tile._shimmerHide = null;
    }
    tile.classList.remove('loading', 'error');
    const btn = tile.querySelector('.media-load-btn');
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('loading', 'error');
      btn.removeAttribute('aria-busy');
      btn.style.display = '';
      btn.innerHTML = MediaLoaderUI.idleSvg();
      this.appendSizeLabel(tile, btn);
    }
  },

  /**
   * Re-attach the byte-size label that the chat renderer initially
   * appended to the load button — `resetToIdle` blows the button's
   * inner HTML away so the spinner / retry glyph can render
   * cleanly, and we want the size pill back when we restore.
   */
  appendSizeLabel(tile, btn) {
    if (!tile || !btn) return;
    const size = Number(tile.dataset.size);
    if (!Number.isFinite(size) || size <= 0) return;
    if (btn.querySelector('.media-load-size')) return;
    const span = document.createElement('span');
    span.className = 'media-load-size';
    span.textContent = (typeof Utils !== 'undefined' && Utils.formatFileSize)
      ? Utils.formatFileSize(size)
      : `${size} B`;
    btn.appendChild(span);
  },

  /**
   * Paint a resolved cache entry onto a tile. The list-row download
   * is always a thumbnail-sized JPEG (`thumb_size` defaults to
   * `preview` — see `loadSettings`), so even for video / round tiles
   * the bytes the cache hands back are a still image. We render it
   * via `<img>` and let the play overlay communicate that the
   * underlying media is a video; the actual video file is only
   * fetched when the user opens the lightbox (`handleOpen`).
   *
   * GIF tiles take a second pass: after the preview lands we kick
   * off a `full` resolve and swap the `<img>` for a `<video>` that
   * autoplays + loops + is muted (no controls). That matches
   * Telegram's inline GIF behaviour — the chat surface animates
   * without the user having to click play.
   */
  async applyEntry(tile, entry) {
    if (!entry || !entry.url) return;

    // Stash the resolved cache key on the tile so the context menu
    // and the lightbox can act on it without re-doing the lookup.
    if (entry.cacheKey) tile.dataset.cacheKey = entry.cacheKey;
    if (entry.fileName) tile.dataset.fileName = entry.fileName;
    tile.dataset.mediaUrl = entry.url;
    // Mirror onto `data-src` so the MediaViewer library — which
    // reads URLs through jQuery's `.data('src')` — can render the
    // preview thumbnail in the lightbox before the full asset lands.
    tile.dataset.src = entry.url;

    try {
      await this.attachImage(tile, entry);
    } catch (error) {
      // A GIF stored without a still thumbnail (common for those sent
      // through inline bots) answers its preview with the clip itself:
      // drop the still that cannot render and let the loop below play.
      if (tile.dataset.mediaType !== 'gif') throw error;
      const broken = tile.querySelector('img.gallery-image');
      if (broken) broken.remove();
    }

    const thumb = tile.querySelector('.inline-thumb');
    if (thumb) {
      if (tile.classList.contains('letterbox')) {
        // Letterbox tiles keep the blurred thumb as a permanent
        // backdrop behind the contained image — Telegram-style for
        // extreme aspect ratios. The CSS rule keyed off `.letterbox`
        // pins the opacity at 1 even when the `.loaded` modifier
        // would normally fade it.
      } else {
        // Fade the thumb out so the swap is invisible — no blank
        // frame between the placeholder and the real image.
        thumb.style.opacity = '0';
        setTimeout(() => thumb.remove(), 220);
      }
    }

    if (tile.dataset.mediaType === 'gif') {
      // Fire-and-forget — the gif loop is a UX improvement, not a
      // hard requirement. If the full download fails, the still
      // preview is still showing so the bubble doesn't look broken.
      this.upgradeToInlineVideo(tile).catch(() => { /* */ });
    }
  },

  /**
   * Replace the preview `<img>` on a GIF tile with an autoplaying
   * `<video loop muted playsinline>` pointed at the full media URL.
   * Drives the inline animation users expect for GIFs — Telegram
   * stores them as silent looping MP4s on the wire, so it's the
   * same `download_media` round-trip as any other video.
   *
   * Resolves once the swap has been issued (the video element may
   * still be buffering when this returns).
   */
  async upgradeToInlineVideo(tile) {
    if (!tile || !tile.isConnected) return;
    if (tile.dataset.gifUpgraded === 'true') return;
    tile.dataset.gifUpgraded = 'true';
    if (typeof MediaCache === 'undefined') return;
    let opts;
    try {
      opts = this.buildResolveOptions(tile, { thumbSize: this.config.fullThumbSize });
    } catch (_) { return; }
    const subId = tile.dataset.itemId || `gif-${++MediaLoaderUI._subSeq}`;
    let entry;
    try {
      entry = await MediaCache.attach(opts, subId);
    } catch (error) {
      tile.dataset.gifUpgraded = 'false';
      return;
    }
    if (!tile.isConnected || !entry || !entry.url) return;
    const video = document.createElement('video');
    video.className = 'gallery-video';
    video.muted = true;
    video.loop = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.setAttribute('aria-hidden', 'true');
    video.src = entry.url;
    const oldImg = tile.querySelector('img.gallery-image');
    if (oldImg) oldImg.replaceWith(video);
    else tile.appendChild(video);
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => { /* autoplay may be blocked — visible still frame is fine */ });
    }
  },

  attachImage(tile, entry) {
    return new Promise((resolve, reject) => {
      const existing = tile.querySelector('img.media-image, img.gallery-image');
      const img = existing || document.createElement('img');
      img.className = 'gallery-image';
      img.alt = '';
      img.draggable = false;
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to render image'));
      img.src = entry.url;
      if (!existing) tile.appendChild(img);
    });
  },

  /**
   * Click handler for a loaded tile. Drives the `MediaViewer`
   * lightbox: builds a media-item array where each entry carries the
   * preview-thumb URL (already painted on the tile) plus a lazy
   * full-quality resolver (`getFull`). The lightbox calls `getFull`
   * for the focused item the moment it opens — and again for any
   * sibling the user navigates to — so the network only fetches
   * full-resolution bytes for media the user is actually looking at.
   *
   * This mirrors the official Telegram clients' behaviour: scrolling
   * the chat costs a thumbnail per visible row, opening a media
   * triggers the original-quality download.
   */
  handleOpen(tile) {
    const viewer = (typeof MediaViewer !== 'undefined' && MediaViewer.getInstance)
      ? MediaViewer.getInstance()
      : null;
    if (!viewer) return;

    const gallery = tile.closest('.image-gallery');
    if (gallery) {
      const tiles = Array.from(gallery.querySelectorAll('.image-gallery-item'));
      const clickedIndex = Math.max(0, tiles.indexOf(tile));
      const items = tiles.map((el) => this.buildViewerItem(el));
      try {
        viewer.openGallery($(gallery), clickedIndex, items);
        return;
      } catch (error) {
        console.warn('MediaViewer.openGallery failed:', error);
      }
    }

    // Stand-alone tile fallback (no enclosing gallery).
    try {
      viewer.openSingleItem($(tile), this.buildViewerItem(tile));
    } catch (error) {
      console.warn('MediaViewer.openSingleItem failed:', error);
    }
  },

  /**
   * Build the descriptor a `MediaViewer` instance consumes.
   *
   * Fields:
   *   - `src`            cached preview blob URL (small thumb).
   *   - `inlineThumbUrl` Telegram stripped JPEG painted as the blur
   *                      placeholder while the original is downloading
   *                      — preferred over `src` because it sizes to
   *                      the *original* aspect ratio, eliminating the
   *                      thumb-then-original size jump.
   *   - `width`/`height` natural pixel dimensions; the lightbox uses
   *                      them to pin the loading frame to the same
   *                      aspect ratio the eventual image / video will
   *                      have, so swap-in is seamless.
   *   - `getFull(onProgress)` triggers the original-quality download
   *                      lazily and reports buffer progress.
   *
   * `getFull` is a function (not a pre-started promise) so siblings
   * the user never navigates to never hit the network.
   */
  buildViewerItem(tile) {
    if (!tile) return null;
    const previewUrl = tile.dataset.src
      || tile.dataset.mediaUrl
      || (tile.querySelector('.inline-thumb') && tile.querySelector('.inline-thumb').src)
      || null;
    const mediaType = (tile.dataset.mediaType || 'photo').toLowerCase();
    const inlineThumbHex = tile.dataset.inlineThumb || null;
    const inlineThumbUrl = inlineThumbHex
      ? MediaUtils.inlineThumbToDataUrl(inlineThumbHex)
      : null;
    const width = Number(tile.dataset.width);
    const height = Number(tile.dataset.height);
    return {
      element: $(tile),
      tile,
      src: previewUrl,
      inlineThumbUrl,
      width: Number.isFinite(width) && width > 0 ? width : null,
      height: Number.isFinite(height) && height > 0 ? height : null,
      type: mediaType,
      getFull: (onProgress) => this.resolveFullQuality(tile, onProgress),
      // Drop the in-memory cache entry for this descriptor — used by
      // the lightbox's Retry button so a fresh `download_media` call
      // is issued instead of re-handing a stale URL.
      forgetFull: () => this.forgetFullQuality(tile),
    };
  },

  forgetFullQuality(tile) {
    if (!tile || typeof MediaCache === 'undefined') return;
    let opts;
    try {
      opts = this.buildResolveOptions(tile, { thumbSize: this.config.fullThumbSize });
    } catch (_) {
      return;
    }
    if (typeof MediaCache.forget === 'function') {
      MediaCache.forget(opts);
    }
    if (typeof MediaCache.cancel === 'function') {
      // If a session is in flight (terminated mid-stream), tear it
      // down so the next attach starts a fresh one.
      MediaCache.cancel(opts);
    }
  },

  /**
   * Resolve (or kick off) the original-quality download for `tile`.
   * Returns the `MediaCache` entry — `entry.url` is the backend HTTP
   * media URL the lightbox should display, `entry.mime` lets the
   * lightbox decide between `<img>` (image MIME) and `<video>` (video
   * MIME) for the full payload.
   *
   * Cache hits return immediately; misses issue a single
   * `download_media` round-trip and the resulting URL is shared with
   * every concurrent attach.
   *
   * `onProgress(bytesReady, totalSize)` is forwarded straight to the
   * cache layer so the caller can size a buffer track. Per-byte
   * progress is no longer pushed — the browser drives the actual
   * fetch via Range requests against `entry.url` and surfaces it via
   * native `<video>` / `<img>` events.
   */
  resolveFullQuality(tile, onProgress) {
    if (!tile) return Promise.reject(new Error('No tile'));
    let opts;
    try {
      opts = this.buildResolveOptions(tile, { thumbSize: this.config.fullThumbSize });
    } catch (error) {
      return Promise.reject(error);
    }
    if (typeof MediaCache === 'undefined') {
      return Promise.reject(new Error('MediaCache unavailable'));
    }
    const cached = MediaCache.peek ? MediaCache.peek(opts) : null;
    if (cached && cached.url) {
      tile.dataset.src = cached.url;
      tile.dataset.mediaUrl = cached.url;
      if (typeof onProgress === 'function') {
        const total = cached.size || 0;
        try { onProgress(total, total); } catch (_) { /* */ }
      }
      return Promise.resolve(cached);
    }
    return MediaCache.resolve(opts, { onProgress }).then((entry) => {
      if (entry && entry.url) {
        tile.dataset.src = entry.url;
        tile.dataset.mediaUrl = entry.url;
      }
      return entry;
    });
  },

  /**
   * Toggle the shimmer + button state. The shimmer is held for at
   * least `minShimmerMs` so cached hits still produce a visible
   * loading cue.
   */
  setLoadingState(tile, isLoading) {
    const minShimmer = this.config.minShimmerMs;
    if (isLoading) {
      if (tile._shimmerHide) {
        clearTimeout(tile._shimmerHide);
        tile._shimmerHide = null;
      }
      tile._shimmerStart = performance.now();
      tile.classList.add('loading');
      tile.classList.remove('error');
      const btn = tile.querySelector('.media-load-btn');
      if (btn) {
        btn.disabled = true;
        btn.classList.add('loading');
        btn.classList.remove('error');
        btn.setAttribute('aria-busy', 'true');
        btn.innerHTML = MediaLoaderUI.spinnerSvg();
      }
      return;
    }

    const elapsed = tile._shimmerStart ? performance.now() - tile._shimmerStart : minShimmer;
    const finalize = () => {
      tile._shimmerHide = null;
      tile.classList.remove('loading');
      const btn = tile.querySelector('.media-load-btn');
      if (btn) {
        btn.removeAttribute('aria-busy');
        // Successful load hides the button entirely; the loaded class
        // tells CSS to fade the placeholder out.
        if (tile.classList.contains('loaded')) {
          btn.disabled = true;
          btn.classList.remove('loading', 'error');
          btn.style.display = 'none';
        } else {
          btn.disabled = false;
          btn.classList.remove('loading');
          btn.style.display = '';
        }
      }
    };
    if (elapsed >= minShimmer) {
      finalize();
    } else {
      tile._shimmerHide = setTimeout(finalize, minShimmer - elapsed);
    }
  },

  setErrorState(tile, error) {
    tile.classList.add('error');
    tile.classList.remove('loading');
    const btn = tile.querySelector('.media-load-btn');
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('loading');
      btn.classList.add('error');
      btn.style.display = '';
      btn.setAttribute('aria-label', I18n.t('media_controls.retry'));
      // The tooltip explains why the tile is offering a retry; the raw
      // protocol text stays in the console where it belongs.
      btn.title = this.errors.get(tile)
        || (error ? ErrorPresenter.summary(error) : '')
        || I18n.t('media_controls.retry');
      btn.innerHTML = MediaLoaderUI.retrySvg();
    }
  },

  spinnerSvg() {
    return (
      '<svg class="media-load-icon spin" viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.25" stroke-width="2.5"/>' +
      '<path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
      '</svg>'
    );
  },

  /**
   * Idle download glyph — the original SVG painted by the chat
   * renderer. Used to restore a load button after a cancel so the
   * tile looks fresh on re-entry into the viewport.
   */
  idleSvg() {
    return (
      '<svg class="media-load-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 4v12"/>' +
      '<path d="M6 12l6 6 6-6"/>' +
      '<path d="M5 20h14"/>' +
      '</svg>'
    );
  },

  retrySvg() {
    return (
      '<svg class="media-load-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M20 12a8 8 0 1 1-2.34-5.66"/>' +
      '<path d="M20 4v5h-5"/>' +
      '</svg>'
    );
  },

  /**
   * Apply a runtime config patch from the settings modal. Re-arms
   * the intersection observer when the toggles change so the next
   * scroll respects the new behaviour.
   */
  updateSettings(settings = {}) {
    let touched = false;
    if (typeof settings.autoLoadMedia === 'boolean') {
      this.config.autoLoadMedia = settings.autoLoadMedia;
      touched = true;
    }
    if (typeof settings.loadOnIntersection === 'boolean') {
      this.config.loadOnIntersection = settings.loadOnIntersection;
      touched = true;
    }
    if (typeof settings.listThumbSize === 'string') {
      this.config.listThumbSize = settings.listThumbSize;
      touched = true;
    }
    if (!touched) return;

    this.setupIntersectionObserver();
    if (this.config.autoLoadMedia && this.config.loadOnIntersection && this.intersectionObserver) {
      document.querySelectorAll('.image-gallery-item[data-media-setup="true"]').forEach((tile) => {
        if (!tile.classList.contains('loaded')) this.intersectionObserver.observe(tile);
      });
    }
  },

  /**
   * Drop the in-memory blob cache — useful when account switches.
   * Also cancels any in-flight downloads so the backend stops
   * fetching for tiles whose blob URL is about to be revoked.
   */
  resetCache() {
    document.querySelectorAll('.image-gallery-item.loading').forEach((tile) => {
      this.cancelLoad(tile, 'cancel');
    });
    if (typeof MediaCache !== 'undefined') {
      MediaCache.clearLocal();
    }
    document.querySelectorAll('.image-gallery-item.loaded').forEach((tile) => {
      tile.classList.remove('loaded');
      const img = tile.querySelector('img.gallery-image, img.media-image');
      if (img) img.remove();
      const video = tile.querySelector('video.gallery-video, video.media-video');
      if (video) video.remove();
      delete tile.dataset.cacheKey;
      delete tile.dataset.mediaUrl;
      delete tile.dataset.src;
      this.resetToIdle(tile);
    });
  },

  destroy() {
    if (this.intersectionObserver) this.intersectionObserver.disconnect();
    if (this.mutationObserver) this.mutationObserver.disconnect();
    this.intersectionObserver = null;
    this.mutationObserver = null;
    this.initialized = false;
  },
};

if (typeof window !== 'undefined') {
  window.MediaLoaderUI = MediaLoaderUI;
  // Idempotent fallback: app.js explicitly calls `MediaLoaderUI.init()`
  // during component bring-up; this listener only fires when the
  // bring-up is delayed (e.g. when this script loads stand-alone in a
  // dev page). The `initialized` guard inside `init` prevents a
  // double setup.
  document.addEventListener('DOMContentLoaded', () => {
    if (!MediaLoaderUI.initialized) {
      MediaLoaderUI.init();
    }
  });
}
