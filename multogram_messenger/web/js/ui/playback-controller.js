/**
 * PlaybackController — global owner of inline audio / voice / video-note
 * playback.
 *
 * The chat surface tears inline media elements down whenever a message
 * scrolls out of the virtual window or the user opens a different
 * dialog. Owning the underlying `<audio>` / `<video>` inside those
 * inline elements would stop playback the moment the scroller mounts
 * the next viewport. The controller decouples lifetime from visibility
 * by holding the media element off-screen and exposing a sticky header
 * above the chat panel that keeps playback discoverable across dialog
 * switches.
 *
 * Inline player controllers (`VoiceMessage` / `AudioMessage` /
 * `VideoRound` in `js/lib/media-viewer.js`) are pure views: they
 * register interest in a track key, render whatever state the
 * controller reports, and forward user input (play / pause / seek)
 * back to it. The controller is the single source of truth for the
 * media element, the current time and the playing flag.
 *
 * Track key shape: `${dialogId}:${messageId}:${mediaId}`. Stable across
 * re-renders of the same message, so a virtual-scroller remount of an
 * inline player can identify itself as "the active track" and bind in
 * O(1) without rebuilding the audio source.
 */
const PlaybackController = (() => {
  'use strict';

  const HEADER_ID = 'playback-header';
  const HOLDER_ID = 'playback-holder';
  // Drift tolerance (seconds) before the wall-clock extrapolation
  // re-anchors against the native `currentTime`. Larger values keep
  // the scrub line silky-smooth at the cost of letting a decoder
  // stall go visually undetected for longer.
  const ANCHOR_DRIFT_TOLERANCE = 0.18;

  /** Active track, or `null` when nothing is playing. */
  let _track = null;
  /** Off-screen container that hosts the live media element. */
  let _holder = null;
  /** Header DOM root (sticky bar mounted above the active view —
   *  in `#right-panel` by default, reparented to `#center-panel` by
   *  the shell when the mobile dialogs view is in front; see the
   *  `playback-header-mounted` event below).
   */
  let _header = null;
  /** Subscribers keyed by track key. */
  const _listeners = new Map();
  /** Lazy init flag. */
  let _initialised = false;
  /** rAF handle that drives smooth header ticks. */
  let _rafHandle = null;
  /** Volume persisted across tracks. 0..1. */
  let _volume = 1;
  /** Mute flag persisted across tracks. */
  let _muted = false;
  /** Scrub drag state for the header. */
  let _scrubDragging = false;
  let _scrubFraction = 0;
  /** Volume drag state for the header. */
  let _volumeDragging = false;

  function t(key, fallback) {
    if (typeof I18n !== 'undefined' && typeof I18n.t === 'function') {
      const value = I18n.t(key);
      if (value && value !== key) return value;
    }
    return fallback;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  /**
   * Read playback descriptor data from an inline player element. Used
   * both to mint a track when the user starts playback and to confirm
   * a virtually-restored inline element matches the active track.
   */
  function buildKey(element) {
    if (!element || !element.dataset) return '';
    const ds = element.dataset;
    const dialog = ds.parentTargetId || '';
    const message = ds.parentMessageId || '';
    const media = ds.mediaId || '';
    if (!media) return '';
    return `${dialog}:${message}:${media}`;
  }

  /**
   * Hide the header. Detaches but does NOT release the media element
   * — the caller decides whether to keep playback alive. Idempotent.
   */
  function _hideHeader() {
    if (!_header) return;
    _header.classList.add('hidden');
    _header.classList.remove('is-playing', 'is-paused', 'is-loading', 'is-error', 'is-muted');
  }

  function _showHeader() {
    if (!_header) return;
    _header.classList.remove('hidden');
  }

  function _readStoredVolume() {
    const saved = StateStore.get(CONSTANTS.STATE_KEYS.PLAYBACK, null);
    if (!saved || typeof saved !== 'object') return;
    if (typeof saved.volume === 'number') {
      _volume = Math.max(0, Math.min(1, saved.volume));
    }
    if (typeof saved.muted === 'boolean') {
      _muted = saved.muted;
    }
    _applyVolumeToMedia();
  }

  function _persistVolume() {
    StateStore.set(CONSTANTS.STATE_KEYS.PLAYBACK, { volume: _volume, muted: _muted });
  }

  function _applyVolumeToMedia() {
    if (!_track || !_track.media) return;
    _track.media.volume = _volume;
    _track.media.muted = _muted || _volume === 0;
  }

  /**
   * Render the volume control UI to reflect the current volume / mute
   * state. The slider is vertical inside a popout that drops below the
   * volume button on hover — `--ratio` drives both the fill height and
   * the handle position so a single property change updates the UI.
   */
  function _renderVolume() {
    if (!_header) return;
    const muted = _muted || _volume === 0;
    const ratio = muted ? 0 : _volume;
    const track = _header.querySelector('.playback-volume-track');
    if (track) track.style.setProperty('--ratio', String(ratio));
    _header.classList.toggle('is-muted', muted);
  }

  /**
   * Paint static slots of the header that don't change every tick.
   * Called once on track switch + whenever metadata arrives.
   */
  function _renderTrackChrome() {
    if (!_header || !_track) return;
    _header.dataset.kind = _track.kind || '';
    const titleEl = _header.querySelector('.playback-title');
    const subtitleEl = _header.querySelector('.playback-subtitle');
    if (titleEl) titleEl.textContent = _track.title || '';
    if (subtitleEl) subtitleEl.textContent = _track.subtitle || '';

    // Kind chip — round avatar for video notes, mic glyph for voice,
    // music glyph for audio. The chip is paint-only so we just swap
    // the SVG content and let CSS handle the rounding / accent ring.
    const kindEl = _header.querySelector('.playback-kind');
    if (kindEl) {
      kindEl.innerHTML = _kindIcon(_track.kind, _track.thumb);
    }

    // Total time slot — `durationHint` is the wire-side duration
    // (whole-seconds integer) which is good enough until the metadata
    // event lands with the exact float seconds from the decoder.
    const totalEl = _header.querySelector('.playback-time-total');
    if (totalEl) {
      const dur = _track.duration || _track.durationHint || 0;
      totalEl.textContent = formatTime(dur);
    }
  }

  /**
   * Tick header time + progress fill.
   *
   * `media.currentTime` updates at the decoder's own (irregular,
   * typically 4–6 Hz) cadence — feeding it straight into the bar
   * produces visible micro-stutter. We anchor on the last native
   * timestamp and extrapolate from the wall-clock delta inside this
   * rAF tick so the fill animates at the display refresh rate. The
   * anchor re-syncs whenever the native time drifts beyond
   * `ANCHOR_DRIFT_TOLERANCE` (covers seeks, decoder stalls, rate
   * changes). The fraction is written to a CSS custom property so
   * the fill / handle update with a single composite-only paint —
   * no layout thrash.
   */
  function _renderTick() {
    if (!_header || !_track) return;
    const media = _track.media;
    if (!media) return;
    const dur = _track.duration || media.duration || _track.durationHint || 0;

    let current;
    if (_scrubDragging) {
      current = _scrubFraction * dur;
    } else if (_track.isPlaying && !media.paused && dur > 0) {
      const now = performance.now();
      const native = media.currentTime;
      if (_track._anchorWall == null) {
        _track._anchorWall = now;
        _track._anchorCT = native;
      }
      const rate = media.playbackRate || 1;
      const expected = _track._anchorCT + ((now - _track._anchorWall) / 1000) * rate;
      if (Math.abs(native - expected) > ANCHOR_DRIFT_TOLERANCE) {
        _track._anchorWall = now;
        _track._anchorCT = native;
      }
      current = Math.min(dur, _track._anchorCT + ((now - _track._anchorWall) / 1000) * rate);
    } else {
      _track._anchorWall = null;
      current = media.currentTime;
    }

    const fraction = dur > 0 ? Math.max(0, Math.min(1, current / dur)) : 0;

    const scrub = _header.querySelector('.playback-scrub');
    if (scrub) scrub.style.setProperty('--progress', String(fraction));

    const curEl = _header.querySelector('.playback-time-current');
    if (curEl) curEl.textContent = formatTime(current);
    const totalEl = _header.querySelector('.playback-time-total');
    if (totalEl && dur > 0) totalEl.textContent = formatTime(dur);
  }

  /** Force the anchor to re-sync on seek / play / load events. */
  function _resetAnchor() {
    if (_track) _track._anchorWall = null;
  }

  function _renderPlayState() {
    if (!_header || !_track) return;
    const isPlaying = !!_track.isPlaying;
    _header.classList.toggle('is-playing', isPlaying);
    _header.classList.toggle('is-paused', !isPlaying);
    _header.classList.toggle('is-loading', !!_track.loading);
    _header.classList.toggle('is-error', !!_track.error);
  }

  /**
   * Emit a state snapshot to every listener registered for the active
   * track key. Snapshots are read-only — receivers should never mutate
   * the controller via direct field access.
   */
  function _emit() {
    if (!_track) return;
    const set = _listeners.get(_track.key);
    if (!set) return;
    const snapshot = getState();
    set.forEach((cb) => {
      try { cb(snapshot); } catch (error) { console.warn('Playback listener failed:', error); }
    });
  }

  function _startRaf() {
    if (_rafHandle) return;
    const step = () => {
      if (!_track || !_track.isPlaying || !_track.media || _track.media.paused) {
        _rafHandle = null;
        return;
      }
      _renderTick();
      _emit();
      _rafHandle = requestAnimationFrame(step);
    };
    _rafHandle = requestAnimationFrame(step);
  }

  function _stopRaf() {
    if (_rafHandle != null) {
      cancelAnimationFrame(_rafHandle);
      _rafHandle = null;
    }
  }

  /**
   * Pick the SVG glyph for the header chip. Video notes default to a
   * tiny round preview built from the wire-side inline thumb when
   * available so the chip mirrors what the user saw in the bubble.
   */
  function _kindIcon(kind, thumbUrl) {
    if (kind === 'video_note' && thumbUrl) {
      return `<img class="playback-kind-thumb" alt="" aria-hidden="true" src="${thumbUrl}">`;
    }
    if (kind === 'video_note') {
      // `evenodd` punches the inner play triangle out of the outer
      // circle so the glyph reads as a play-button-in-a-disc instead
      // of a single solid circle (both subpaths share the same fill).
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" fill-rule="evenodd" aria-hidden="true">
        <path d="M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm-1.5 5.04 5.04 2.96-5.04 2.96V9.04z"/>
      </svg>`;
    }
    if (kind === 'audio') {
      // The staff path is line art (stems + beam), the noteheads are
      // filled discs — without `stroke` on the path the original
      // markup rendered as one filled polygon. Splitting the two
      // surfaces (stroked beam, filled circles) gives the canonical
      // music-note silhouette.
      return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18V5l12-2v13"/>
        <circle cx="6" cy="18" r="3" fill="currentColor" stroke="none"/>
        <circle cx="18" cy="16" r="3" fill="currentColor" stroke="none"/>
      </svg>`;
    }
    // Default: voice
    return `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
      <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/>
    </svg>`;
  }

  /**
   * Build the header DOM. Mounted at the top of `#right-panel` so it
   * stays visible across the no-chat / chat-interface swap. Only
   * created once — re-init is a no-op.
   */
  function _ensureHeader() {
    if (_header) return _header;
    const rightPanel = document.getElementById('right-panel');
    if (!rightPanel) return null;

    // Layout: [toggle][kind][meta][scrub][time][volume popout][close].
    // The whole header is a click target for "reveal active message"
    // — any click that lands outside a button / scrub / volume zone
    // bubbles to the header handler. Buttons stop propagation by
    // matching the `[data-action]` filter in `_bindHeader`.
    const html = `
      <div class="playback-header hidden" id="${HEADER_ID}" role="region"
           aria-label="${t('playback.now_playing', 'Now playing')}">
        <button class="playback-toggle" type="button" data-action="toggle"
                aria-label="${t('playback.play_pause', 'Play / Pause')}"
                data-tooltip="${t('playback.play_pause', 'Play / Pause')}"
                data-i18n-tooltip="playback.play_pause">
          <span class="playback-toggle-icon">
            <svg class="playback-icon-play" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
              <path d="M8 5.14v13.72c0 .79.86 1.28 1.54.87l10.83-6.86a1.04 1.04 0 0 0 0-1.74L9.54 4.27A1.03 1.03 0 0 0 8 5.14z"/>
            </svg>
            <svg class="playback-icon-pause" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
              <path d="M7 5h3v14H7zm7 0h3v14h-3z"/>
            </svg>
            <svg class="playback-icon-loading" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <circle class="loading-track" cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-opacity="0.25" stroke-width="2.2"/>
              <circle class="loading-arc" cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
            </svg>
          </span>
        </button>

        <span class="playback-kind" aria-hidden="true"></span>

        <div class="playback-info">
          <span class="playback-title"></span>
          <span class="playback-subtitle"></span>
        </div>

        <div class="playback-scrub" data-action="seek" role="slider"
             tabindex="0" aria-label="${t('playback.seek', 'Seek')}"
             aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="playback-scrub-track"></div>
          <div class="playback-scrub-fill"></div>
          <div class="playback-scrub-handle"></div>
        </div>

        <div class="playback-time">
          <span class="playback-time-current">0:00</span>
          <span class="playback-time-sep">/</span>
          <span class="playback-time-total">0:00</span>
        </div>

        <div class="playback-volume" data-action="volume-wrap">
          <button class="playback-volume-btn" type="button" data-action="mute"
                  aria-label="${t('playback.mute', 'Mute / Unmute')}"
                  data-tooltip="${t('playback.mute', 'Mute / Unmute')}"
                  data-i18n-tooltip="playback.mute">
            <svg class="playback-volume-icon-loud" viewBox="0 0 24 24" width="18" height="18" fill="none"
                 stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
            </svg>
            <svg class="playback-volume-icon-mute" viewBox="0 0 24 24" width="18" height="18" fill="none"
                 stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
              <line x1="23" y1="9" x2="17" y2="15"/>
              <line x1="17" y1="9" x2="23" y2="15"/>
            </svg>
          </button>
          <div class="playback-volume-popout">
            <div class="playback-volume-track" data-action="volume" role="slider"
                 tabindex="0" aria-label="${t('playback.volume', 'Volume')}"
                 aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"
                 aria-orientation="vertical">
              <div class="playback-volume-rail"></div>
              <div class="playback-volume-fill"></div>
              <div class="playback-volume-handle"></div>
            </div>
          </div>
        </div>

        <button class="playback-close" type="button" data-action="close"
                aria-label="${t('playback.close', 'Close player')}"
                data-tooltip="${t('playback.close', 'Close player')}"
                data-i18n-tooltip="playback.close">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none"
               stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/>
            <line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
    `;
    rightPanel.insertAdjacentHTML('afterbegin', html);
    _header = document.getElementById(HEADER_ID);
    _bindHeader();
    _renderVolume();

    // Tell the shell the bar exists. Mobile layouts that want to host
    // the bar above the dialogs list (instead of the chat panel) wire
    // a listener for this event and reparent the node once on first
    // creation; subsequent host swaps go through the existing view-
    // change handlers in `MessengerApp`.
    try {
      document.dispatchEvent(new CustomEvent('playback-header-mounted', {
        detail: { headerId: HEADER_ID },
      }));
    } catch (_) { /* Event constructor unavailable — ignore */ }

    return _header;
  }

  function _ensureHolder() {
    if (_holder) return _holder;
    _holder = document.createElement('div');
    _holder.id = HOLDER_ID;
    _holder.setAttribute('aria-hidden', 'true');
    _holder.style.cssText = 'position:fixed;left:-99999px;top:-99999px;width:1px;height:1px;overflow:hidden;pointer-events:none;';
    document.body.appendChild(_holder);
    return _holder;
  }

  function _bindHeader() {
    if (!_header) return;

    // Header-level click router — explicit `[data-action]` matches
    // dispatch to their own handler; clicks that miss every action
    // zone fall through to "reveal active message" so the whole bar
    // works like a clickable card.
    _header.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (target && _header.contains(target)) {
        const name = target.getAttribute('data-action');
        switch (name) {
          case 'toggle': toggle(); return;
          case 'mute': toggleMute(); return;
          case 'close': close(); return;
          // `seek` / `volume` / `volume-wrap` are handled by their
          // own pointerdown / hover listeners — swallow the bubbled
          // click so it doesn't trigger the background reveal.
          case 'seek':
          case 'volume':
          case 'volume-wrap':
            return;
          default:
            return;
        }
      }
      revealActiveMessage();
    });

    // Scrub bar — pointer-down on the track starts a drag, document
    // pointer-move + pointer-up resolve it. Using pointer events keeps
    // mouse and touch on the same path without a second listener set.
    const scrub = _header.querySelector('.playback-scrub');
    if (scrub) {
      const onMove = (ev) => {
        if (!_scrubDragging) return;
        _scrubFraction = _horizontalFraction(scrub, ev);
        _renderTick();
      };
      const onUp = () => {
        if (!_scrubDragging) return;
        const fraction = _scrubFraction;
        _scrubDragging = false;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        seekFraction(fraction);
      };
      scrub.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        _scrubDragging = true;
        _scrubFraction = _horizontalFraction(scrub, e);
        _renderTick();
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
      });
      scrub.addEventListener('keydown', (e) => {
        if (!_track || !_track.duration) return;
        const step = 0.05;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          e.preventDefault();
          seekFraction(Math.max(0, (_track.media.currentTime / _track.duration) - step));
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          e.preventDefault();
          seekFraction(Math.min(1, (_track.media.currentTime / _track.duration) + step));
        }
      });
    }

    // Vertical volume slider — inside the hover popout below the
    // volume button. Top of the rail = 1.0, bottom = 0. Wheel + arrow
    // keys give keyboard / scroll fine-tuning without opening the
    // slider.
    const volume = _header.querySelector('.playback-volume-track');
    if (volume) {
      const onMove = (ev) => {
        if (!_volumeDragging) return;
        setVolume(_verticalFraction(volume, ev));
      };
      const onUp = () => {
        if (!_volumeDragging) return;
        _volumeDragging = false;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
      };
      volume.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        _volumeDragging = true;
        setVolume(_verticalFraction(volume, e));
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onUp);
      });
      volume.addEventListener('keydown', (e) => {
        const step = 0.05;
        if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
          e.preventDefault();
          setVolume(_volume - step);
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
          e.preventDefault();
          setVolume(_volume + step);
        }
      });
    }

    const volumeWrap = _header.querySelector('.playback-volume');
    if (volumeWrap) {
      volumeWrap.addEventListener('wheel', (e) => {
        e.preventDefault();
        const delta = e.deltaY > 0 ? -0.05 : 0.05;
        setVolume(_volume + delta);
      }, { passive: false });
    }
  }

  function _horizontalFraction(rail, event) {
    const rect = rail.getBoundingClientRect();
    if (!rect.width) return 0;
    const x = event.clientX - rect.left;
    return Math.max(0, Math.min(1, x / rect.width));
  }

  function _verticalFraction(rail, event) {
    const rect = rail.getBoundingClientRect();
    if (!rect.height) return 0;
    const y = event.clientY - rect.top;
    // Top of the rail = max volume, so invert.
    return Math.max(0, Math.min(1, 1 - y / rect.height));
  }

  /**
   * Resolve the underlying media URL through the same MediaCache
   * session the inline players use. The cache layer collapses
   * concurrent attaches against the same descriptor, so opening the
   * lightbox on a track while it's playing in the header doesn't
   * trigger a second `download_media` round-trip.
   */
  function _resolveUrl(track) {
    if (typeof MediaCache === 'undefined') {
      return Promise.reject(new Error('MediaCache unavailable'));
    }
    if (!track.resolveOpts) {
      return Promise.reject(new Error('Missing media descriptor'));
    }
    return MediaCache.attach(track.resolveOpts, track.subId);
  }

  function _releaseCache(track) {
    if (!track || !track.resolveOpts) return;
    if (typeof MediaCache === 'undefined' || !MediaCache.cancel) return;
    try {
      MediaCache.cancel(track.resolveOpts, track.subId);
    } catch (_) { /* */ }
  }

  /**
   * Tear the current track down: pause + detach media element + drop
   * cache subscription. Header chrome is left untouched — `close()`
   * is the public entry that also hides the header.
   */
  function _disposeActive() {
    _stopRaf();
    if (!_track) return;
    try { _track.media && _track.media.pause(); } catch (_) { /* */ }
    if (_track.media) {
      _track.media.removeAttribute('src');
      try { _track.media.load(); } catch (_) { /* */ }
      _detachVideoSlot();
      if (_track.media.parentNode && _track.media.parentNode !== _holder) {
        try { _track.media.parentNode.removeChild(_track.media); } catch (_) { /* */ }
      } else if (_track.media.parentNode === _holder) {
        try { _holder.removeChild(_track.media); } catch (_) { /* */ }
      }
    }
    _releaseCache(_track);
    const key = _track.key;
    _track = null;
    // Final notify so subscribers fall back to idle UI.
    const set = _listeners.get(key);
    if (set) {
      const idle = { key, kind: null, isPlaying: false, currentTime: 0, duration: 0, error: false, loading: false };
      set.forEach((cb) => {
        try { cb(idle); } catch (_) { /* */ }
      });
    }
  }

  /**
   * If the active track is a video note and an inline `<video>` slot
   * is bound, move the element back to the off-screen holder before
   * mutating playback state. Audio keeps running unless the caller
   * also pauses.
   */
  function _detachVideoSlot() {
    if (!_track || _track.kind !== 'video_note') return;
    const media = _track.media;
    if (!media) return;
    if (_track.slot) {
      _track.slot.classList.remove('is-playback-bound');
      if (media.parentNode === _track.slot) {
        try { _track.slot.removeChild(media); } catch (_) { /* */ }
      }
    }
    if (_holder && media.parentNode !== _holder) {
      try { _holder.appendChild(media); } catch (_) { /* */ }
    }
    _track.slot = null;
  }

  function _attachVideoSlot(slotElement) {
    if (!_track || _track.kind !== 'video_note') return;
    if (!slotElement) return;
    const media = _track.media;
    if (!media) return;
    media.classList.add('playback-video-slot');
    if (media.parentNode === slotElement) {
      _track.slot = slotElement;
      slotElement.classList.add('is-playback-bound');
      return;
    }
    try { slotElement.appendChild(media); } catch (_) { return; }
    slotElement.classList.add('is-playback-bound');
    _track.slot = slotElement;
  }

  /**
   * Switch to a fresh track. If the same key is already active the
   * call is a no-op (caller should invoke `toggle()` instead). The
   * inline element passed in `descriptor` is used to mint the cache
   * resolve options against — same key resolution path the legacy
   * inline players used, so coverage stays identical.
   */
  function play(descriptor) {
    init();
    if (!descriptor || !descriptor.key) return Promise.reject(new Error('No track key'));

    if (_track && _track.key === descriptor.key) {
      return resume();
    }

    if (_track) _disposeActive();

    const isVideo = descriptor.kind === 'video_note';
    const media = isVideo ? document.createElement('video') : document.createElement('audio');
    media.preload = 'metadata';
    media.crossOrigin = 'anonymous';
    if (isVideo) {
      media.playsInline = true;
      media.setAttribute('playsinline', '');
    }

    const track = {
      key: descriptor.key,
      kind: descriptor.kind,
      title: descriptor.title || '',
      subtitle: descriptor.subtitle || '',
      thumb: descriptor.thumb || null,
      duration: 0,
      durationHint: descriptor.durationHint || 0,
      isPlaying: false,
      loading: true,
      error: false,
      media,
      resolveOpts: descriptor.resolveOpts,
      subId: descriptor.subId || `playback-${Date.now().toString(36)}`,
      dialogId: descriptor.dialogId || '',
      messageId: descriptor.messageId || '',
      mediaId: descriptor.mediaId || '',
      slot: null,
      _anchorWall: null,
      _anchorCT: 0,
    };
    _track = track;

    _ensureHolder().appendChild(media);
    // Mount the visible slot up-front so the user sees the live video
    // the moment the first frame decodes — no race with subscribe().
    if (isVideo && descriptor.slot) {
      _attachVideoSlot(descriptor.slot);
    }
    _applyVolumeToMedia();
    _renderTrackChrome();
    _renderPlayState();
    // Reset the scrub fill so the leftover position from the previous
    // track doesn't flash before the first tick.
    if (_header) {
      const scrub = _header.querySelector('.playback-scrub');
      if (scrub) scrub.style.setProperty('--progress', '0');
    }
    _showHeader();
    _emit();

    const loadToken = (_track._loadToken = (_track._loadToken || 0) + 1);

    media.addEventListener('loadedmetadata', () => {
      if (_track !== track) return;
      if (Number.isFinite(media.duration) && media.duration > 0) {
        track.duration = media.duration;
      }
      // Apply any seek that was issued before the duration was known.
      // Tap-to-seek-and-play on a freshly-tapped voice message lands
      // the seek call before the audio buffer reports its duration;
      // we cached the fraction in `seekFraction` for this point.
      if (
        track._pendingSeekFraction != null &&
        track.duration > 0 &&
        media
      ) {
        const fraction = track._pendingSeekFraction;
        track._pendingSeekFraction = null;
        try { media.currentTime = Math.max(0, Math.min(1, fraction)) * track.duration; } catch (_) { /* */ }
        _resetAnchor();
      }
      _renderTrackChrome();
      _renderTick();
      _emit();
    });
    media.addEventListener('timeupdate', () => {
      if (_track !== track) return;
      if (!track.isPlaying) {
        _renderTick();
        _emit();
      }
    });
    media.addEventListener('play', () => {
      if (_track !== track) return;
      track.isPlaying = true;
      track.loading = false;
      _resetAnchor();
      _renderPlayState();
      _startRaf();
      _emit();
    });
    media.addEventListener('seeked', () => {
      if (_track !== track) return;
      _resetAnchor();
      _renderTick();
      _emit();
    });
    media.addEventListener('pause', () => {
      if (_track !== track) return;
      if (media.ended) return;
      track.isPlaying = false;
      _stopRaf();
      _renderPlayState();
      _renderTick();
      _emit();
    });
    media.addEventListener('ended', () => {
      if (_track !== track) return;
      track.isPlaying = false;
      try { media.currentTime = 0; } catch (_) { /* */ }
      _stopRaf();
      _renderPlayState();
      _renderTick();
      _emit();
    });
    media.addEventListener('error', () => {
      if (_track !== track) return;
      track.error = true;
      track.loading = false;
      track.isPlaying = false;
      _renderPlayState();
      _emit();
    });

    return _resolveUrl(track)
      .then((entry) => {
        if (_track !== track || loadToken !== track._loadToken) return null;
        if (!entry || !entry.url) throw new Error('No media url');
        media.src = entry.url;
        return media.play().catch((err) => {
          // Autoplay refusal isn't fatal — the UI surfaces a paused
          // state and the user can resume by hitting the toggle.
          if (err && err.name === 'NotAllowedError') return null;
          // `AbortError` fires when a quick follow-up `pause()` /
          // `play()` lands before this call settles (tap-to-seek
          // sequences, double-clicks). The latest call wins — the
          // promise rejection here doesn't reflect a real failure.
          if (err && err.name === 'AbortError') return null;
          throw err;
        });
      })
      .catch((error) => {
        if (_track !== track) return;
        if (error && error.cancelled) return;
        if (error && error.name === 'AbortError') return;
        track.error = true;
        track.loading = false;
        track.isPlaying = false;
        _renderPlayState();
        _emit();
        console.warn('PlaybackController play failed:', error);
      });
  }

  function pause() {
    if (!_track || !_track.media) return;
    try { _track.media.pause(); } catch (_) { /* */ }
  }

  function resume() {
    if (!_track || !_track.media) return Promise.resolve();
    if (_track.error) return Promise.resolve();
    const promise = _track.media.play();
    if (promise && typeof promise.catch === 'function') {
      promise.catch((err) => {
        if (err && err.name === 'NotAllowedError') return;
        // `AbortError` fires when a follow-up `pause()` (or another
        // `play()`) preempts the in-flight request — common on
        // tap-to-seek-and-play, drag-end, and when the user clicks
        // toggle twice in quick succession. The end state is
        // consistent (the latest call wins), so the warning is
        // benign and we suppress it to keep the console clean.
        if (err && err.name === 'AbortError') return;
        console.warn('PlaybackController resume failed:', err);
      });
    }
    return Promise.resolve(promise);
  }

  function toggle() {
    if (!_track || !_track.media) return;
    if (_track.media.paused || _track.media.ended) {
      resume();
    } else {
      pause();
    }
  }

  function seekFraction(fraction) {
    if (!_track || !_track.media) return;
    const clamped = Math.max(0, Math.min(1, fraction));
    const dur = _track.duration || _track.media.duration || 0;
    if (!dur) {
      // Metadata hasn't landed yet — stash the requested fraction
      // and apply it as soon as `loadedmetadata` fires. Without this
      // a tap-to-seek issued before the audio buffer probes its own
      // duration silently dropped, leaving playback pinned at 0.
      _track._pendingSeekFraction = clamped;
      return;
    }
    try { _track.media.currentTime = clamped * dur; } catch (_) { return; }
    _track._pendingSeekFraction = null;
    _resetAnchor();
    _renderTick();
    _emit();
  }

  function setVolume(value) {
    _volume = Math.max(0, Math.min(1, Number(value) || 0));
    if (_volume > 0) _muted = false;
    _persistVolume();
    _applyVolumeToMedia();
    _renderVolume();
  }

  function toggleMute() {
    _muted = !_muted;
    if (!_muted && _volume === 0) _volume = 0.5;
    _persistVolume();
    _applyVolumeToMedia();
    _renderVolume();
  }

  function close() {
    _disposeActive();
    _hideHeader();
  }

  function isActive(key) {
    return !!_track && _track.key === key;
  }

  function getState() {
    if (!_track) return null;
    const media = _track.media;
    return {
      key: _track.key,
      kind: _track.kind,
      title: _track.title,
      subtitle: _track.subtitle,
      duration: _track.duration || (media && media.duration) || _track.durationHint || 0,
      currentTime: media ? media.currentTime : 0,
      isPlaying: !!_track.isPlaying,
      loading: !!_track.loading,
      error: !!_track.error,
      muted: !!(_muted || _volume === 0),
      volume: _volume,
      dialogId: _track.dialogId,
      messageId: _track.messageId,
      mediaId: _track.mediaId,
    };
  }

  function subscribe(key, callback) {
    if (!key || typeof callback !== 'function') return () => {};
    let set = _listeners.get(key);
    if (!set) {
      set = new Set();
      _listeners.set(key, set);
    }
    set.add(callback);
    if (_track && _track.key === key) {
      try { callback(getState()); } catch (_) { /* */ }
    }
    return () => {
      const current = _listeners.get(key);
      if (!current) return;
      current.delete(callback);
      if (!current.size) _listeners.delete(key);
    };
  }

  /**
   * Attach a live `<video-round>` slot element to the active video
   * note so the user sees the live frames inside the bubble while the
   * audio plays globally. Called by the `VideoRound` inline controller
   * on mount / restore. Idempotent: rebinding the same slot is a no-op.
   */
  function bindVideoSlot(key, slotElement) {
    if (!_track || _track.key !== key) return false;
    if (_track.kind !== 'video_note') return false;
    _attachVideoSlot(slotElement);
    return true;
  }

  function unbindVideoSlot(key) {
    if (!_track || _track.key !== key) return;
    if (_track.kind !== 'video_note') return;
    _detachVideoSlot();
  }

  /**
   * Scroll-to-message: when the header background is clicked. Two
   * paths so we don't reload the active conversation needlessly:
   *
   *   - Same dialog already open → `ChatManager.jumpToMessage` scrolls
   *     to the target message (or fetches a slice around it when it's
   *     no longer in memory).
   *   - Different dialog → `DialogsComponent.setCurrentDialog` opens
   *     it with a `jumpToMessageId` marker so the bootstrap loads
   *     directly into the target slice.
   *
   * Skipped silently when the descriptor doesn't carry enough info
   * to resolve the dialog (no numeric id, no message id) — the
   * header stays clickable for parity with Telegram's UI but the
   * action is a no-op there.
   */
  function revealActiveMessage() {
    if (!_track) return;
    const dialogId = Number(_track.dialogId);
    const messageId = Number(_track.messageId);
    if (!Number.isFinite(dialogId) || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const current = (typeof ChatManager !== 'undefined' && ChatManager.currentDialog)
        ? ChatManager.currentDialog
        : null;

      // On the mobile single-view stack, the chat-interface is slid
      // off-screen while the user is browsing dialogs — a pure scroll
      // inside the messages list would be invisible. Switch the shell
      // to the chat view first so the jump lands on a visible slate.
      // No-op on desktop (`setMobileView` early-returns when the mobile
      // breakpoint isn't active) and on the cross-dialog branch below
      // (`setCurrentDialog` → `ChatManager.showChat` already does it).
      if (typeof MessengerApp !== 'undefined' && typeof MessengerApp.setMobileView === 'function') {
        MessengerApp.setMobileView('chat');
      }

      if (current && Number(current.id) === dialogId && typeof ChatManager.jumpToMessage === 'function') {
        ChatManager.jumpToMessage(messageId);
        return;
      }
      if (typeof DialogsComponent !== 'undefined' && typeof DialogsComponent.setCurrentDialog === 'function') {
        DialogsComponent.setCurrentDialog(dialogId, { jumpToMessageId: messageId });
      }
    } catch (error) {
      console.warn('Reveal active message failed:', error);
    }
  }

  /**
   * Lazy init — header DOM is mounted on the first play() call. We
   * also wire a one-shot DOMContentLoaded fallback so `_header` is
   * available even when the controller is queried before any track
   * exists (e.g. by an inline player that virtually-restored on a
   * stale active key).
   */
  function init() {
    if (_initialised) return;
    _initialised = true;
    // The controller sets itself up on DOMContentLoaded, ahead of the
    // application boot that restores the saved state.
    StateStore.whenRestored(_readStoredVolume);
    _ensureHolder();
    _ensureHeader();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => init(), { once: true });
    } else {
      // Right-panel may not exist yet on very early load; the first
      // play() will retry the mount through `_ensureHeader`.
      setTimeout(() => init(), 0);
    }
  }

  return {
    init,
    play,
    pause,
    resume,
    toggle,
    close,
    seekFraction,
    setVolume,
    toggleMute,
    isActive,
    getState,
    subscribe,
    bindVideoSlot,
    unbindVideoSlot,
    revealActiveMessage,
    buildKey,
    formatTime,
  };
})();

if (typeof window !== 'undefined') {
  window.PlaybackController = PlaybackController;
}
