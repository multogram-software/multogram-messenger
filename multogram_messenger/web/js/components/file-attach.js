/**
 * Messenger - File Attach Component
 *
 * Owns the composer attachment surface:
 *   - Single click on the paperclip opens the Electron file dialog
 *     (multi-select). Family is auto-detected from MIME / extension.
 *   - Drag-and-drop into the messages list (files only — directories
 *     are rejected), and files pasted or dropped into the composer
 *     (`addFiles`). Content without a file behind it — a screenshot on
 *     the clipboard — is kept in the temp folder first, so it is sent
 *     like any file.
 *   - Pending preview strip above the input pill with per-item
 *     subtype toggles (Audio ↔ Voice, Video ↔ Round) and, for a round
 *     video, its shape. The last user choice is kept in the
 *     application state (`StateStore`) so subsequent files of the same
 *     family inherit it.
 *   - "Send as" switch for the batch: as media (photos and videos shown
 *     in the chat, compressed by Telegram; music as a player) or as files
 *     (documents in their original quality). The choice is remembered;
 *     a batch mixing kinds that only travel together as documents
 *     switches to files on its own.
 *   - Previews: the page may not load `file://` URLs, so a picked file is
 *     read through the shell (`LocalFiles`) — or taken from the dropped /
 *     pasted `File` itself — and drawn into a canvas: an 80 px tile for
 *     the chip and a bubble-sized JPEG for the optimistic message, so a
 *     large original is never kept in memory.
 *   - Builds the `content` dict consumed by `send_message` (the
 *     backend converts each category to the right Telegram type).
 *
 * The send path is owned by ChatManager.sendMessage — this module
 * exposes a state API (`hasPending`, `getPayload`, `clearPending`)
 * the chat module reads when the user hits Send/Enter.
 */

