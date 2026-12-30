/**
 * CustomEmojiRenderer
 *
 * Renders Telegram custom emoji (premium emoji documents) inside the
 * chat surface. Used in two places:
 *
 *   1. Reaction chips + the quick-reaction picker / context-menu
 *      reaction bar — when a chat exposes a `custom_emoji` reaction
 *      via `available_reactions.reactions[]`.
 *   2. Message bodies — when a parsed message carries a
 *      `custom_emoji` entity, `MessageProcessor` rewrites the marker
 *      span into `<span class="custom-emoji" data-document-id="…">`
 *      and we upgrade it to a real animation here.
 *
 * Rendering tiers, in order of preference (each tier is the fallback
 * for the one above):
 *
 *   - `play-animated-emoji` enabled + document has an animated body:
 *     instant path-thumb SVG placeholder → `download_media` → Lottie
 *     playback via `lottie.loadAnimation`. WebP / PNG documents skip
 *     the gunzip step and load straight into an `<img>`.
 *   - `play-animated-emoji` disabled, or animation download / decode
 *     fails: render the document's `alt` glyph (Unicode emoji) so the
 *     chip / message remains readable.
 *   - No `alt` available: keep the path-thumb SVG placeholder so the
 *     surface never looks empty.
 *
 * The instances form a tiny lifecycle the host (a reaction chip, a
 * message bubble, the quick-reaction strip) owns — call `destroy()`
 * when the host element is being torn down so the Lottie player
 * releases its raf hook.
 */
