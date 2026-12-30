/**
 * Messenger - Local Files
 *
 * The messenger's access to files on the user's disk, through the desktop
 * shell's bridge (`window.filesystemAPI`, `window.systemAPI`). The page is
 * served over http, so it may not load `file://` URLs: a local file is
 * read through the bridge into a `Blob` and shown from a `blob:` URL.
 *
 *   LocalFiles.isAvailable();                  // the shell bridge is there
 *   await LocalFiles.stat(path);               // { size, isFile, isDirectory } | null
 *   await LocalFiles.readBlob(path, { maxBytes });   // Blob | null
 *   LocalFiles.pathOf(file);                   // absolute path of a picked / dropped File | null
 *   await LocalFiles.saveTemporary(blob, name);      // path of a copy in the temp folder | null
 *   await LocalFiles.removeTemporary(path);          // the copy is not needed any more
 *
 * Every call resolves (never rejects): a missing bridge, an unreadable file
 * or one over the size cap answers `null`.
 */
const LocalFiles = (function () {
  'use strict';

  // Folder (under the system temp folder) that pasted files are kept in.
  const TEMP_FOLDER = 'multogram-messenger';

  const MIME_BY_EXTENSION = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    heic: 'image/heic',
    heif: 'image/heif',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    '3gp': 'video/3gpp',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    flac: 'audio/flac',
    aac: 'audio/aac',
  };

  const EXTENSION_BY_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
  };

  function filesystem() {
    if (typeof window === 'undefined') return null;
    if (window.filesystemAPI) return window.filesystemAPI;
    return window.electron && window.electron.fs ? window.electron.fs : null;
  }

  /** `{success, data}` answers of the bridge, unwrapped; null on failure. */
  function unwrap(result) {
    if (result == null) return null;
    if (typeof result === 'object' && 'success' in result) return result.success ? result.data : null;
    return result;
  }

  function isAvailable() {
    const fs = filesystem();
    return !!fs && typeof fs.readFile === 'function';
  }

  function extensionOf(path) {
    const match = /\.([a-z0-9]+)$/i.exec(String(path || ''));
    return match ? match[1].toLowerCase() : '';
  }

  function mimeOf(path) {
    return MIME_BY_EXTENSION[extensionOf(path)] || 'application/octet-stream';
  }

  async function stat(path) {
    const fs = filesystem();
    if (!fs || typeof fs.getStats !== 'function' || !path) return null;
    try {
      const data = unwrap(await fs.getStats(path));
      return data && typeof data === 'object' ? data : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * The file's bytes as a Blob typed after its extension. `maxBytes` caps
   * what is worth carrying over the bridge (the whole file travels as
   * base64): a larger file answers null.
   */
  async function readBlob(path, options = {}) {
    const fs = filesystem();
    if (!fs || typeof fs.readFile !== 'function' || !path) return null;
    if (options.maxBytes) {
      const info = await stat(path);
      if (info && typeof info.size === 'number' && info.size > options.maxBytes) return null;
    }
    try {
      const data = unwrap(await fs.readFile(path, 'base64'));
      const base64 = typeof data === 'string' ? data : data && (data.content || data.data);
      if (typeof base64 !== 'string' || !base64) return null;
      const mime = options.mime || mimeOf(path);
      const response = await fetch(`data:${mime};base64,${base64.replace(/^data:[^,]+,/, '')}`);
      return await response.blob();
    } catch (_) {
      return null;
    }
  }

  /** Absolute path of a File the user picked, dropped or pasted, or null. */
  function pathOf(file) {
    if (!file) return null;
    const fs = filesystem();
    if (fs && typeof fs.getPathForFile === 'function') {
      try {
        const resolved = fs.getPathForFile(file);
        if (resolved) return resolved;
      } catch (_) { /* fall through */ }
    }
    if (typeof window !== 'undefined' && window.webUtils && typeof window.webUtils.getPathForFile === 'function') {
      try {
        const resolved = window.webUtils.getPathForFile(file);
        if (resolved) return resolved;
      } catch (_) { /* fall through */ }
    }
    return typeof file.path === 'string' && file.path ? file.path : null;
  }

  async function temporaryFolder() {
    const system = typeof window !== 'undefined' ? window.systemAPI : null;
    if (!system || typeof system.getTempDirectory !== 'function') return null;
    try {
      const root = unwrap(await system.getTempDirectory());
      if (typeof root !== 'string' || !root) return null;
      const folder = root.replace(/[\\/]+$/, '') + '/' + TEMP_FOLDER;
      const fs = filesystem();
      if (fs && typeof fs.createDirectory === 'function') await fs.createDirectory(folder, true);
      return folder;
    } catch (_) {
      return null;
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || '').replace(/^data:[^,]*,/, ''));
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }

  /**
   * Keep a copy of in-memory content (a screenshot pasted from the
   * clipboard has no file behind it) in the temp folder, so it can be sent
   * like any file. Resolves to its path, or null.
   */
  async function saveTemporary(blob, name) {
    const fs = filesystem();
    if (!blob || !fs || typeof fs.writeFile !== 'function') return null;
    const folder = await temporaryFolder();
    if (!folder) return null;
    const extension = extensionOf(name) || EXTENSION_BY_MIME[blob.type] || 'bin';
    const base = String(name || 'pasted').replace(/\.[a-z0-9]+$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'pasted';
    const path = `${folder}/${base}-${Date.now().toString(36)}.${extension}`;
    const content = await blobToBase64(blob);
    if (!content) return null;
    try {
      const result = await fs.writeFile(path, content, 'base64');
      if (result && typeof result === 'object' && result.success === false) return null;
      return path;
    } catch (_) {
      return null;
    }
  }

  /** Delete a copy `saveTemporary` made; nothing else can be deleted here. */
  async function removeTemporary(path) {
    const fs = filesystem();
    const folder = await temporaryFolder();
    if (!folder || !fs || typeof fs.deleteFile !== 'function') return;
    if (!String(path || '').startsWith(`${folder}/`)) return;
    try {
      await fs.deleteFile(path);
    } catch (_) { /* the system clears its temp folder itself */ }
  }

  return {
    isAvailable,
    stat,
    readBlob,
    pathOf,
    saveTemporary,
    removeTemporary,
    mimeOf,
  };
})();

if (typeof window !== 'undefined') {
  window.LocalFiles = LocalFiles;
}