const FileAttach = (function () {
  // Subtype options used by the per-item toggles. The defaults map
  // to the auto-detected family; the user can switch each item, and
  // the choice is sticky for the next file of the same family.
  const SUBTYPE = {
    AUDIO: 'audio',
    VOICE: 'voice',
    VIDEO: 'video',
    ROUND: 'video_note',
  };

  // How the batch travels: as media (shown in the chat) or as files.
  const SEND_AS = {
    MEDIA: 'media',
    FILES: 'files',
  };

  // Content categories sent on the wire. Keep in sync with API.md
  // `send_message.content`. `voices` / `video_notes` / `gifs` are
  // additional categories the backend recognises for explicit
  // subtype routing (the user-confirmed conversion contract).
  const CATEGORY = {
    PHOTO: 'photos',
    VIDEO: 'videos',
    VIDEO_NOTE: 'video_notes',
    AUDIO: 'audio',
    VOICE: 'voices',
    GIF: 'gifs',
    DOCUMENT: 'documents',
  };

  // Send-time "channels". A single Telegram message can only carry
  // one channel's worth of content. The pending batch is therefore
  // mode-coherent: when the first file lands its channel is locked
  // and subsequent files must match.
  //
  //   MEDIA      — photos + videos + gifs, can mix in one album
  //   AUDIO      — music files, separate album
  //   DOCUMENT   — generic files (and everything sent as files)
  //   VOICE      — single voice message, can carry a caption
  //   VIDEO_NOTE — single round video, must NOT carry a caption
  const CHANNEL = {
    MEDIA: 'media',
    AUDIO: 'audio',
    VOICE: 'voice',
    VIDEO_NOTE: 'video_note',
    DOCUMENT: 'document',
  };

  // Per-channel item count cap. Voice / video_note are exclusive —
  // they always travel on their own.
  const CHANNEL_LIMITS = {
    media:      10,
    audio:      10,
    document:   10,
    voice:       1,
    video_note:  1,
  };

  const EXCLUSIVE_CHANNELS = new Set([CHANNEL.VOICE, CHANNEL.VIDEO_NOTE]);

  // Image / video / audio detection. MIME-first; falls back to the
  // file extension so paths without a content-type still resolve.
  const EXT_RE = /\.([a-z0-9]+)$/i;
  const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'heic', 'heif']);
  const GIF_EXTS = new Set(['gif']);
  const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', '3gp', 'm4v']);
  const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'opus', 'm4a', 'flac', 'aac', 'wma']);

  // Largest file read through the shell for a preview: the bytes cross
  // the bridge as base64, so a bigger video only gets its icon.
  const PREVIEW_READ_LIMIT = {
    image: 40 * 1024 * 1024,
    gif: 40 * 1024 * 1024,
    video: 64 * 1024 * 1024,
  };

  const ICONS = {
    media: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v9.6l3.5-3.5 2.6 2.6 4.4-4.4L19 13.8V6H5zm3.5 1.5a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4z" fill="currentColor"/></svg>',
    files: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z" fill="currentColor"/></svg>',
  };

  const component = {
    pending: [],
    nextId: 1,
    audioPreference: SUBTYPE.AUDIO,
    videoPreference: SUBTYPE.VIDEO,
    shapePreference: 'circle',
    // The remembered "send as" choice, and the current batch's (which a
    // mixed batch may have switched to files).
    sendAsPreference: SEND_AS.MEDIA,
    sendAs: SEND_AS.MEDIA,

    elements: {
      attachBtn: null,
      previewStrip: null,
      inputContainer: null,
      messagesContainer: null,
      messagesList: null,
      dropOverlay: null,
    },

    isInitialized: false,
    dragDepth: 0,

    // Side of the chip thumbnail (CSS render = 40px, ×2 for crisp display).
    THUMB_SIZE: 80,
    // Longest side of the preview the optimistic bubble shows.
    PREVIEW_SIZE: 640,

    /**
     * Wire DOM elements + listeners. Idempotent — safe to call after
     * a hot reload or component re-init.
     */
    init() {
      if (this.isInitialized) return;

      this.elements.attachBtn = document.querySelector('.attach-btn');
      this.elements.previewStrip = document.getElementById('attach-preview-strip');
      this.elements.inputContainer = document.getElementById('message-input-container');
      this.elements.messagesContainer = document.getElementById('messages-container');
      this.elements.messagesList = document.getElementById('messages-list');
      this.elements.dropOverlay = document.getElementById('attach-drop-overlay');

      if (!this.elements.attachBtn) {
        console.warn('[FileAttach] attach button not found; module disabled');
        return;
      }

      this.loadPreferences();
      this.bindDragAndDrop();
      this.bindStripEvents();
      this.renderPreviewStrip();
      window.addEventListener('languageChanged', () => this.renderPreviewStrip());

      this.isInitialized = true;
      if (typeof CONSTANTS !== 'undefined' && CONSTANTS.APP && CONSTANTS.APP.DEBUG) {
        console.log('📎 FileAttach initialized');
      }
    },

    // ---------------------------------------------------------------
    // Preference persistence
    // ---------------------------------------------------------------

    loadPreferences() {
      const saved = StateStore.get(CONSTANTS.STATE_KEYS.ATTACHMENTS, null);
      if (!saved || typeof saved !== 'object') return;
      if (saved.audio === SUBTYPE.AUDIO || saved.audio === SUBTYPE.VOICE) {
        this.audioPreference = saved.audio;
      }
      if (saved.video === SUBTYPE.VIDEO || saved.video === SUBTYPE.ROUND) {
        this.videoPreference = saved.video;
      }
      if (VideoShapes.isKnown(saved.shape)) this.shapePreference = saved.shape;
      if (saved.sendAs === SEND_AS.MEDIA || saved.sendAs === SEND_AS.FILES) {
        this.sendAsPreference = saved.sendAs;
        if (this.pending.length === 0) this.sendAs = saved.sendAs;
      }
    },

    savePreferences() {
      StateStore.set(CONSTANTS.STATE_KEYS.ATTACHMENTS, {
        audio: this.audioPreference,
        video: this.videoPreference,
        shape: this.shapePreference,
        sendAs: this.sendAsPreference,
      });
    },

    // ---------------------------------------------------------------
    // File picking
    // ---------------------------------------------------------------

    /**
     * Open the file dialog. Family is auto-detected from
     * each picked file's MIME / extension — no per-category dialog,
     * one click handles everything.
     */
    async pick() {
      if (!window.dialogAPI || typeof window.dialogAPI.openFile !== 'function') {
        console.warn('[FileAttach] dialogAPI not available — no file dialog');
        return;
      }

      try {
        // No `filters` — the OS dialog then opens with "All Files"
        // by default. Specifying a filter array makes Windows remember
        // the last-used filter index (per-application, in the
        // registry), so we'd never reliably land on All Files across
        // sessions.
        const result = await window.dialogAPI.openFile({
          properties: ['openFile', 'multiSelections'],
        });

        const data = result && result.data ? result.data : result;
        if (!data || data.canceled) return;

        const paths = Array.isArray(data.filePaths) ? data.filePaths : [];
        if (paths.length === 0) return;

        await this.addEntries(paths.map((path) => ({ path })));
      } catch (error) {
        console.error('[FileAttach] file picker failed:', error);
        this.notify('attach.pick_failed', 'error');
      }
    },

    /** Add files by path (picked elsewhere). */
    addPaths(paths, options = {}) {
      return this.addEntries((paths || []).map((path) => ({ path })), options);
    },

    /**
     * Add `File` objects — pasted or dropped into the composer. A file
     * with a place on disk is attached by its path; one without (a
     * screenshot on the clipboard, an image dragged out of a web page)
     * is kept in the temp folder first.
     */
    async addFiles(files) {
      const list = Array.from(files || []).filter(Boolean);
      if (!list.length) return;
      if (!this.canAcceptDrop()) return;
      const entries = [];
      let unresolved = 0;
      for (const file of list) {
        let path = LocalFiles.pathOf(file);
        if (!path && file.size > 0) path = await LocalFiles.saveTemporary(file, file.name || 'pasted');
        if (path) entries.push({ path, file, mime: file.type || '' });
        else unresolved += 1;
      }
      if (unresolved > 0 && entries.length === 0) this.notify('attach.no_path_resolved', 'warning');
      if (entries.length) await this.addEntries(entries);
    },

    /**
     * Resolve each entry (`{ path, file?, mime? }`) to a pending item and
     * append it to the strip. Skips files exceeding the size cap.
     * Duplicate paths are kept — the user may legitimately want to attach
     * the same file twice (e.g. two copies in a photo album).
     *
     * Enforces Telegram's per-message rules:
     *   - One channel per batch (media / audio / voice / video_note /
     *     document). Kinds that cannot share a media message switch the
     *     batch to files when they all fit there.
     *   - Per-channel item caps from `CHANNEL_LIMITS`.
     *   - Voice and video_note are exclusive: they can only enter an
     *     empty batch and the batch stays at one item.
     */
    async addEntries(entries, options = {}) {
      const maxBytes = (CONSTANTS && CONSTANTS.MEDIA && CONSTANTS.MEDIA.MAX_FILE_SIZE) || (2 * 1024 * 1024 * 1024);
      let skippedTooBig = 0;
      let skippedMissing = 0;
      const candidates = [];

      for (const entry of entries || []) {
        const rawPath = entry && entry.path;
        if (!rawPath || typeof rawPath !== 'string') continue;
        const stats = await LocalFiles.stat(rawPath);
        if (stats) {
          if (stats.isDirectory) { skippedMissing += 1; continue; }
          if (typeof stats.size === 'number' && stats.size > maxBytes) {
            skippedTooBig += 1;
            continue;
          }
        }
        const fileName = this.basename(rawPath);
        const family = this.detectFamily(fileName, entry.mime || options.mimeHint);
        candidates.push({
          id: this.nextId++,
          path: rawPath,
          name: fileName,
          size: stats && typeof stats.size === 'number' ? stats.size : (entry.file ? entry.file.size : null),
          family,
          subtype: this.resolveSubtype(family),
          file: entry.file || null,
          thumb: null,
          preview: null,
          thumbState: 'idle', // 'idle' | 'loading' | 'ready' | 'failed'
          // Natural dimensions / duration of the source — filled in by
          // `loadThumbnails` once the underlying decode lands. Used by
          // the optimistic-send path so the pending gallery picks the
          // right aspect ratio / single-media layout before the
          // server echoes the real message.
          width: 0,
          height: 0,
          duration: 0,
        });
      }

      const accepted = this.admit(candidates);

      if (skippedTooBig > 0) this.notify('attach.too_big', 'warning');
      if (skippedMissing > 0) this.notify('attach.not_a_file', 'warning');

      this.renderPreviewStrip();
      this.notifyChange();
      this.loadThumbnails(accepted);
    },

    /**
     * Take what of `candidates` the batch can hold, after the channel
     * rules; returns the items added.
     */
    admit(candidates) {
      const added = [];
      let skippedFull = 0;
      let skippedMismatch = 0;
      let skippedExclusive = 0;
      let switched = false;

      for (const item of candidates) {
        let channel = this.itemChannel(item);
        const current = this.batchChannel();

        if (current !== null && current !== channel) {
          const exclusive = EXCLUSIVE_CHANNELS.has(channel) || EXCLUSIVE_CHANNELS.has(current);
          // Kinds that cannot share a media message still travel together
          // as files.
          if (!exclusive && this.sendAs === SEND_AS.MEDIA &&
            this.pending.length + 1 <= CHANNEL_LIMITS[CHANNEL.DOCUMENT]) {
            this.sendAs = SEND_AS.FILES;
            switched = true;
            channel = CHANNEL.DOCUMENT;
          } else {
            if (exclusive) skippedExclusive += 1;
            else skippedMismatch += 1;
            continue;
          }
        }
        if (EXCLUSIVE_CHANNELS.has(channel) && this.pending.length > 0) {
          skippedExclusive += 1;
          continue;
        }
        const limit = CHANNEL_LIMITS[channel] || 10;
        if (this.pending.length >= limit) {
          skippedFull += 1;
          continue;
        }
        this.pending.push(item);
        added.push(item);
      }

      if (switched) this.notify('attach.switched_to_files', 'info');
      if (skippedFull > 0) this.notify('attach.batch_full', 'warning');
      if (skippedMismatch > 0) this.notify('attach.channel_mismatch', 'warning');
      if (skippedExclusive > 0) this.notify('attach.exclusive_required', 'warning');
      return added;
    },

    /**
     * Map a pending item to its send-time channel. Image / gif and
     * regular video share the MEDIA channel (they ride one album);
     * audio with the voice subtype is its own VOICE channel; video
     * with the round subtype is its own VIDEO_NOTE channel. Everything
     * sent as files is a DOCUMENT.
     */
    itemChannel(item, sendAs = this.sendAs) {
      if (!item) return CHANNEL.DOCUMENT;
      if (sendAs === SEND_AS.FILES) return CHANNEL.DOCUMENT;
      if (item.family === 'audio') {
        return item.subtype === SUBTYPE.VOICE ? CHANNEL.VOICE : CHANNEL.AUDIO;
      }
      if (item.family === 'video') {
        return item.subtype === SUBTYPE.ROUND ? CHANNEL.VIDEO_NOTE : CHANNEL.MEDIA;
      }
      if (item.family === 'image' || item.family === 'gif') return CHANNEL.MEDIA;
      return CHANNEL.DOCUMENT;
    },

    /**
     * Channel of the current pending batch. `null` when empty.
     * Returns the channel of the first item — the invariants
     * maintained by `admit` / `toggleSubtype` / `setSendAs` guarantee
     * every item shares it.
     */
    batchChannel() {
      if (this.pending.length === 0) return null;
      return this.itemChannel(this.pending[0]);
    },

    /**
     * Public accessor — ChatManager consults this on send to decide
     * whether to strip the caption (video_note has no caption).
     */
    getBatchChannel() {
      return this.batchChannel();
    },

    /** Whether the batch holds anything that can be sent other than as a file. */
    hasMediaKinds() {
      return this.pending.some((item) => item.family !== 'document');
    },

    /** Whether the whole batch can travel as one media message. */
    canSendAsMedia() {
      if (this.pending.length === 0) return false;
      const channels = new Set(this.pending.map((item) => this.itemChannel(item, SEND_AS.MEDIA)));
      if (channels.size !== 1) return false;
      const channel = channels.values().next().value;
      if (channel === CHANNEL.DOCUMENT) return false;
      return this.pending.length <= (CHANNEL_LIMITS[channel] || 10);
    },

    /**
     * Switch the batch between media and files. The choice is remembered
     * for the next batches; media is refused when the batch cannot travel
     * as one media message.
     */
    setSendAs(mode) {
      const next = mode === SEND_AS.FILES ? SEND_AS.FILES : SEND_AS.MEDIA;
      if (next === SEND_AS.MEDIA && this.pending.length && !this.canSendAsMedia()) {
        this.notify('attach.media_unavailable', 'warning');
        return;
      }
      this.sendAs = next;
      this.sendAsPreference = next;
      this.savePreferences();
      this.renderPreviewStrip();
      this.notifyChange();
    },

    /**
     * Detect content family from filename + optional MIME hint.
     */
    detectFamily(fileName, mimeHint) {
      const mime = (mimeHint || '').toLowerCase();
      if (mime) {
        if (mime === 'image/gif') return 'gif';
        if (mime.startsWith('image/')) return 'image';
        if (mime.startsWith('video/')) return 'video';
        if (mime.startsWith('audio/')) return 'audio';
      }

      const match = EXT_RE.exec(fileName || '');
      const ext = match ? match[1].toLowerCase() : '';
      if (GIF_EXTS.has(ext)) return 'gif';
      if (IMAGE_EXTS.has(ext)) return 'image';
      if (VIDEO_EXTS.has(ext)) return 'video';
      if (AUDIO_EXTS.has(ext)) return 'audio';
      return 'document';
    },

    /**
     * Map a family to its initial subtype, biasing video / audio
     * toward the sticky preference saved from the last toggle.
     */
    resolveSubtype(family) {
      if (family === 'video') {
        return this.videoPreference === SUBTYPE.ROUND ? SUBTYPE.ROUND : SUBTYPE.VIDEO;
      }
      if (family === 'audio') {
        return this.audioPreference === SUBTYPE.VOICE ? SUBTYPE.VOICE : SUBTYPE.AUDIO;
      }
      return null;
    },

    // ---------------------------------------------------------------
    // Preview strip
    // ---------------------------------------------------------------

    /** Delegated strip clicks: remove, subtype toggle, send-as switch. */
    bindStripEvents() {
      const $strip = this.elements.previewStrip;
      if (!$strip) return;
      // Clicks in the strip keep the composer's caret where it was.
      $strip.addEventListener('mousedown', (event) => {
        if (event.target.closest('button')) event.preventDefault();
      });
      $strip.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        event.preventDefault();
        const id = Number(button.getAttribute('data-id'));
        switch (button.dataset.action) {
          case 'remove':
            this.removeItem(id);
            break;
          case 'toggle-subtype':
            this.toggleSubtype(id);
            break;
          case 'shape': {
            const shape = VideoShapePicker.choose(button, this.shapesLocked());
            if (shape) this.setShape(shape);
            break;
          }
          case 'send-as':
            if (button.getAttribute('aria-disabled') === 'true') {
              this.notify('attach.media_unavailable', 'warning');
            } else {
              this.setSendAs(button.dataset.sendAs);
            }
            break;
          default:
            break;
        }
      });
    },

    renderPreviewStrip() {
      const $strip = this.elements.previewStrip;
      if (!$strip) return;
      this.checkEffects();

      if (this.pending.length === 0) {
        $strip.classList.add('hidden');
        $strip.innerHTML = '';
        return;
      }

      $strip.classList.remove('hidden');
      $strip.classList.toggle('is-files', this.sendAs === SEND_AS.FILES);
      $strip.innerHTML = this.renderStripHead() +
        `<div class="attach-strip-items">${this.pending.map((item) => this.renderChip(item)).join('')}</div>`;
    },

    /** Ask once whether this account can choose a shape, when it matters. */
    checkEffects() {
      if (!this.pending.some((item) => this.isRound(item)) || VideoEffects.known()) return;
      VideoEffects.check().then(() => {
        if (VideoEffects.known()) this.renderPreviewStrip();
      });
    },

    /** The "send as" switch, shown while the batch has something besides plain files. */
    renderStripHead() {
      if (!this.hasMediaKinds()) return '';
      const mediaAllowed = this.canSendAsMedia() || this.sendAs === SEND_AS.MEDIA;
      const option = (mode, labelKey, hintKey) => {
        const selected = this.sendAs === mode;
        const disabled = mode === SEND_AS.MEDIA && !mediaAllowed;
        const hint = this.escapeHtml(I18n.t(disabled ? 'file_attach.media_unavailable' : hintKey));
        return `<button type="button" class="attach-send-as-option${selected ? ' is-selected' : ''}" role="radio" ` +
          `aria-checked="${selected}" aria-disabled="${disabled}" data-action="send-as" data-send-as="${mode}" ` +
          `data-tooltip="${hint}" data-tooltip-placement="top">${ICONS[mode]}` +
          `<span>${this.escapeHtml(I18n.t(labelKey))}</span></button>`;
      };
      const hintKey = this.sendAs === SEND_AS.FILES ? 'file_attach.as_files_hint' : 'file_attach.as_media_hint';
      return '<div class="attach-strip-head">' +
        `<div class="attach-send-as" role="radiogroup" aria-label="${this.escapeHtml(I18n.t('file_attach.send_as'))}">` +
        option(SEND_AS.MEDIA, 'file_attach.as_media', 'file_attach.as_media_hint') +
        option(SEND_AS.FILES, 'file_attach.as_files', 'file_attach.as_files_hint') +
        '</div>' +
        `<span class="attach-strip-hint">${this.escapeHtml(I18n.t(hintKey))}</span>` +
        '</div>';
    },

    renderChip(item) {
      const safeName = this.escapeHtml(item.name);
      const sizeLabel = item.size != null ? this.formatBytes(item.size) : '';
      const subtypeBadge = this.sendAs === SEND_AS.FILES ? '' : this.subtypeBadge(item);
      const shapes = this.isRound(item) ? VideoShapePicker.markup(this.shape(), this.shapesLocked()) : '';
      const thumbHtml = this.renderThumb(item);

      const removeLabel = this.escapeHtml(I18n.t('file_attach.remove'));
      return `
        <div class="attach-chip" data-id="${item.id}" data-family="${item.family}" data-subtype="${item.subtype || ''}">
          ${thumbHtml}
          <div class="attach-chip-body">
            <div class="attach-chip-name" title="${safeName}">${safeName}</div>
            <div class="attach-chip-meta">${sizeLabel}${subtypeBadge}${shapes}</div>
          </div>
          <button class="attach-chip-remove" type="button" data-action="remove" data-id="${item.id}" aria-label="${removeLabel}" data-i18n-aria-label="file_attach.remove">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z"/></svg>
          </button>
        </div>
      `;
    },

    isVisual(item) {
      return item.family === 'image' || item.family === 'gif' || item.family === 'video';
    },

    /** Whether the item goes out as a video message. */
    isRound(item) {
      return item.family === 'video' && item.subtype === SUBTYPE.ROUND && this.sendAs === SEND_AS.MEDIA;
    },

    /** Why a video message has to be a circle here; '' when it does not. */
    shapesLocked() {
      const effects = VideoEffects.known();
      return effects ? effects.reason : '';
    },

    /** The shape of a video message sent now. */
    shape() {
      return this.shapesLocked() ? 'circle' : this.shapePreference;
    },

    setShape(name) {
      this.shapePreference = name;
      this.savePreferences();
      this.renderPreviewStrip();
    },

    /** How the item is shown, as a message's media says it (API.md). */
    displayEvents(item) {
      const shape = this.shape();
      return this.isRound(item) && shape !== 'circle'
        ? [{ pts: 0, instant: true, type: 'shape', shape }]
        : undefined;
    },

    renderThumb(item) {
      const shape = this.isRound(item) ? this.shape() : '';
      const roundClass = !shape ? '' : shape === 'circle' ? ' is-round' : ' is-shaped';
      const shapeStyle = roundClass === ' is-shaped' ? ` style="--video-shape: ${VideoShapes.clip(shape)}"` : '';
      const fileBadge = this.sendAs === SEND_AS.FILES ? ' is-file' : '';

      if (this.isVisual(item)) {
        if (item.thumb) {
          return `<img class="attach-chip-thumb${roundClass}${fileBadge}"${shapeStyle} src="${this.escapeHtml(item.thumb)}" alt="" />`;
        }
        if (item.thumbState === 'failed') {
          return `<div class="attach-chip-thumb attach-chip-icon${fileBadge}">${this.iconSvg(item.family === 'video' ? 'video' : 'file')}</div>`;
        }
        return `<div class="attach-chip-thumb is-loading${roundClass}"${shapeStyle}></div>`;
      }
      if (item.family === 'audio' && this.sendAs === SEND_AS.MEDIA) {
        const iconKind = item.subtype === SUBTYPE.VOICE ? 'voice' : 'audio';
        return `<div class="attach-chip-thumb attach-chip-icon">${this.iconSvg(iconKind)}</div>`;
      }
      return `<div class="attach-chip-thumb attach-chip-icon">${this.iconSvg('file')}</div>`;
    },

    subtypeBadge(item) {
      if (item.family === 'audio') {
        const isVoice = item.subtype === SUBTYPE.VOICE;
        const label = this.escapeHtml(isVoice ? I18n.t('file_attach.subtype_voice') : I18n.t('file_attach.subtype_audio'));
        const i18nKey = isVoice ? 'file_attach.subtype_voice' : 'file_attach.subtype_audio';
        return `<button class="attach-chip-toggle" type="button" data-action="toggle-subtype" data-id="${item.id}" data-i18n="${i18nKey}">${label}</button>`;
      }
      if (item.family === 'video') {
        const isRound = item.subtype === SUBTYPE.ROUND;
        const label = this.escapeHtml(isRound ? I18n.t('file_attach.subtype_round') : I18n.t('file_attach.subtype_video'));
        const i18nKey = isRound ? 'file_attach.subtype_round' : 'file_attach.subtype_video';
        return `<button class="attach-chip-toggle" type="button" data-action="toggle-subtype" data-id="${item.id}" data-i18n="${i18nKey}">${label}</button>`;
      }
      return '';
    },

    chipElement(id) {
      const strip = this.elements.previewStrip;
      if (!strip) return null;
      return strip.querySelector(`.attach-chip[data-id="${id}"]`);
    },

    iconSvg(kind) {
      switch (kind) {
        case 'video':
          return '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z"/></svg>';
        case 'audio':
          return '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';
        case 'voice':
          return '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>';
        case 'file':
        default:
          return '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>';
      }
    },

    // ---------------------------------------------------------------
    // Previews
    // ---------------------------------------------------------------

    /**
     * Generate previews for image / gif / video items, one at a time so
     * a batch of large files never decodes at once. Skipped for items
     * that already have (or are loading) a thumb.
     */
    async loadThumbnails(items) {
      const targets = (items || this.pending).filter((item) => {
        if (!item) return false;
        if (item.thumbState === 'loading' || item.thumbState === 'ready') return false;
        return this.isVisual(item);
      });

      for (const item of targets) {
        item.thumbState = 'loading';
        let result = null;
        try {
          result = await this.generatePreview(item);
        } catch (_) {
          result = null;
        }
        if (!this.pending.includes(item)) continue; // removed mid-flight
        if (result && result.thumb) {
          item.thumb = result.thumb;
          item.preview = result.preview || result.thumb;
          item.thumbState = 'ready';
        } else {
          item.thumbState = 'failed';
        }
        this.applyChipThumb(item);
      }
    },

    /**
     * A `blob:` URL of the item's content: the dropped / pasted File
     * itself, or the file read through the shell. `release()` frees it.
     */
    async sourceUrl(item) {
      if (item.file instanceof Blob) {
        const url = URL.createObjectURL(item.file);
        return { url, release: () => URL.revokeObjectURL(url) };
      }
      const blob = await LocalFiles.readBlob(item.path, { maxBytes: PREVIEW_READ_LIMIT[item.family] });
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      return { url, release: () => URL.revokeObjectURL(url) };
    },

    async generatePreview(item) {
      const source = await this.sourceUrl(item);
      if (!source) return null;
      try {
        if (item.family === 'image' || item.family === 'gif') {
          return await this.previewFromImage(source.url, item);
        }
        if (item.family === 'video') {
          return await this.previewFromVideo(source.url, item);
        }
        return null;
      } finally {
        source.release();
      }
    },

    previewFromImage(url, item) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (w > 0) item.width = w;
          if (h > 0) item.height = h;
          resolve(this.drawPreviews(img, w, h));
          img.src = '';
        };
        img.onerror = () => resolve(null);
        img.src = url;
      });
    },

    previewFromVideo(url, item) {
      return new Promise((resolve) => {
        const video = document.createElement('video');
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        let settled = false;
        const finish = (out) => {
          if (settled) return;
          settled = true;
          try { video.removeAttribute('src'); video.load(); } catch (_) { /* ignore */ }
          resolve(out);
        };
        const onSeeked = () => {
          const w = video.videoWidth;
          const h = video.videoHeight;
          if (!w || !h) return finish(null);
          item.width = w;
          item.height = h;
          finish(this.drawPreviews(video, w, h));
        };
        video.addEventListener('loadedmetadata', () => {
          const duration = Number.isFinite(video.duration) ? video.duration : 0;
          if (duration > 0) item.duration = duration;
          const seekTo = duration > 0.2 ? Math.min(0.1, duration / 2) : 0;
          try {
            video.currentTime = seekTo;
          } catch (_) {
            finish(null);
          }
        });
        video.addEventListener('seeked', onSeeked, { once: true });
        video.addEventListener('error', () => finish(null));
        // Hard timeout — some codecs never fire `seeked` (e.g. HEVC
        // on a renderer without hardware decode); skip silently.
        setTimeout(() => finish(null), 8000);
        video.src = url;
      });
    },

    /** The chip tile (cover crop) and the bubble preview (fit) of one frame. */
    drawPreviews(source, width, height) {
      const thumb = this.drawCover(source, width, height);
      if (!thumb) return null;
      return { thumb, preview: this.drawFit(source, width, height, this.PREVIEW_SIZE) || thumb };
    },

    drawCover(source, srcW, srcH) {
      if (!srcW || !srcH) return null;
      const size = this.THUMB_SIZE;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      const ratio = Math.max(size / srcW, size / srcH);
      const drawW = srcW * ratio;
      const drawH = srcH * ratio;
      try {
        ctx.drawImage(source, (size - drawW) / 2, (size - drawH) / 2, drawW, drawH);
        return canvas.toDataURL('image/jpeg', 0.75);
      } catch (_) {
        return null;
      }
    },

    drawFit(source, srcW, srcH, maxSide) {
      if (!srcW || !srcH) return null;
      const ratio = Math.min(1, maxSide / Math.max(srcW, srcH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * ratio));
      canvas.height = Math.max(1, Math.round(srcH * ratio));
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      try {
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.82);
      } catch (_) {
        return null;
      }
    },

    /**
     * Swap the chip's thumb element in place — used when the preview
     * becomes ready (or fails), and avoids re-rendering the entire
     * strip (which would briefly flash every other chip's image).
     */
    applyChipThumb(item) {
      const chip = this.chipElement(item.id);
      if (!chip) return;
      const thumbEl = chip.querySelector('.attach-chip-thumb');
      if (!thumbEl) return;
      thumbEl.outerHTML = this.renderThumb(item);
    },

    removeItem(id) {
      const before = this.pending.length;
      this.pending = this.pending.filter((item) => item.id !== id);
      if (this.pending.length === before) return;
      if (this.pending.length === 0) this.sendAs = this.sendAsPreference;
      this.renderPreviewStrip();
      this.notifyChange();
    },

    /**
     * Flip the subtype on a single chip and persist the choice as
     * the new family-wide preference, so the next file inherits it.
     * Updates only the affected chip in-place so other chips don't
     * lose their loaded thumbnails to a re-render.
     *
     * Rejected when the target subtype would break batch coherence
     * (e.g. flipping one audio file to Voice while other items are
     * pending — voice must travel alone). The user keeps the file
     * around but is told to send the rest first or remove them.
     */
    toggleSubtype(id) {
      const item = this.pending.find((entry) => entry.id === id);
      if (!item) return;

      let nextSubtype;
      if (item.family === 'audio') {
        nextSubtype = item.subtype === SUBTYPE.VOICE ? SUBTYPE.AUDIO : SUBTYPE.VOICE;
      } else if (item.family === 'video') {
        nextSubtype = item.subtype === SUBTYPE.ROUND ? SUBTYPE.VIDEO : SUBTYPE.ROUND;
      } else {
        return;
      }

      // Validate against the batch invariants by simulating the
      // toggle on a copy of the item, then comparing the resulting
      // channel against the rest of the pending list.
      const candidateChannel = this.itemChannel({ family: item.family, subtype: nextSubtype });
      const others = this.pending.filter((entry) => entry.id !== item.id);
      if (others.length > 0) {
        if (EXCLUSIVE_CHANNELS.has(candidateChannel)) {
          this.notify('attach.exclusive_required', 'warning');
          return;
        }
        const otherChannel = this.itemChannel(others[0]);
        if (otherChannel !== candidateChannel) {
          this.notify('attach.channel_mismatch', 'warning');
          return;
        }
      }

      item.subtype = nextSubtype;
      if (item.family === 'audio') this.audioPreference = nextSubtype;
      else if (item.family === 'video') this.videoPreference = nextSubtype;
      this.savePreferences();
      this.applyChipSubtype(item);
      this.notifyChange();
    },

    /** Draw the chip anew for another subtype; its thumbnail is kept. */
    applyChipSubtype(item) {
      const chip = this.chipElement(item.id);
      if (chip) chip.outerHTML = this.renderChip(item);
      this.checkEffects();
    },

    clearPending() {
      this.sendAs = this.sendAsPreference;
      if (this.pending.length === 0) return;
      this.pending = [];
      this.renderPreviewStrip();
      this.notifyChange();
    },

    hasPending() {
      return this.pending.length > 0;
    },

    /**
     * Whether the caller can attach a caption to the current batch.
     * Mirrors Telegram's contract: video notes ship without text;
     * everything else (including voice messages and audio albums)
     * accepts a caption.
     */
    captionAllowed() {
      return this.batchChannel() !== CHANNEL.VIDEO_NOTE;
    },

    /**
     * Called after any change to `this.pending` (add / remove /
     * toggle / clear). Reflects the new batch state to the composer:
     *   - Disables the caption field while a video note is pending
     *     (placeholder swap + readOnly toggle).
     *   - Keeps the send button in sync with text / attachment state.
     */
    notifyChange() {
      const $container = this.elements.inputContainer;
      const $input = document.getElementById('message-input');

      const noCaption = !this.captionAllowed();

      if ($container) {
        $container.classList.toggle('is-no-caption', noCaption);
      }

      if ($input) {
        if (noCaption) {
          if ($input.getAttribute('data-original-placeholder') === null) {
            $input.setAttribute('data-original-placeholder', $input.getAttribute('placeholder') || '');
            $input.setAttribute('placeholder', I18n.t('file_attach.video_note_no_caption'));
          }
          $input.readOnly = true;
        } else {
          const original = $input.getAttribute('data-original-placeholder');
          if (original !== null) {
            $input.setAttribute('placeholder', original);
            $input.removeAttribute('data-original-placeholder');
          }
          $input.readOnly = false;
        }
      }

      this.syncSendButton();
    },

    /**
     * The media type the optimistic bubble shows an item as — what the
     * renderer expects in `content[].media_type`.
     */
    mediaTypeOf(item) {
      if (!item || this.sendAs === SEND_AS.FILES) return 'document';
      if (item.family === 'image') return 'photo';
      if (item.family === 'gif') return 'gif';
      if (item.family === 'video') return item.subtype === SUBTYPE.ROUND ? 'video_note' : 'video';
      if (item.family === 'audio') return item.subtype === SUBTYPE.VOICE ? 'voice' : 'audio';
      return 'document';
    },

    /**
     * Build the `content` dict that `send_message` consumes. Empty
     * categories are omitted so the backend doesn't receive empty
     * arrays. Each pending item is routed by its current subtype —
     * the explicit Voice / Round overrides win over the family
     * default; sent as files, everything is a document.
     */
    getPayload() {
      if (this.pending.length === 0) return null;

      const content = {};
      const push = (key, entry) => {
        if (!content[key]) content[key] = [];
        content[key].push(entry);
      };
      const shape = this.shape();
      const round = (path) => (shape === 'circle' ? path : { file: path, shape });

      for (const item of this.pending) {
        if (this.sendAs === SEND_AS.FILES) {
          push(CATEGORY.DOCUMENT, item.path);
          continue;
        }
        switch (item.family) {
          case 'image': push(CATEGORY.PHOTO, item.path); break;
          case 'gif':   push(CATEGORY.GIF, item.path); break;
          case 'video':
            if (item.subtype === SUBTYPE.ROUND) push(CATEGORY.VIDEO_NOTE, round(item.path));
            else push(CATEGORY.VIDEO, item.path);
            break;
          case 'audio': push(item.subtype === SUBTYPE.VOICE ? CATEGORY.VOICE : CATEGORY.AUDIO, item.path); break;
          default:      push(CATEGORY.DOCUMENT, item.path); break;
        }
      }

      return content;
    },

    /**
     * Human-facing summary used by ChatManager when it renders the
     * optimistic pending bubble (we have no text but show what was
     * attached).
     */
    getSummaryText() {
      if (this.pending.length === 0) return '';
      if (this.pending.length === 1) return this.pending[0].name;
      return I18n.t('file_attach.files_count', { count: this.pending.length });
    },

    // ---------------------------------------------------------------
    // Drag-and-drop
    // ---------------------------------------------------------------

    bindDragAndDrop() {
      const $container = this.elements.messagesContainer;
      if (!$container) return;

      // Window-level capture: prevents the browser default of
      // navigating to the dropped file when the user misses the
      // drop zone.
      window.addEventListener('dragover', (event) => {
        if (!this.dragHasFiles(event)) return;
        event.preventDefault();
      });
      window.addEventListener('drop', (event) => {
        if (!this.dragHasFiles(event)) return;
        event.preventDefault();
      });

      $container.addEventListener('dragenter', (event) => {
        if (!this.dragHasFiles(event)) return;
        if (!this.canAcceptDrop()) return;
        event.preventDefault();
        this.dragDepth += 1;
        this.showDropOverlay();
      });

      $container.addEventListener('dragover', (event) => {
        if (!this.dragHasFiles(event)) return;
        if (!this.canAcceptDrop()) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      });

      $container.addEventListener('dragleave', (event) => {
        if (!this.dragHasFiles(event)) return;
        this.dragDepth = Math.max(0, this.dragDepth - 1);
        if (this.dragDepth === 0) this.hideDropOverlay();
      });

      $container.addEventListener('drop', (event) => {
        if (!this.dragHasFiles(event)) return;
        event.preventDefault();
        this.dragDepth = 0;
        this.hideDropOverlay();
        if (!this.canAcceptDrop()) return;
        this.handleDrop(event);
      });
    },

    dragHasFiles(event) {
      const dt = event.dataTransfer;
      if (!dt) return false;
      if (dt.types && Array.from(dt.types).includes('Files')) return true;
      return false;
    },

    canAcceptDrop() {
      const chat = typeof ChatManager !== 'undefined' ? ChatManager : null;
      return !!(chat && chat.currentDialog && chat.currentDialog.id);
    },

    showDropOverlay() {
      const $overlay = this.elements.dropOverlay;
      if ($overlay) $overlay.classList.remove('hidden');
    },

    hideDropOverlay() {
      const $overlay = this.elements.dropOverlay;
      if ($overlay) $overlay.classList.add('hidden');
    },

    /**
     * Process dropped items. We must reject directories — the
     * `items` collection exposes `webkitGetAsEntry()` which tells
     * us per-item whether it's a folder.
     */
    async handleDrop(event) {
      const dt = event.dataTransfer;
      if (!dt) return;

      const files = [];
      let rejectedDir = false;

      if (dt.items && dt.items.length) {
        for (const dtItem of Array.from(dt.items)) {
          if (dtItem.kind !== 'file') continue;
          const entry = typeof dtItem.webkitGetAsEntry === 'function' ? dtItem.webkitGetAsEntry() : null;
          if (entry && entry.isDirectory) {
            rejectedDir = true;
            continue;
          }
          const file = dtItem.getAsFile();
          if (file) files.push(file);
        }
      } else if (dt.files && dt.files.length) {
        files.push(...Array.from(dt.files));
      }

      if (rejectedDir) this.notify('attach.no_directories', 'warning');
      if (files.length) await this.addFiles(files);
    },

    // ---------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------

    syncSendButton() {
      if (typeof ChatManager !== 'undefined' && typeof ChatManager.updateSendButton === 'function') {
        ChatManager.updateSendButton();
      }
    },

    basename(p) {
      if (!p) return '';
      const normalized = p.replace(/\\/g, '/');
      const idx = normalized.lastIndexOf('/');
      return idx >= 0 ? normalized.slice(idx + 1) : normalized;
    },

    formatBytes(bytes) {
      if (bytes == null || !Number.isFinite(bytes)) return '';
      if (bytes < 1024) return bytes + ' B';
      const units = ['KB', 'MB', 'GB', 'TB'];
      let value = bytes / 1024;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      return value.toFixed(value < 10 ? 1 : 0) + ' ' + units[unit];
    },

    escapeHtml(text) {
      if (text == null) return '';
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },

    notify(key, variant) {
      if (typeof Toast === 'undefined' || typeof Toast.show !== 'function') return;
      // Map local keys to i18n keys under `file_attach.*`.
      const i18nKeyMap = {
        'attach.pick_failed':        'file_attach.pick_failed',
        'attach.too_big':            'file_attach.too_big',
        'attach.not_a_file':         'file_attach.not_a_file',
        'attach.batch_full':         'file_attach.batch_full',
        'attach.channel_mismatch':   'file_attach.channel_mismatch',
        'attach.exclusive_required': 'file_attach.exclusive_required',
        'attach.no_directories':     'file_attach.no_directories',
        'attach.no_path_resolved':   'file_attach.no_path_resolved',
        'attach.switched_to_files':  'file_attach.switched_to_files',
        'attach.media_unavailable':  'file_attach.media_unavailable',
      };
      const messageKey = i18nKeyMap[key];
      try {
        if (messageKey) {
          Toast.show({ messageKey, variant: variant || 'info' });
        } else {
          Toast.show({ message: key, variant: variant || 'info' });
        }
      } catch (_) { /* ignore */ }
    },
  };

  return component;
})();

if (typeof window !== 'undefined') {
  window.FileAttach = FileAttach;
}
