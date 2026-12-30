/**
 * Client-side media cache.
 *
 * Sits in front of the backend `download_media` / `cancel_download`
 * pair and exposes a Promise-based API tuned for a virtualized chat
 * list:
 *
 *   attach(opts, subId) → Promise<entry>   // start / join
 *   detach(opts, subId)                    // pause-style release
 *   cancel(opts, subId)                    // hard cancel + cancel_download
 *   resolve(opts) → Promise<entry>         // one-shot (lightbox, save-as)
 *
 * Backend contract:
 *   `download_media` mints a same-origin HTTP URL backed by a lazy
 *   Range proxy and answers immediately with `{cache_key, media_url,
 *   total_size, mime, ...}`. No upstream Telegram bytes are fetched
 *   until the browser issues a `Range: bytes=…` against `media_url`.
 *   The browser consumes that URL natively from `<img>` / `<video>` /
 *   `<audio>` — there is no per-chunk WebSocket round-trip, no Blob
 *   assembly, and no client-side Range logic. `cancel_download(cache_key)`
 *   marks the stream as abandoned: any active Telegram read iterators
 *   are stopped and any in-flight HTTP responses for that key are
 *   terminated. The cache file is preserved on disk for LRU reuse.
 *
 * Subscriber model:
 *   Each visible tile / one-shot caller becomes a *subscriber* of a
 *   session keyed by `(media_id, dc_id, thumb_size)`. Sessions
 *   coalesce concurrent attaches onto a single `download_media`
 *   round-trip. After a session settles, the resulting entry sits in
 *   an LRU and re-attaches are O(1). When the last subscriber
 *   detaches an `AUTO_CANCEL_MS` timer arms — should nobody re-attach
 *   in that window the session fires `cancel_download` so the
 *   backend's worker pool isn't tied up on bytes nobody is going to
 *   read.
 *
 *   Each `attach()` returns a *per-subscriber* promise — `detach()`
 *   rejects it with a `CancelledError` so the loader's UI can revert
 *   to idle without disturbing other subscribers.
 */
