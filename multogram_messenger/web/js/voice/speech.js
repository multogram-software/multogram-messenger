/**
 * Messenger - Speech
 *
 * Speech to text on this computer. The server keeps the language packs and
 * runs the recogniser; this is the page's side of it: what is there, how far
 * a download is, and a sound turned into text piece by piece.
 *
 *   await Speech.refresh();
 *   Speech.isAvailable();                    // the server can do it at all
 *   Speech.packFor('ru');                    // {id, state, size, received, ...}
 *   Speech.download(packId);                 // also goes on with a paused one
 *   Speech.subscribe((settled) => { ... });  // any change of the packs;
 *                                            // `settled`: became ready or failed
 *
 *   const job = Speech.recognize(samples, { language, onProgress });
 *   const text = await job.text;             // '' when nothing was said
 *   job.cancel();                            // `text` rejects, `cancelled`
 *
 * An engine without speech (an older one) answers the first question with an
 * error; everything here then stays switched off: `<html>` carries the class
 * `has-speech` only while it is available.
 */
const Speech = (function () {
  'use strict';

  const { PIECE_TIMEOUT, POLL_INTERVAL } = CONSTANTS.SPEECH;
  const MOVING = ['downloading', 'checking'];
  const SETTLED = ['ready', 'failed'];

  let packs = [];
  let available = false;
  let asked = null;
  let poll = null;
  let jobs = 0;
  const listeners = new Set();

  // ----------------------------------------------------------------- packs

  function apply(answer) {
    const before = new Map(packs.map((pack) => [pack.id, pack.state]));
    available = !!(answer && answer.available);
    packs = (answer && answer.packs) || [];
    document.documentElement.classList.toggle('has-speech', available);
    const settled = packs.filter((pack) => SETTLED.includes(pack.state)
      && before.has(pack.id) && before.get(pack.id) !== pack.state);
    listeners.forEach((listener) => {
      try {
        listener(settled);
      } catch (error) {
        console.error('Speech listener failed:', error);
      }
    });
    schedule();
  }

  /** Follow a download while there is one. */
  function schedule() {
    const moving = packs.some((pack) => MOVING.includes(pack.state));
    if (!moving) {
      clearTimeout(poll);
      poll = null;
      return;
    }
    if (poll) return;
    poll = setTimeout(() => {
      poll = null;
      refresh().catch(() => schedule());
    }, POLL_INTERVAL);
  }

  async function refresh() {
    try {
      apply(await WebSocketManager.speechStatus());
    } catch (error) {
      if (error && error.code === 'UNKNOWN_TYPE') {
        apply(null);
        return;
      }
      throw error;
    }
  }

  /** Ask the server once; later calls wait for the same answer. */
  function ready() {
    if (!asked) {
      asked = refresh().catch((error) => {
        asked = null;
        console.warn('Speech to text is not available:', error && error.message);
      });
    }
    return asked;
  }

  const packById = (id) => packs.find((pack) => pack.id === id) || null;

  /**
   * The pack for a language. Of several the server lists the best first, but
   * one that is here already, or on its way, needs no other beside it.
   */
  function packFor(language) {
    const knowing = (code) => packs.filter((pack) => pack.languages.includes(code));
    const found = knowing(language);
    const able = found.length ? found : knowing('en');
    return able.find((pack) => pack.state === 'ready')
      || able.find((pack) => MOVING.includes(pack.state))
      || able[0]
      || null;
  }

  /** Every language there is a pack for, by name. */
  function languages() {
    return Array.from(new Set(packs.flatMap((pack) => pack.languages)))
      .map((code) => ({ code, name: SpeechLanguage.name(code) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function download(id) {
    apply(await WebSocketManager.speechDownload(id));
  }

  async function pause(id) {
    apply(await WebSocketManager.speechPause(id));
  }

  async function remove(id) {
    apply(await WebSocketManager.speechRemove(id));
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  // ----------------------------------------------------------- recognition

  function cancelled() {
    const error = new Error('Recognition was cancelled');
    error.cancelled = true;
    return error;
  }

  /**
   * Turn a sound into text.
   *
   * @param {Float32Array} samples - mono, 16 kHz (`VoiceSound.decode`).
   * @param {{language: string, onProgress?: function({done: number,
   *   total: number, text: string})}} options - `onProgress` runs before the
   *   first piece and after each one, with the text so far.
   * @returns {{text: Promise<string>, cancel: function()}}
   */
  function recognize(samples, options) {
    const { language, onProgress } = options;
    jobs += 1;
    const name = `speech-${Date.now().toString(36)}-${jobs}`;
    let stopped = false;
    let running = null;

    const work = async () => {
      const pack = packFor(language);
      const pieces = VoiceSound.pieces(samples);
      const parts = [];
      const report = () => {
        if (!stopped && onProgress) {
          onProgress({ done: parts.length, total: pieces.length, text: parts.filter(Boolean).join(' ') });
        }
      };
      report();
      for (let index = 0; index < pieces.length; index += 1) {
        if (stopped) throw cancelled();
        running = `${name}-${index}`;
        // One at a time: the recogniser takes one piece at a time anyway,
        // and a text that grows from its beginning can be read meanwhile.
        const answer = await WebSocketManager.speechRecognize({
          pack: pack.id,
          sound: VoiceSound.toBase64(pieces[index]),
          language,
          job: running,
        }, { timeout: PIECE_TIMEOUT });
        parts.push(String((answer && answer.text) || '').trim());
        report();
      }
      if (stopped) throw cancelled();
      return parts.filter(Boolean).join(' ');
    };

    const text = work().catch((error) => {
      throw stopped ? cancelled() : error;
    });
    return {
      text,
      cancel() {
        if (stopped) return;
        stopped = true;
        if (running) WebSocketManager.speechStop(running).catch(() => {});
      },
    };
  }

  // The server that comes back may be another one: ask again.
  if (typeof WebSocketManager !== 'undefined' && WebSocketManager.on) {
    WebSocketManager.on('reconnected', () => {
      if (asked) refresh().catch(() => {});
    });
  }

  return {
    ready,
    refresh,
    isAvailable: () => available,
    packs: () => packs,
    packById,
    packFor,
    /** Whether speech in this language can be recognised right now. */
    canRecognize: (language) => {
      const pack = packFor(language);
      return !!pack && pack.state === 'ready';
    },
    languages,
    download,
    pause,
    remove,
    subscribe,
    recognize,
    isMoving: (pack) => !!pack && MOVING.includes(pack.state),
  };
})();

if (typeof window !== 'undefined') {
  window.Speech = Speech;
}