const CustomEmojiRenderer = (function () {
  // Per-document in-flight downloads + decoded animation data. The
  // cache survives chat switches so re-hovering a previously rendered
  // emoji is instant.
  const downloadPromises = new Map(); // documentId -> Promise<{ blob, mime }>
  const animationData = new Map();    // documentId -> parsed Lottie JSON
  const imageBlobUrls = new Map();    // documentId -> object URL (webp/png variants)

  const config = {
    playAnimatedEmoji: true,
  };

  /**
   * Pull the calling account's session id off the global accounts
   * component. Renders bail out gracefully when no account is active
   * — the caller still gets a placeholder / alt fallback.
   */
  function getSessionId() {
    if (typeof AccountsComponent === 'undefined' || !AccountsComponent.getCurrentAccount) {
      return null;
    }
    const account = AccountsComponent.getCurrentAccount();
    return account && account.session_id ? account.session_id : null;
  }

  function loadSettings() {
    const settings = StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, null);
    if (settings && typeof settings.playAnimatedEmoji === 'boolean') {
      config.playAnimatedEmoji = settings.playAnimatedEmoji;
    }
  }

  /**
   * Apply a settings patch. Triggered by the `settings-changed` event
   * the settings modal dispatches after a save.
   */
  function updateSettings(patch) {
    if (!patch) return false;
    let touched = false;
    if (typeof patch.playAnimatedEmoji === 'boolean' && patch.playAnimatedEmoji !== config.playAnimatedEmoji) {
      config.playAnimatedEmoji = patch.playAnimatedEmoji;
      touched = true;
    }
    return touched;
  }

  /**
   * Normalise a descriptor that may arrive in two shapes:
   *   - Full reaction entry: `{ type: 'custom_emoji', document_id, document }`
   *   - Bare entity: `{ document_id }` (e.g. from a message entity)
   *
   * Returns `{ documentId, document, alt }` or `null` when the input
   * carries no usable id.
   */
  function normalizeDescriptor(input) {
    if (!input) return null;
    const document = input.document && typeof input.document === 'object' ? input.document : null;
    const documentId = String(
      input.document_id || (document && document.id) || input.id || ''
    );
    if (!documentId) return null;
    let alt = '';
    if (document) {
      if (typeof document.alt === 'string' && document.alt) alt = document.alt;
      if (!alt && Array.isArray(document.attributes)) {
        const attr = document.attributes.find(
          (a) => a && (a.type === 'custom_emoji' || a.type === 'sticker') && typeof a.alt === 'string'
        );
        if (attr && attr.alt) alt = attr.alt;
      }
    }
    if (!alt && typeof input.alt === 'string') alt = input.alt;
    return { documentId, document, alt };
  }

  /**
   * Issue (or reuse) a `download_media` request for the given
   * descriptor and return the resolved bytes. The promise is shared
   * across every chip / message that references the same document id,
   * so a busy reaction-strip never multiplies traffic.
   */
  function downloadDocument(descriptor) {
    if (!descriptor || !descriptor.document) {
      return Promise.reject(new Error('Missing document descriptor'));
    }
    const id = descriptor.documentId;
    if (downloadPromises.has(id)) return downloadPromises.get(id);
    const sessionId = getSessionId();
    if (!sessionId) return Promise.reject(new Error('No active session'));

    const promise = (async () => {
      const response = await WebSocketManager.downloadMedia(sessionId, {
        media: descriptor.document,
        thumbSize: 'full',
      });
      const result = (response && response.result) || response || {};
      if (result.success === false) throw new Error(result.error || 'download_media failed');
      const url = result.media_url;
      if (!url) throw new Error('Missing media_url');
      const blob = await MediaUtils.fetchMediaBlob(url);
      if (!blob) throw new Error('Failed to fetch bytes');
      return { blob, mime: result.mime || descriptor.document.mime_type || blob.type };
    })().catch((error) => {
      // Forget the failed promise so the next render-attempt re-tries.
      downloadPromises.delete(id);
      throw error;
    });

    downloadPromises.set(id, promise);
    return promise;
  }

  /**
   * Build the path-thumb SVG placeholder element. Falls back to a
   * neutral muted block when the document carries no `kind: 'path'`
   * thumb (rare — Telegram serialises one for every sticker and
   * custom emoji).
   */
  function buildPlaceholder(descriptor, size) {
    const placeholder = document.createElement('span');
    placeholder.className = 'custom-emoji-placeholder';
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.style.width = `${size}px`;
    placeholder.style.height = `${size}px`;

    if (descriptor.document) {
      const hex = MediaUtils.pickPathThumbHex(descriptor.document);
      if (hex) {
        const url = MediaUtils.pathThumbToDataUrl(hex);
        if (url) {
          placeholder.style.backgroundImage = `url("${url}")`;
        }
      }
    }
    return placeholder;
  }

  /**
   * Render the Unicode `alt` glyph. Emoji are drawn natively via the
   * system's emoji font, so the host is just a sized span
   * with `font-size` matching the slot. Returns `null` when the
   * descriptor has no alt — the caller keeps the path placeholder.
   */
  function buildAltGlyph(descriptor, size) {
    if (!descriptor.alt) return null;
    const span = document.createElement('span');
    span.className = 'custom-emoji-alt';
    span.style.width = `${size}px`;
    span.style.height = `${size}px`;
    span.style.fontSize = `${size}px`;
    span.textContent = descriptor.alt;
    return span;
  }

  /**
   * Fade the path-thumb placeholder out once the real animation /
   * image has settled. Keeping the placeholder in the DOM during
   * the swap means the host never goes blank for a frame; the CSS
   * transition on `.is-leaving` handles the cross-fade and the node
   * is removed after the transition completes.
   */
  function fadeOutPlaceholder(host) {
    const placeholder = host.querySelector(':scope > .custom-emoji-placeholder');
    if (!placeholder) return;
    placeholder.classList.add('is-leaving');
    setTimeout(() => {
      if (placeholder.parentNode === host) placeholder.remove();
    }, 220);
  }

  /**
   * Mount a Lottie animation (decoded from `.tgs`) into the host. The
   * returned destroyer is stashed on the host so `destroy()` can stop
   * the raf hook when the host scrolls out / is rebuilt. The stage is
   * sized in pixels (not `100%`) because some Lottie SVG-renderer
   * paths require concrete dimensions on the container before they
   * compute the viewport — without them the inner `<svg>` is created
   * with `width=0`/`height=0` and the host reads as a blank box.
   */
  function mountLottie(host, data) {
    if (typeof lottie === 'undefined' || !lottie.loadAnimation) return null;
    const size = host.__customEmojiSize || 20;
    const stage = document.createElement('span');
    stage.className = 'custom-emoji-stage';
    stage.style.width = `${size}px`;
    stage.style.height = `${size}px`;
    // Append above the placeholder so the cross-fade is visible — the
    // placeholder layer stays mounted until `DOMLoaded` confirms the
    // Lottie SVG actually rendered, then fades out and drops out of
    // the DOM. If `DOMLoaded` never fires (malformed animation data)
    // the placeholder stays in place so the host never reads empty.
    host.appendChild(stage);
    try {
      const anim = lottie.loadAnimation({
        container: stage,
        renderer: 'svg',
        loop: true,
        autoplay: true,
        animationData: data,
        rendererSettings: { preserveAspectRatio: 'xMidYMid meet' },
      });
      anim.addEventListener('DOMLoaded', () => fadeOutPlaceholder(host));
      return () => {
        try { anim.destroy(); } catch (_) { /* */ }
      };
    } catch (error) {
      console.warn('CustomEmojiRenderer: lottie mount failed', error);
      stage.remove();
      return null;
    }
  }

  /**
   * Mount a raster image (webp / png) into the host. Used for
   * non-animated custom-emoji documents that don't need Lottie.
   */
  function mountImage(host, url) {
    const img = document.createElement('img');
    img.className = 'custom-emoji-image';
    img.draggable = false;
    img.alt = '';
    img.addEventListener('load', () => fadeOutPlaceholder(host), { once: true });
    img.src = url;
    host.appendChild(img);
  }

  /**
   * Decide whether a document should run through Lottie. Telegram
   * marks animated emoji with `mime_type: 'application/x-tgsticker'`.
   * Everything else (image/webp, image/png) renders as a static
   * image.
   */
  function isLottieDocument(document) {
    if (!document) return false;
    return document.mime_type === 'application/x-tgsticker';
  }

  /**
   * Upgrade a host from the placeholder to the resolved animation.
   * Errors fall back to the alt glyph (or the placeholder when the
   * descriptor has no alt). Subsequent calls on the same host are
   * no-ops because the cache covers them.
   */
  async function upgrade(host, descriptor) {
    if (!host || !descriptor) return;
    if (host._customEmojiUpgrade) return;
    host._customEmojiUpgrade = true;

    if (!config.playAnimatedEmoji) return;
    if (!descriptor.document) return;

    const id = descriptor.documentId;

    try {
      if (isLottieDocument(descriptor.document)) {
        let data = animationData.get(id);
        if (!data) {
          const { blob } = await downloadDocument(descriptor);
          data = await MediaUtils.tgsToLottie(blob);
          if (!data) throw new Error('Failed to decode .tgs');
          animationData.set(id, data);
        }
        if (!host.isConnected) return;
        const destroy = mountLottie(host, data);
        if (destroy) host._customEmojiDestroy = destroy;
      } else {
        let url = imageBlobUrls.get(id);
        if (!url) {
          const { blob } = await downloadDocument(descriptor);
          url = URL.createObjectURL(blob);
          imageBlobUrls.set(id, url);
        }
        if (!host.isConnected) return;
        mountImage(host, url);
      }
    } catch (error) {
      console.warn('CustomEmojiRenderer: upgrade failed', error);
      host._customEmojiUpgrade = false;
      // Surface a stable fallback: alt glyph wins over the
      // placeholder; if neither is available the placeholder painted
      // by `create()` stays in place.
      const alt = buildAltGlyph(descriptor, host.__customEmojiSize || 20);
      if (alt) {
        host.textContent = '';
        host.appendChild(alt);
      }
    }
  }

  /**
   * Stop the Lottie raf hook (if any) and detach the host from the
   * intersection observer. Idempotent — safe to call multiple times
   * and on hosts that were never upgraded.
   */
  function destroy(host) {
    if (!host) return;
    if (typeof host._customEmojiDestroy === 'function') {
      host._customEmojiDestroy();
      host._customEmojiDestroy = null;
    }
    if (visibilityObserver) {
      visibilityObserver.unobserve(host);
    }
    host._customEmojiUpgrade = false;
  }

  // Single shared observer drives the upgrade — chips far below the
  // viewport stay as placeholders so the chat surface doesn't burn
  // bandwidth + CPU on emoji nobody is looking at yet.
  let visibilityObserver = null;
  function ensureObserver() {
    if (visibilityObserver || typeof IntersectionObserver === 'undefined') return;
    visibilityObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const host = entry.target;
          const descriptor = host._customEmojiDescriptor;
          if (descriptor) upgrade(host, descriptor);
        });
      },
      { rootMargin: '200px 0px', threshold: 0.01 }
    );
  }

  /**
   * Build a host element for a custom emoji. The host carries the
   * placeholder immediately so the surface is never empty; the
   * animation upgrade happens asynchronously when the host enters
   * the viewport.
   *
   * Options:
   *   - `size`        pixel size of the host (defaults to 20).
   *   - `hostTag`     element tag (defaults to `span`).
   *   - `hostClass`   additional class names appended to the host.
   *   - `eager`       skip the IntersectionObserver and start the
   *                   upgrade immediately. Used by the quick-reaction
   *                   trigger because its hosts mount + dismount as
   *                   the user hovers — they wouldn't tick through
   *                   the IO before being torn down.
   */
  function create(input, options = {}) {
    const descriptor = normalizeDescriptor(input);
    const size = options.size || 20;
    const tag = options.hostTag || 'span';
    const host = document.createElement(tag);
    host.className = 'custom-emoji-host' + (options.hostClass ? ' ' + options.hostClass : '');
    host.style.width = `${size}px`;
    host.style.height = `${size}px`;
    host.__customEmojiSize = size;
    if (!descriptor) return host;

    host.dataset.documentId = descriptor.documentId;
    host._customEmojiDescriptor = descriptor;

    // Paint the placeholder synchronously — never let the host be
    // empty even for a frame. Subsequent layers (alt + animation)
    // replace this in place.
    const placeholder = buildPlaceholder(descriptor, size);
    host.appendChild(placeholder);

    // Pre-cached animation: mount it straight away so re-renders
    // (chip patches, hover-strip rebuilds) feel instant.
    if (config.playAnimatedEmoji && descriptor.document) {
      if (isLottieDocument(descriptor.document) && animationData.has(descriptor.documentId)) {
        const destroyer = mountLottie(host, animationData.get(descriptor.documentId));
        if (destroyer) {
          host._customEmojiDestroy = destroyer;
          host._customEmojiUpgrade = true;
          return host;
        }
      }
      if (!isLottieDocument(descriptor.document) && imageBlobUrls.has(descriptor.documentId)) {
        mountImage(host, imageBlobUrls.get(descriptor.documentId));
        host._customEmojiUpgrade = true;
        return host;
      }
    }

    if (!config.playAnimatedEmoji) {
      // Animated emoji turned off — swap the placeholder for the alt
      // glyph immediately if one is available.
      const alt = buildAltGlyph(descriptor, size);
      if (alt) {
        host.textContent = '';
        host.appendChild(alt);
      }
      return host;
    }

    if (options.eager || !descriptor.document) {
      upgrade(host, descriptor);
    } else {
      ensureObserver();
      if (visibilityObserver) {
        visibilityObserver.observe(host);
      } else {
        upgrade(host, descriptor);
      }
    }

    return host;
  }

  // Set up at script load, ahead of the boot that restores the saved state.
  StateStore.whenRestored(loadSettings);
  document.addEventListener('settings-changed', (e) => {
    const patch = (e && e.detail) || {};
    updateSettings(patch);
  });

  return {
    create,
    destroy,
    updateSettings,
    isAnimationEnabled: () => config.playAnimatedEmoji,
  };
})();

if (typeof window !== 'undefined') {
  window.CustomEmojiRenderer = CustomEmojiRenderer;
}
