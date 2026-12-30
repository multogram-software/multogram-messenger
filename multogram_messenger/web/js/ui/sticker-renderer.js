/**
 * StickerRenderer
 *
 * Renders sticker messages (Telegram `documentAttributeSticker`)
 * inside the chat bubble body. Lives alongside the inline-media
 * players in `MessageRenderer.createMessageBody` — `sticker` is a
 * dedicated `media_type` mapped during `ChatManager.normalizeMedia`
 * so the renderer can branch on it cleanly without re-inspecting the
 * raw `attributes` vector.
 *
 * Rendering tiers, in order of preference:
 *
 *   - `play-animated-stickers` enabled: instant path-thumb SVG
 *     placeholder → `download_media` → Lottie playback (`.tgs`) or
 *     `<img>` mount (`webp` / `png`).
 *   - `play-animated-stickers` disabled, or download / decode fails:
 *     keep the path-thumb SVG placeholder and overlay a muted
 *     "Sticker · 🤔" label so the bubble still conveys what is on
 *     the wire.
 *
 * Sizing matches the official desktop client: the sticker box is
 * sized down from the document's natural dimensions (max 200px) so
 * stickers in a busy chat don't dominate the surface.
 */
const StickerRenderer = (function () {
  const MAX_SIZE = 200;
  const MIN_SIZE = 96;

  // Per-document caches mirror the custom-emoji renderer. Decoded
  // Lottie JSON is kept around across chat switches because hot
  // stickers (the user's favourites) tend to reappear.
  const downloadPromises = new Map();
  const animationData = new Map();
  const imageBlobUrls = new Map();

  const config = {
    playAnimatedStickers: true,
  };

  function getSessionId() {
    if (typeof AccountsComponent === 'undefined' || !AccountsComponent.getCurrentAccount) {
      return null;
    }
    const account = AccountsComponent.getCurrentAccount();
    return account && account.session_id ? account.session_id : null;
  }

  function loadSettings() {
    const settings = StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, null);
    if (settings && typeof settings.playAnimatedStickers === 'boolean') {
      config.playAnimatedStickers = settings.playAnimatedStickers;
    }
  }

  function updateSettings(patch) {
    if (!patch) return false;
    let touched = false;
    if (
      typeof patch.playAnimatedStickers === 'boolean' &&
      patch.playAnimatedStickers !== config.playAnimatedStickers
    ) {
      config.playAnimatedStickers = patch.playAnimatedStickers;
      touched = true;
    }
    return touched;
  }

  /**
   * Pull the sticker alt glyph from the document's attribute vector.
   * Stickers ship the emoji that triggered the sticker pack lookup
   * (`documentAttributeSticker.alt`) — that emoji is the canonical
   * label every Telegram client surfaces in the fallback.
   */
  function pickAlt(details) {
    if (!details) return '';
    if (typeof details.alt === 'string' && details.alt) return details.alt;
    if (Array.isArray(details.attributes)) {
      const attr = details.attributes.find(
        (a) => a && (a.type === 'sticker' || a.type === 'custom_emoji') && typeof a.alt === 'string'
      );
      if (attr && attr.alt) return attr.alt;
    }
    return '';
  }

  /**
   * Compute the box dimensions for the sticker. Square stickers stay
   * `MAX_SIZE × MAX_SIZE`; non-square keep their aspect ratio inside
   * a `MAX_SIZE` bound.
   */
  function computeSize(details) {
    const w = Number(details && details.width) || 512;
    const h = Number(details && details.height) || 512;
    if (w <= 0 || h <= 0) return { width: MAX_SIZE, height: MAX_SIZE };
    const ratio = w / h;
    let width;
    let height;
    if (ratio >= 1) {
      width = MAX_SIZE;
      height = Math.round(MAX_SIZE / ratio);
    } else {
      height = MAX_SIZE;
      width = Math.round(MAX_SIZE * ratio);
    }
    if (width < MIN_SIZE) width = MIN_SIZE;
    if (height < MIN_SIZE) height = MIN_SIZE;
    return { width, height };
  }

  /**
   * Build the path-thumb SVG placeholder as a dedicated child layer.
   * Lives above the host's background so the fade-out (`is-leaving`)
   * can cross-fade against the freshly mounted Lottie / image. When
   * the document carries no `kind: 'path'` thumb the placeholder
   * still renders as a muted tinted block so the host never reads
   * as empty during the download window.
   */
  function paintPlaceholder(host, details) {
    if (host.querySelector(':scope > .sticker-placeholder')) return;
    const placeholder = document.createElement('span');
    placeholder.className = 'sticker-placeholder';
    placeholder.setAttribute('aria-hidden', 'true');
    const hex = MediaUtils.pickPathThumbHex(details);
    if (hex) {
      const url = MediaUtils.pathThumbToDataUrl(hex);
      if (url) placeholder.style.backgroundImage = `url("${url}")`;
    }
    host.appendChild(placeholder);
  }

  /**
   * Fade the placeholder layer out once the real content lands. The
   * CSS transition on `.is-leaving` handles the cross-fade and the
   * node is removed after it settles. Idempotent — calling on a host
   * with no placeholder, or one that's already mid-fade, is a no-op.
   */
  function fadeOutPlaceholder(host) {
    const placeholder = host.querySelector(':scope > .sticker-placeholder');
    if (!placeholder || placeholder.classList.contains('is-leaving')) return;
    placeholder.classList.add('is-leaving');
    setTimeout(() => {
      if (placeholder.parentNode === host) placeholder.remove();
    }, 260);
  }

  /**
   * Drop a single muted "Sticker" pill centred on top of the
   * placeholder. Surfaces in the disabled / decode-failure paths so
   * the bubble still reads as a sticker rather than an empty
   * silhouette. No alt glyph is rendered alongside the text —
   * Telegram's `documentAttributeSticker.alt` doubles as the bubble
   * `aria-label`, so duplicating it visually would just add noise.
   */
  function paintFallbackLabel(host) {
    if (host.querySelector(':scope > .sticker-fallback-label')) return;
    const label = document.createElement('span');
    label.className = 'sticker-fallback-label';
    label.textContent = (typeof I18n !== 'undefined' && I18n.t)
      ? I18n.t('messages.sticker')
      : 'Sticker';
    host.appendChild(label);
  }

  function removeFallbackLabel(host) {
    const label = host.querySelector(':scope > .sticker-fallback-label');
    if (label) label.remove();
    host.classList.remove('with-label');
  }

  function isLottieDocument(details) {
    return details && details.mime_type === 'application/x-tgsticker';
  }

  /**
   * Issue (or reuse) a `download_media` for the underlying sticker
   * document. Coalesces concurrent renders of the same sticker so a
   * scroll-spam doesn't multiply traffic.
   */
  function downloadDocument(details) {
    const id = String(details.id || '');
    if (!id) return Promise.reject(new Error('Missing document id'));
    if (downloadPromises.has(id)) return downloadPromises.get(id);
    const sessionId = getSessionId();
    if (!sessionId) return Promise.reject(new Error('No active session'));

    // The renderer is fed a `media_details` (chat.js shape). Project
    // it back onto the wire shape `download_media` understands —
    // `download_media` ignores fields it doesn't know, so keeping the
    // extras around (thumbs, attributes) is harmless.
    const descriptor = {
      type: 'document',
      id: details.id,
      access_hash: details.access_hash,
      file_reference: details.file_reference,
      dc_id: details.dc_id,
      mime_type: details.mime_type,
      size: details.size,
      width: details.width,
      height: details.height,
      thumbs: details.thumbs,
      attributes: details.attributes,
    };

    const promise = (async () => {
      const response = await WebSocketManager.downloadMedia(sessionId, {
        media: descriptor,
        thumbSize: 'full',
      });
      const result = (response && response.result) || response || {};
      if (result.success === false) throw new Error(result.error || 'download_media failed');
      const url = result.media_url;
      if (!url) throw new Error('Missing media_url');
      const blob = await MediaUtils.fetchMediaBlob(url);
      if (!blob) throw new Error('Failed to fetch bytes');
      return { blob, mime: result.mime || details.mime_type || blob.type };
    })().catch((error) => {
      downloadPromises.delete(id);
      throw error;
    });

    downloadPromises.set(id, promise);
    return promise;
  }

  function mountLottie(host, data, size) {
    if (typeof lottie === 'undefined' || !lottie.loadAnimation) return null;
    removeFallbackLabel(host);
    // The placeholder layer stays mounted during the upgrade so the
    // surface never blanks out — it fades out below the freshly
    // appended stage. Both layers occupy the same absolute slot via
    // CSS so the cross-fade is invisible to the user.
    const stage = document.createElement('span');
    stage.className = 'sticker-stage';
    stage.style.width = `${size.width}px`;
    stage.style.height = `${size.height}px`;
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
      // Wait until Lottie actually finished injecting the SVG before
      // fading the placeholder — otherwise a renderer hiccup would
      // dissolve the placeholder onto an empty stage.
      anim.addEventListener('DOMLoaded', () => fadeOutPlaceholder(host));
      return () => {
        try { anim.destroy(); } catch (_) { /* */ }
      };
    } catch (error) {
      console.warn('StickerRenderer: lottie mount failed', error);
      stage.remove();
      return null;
    }
  }

  function mountImage(host, url, size) {
    removeFallbackLabel(host);
    const img = document.createElement('img');
    img.className = 'sticker-image';
    img.draggable = false;
    img.alt = '';
    img.width = size.width;
    img.height = size.height;
    img.addEventListener('load', () => fadeOutPlaceholder(host), { once: true });
    img.src = url;
    host.appendChild(img);
  }

  /**
   * Upgrade a sticker host from the placeholder to the resolved
   * animation. Errors restore the placeholder + fallback label so the
   * bubble still reads as a sticker.
   */
  async function upgrade(host, details, size) {
    if (!host || !details) return;
    if (host._stickerUpgrade) return;
    host._stickerUpgrade = true;

    if (!config.playAnimatedStickers) return;
    const id = String(details.id || '');

    try {
      if (isLottieDocument(details)) {
        let data = animationData.get(id);
        if (!data) {
          const { blob } = await downloadDocument(details);
          data = await MediaUtils.tgsToLottie(blob);
          if (!data) throw new Error('Failed to decode .tgs');
          animationData.set(id, data);
        }
        if (!host.isConnected) return;
        const destroyer = mountLottie(host, data, size);
        if (destroyer) host._stickerDestroy = destroyer;
      } else {
        let url = imageBlobUrls.get(id);
        if (!url) {
          const { blob } = await downloadDocument(details);
          url = URL.createObjectURL(blob);
          imageBlobUrls.set(id, url);
        }
        if (!host.isConnected) return;
        mountImage(host, url, size);
      }
    } catch (error) {
      console.warn('StickerRenderer: upgrade failed', error);
      host._stickerUpgrade = false;
      // Reinstate the fallback label so the bubble still tells the
      // user "this is a sticker" instead of leaving the placeholder
      // mute. The label sits centred on top of the existing
      // placeholder layer — no re-paint of the SVG is required.
      host.classList.add('with-label');
      paintFallbackLabel(host);
    }
  }

  function destroy(host) {
    if (!host) return;
    if (typeof host._stickerDestroy === 'function') {
      host._stickerDestroy();
      host._stickerDestroy = null;
    }
    if (visibilityObserver) {
      visibilityObserver.unobserve(host);
    }
    host._stickerUpgrade = false;
  }

  let visibilityObserver = null;
  function ensureObserver() {
    if (visibilityObserver || typeof IntersectionObserver === 'undefined') return;
    // Stickers are heavier than emoji — a wider rootMargin pre-warms
    // animation downloads slightly before the bubble scrolls into
    // view so playback starts before the user reaches it.
    visibilityObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const host = entry.target;
          const details = host._stickerDetails;
          const size = host._stickerSize;
          if (details && size) upgrade(host, details, size);
        });
      },
      { rootMargin: '400px 0px', threshold: 0.01 }
    );
  }

  /**
   * Build the bubble-body element for a sticker message. Returns a
   * sized `<div>` with the path-thumb placeholder painted in,
   * upgraded to the animation when the host enters the viewport.
   *
   * Hosts come pre-wired with `_stickerDetails` / `_stickerSize` so
   * the virtual scroller's mutation observer can re-attach the
   * upgrade pipeline after a section restore (see
   * `MutationObserver` hookup in `app.js`).
   */
  function create(messageOrDetails) {
    // The renderer is called from two places:
    //   - `MessageRenderer.createMessageBody` with a (potentially
    //     album-wrapped) message — we read `media_details`.
    //   - Re-attach paths that already hold `media_details`.
    const details = messageOrDetails && messageOrDetails.media_details
      ? messageOrDetails.media_details
      : messageOrDetails || {};
    const size = computeSize(details);

    const host = document.createElement('div');
    host.className = 'sticker-message';
    host.style.width = `${size.width}px`;
    host.style.height = `${size.height}px`;
    host.setAttribute('role', 'img');
    const alt = pickAlt(details);
    host.setAttribute(
      'aria-label',
      (typeof I18n !== 'undefined' && I18n.t)
        ? I18n.t('messages.sticker') + (alt ? ` ${alt}` : '')
        : `Sticker${alt ? ' ' + alt : ''}`
    );

    paintPlaceholder(host, details);
    host._stickerDetails = details;
    host._stickerSize = size;

    if (!config.playAnimatedStickers) {
      // Animation off — surface the fallback label on top of the
      // placeholder so the bubble communicates the sticker contents.
      host.classList.add('with-label');
      paintFallbackLabel(host);
      return host;
    }

    const id = String(details.id || '');
    if (id && isLottieDocument(details) && animationData.has(id)) {
      const destroyer = mountLottie(host, animationData.get(id), size);
      if (destroyer) {
        host._stickerDestroy = destroyer;
        host._stickerUpgrade = true;
        return host;
      }
    }
    if (id && !isLottieDocument(details) && imageBlobUrls.has(id)) {
      mountImage(host, imageBlobUrls.get(id), size);
      host._stickerUpgrade = true;
      return host;
    }

    ensureObserver();
    if (visibilityObserver) {
      visibilityObserver.observe(host);
    } else {
      upgrade(host, details, size);
    }

    return host;
  }

  /**
   * Walk a subtree and destroy every sticker host inside. Hooked
   * into the same mutation pipeline `MediaLoaderUI.teardownTilesIn`
   * uses so the Lottie raf hooks don't outlive their DOM nodes when
   * the virtual scroller swaps a section out.
   */
  function teardownIn(root) {
    if (!root || !root.querySelectorAll) return;
    const hosts = root.matches && root.matches('.sticker-message')
      ? [root]
      : Array.from(root.querySelectorAll('.sticker-message'));
    hosts.forEach((host) => destroy(host));
  }

  /**
   * Mirror of `teardownIn` for inserted subtrees. The virtual
   * scroller rebuilds sections from cached `innerHTML`, which drops
   * the JS-side `_stickerDetails` reference — `setupIn` walks the
   * fresh subtree and re-creates the placeholder + observer wiring
   * for every sticker host it finds. Because the host element itself
   * was already rendered with the placeholder background-image, the
   * surface stays intact across the restore.
   */
  function setupIn(root) {
    if (!root || !root.querySelectorAll) return;
    const hosts = root.matches && root.matches('.sticker-message')
      ? [root]
      : Array.from(root.querySelectorAll('.sticker-message'));
    hosts.forEach((host) => {
      // Already reconnected — bail out.
      if (host._stickerDetails) {
        if (visibilityObserver) visibilityObserver.observe(host);
        return;
      }
      // Section restore drops the dataset-only descriptors we'd
      // need to re-issue the download. Without them the placeholder
      // is the only thing we can render. Surface the fallback label
      // so the bubble still reads correctly.
      host.classList.add('with-label');
      paintFallbackLabel(host);
    });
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
    setupIn,
    teardownIn,
    updateSettings,
    isAnimationEnabled: () => config.playAnimatedStickers,
  };
})();

if (typeof window !== 'undefined') {
  window.StickerRenderer = StickerRenderer;
}