const MediaUtils = {
  /**
   * Decode a base64 string into a `Uint8Array`. Empty / undefined
   * inputs return `null` so callers can skip the chunk without
   * branching on length.
   */
  base64ToBytes(b64) {
    if (!b64 || typeof b64 !== 'string') return null;
    try {
      const bin = atob(b64);
      const len = bin.length;
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = bin.charCodeAt(i);
      return buf;
    } catch (error) {
      console.warn('MediaUtils.base64ToBytes: bad payload', error);
      return null;
    }
  },

  /**
   * Wrap base64 bytes in a `Blob` of the requested mime type.
   */
  base64ToBlob(b64, mime) {
    const bytes = MediaUtils.base64ToBytes(b64);
    if (!bytes) return new Blob([], { type: mime || 'application/octet-stream' });
    return new Blob([bytes], { type: mime || 'application/octet-stream' });
  },

  /**
   * Decode a hex-encoded byte string (whitespace tolerated) into a
   * `Uint8Array`. Used to materialise the Telegram inline thumb
   * (`inline_thumb_hex`) without a network round-trip.
   */
  hexToBytes(hex) {
    if (!hex || typeof hex !== 'string') return null;
    const cleaned = hex.replace(/[^0-9a-fA-F]/g, '');
    if (!cleaned.length || cleaned.length % 2 !== 0) return null;
    const bytes = new Uint8Array(cleaned.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(cleaned.substr(i * 2, 2), 16);
    }
    return bytes;
  },

  /**
   * Build a `data:` URL from raw bytes. Used for inline thumbs that
   * are too small to be worth allocating an object URL for.
   */
  bytesToDataUrl(bytes, mime) {
    if (!bytes || !bytes.length) return null;
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return `data:${mime || 'image/jpeg'};base64,${btoa(bin)}`;
  },

  /**
   * Standard JPEG header for Telegram's `photoStrippedSize` payload.
   * Telegram strips the boilerplate (SOI + JFIF APP0 + DQTs + DHTs +
   * SOF0 + SOS) and ships only the entropy-coded image data, prefixed
   * by a single-byte version marker (`0x01`), one byte of width and
   * one byte of height. Reconstruction is described in
   * https://core.telegram.org/api/files#stripped-thumbnails — we
   * prepend this fixed header (with width/height patched into the
   * SOF0 marker) and append `0xFF 0xD9` (EOI). The result is a fully
   * valid JPEG that any browser can decode.
   *
   * Width/height patching offsets are located at the SOF0 marker
   * (`0xFF 0xC0`); the helper below walks the header to find them so
   * we don't have to hard-code byte indices.
   */
  STRIPPED_JPEG_HEADER: new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
    0x00, 0x28, 0x1c, 0x1e, 0x23, 0x1e, 0x19, 0x28, 0x23, 0x21, 0x23, 0x2d,
    0x2b, 0x28, 0x30, 0x3c, 0x64, 0x41, 0x3c, 0x37, 0x37, 0x3c, 0x7b, 0x58,
    0x5d, 0x49, 0x64, 0x91, 0x80, 0x99, 0x96, 0x8f, 0x80, 0x8c, 0x8a, 0xa0,
    0xb4, 0xe6, 0xc3, 0xa0, 0xaa, 0xda, 0xad, 0x8a, 0x8c, 0xc8, 0xff, 0xcb,
    0xda, 0xee, 0xf5, 0xff, 0xff, 0xff, 0x9b, 0xc1, 0xff, 0xff, 0xff, 0xfa,
    0xff, 0xe6, 0xfd, 0xff, 0xf8, 0xff, 0xdb, 0x00, 0x43, 0x01, 0x2b, 0x2d,
    0x2d, 0x3c, 0x35, 0x3c, 0x76, 0x41, 0x41, 0x76, 0xf8, 0xa5, 0x8c, 0xa5,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8, 0xf8,
    0xf8, 0xf8, 0xf8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x00,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xc4,
    0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
    0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x10,
    0x00, 0x02, 0x01, 0x03, 0x03, 0x02, 0x04, 0x03, 0x05, 0x05, 0x04, 0x04,
    0x00, 0x00, 0x01, 0x7d, 0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
    0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32,
    0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a,
    0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
    0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55,
    0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85,
    0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
    0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2,
    0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
    0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
    0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xc4,
    0x00, 0x1f, 0x01, 0x00, 0x03, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04,
    0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0xff, 0xc4, 0x00, 0xb5, 0x11,
    0x00, 0x02, 0x01, 0x02, 0x04, 0x04, 0x03, 0x04, 0x07, 0x05, 0x04, 0x04,
    0x00, 0x01, 0x02, 0x77, 0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
    0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81,
    0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
    0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17,
    0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
    0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54,
    0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83,
    0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
    0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9,
    0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6,
    0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
    0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xff, 0xda,
    0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00,
  ]),

  /**
   * Reconstruct a full JPEG from Telegram's stripped-photo bytes.
   * Returns `null` when the input doesn't look like a stripped photo
   * (the caller can then fall back to treating the bytes as a raw
   * JPEG, which covers older `inline_thumb_hex` payloads).
   */
  strippedPhotoToBytes(bytes) {
    if (!bytes || bytes.length < 3 || bytes[0] !== 0x01) return null;
    const width = bytes[1];
    const height = bytes[2];
    const header = new Uint8Array(MediaUtils.STRIPPED_JPEG_HEADER);
    // SOF0 (`0xFF 0xC0`) marks the frame header. Layout:
    //   FF C0 LEN_HI LEN_LO PRECISION H_HI H_LO W_HI W_LO ...
    // Width/height fit in a single byte for stripped thumbs (≤255 px)
    // so the high byte stays 0 and the low byte takes the value.
    for (let i = 0; i < header.length - 9; i++) {
      if (header[i] === 0xff && header[i + 1] === 0xc0) {
        header[i + 5] = 0;
        header[i + 6] = height;
        header[i + 7] = 0;
        header[i + 8] = width;
        break;
      }
    }
    const tail = bytes.length - 3;
    const out = new Uint8Array(header.length + tail + 2);
    out.set(header, 0);
    out.set(bytes.subarray(3), header.length);
    out[out.length - 2] = 0xff;
    out[out.length - 1] = 0xd9;
    return out;
  },

  /**
   * Decode `inline_thumb_hex` into a `data:` URL the browser can
   * paint instantly. Handles both formats Telegram emits:
   *   - Modern stripped photo (`0x01` prefix + width + height +
   *     entropy-coded data) — reconstructed via `strippedPhotoToBytes`.
   *   - Legacy raw JPEG bytes — passed through as-is.
   * Returns `null` when the hex is missing / malformed.
   */
  inlineThumbToDataUrl(hex) {
    const bytes = MediaUtils.hexToBytes(hex);
    if (!bytes) return null;
    const reconstructed = MediaUtils.strippedPhotoToBytes(bytes);
    return MediaUtils.bytesToDataUrl(reconstructed || bytes, 'image/jpeg');
  },

  /**
   * Telegram path-thumb glyph table. Bytes ≥ 0xC0 dereference a
   * single SVG path command (`M`, `L`, `C`, `H`, ...); bytes in the
   * 0x40..0xBF range are coordinate digits with sign / separator
   * prefixes; bytes < 0x40 are raw digits. See
   * https://core.telegram.org/api/files#vector-thumbnails for the
   * full grammar. Documents that ship a `kind: 'path'` thumb (custom
   * emoji + stickers) use this format for the placeholder silhouette.
   */
  PATH_THUMB_LOOKUP: 'AACAAAAHAAALMAAAQASTAVAAAZaacaaaahaaalmaaaqastavaaaz',

  /**
   * Decode the `bytes_hex` field of a `kind: 'path'` document thumb
   * into an SVG `d` attribute. The result is a closed shape that
   * approximates the sticker / emoji silhouette — perfect as an
   * instant placeholder while the real animation downloads.
   */
  pathThumbToD(hex) {
    const bytes = MediaUtils.hexToBytes(hex);
    if (!bytes || !bytes.length) return '';
    let out = 'M';
    for (let i = 0; i < bytes.length; i++) {
      const num = bytes[i];
      if (num >= 192) {
        const ch = MediaUtils.PATH_THUMB_LOOKUP[num - 192];
        if (ch) out += ch;
      } else {
        if (num >= 128) out += ',';
        else if (num >= 64) out += '-';
        out += String(num & 63);
      }
    }
    out += 'z';
    return out;
  },

  /**
   * Wrap a path-thumb `d` string in a square SVG and serialise it as
   * a `data:` URL. The viewBox is fixed to 512×512 — Telegram's path
   * thumbs are always emitted in that coordinate space regardless of
   * the document's natural pixel size.
   */
  pathThumbToDataUrl(hex, fillRgba) {
    const d = MediaUtils.pathThumbToD(hex);
    if (!d || d === 'Mz') return null;
    const fill = fillRgba || 'rgba(128,128,128,0.45)';
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" preserveAspectRatio="xMidYMid meet">' +
      `<path d="${d}" fill="${fill}"/>` +
      '</svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  },

  /**
   * Extract the path-thumb hex (if any) from a document descriptor.
   * Custom-emoji + sticker documents always ship a `kind: 'path'`
   * entry at the top of their `thumbs` array; we surface only that
   * one entry to keep callers small.
   */
  pickPathThumbHex(document) {
    if (!document || !Array.isArray(document.thumbs)) return null;
    for (const thumb of document.thumbs) {
      if (thumb && thumb.kind === 'path' && thumb.bytes_hex) {
        return thumb.bytes_hex;
      }
    }
    return null;
  },

  /**
   * Decompress a Telegram `.tgs` payload (gzip-wrapped Lottie JSON)
   * into a plain object the Lottie runtime can consume. Returns
   * `null` on malformed input. Uses the browser-native
   * `DecompressionStream('gzip')` — available in every Chromium-based
   * runtime the desktop client targets (Electron ≥ 16).
   */
  async tgsToLottie(blobOrBytes) {
    try {
      let stream;
      if (blobOrBytes instanceof Blob) {
        stream = blobOrBytes.stream();
      } else if (blobOrBytes instanceof ArrayBuffer || ArrayBuffer.isView(blobOrBytes)) {
        stream = new Blob([blobOrBytes]).stream();
      } else {
        return null;
      }
      if (typeof DecompressionStream === 'undefined') return null;
      const decompressed = stream.pipeThrough(new DecompressionStream('gzip'));
      const text = await new Response(decompressed).text();
      return JSON.parse(text);
    } catch (error) {
      console.warn('MediaUtils.tgsToLottie: failed to decode', error);
      return null;
    }
  },

  /**
   * Fetch a backend-minted media URL as a Blob. Used by the Lottie /
   * custom-emoji pipelines that need the raw bytes (gunzip + JSON
   * parse) instead of a streamable `<img>` source.
   */
  async fetchMediaBlob(url) {
    if (!url) return null;
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.blob();
    } catch (error) {
      console.warn('MediaUtils.fetchMediaBlob: failed', error);
      return null;
    }
  },

  /**
   * Format a byte count for display in the settings cache panel.
   * Mirrors `Utils.formatFileSize` so the UI is consistent.
   */
  formatBytes(bytes) {
    if (typeof Utils !== 'undefined' && Utils.formatFileSize) {
      return Utils.formatFileSize(bytes);
    }
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  },
};

