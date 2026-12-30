/**
 * Messenger - Application State Store
 *
 * The one place the messenger keeps state that outlives its window: the
 * user's preferences (settings, theme, language, playback volume, attachment
 * subtypes), the emoji picker's recents and small scheduling marks. Modules
 * read and write through `StateStore` and never touch `localStorage`
 * themselves, so where the state lives is decided in exactly one place.
 *
 * Where it lives depends on how the messenger runs:
 *
 *   - Embedded — a host opened the window over the SDK handshake. The host
 *     owns persistence: the window starts from the snapshot the host handed
 *     over (`MessengerClient.getStateSnapshot()`), keeps it in memory and reports
 *     every change back through `publish`. Nothing is written to the origin
 *     storage, which the messenger shares with the host's own pages, so an
 *     installation, a build or a database never picks up another one's data.
 *   - Standalone — the source tree served directly, without a host. The
 *     snapshot is kept in localStorage as a single namespaced entry.
 *
 * Keys the messenger wrote before this store existed are removed on restore
 * and never read, so a new build starts clean instead of inheriting them.
 *
 * Values are JSON data. A snapshot is `{ version, values }`; one carrying a
 * different `version` is discarded rather than guessed at.
 *
 *   StateStore.restore({ snapshot, publish });   // embedded
 *   StateStore.restore(null);                    // standalone
 *   StateStore.whenRestored(() => readSettings());
 *   StateStore.get(CONSTANTS.STATE_KEYS.SETTINGS, {});
 *   StateStore.set(CONSTANTS.STATE_KEYS.THEME, 'dark');
 */
const StateStore = (function () {
  'use strict';

  const STORAGE = CONSTANTS.STORAGE;

  let values = {};
  // Keys written before `restore` ran. They are newer than anything the
  // restored snapshot holds, so they are re-applied on top of it.
  let early = {};
  let persistence = null;
  let restored = false;
  let flushTimer = null;
  const restoreCallbacks = [];

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function snapshot() {
    return { version: STORAGE.VERSION, values: clone(values) };
  }

  function readSnapshot(source) {
    if (!source || typeof source !== 'object') return {};
    if (source.version !== STORAGE.VERSION) {
      if (source.version != null) {
        console.warn('[StateStore] Discarding a state snapshot of version', source.version);
      }
      return {};
    }
    const stored = source.values;
    return stored && typeof stored === 'object' ? clone(stored) : {};
  }

  // ---------------------------------------------------------------------
  // Persistence targets
  // ---------------------------------------------------------------------

  function hostPersistence(host) {
    return {
      mode: 'host',
      load() {
        return readSnapshot(host.snapshot);
      },
      save(state) {
        host.publish(state);
      },
    };
  }

  function localPersistence() {
    return {
      mode: 'local',
      load() {
        try {
          const raw = localStorage.getItem(STORAGE.LOCAL_KEY);
          return raw ? readSnapshot(JSON.parse(raw)) : {};
        } catch (error) {
          console.warn('[StateStore] Stored state is unreadable and was ignored:', error);
          return {};
        }
      },
      save(state) {
        try {
          localStorage.setItem(STORAGE.LOCAL_KEY, JSON.stringify(state));
        } catch (error) {
          console.warn('[StateStore] State could not be saved:', error);
        }
      },
    };
  }

  function removeLegacyEntries() {
    for (const key of STORAGE.LEGACY_KEYS) {
      try {
        localStorage.removeItem(key);
      } catch (_) {
        return; // storage unavailable — nothing was written there either
      }
    }
  }

  // ---------------------------------------------------------------------
  // Write scheduling
  // ---------------------------------------------------------------------

  function scheduleFlush() {
    if (!persistence || flushTimer) return;
    flushTimer = setTimeout(flush, STORAGE.SAVE_DELAY);
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (persistence) persistence.save(snapshot());
  }

  // ---------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------

  /**
   * Load the persisted state and start persisting changes.
   *
   * @param {null|{snapshot: object, publish: function(object)}} host -
   *   The embedding host's snapshot and the channel changes are reported
   *   over, or null when the messenger runs standalone.
   */
  function restore(host) {
    if (restored) return;
    removeLegacyEntries();

    persistence = host && typeof host.publish === 'function'
      ? hostPersistence(host)
      : localPersistence();
    const pending = Object.keys(early).length > 0;
    values = Object.assign(persistence.load(), early);
    early = {};
    restored = true;
    if (pending) scheduleFlush();

    while (restoreCallbacks.length) {
      runCallback(restoreCallbacks.shift());
    }
  }

  function runCallback(callback) {
    try {
      callback();
    } catch (error) {
      console.error('[StateStore] Restore callback failed:', error);
    }
  }

  /**
   * Run `callback` once the state is restored — immediately when it already
   * is. For modules that set themselves up before the application boots.
   */
  function whenRestored(callback) {
    if (typeof callback !== 'function') return;
    if (restored) runCallback(callback);
    else restoreCallbacks.push(callback);
  }

  function get(key, fallback) {
    const value = values[key];
    return value === undefined ? fallback : clone(value);
  }

  function set(key, value) {
    if (value === undefined) {
      remove(key);
      return;
    }
    const copy = clone(value);
    values[key] = copy;
    if (!restored) early[key] = copy;
    scheduleFlush();
  }

  function remove(key) {
    if (!(key in values)) return;
    delete values[key];
    delete early[key];
    scheduleFlush();
  }

  // A page that is going away still gets its last change written.
  window.addEventListener('pagehide', () => {
    if (flushTimer) flush();
  });

  return {
    restore,
    whenRestored,
    get,
    set,
    remove,
    flush,
    snapshot,
    isRestored: () => restored,
    getMode: () => (persistence ? persistence.mode : 'pending'),
  };
})();

if (typeof window !== 'undefined') {
  window.StateStore = StateStore;
}
