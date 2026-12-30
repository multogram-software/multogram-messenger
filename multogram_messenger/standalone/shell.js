/**
 * What a browser has instead of a desktop shell.
 *
 * The messenger asks its shell for system dialogs and files on disk. A
 * browser shows a page the contents of a chosen file but never its path, so a
 * chosen, dropped or pasted file is copied to the messenger's own folder by
 * the local server (`/files`), and the page works with the path of the copy.
 *
 * Nothing here leaves this computer.
 */
const Shell = (function () {
  'use strict';

  const SESSION_FILE = /\.(session|json)$/i;

  const ok = (data) => ({ success: true, data });
  const failed = (error) => ({ success: false, error: (error && error.message) || String(error) });

  async function call(path, query, options) {
    const answer = await fetch(`${path}?${new URLSearchParams(query)}`, options);
    if (!answer.ok) throw new Error((await answer.text()) || `HTTP ${answer.status}`);
    return answer;
  }

  /** Copy a File or Blob to the messenger's folder; resolves to its path. */
  async function upload(file, name, kind) {
    const query = { name: name || file.name || 'file' };
    if (kind) query.kind = kind;
    const answer = await call('/files', query, { method: 'POST', body: file });
    return (await answer.json()).path;
  }

  /** The browser's file dialog; resolves to the chosen files, none if closed. */
  function choose({ multiple = false, extensions = [] } = {}) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = multiple;
      input.accept = extensions.map((extension) => `.${extension}`).join(',');
      input.addEventListener('change', () => resolve(Array.from(input.files)));
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  }

  // --------------------------------------------------------------- dialogs

  async function openFile(options = {}) {
    const extensions = (options.filters || [])
      .flatMap((filter) => filter.extensions || [])
      .filter((extension) => extension !== '*');
    try {
      const files = await choose({
        multiple: (options.properties || []).includes('multiSelections'),
        extensions,
      });
      const kind = extensions.length && extensions.every((e) => SESSION_FILE.test(`.${e}`))
        ? 'session' : '';
      const filePaths = await Promise.all(files.map((file) => upload(file, file.name, kind)));
      const data = { canceled: !filePaths.length, filePaths };
      // Some callers read the answer itself, others its `data`.
      return Object.assign(ok(data), data);
    } catch (error) {
      return failed(error);
    }
  }

  /** No dialog: the download gets a place, `Shell.download` hands it over. */
  async function saveFile(options = {}) {
    try {
      const name = String(options.defaultPath || 'file').split(/[\\/]/).pop();
      const place = await (await call('/files/reserve', { name }, { method: 'POST' })).json();
      return ok({ canceled: false, filePath: place.path });
    } catch (error) {
      return failed(error);
    }
  }

  /** Give a finished download to the browser, which puts it in Downloads. */
  function download(path) {
    const link = document.createElement('a');
    link.href = `/files?${new URLSearchParams({ path })}`;
    link.download = path.split(/[\\/]/).pop();
    link.click();
  }

  // ----------------------------------------------------------------- files

  async function info(path) {
    return (await call('/files/info', { path })).json();
  }

  async function readFile(path) {
    try {
      const blob = await (await call('/files', { path })).blob();
      const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      return ok(url.slice(url.indexOf(',') + 1));
    } catch (error) {
      return failed(error);
    }
  }

  window.dialogAPI = { openFile, saveFile };
  window.filesystemAPI = {
    readFile,
    async exists(path) {
      try {
        return { success: true, exists: (await info(path)).exists };
      } catch (error) {
        return failed(error);
      }
    },
    async getStats(path) {
      try {
        const found = await info(path);
        return found.exists ? ok(found) : failed('Not found');
      } catch (error) {
        return failed(error);
      }
    },
  };

  // A pasted or dropped file, and a large one chosen in a dialog, go to the
  // server as they are, without a detour through base64.
  LocalFiles.saveTemporary = async function (blob, name) {
    try {
      const extension = (blob.type.split('/')[1] || 'bin').replace(/[^a-z0-9].*$/i, '');
      const fileName = /\.[a-z0-9]+$/i.test(name || '') ? name : `${name || 'pasted'}.${extension}`;
      return await upload(blob, fileName);
    } catch (error) {
      console.error('Upload failed:', error);
      Toast.error({ messageKey: 'standalone.upload_failed' });
      return null;
    }
  };

  const saveToDisk = WebSocketManager.saveToDisk;
  WebSocketManager.saveToDisk = async function (sessionId, payload) {
    const answer = await saveToDisk.call(this, sessionId, payload);
    download(payload.path);
    return answer;
  };

  // ------------------------------------------------------------ connection

  // The page and its socket share one address, whatever port was free.
  WebSocketManager.setServerUrl(
    `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/`);

  return { choose, upload, download };
})();

/**
 * Mini apps are web pages that Telegram gives the account's data to; they
 * need the official application. Here the user is taken to the bot there.
 */
const WebAppView = {
  open({ bot } = {}) {
    const username = bot && (bot.username || (bot.usernames && bot.usernames[0]));
    const toast = { messageKey: 'standalone.web_app_title', duration: 6000 };
    if (username) {
      toast.action = {
        labelKey: 'standalone.web_app_open',
        onClick: () => Links.openExternal(`https://t.me/${username}`),
      };
    }
    Toast.info(toast);
    return Promise.resolve(null);
  },
};