const MediaCache = (function () {
  const ENTRY_LIMIT = (CONSTANTS && CONSTANTS.MEDIA && CONSTANTS.MEDIA.BLOB_CACHE_LIMIT) || 96;
  // After this many ms with no subscribers the session calls
  // `cancel_download` so the backend stops pulling bytes nobody is
  // going to read. Long enough to absorb a brief flick-past in the
  // virtual scroller, short enough to keep the worker pool free.
  const AUTO_CANCEL_MS = 30000;
  // Per-subscriber promise rejected when `detach()` is called. The
  // loader treats it the same as a viewport-leave cancel — UI reverts
  // to idle without painting an error.
  const DETACH_REASON = 'DETACHED';

  // LRU map keyed by `${mediaId}:${dcId}:${thumbSize}` (or, when no
  // media id is present, `${target}:${msgId}:${index}:${thumbSize}`).
  // Iteration order is insertion order — we re-insert on touch for
  // LRU semantics and evict the oldest key when we cross the limit.
  const entries = new Map();

  // Active progressive sessions, keyed by the same string used for
  // the LRU. A session lives from first attach() to either
  // completion or hard-cancel (no-subscribers timeout / explicit
  // cancel call).
  const sessions = new Map();

  // Reverse index: `cache_key` -> logical key, used by save-as paths
  // and `cancelByCacheKey` to locate sessions cheaply.
  const byCacheKey = new Map();

  let _oneShotSeq = 0;

  function buildKey(opts) {
    const media = opts.media || {};
    const id = media.id || media.media_id || opts.mediaId;
    const dc = media.dc_id != null ? media.dc_id : 0;
    const thumb = opts.thumbSize || 'full';
    if (id != null) return `id:${id}:${dc}:${thumb}`;
    return `msg:${opts.target || ''}:${opts.msgId || ''}:${opts.mediaIndex || 0}:${thumb}`;
  }

  function touch(key) {
    if (!entries.has(key)) return null;
    const entry = entries.get(key);
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function put(key, entry) {
    while (entries.size >= ENTRY_LIMIT) {
      const oldestKey = entries.keys().next().value;
      const oldest = entries.get(oldestKey);
      if (oldest && oldest.cacheKey) byCacheKey.delete(oldest.cacheKey);
      entries.delete(oldestKey);
    }
    entries.set(key, entry);
    if (entry.cacheKey) byCacheKey.set(entry.cacheKey, key);
  }

  function CancelledError(code) {
    const err = new Error(code || 'Download cancelled');
    err.cancelled = true;
    err.code = code || 'CANCELLED';
    return err;
  }

  function guessMime(mediaType, ext) {
    if (mediaType === 'photo') return 'image/jpeg';
    if (mediaType === 'video' || mediaType === 'video-round') return 'video/mp4';
    if (mediaType === 'voice') return 'audio/ogg';
    if (mediaType === 'audio') return 'audio/mpeg';
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    return 'application/octet-stream';
  }

  /**
   * Build the `download_media` payload from a resolve options
   * object. The backend mints a same-origin URL and returns
   * immediately — bytes are pulled lazily by the browser via HTTP
   * Range requests against the URL. Tiny preview thumbs (≤ 64 KB)
   * are eagerly inlined as base64 by the backend itself; nothing the
   * client passes can change that policy.
   */
  function buildDownloadPayload(opts) {
    const payload = {};
    if (opts.media) payload.media = opts.media;
    if (opts.target) payload.target = opts.target;
    if (opts.msgId != null) payload.msgId = opts.msgId;
    if (opts.mediaIndex != null) payload.mediaIndex = opts.mediaIndex;
    if (opts.thumbSize) payload.thumbSize = opts.thumbSize;
    return payload;
  }

  /**
   * One URL-based download session. Issues a single `download_media`
   * call, surfaces the resulting `media_url` to every subscriber, and
   * arms an auto-cancel timer when the last subscriber drops. There
   * is never more than one MediaSession per logical key — concurrent
   * attaches share the in-flight promise.
   */
  class MediaSession {
    constructor(opts, key) {
      this.opts = opts;
      this.key = key;
      this.cacheKey = null;
      this.terminated = false;
      this.terminatedEntry = null;
      this.terminatedError = null;
      // subId -> { resolve, reject, onProgress? }
      this.subscribers = new Map();
      // Auto-cancel timer (set when subscriber count drops to 0).
      this._idleTimer = null;
    }

    /**
     * Subscribe to this session's outcome.
     *
     * `onProgress(bytesReady, totalSize)` (optional) fires once with
     * the announced total the moment `download_media` returns, then
     * once more with `(total, total)` on completion. Per-byte ticks
     * are no longer reported — the browser drives the actual byte
     * fetch via Range requests against `entry.url`, and consumers
     * track its progress through native `<video>` / `<img>` events.
     */
    attach(subId, onProgress) {
      if (this._idleTimer) {
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
      }
      if (this.terminated && this.terminatedEntry) {
        if (typeof onProgress === 'function') {
          const total = this.terminatedEntry.size || 0;
          try { onProgress(total, total); } catch (_) { /* */ }
        }
        return Promise.resolve(this.terminatedEntry);
      }
      if (this.terminated && this.terminatedError) {
        return Promise.reject(this.terminatedError);
      }
      return new Promise((resolve, reject) => {
        this.subscribers.set(subId, { resolve, reject, onProgress });
      });
    }

    detach(subId) {
      const handler = this.subscribers.get(subId);
      if (handler) {
        this.subscribers.delete(subId);
        try { handler.reject(CancelledError(DETACH_REASON)); } catch (_) { /* */ }
      }
      this._maybeScheduleAutoCancel();
    }

    /**
     * Hard cancel — fires `cancel_download` for the active key (if
     * known) and rejects every remaining subscriber. Used when a
     * tile is destroyed or the lightbox closes mid-download.
     */
    cancel(subId) {
      if (subId) {
        const handler = this.subscribers.get(subId);
        if (handler) {
          this.subscribers.delete(subId);
          try { handler.reject(CancelledError(DETACH_REASON)); } catch (_) { /* */ }
        }
      }
      if (this.subscribers.size > 0) return false;
      this._terminate(CancelledError());
      return true;
    }

    _maybeScheduleAutoCancel() {
      if (this.subscribers.size > 0) return;
      if (this.terminated) return;
      if (this._idleTimer) clearTimeout(this._idleTimer);
      this._idleTimer = setTimeout(() => {
        this._idleTimer = null;
        if (this.subscribers.size === 0 && !this.terminated) {
          this._terminate(CancelledError('IDLE_TIMEOUT'));
        }
      }, AUTO_CANCEL_MS);
    }

    _terminate(error) {
      if (this.terminated) return;
      this.terminated = true;
      this.terminatedError = error;
      if (this.cacheKey) {
        WebSocketManager.cancelDownload(this.cacheKey).catch(() => {
          // Best-effort — local flag already stops the session.
        });
      }
      const remaining = Array.from(this.subscribers.values());
      this.subscribers.clear();
      remaining.forEach((h) => {
        try { h.reject(error); } catch (_) { /* */ }
      });
      sessions.delete(this.key);
    }

    /**
     * Issue `download_media`, capture the resulting URL + metadata,
     * and resolve every subscriber. Failures terminate the session
     * with the error so all attaches fan out the same rejection.
     */
    async run() {
      try {
        const session = this.opts.sessionId;
        if (!session) throw new Error('No active session');
        const reqOptions = buildDownloadPayload(this.opts);
        const response = await WebSocketManager.downloadMedia(session, reqOptions);

        if (this.terminated) {
          const ck = response && response.result && response.result.cache_key;
          if (ck) WebSocketManager.cancelDownload(ck).catch(() => {});
          return;
        }

        const result = (response && response.result) || response || {};
        if (result.success === false) {
          throw new Error(result.error || 'Download failed');
        }
        const url = result.media_url;
        if (!url) {
          throw new Error('Download response missing media_url');
        }

        this.cacheKey = result.cache_key || null;
        const totalSize = (typeof result.total_size === 'number' && result.total_size > 0)
          ? result.total_size
          : (result.size || 0);
        const entry = {
          url,
          mime: result.mime || guessMime(result.media_type, result.ext),
          size: totalSize,
          cacheKey: this.cacheKey,
          ext: result.ext || null,
          mediaType: result.media_type || null,
          width: result.width || null,
          height: result.height || null,
          duration: result.duration || null,
          fileName: result.file_name || null,
          fromCache: !!result.from_cache,
          thumbSize: result.thumb_size || this.opts.thumbSize || 'full',
        };

        put(this.key, entry);
        this.terminated = true;
        this.terminatedEntry = entry;

        const remaining = Array.from(this.subscribers.values());
        this.subscribers.clear();
        remaining.forEach((h) => {
          if (typeof h.onProgress === 'function') {
            try { h.onProgress(totalSize, totalSize); } catch (_) { /* */ }
          }
          try { h.resolve(entry); } catch (_) { /* */ }
        });
      } catch (error) {
        if (this.terminated) return;
        this.terminated = true;
        this.terminatedError = error;
        sessions.delete(this.key);
        const remaining = Array.from(this.subscribers.values());
        this.subscribers.clear();
        remaining.forEach((h) => {
          try { h.reject(error); } catch (_) { /* */ }
        });
      }
    }
  }

  function getOrCreateSession(opts) {
    const key = buildKey(opts);
    let session = sessions.get(key);
    if (!session) {
      session = new MediaSession(opts, key);
      sessions.set(key, session);
      // `run()` is fire-and-forget; the in-flight `download_media`
      // promise will fan out to whichever subscribers attach before
      // the response settles.
      session.run();
    }
    return { key, session };
  }

  return {
    /**
     * Subscribe a viewer (tile / lightbox / etc.) to a download
     * session. Returns a per-subscriber promise that:
     *   - resolves with the cache entry when `download_media` settles,
     *   - rejects with `CancelledError` if the subscriber is detached
     *     or the session is hard-cancelled.
     *
     * `subId` must be unique per *call* — usually the tile's DOM id.
     * The same subscriber id can re-attach later; the cache layer
     * doesn't keep state about it.
     *
     * `extras.onProgress(bytesReady, totalSize)` (optional) fires once
     * the session has a known total — the consumer can use it to size
     * a buffer track. Per-byte progress is no longer pushed; the
     * browser's native `<video>` / `<img>` events cover the actual
     * fetch progress against `entry.url`.
     */
    attach(opts, subId, extras = {}) {
      if (!opts) throw new Error('Missing options');
      if (!subId) throw new Error('Missing subscriber id');
      const key = buildKey(opts);
      const cached = touch(key);
      if (cached) {
        if (typeof extras.onProgress === 'function') {
          const total = cached.size || 0;
          try { extras.onProgress(total, total); } catch (_) { /* */ }
        }
        return Promise.resolve(cached);
      }
      const { session } = getOrCreateSession(opts);
      return session.attach(subId, extras.onProgress);
    },

    /**
     * Pause-style detach. Rejects the subscriber's promise (so the
     * loader's await terminates and UI reverts to idle). If no
     * subscribers remain, an `AUTO_CANCEL_MS` timer is armed —
     * should nobody re-attach within that window the session fires
     * `cancel_download` so the backend frees the worker.
     */
    detach(opts, subId) {
      if (!opts || !subId) return;
      const session = sessions.get(buildKey(opts));
      if (session) session.detach(subId);
    },

    /**
     * Hard cancel — used when the tile itself is being destroyed
     * (chat switch, virtual scroller eviction). Removes the
     * subscriber and, if it was the last one, terminates the
     * session immediately.
     */
    cancel(opts, subId) {
      if (!opts) return;
      const session = sessions.get(buildKey(opts));
      if (session) session.cancel(subId);
    },

    /**
     * Cancel by raw cache key — used by the lightbox on close /
     * navigation, and by save-as flows that hold the cache key but
     * not the original opts.
     *
     * After a successful cancel the same cache_key cannot be
     * streamed again (the backend has dropped its registration), so
     * the local LRU entry is dropped too — a future attach for the
     * same descriptor issues a fresh `download_media` call, which
     * re-registers a stream that may reuse the partial bytes still
     * sitting on disk.
     */
    cancelByCacheKey(cacheKey) {
      if (!cacheKey) return;
      const key = byCacheKey.get(cacheKey);
      const session = key ? sessions.get(key) : null;
      if (session && !session.terminated) {
        // Active session — `_terminate` rejects subscribers and fires
        // `cancel_download` upstream itself.
        session.subscribers.clear();
        session._terminate(CancelledError());
      } else {
        // Settled session (success path) or no local registration —
        // the upstream stream is still live until we explicitly cancel.
        WebSocketManager.cancelDownload(cacheKey).catch(() => {});
      }
      if (key) {
        sessions.delete(key);
        entries.delete(key);
      }
      byCacheKey.delete(cacheKey);
    },

    /**
     * One-shot resolve. Attaches with a synthetic subscriber id and
     * never detaches — the session runs to completion or until
     * something else hard-cancels it. Used by the lightbox and the
     * save-as flow when the caller just needs the entry URL.
     *
     * `extras.onProgress` is forwarded to the session for buffer-bar
     * sizing; per-byte progress is no longer reported.
     */
    resolve(opts, extras = {}) {
      const subId = '__oneshot-' + (++_oneShotSeq);
      return this.attach(opts, subId, extras);
    },

    /**
     * `true` when an active session exists for `opts`. Lets the
     * loader probe state without touching the cache.
     */
    isPending(opts) {
      if (!opts) return false;
      return sessions.has(buildKey(opts));
    },

    /**
     * Synchronous lookup for an already-resolved entry. Returns
     * `null` if not cached. Does not bump LRU.
     */
    peek(opts) {
      if (!opts) return null;
      const key = buildKey(opts);
      return entries.get(key) || null;
    },

    /**
     * Lookup by backend cache key (for save-as flows).
     */
    findByCacheKey(cacheKey) {
      const key = byCacheKey.get(cacheKey);
      if (!key) return null;
      return entries.get(key) || null;
    },

    /**
     * Drop a single entry — used when a media descriptor expires and
     * we need to re-download. The URL is a backend HTTP endpoint, so
     * no blob revoke is needed; we just forget the mapping.
     */
    forget(opts) {
      const key = buildKey(opts);
      const entry = entries.get(key);
      if (entry) {
        if (entry.cacheKey) byCacheKey.delete(entry.cacheKey);
        entries.delete(key);
      }
    },

    /**
     * Drop the in-memory entry map (does NOT touch the backend
     * disk cache). Used by the loader when the user switches account
     * or signs out. Active sessions are hard-cancelled too so the
     * backend stops fetching for keys nobody will read.
     */
    clearLocal() {
      sessions.forEach((session) => {
        session.subscribers.clear();
        session.cancel();
      });
      sessions.clear();
      entries.clear();
      byCacheKey.clear();
    },

    /**
     * Wipe both the in-memory cache and the backend's disk cache.
     */
    async clearAll() {
      this.clearLocal();
      try {
        await WebSocketManager.clearCache({ kind: 'downloads' });
      } catch (error) {
        console.warn('clear_cache failed:', error);
        throw error;
      }
    },

    /**
     * Drop a list of cache keys server-side and locally.
     */
    async clearKeys(keys) {
      if (!Array.isArray(keys) || !keys.length) return;
      keys.forEach((cacheKey) => {
        const key = byCacheKey.get(cacheKey);
        if (!key) return;
        entries.delete(key);
        byCacheKey.delete(cacheKey);
      });
      try {
        await WebSocketManager.clearCache({ kind: 'downloads', keys });
      } catch (error) {
        console.warn('clear_cache(keys) failed:', error);
        throw error;
      }
    },

    /**
     * Inspect the on-disk cache. Mirrors the API; the settings panel
     * displays the resulting numbers.
     */
    async info(detailed = false) {
      const response = await WebSocketManager.getCacheInfo(detailed);
      return (response && response.result) || response || {};
    },

    /**
     * Quick stats on the in-memory portion — count + summed bytes.
     */
    stats() {
      let bytes = 0;
      entries.forEach((entry) => {
        bytes += entry.size || 0;
      });
      return { count: entries.size, bytes, pending: sessions.size };
    },
  };
})();

if (typeof window !== 'undefined') {
  window.MediaUtils = MediaUtils;
  window.MediaCache = MediaCache;
}
