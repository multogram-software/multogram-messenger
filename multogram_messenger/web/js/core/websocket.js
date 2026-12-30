/**
 * Messenger - WebSocket Manager
 *
 * Two-stage connection:
 *   1. Open the server's socket (`serverUrl`).
 *   2. Send the `web_init` request (optionally preloading the session
 *      catalogue) and receive {host, port, sessions?}.
 *   3. Open the dedicated single-client Telegram socket on that port and
 *      use it for every subsequent action.
 *
 * All requests use the API envelope:
 *   { type, request_id, module, payload }
 * Responses are matched by `request_id`.
 *
 * The dedicated socket carries two API surfaces:
 *   - Web frontend management API (`web_*`)  — catalogue, lifecycle,
 *     updates subscription, cache, statistics.
 *   - Telegram API (bare verbs)             — messaging / dialogs /
 *     media. Uses the runtime `session_id` returned by
 *     `web_start_session`.
 *
 * Runtime session ids live as long as the server keeps the session: it
 * reclaims a client's sessions when the dedicated socket drops. A request
 * that meets such a lost session (`NO_SESSION`) has it renewed through the
 * installed session renewer and is sent again with the new id (`request`).
 */

const WebSocketManager = (function () {
  const STATES = CONSTANTS.CONNECTION_STATES;
  const METHODS = CONSTANTS.API_METHODS;
  const RETRYABLE_ACTIONS = new Set(CONSTANTS.RETRYABLE_ACTIONS);

  // Requests that manage a session rather than use one: a `NO_SESSION`
  // answer to them is the answer, not a session to bring back.
  const SESSION_LIFECYCLE_METHODS = new Set([
    METHODS.START_SESSION,
    METHODS.STOP_SESSION,
    METHODS.DELETE_SESSION,
    METHODS.UNSUBSCRIBE_UPDATES,
  ]);

  const manager = {
    // Active dedicated socket (one used by all domain methods).
    ws: null,
    state: STATES.DISCONNECTED,

    // Socket the `web_init` handshake goes to (see `setServerUrl`).
    serverUrl: CONSTANTS.WEBSOCKET.SERVER_URL,

    // Endpoint the dedicated server lives on (resolved via web_init).
    dedicatedEndpoint: null,

    // Catalogue snapshot inlined into the most recent web_init response
    // (when include_sessions=true was requested). Consumed once by the
    // boot path so the launcher avoids a redundant web_list_sessions
    // round-trip. `null` whenever the init payload had no sessions
    // field; `[]` is a meaningful empty catalogue.
    initialSessions: null,

    // Reconnect state.
    reconnectAttempts: 0,
    maxReconnectAttempts: CONSTANTS.WEBSOCKET.MAX_RECONNECT_ATTEMPTS,
    reconnectTimer: null,

    // Pending requests waiting for a response.
    pendingRequests: new Map(),
    messageQueue: [],

    // Active live-updates subscriptions, keyed by `session_id`.
    // Survives reconnects so the manager can re-subscribe transparently
    // once the socket comes back, without a session_id list duplicated
    // in the consumer components.
    subscriptions: new Set(),

    // Runtime session ids the server no longer knows, each mapped to the id
    // of the session started in its place (see `renewSession`). A request
    // naming a replaced id goes out with its successor.
    renewedSessions: new Map(),

    // Starts a session again for a runtime id the server answered
    // `NO_SESSION` to: `(staleSessionId) => Promise<newSessionId | null>`.
    // Installed by whoever owns the accounts (`setSessionRenewer`).
    sessionRenewer: null,

    // Renewals in flight, by stale id: every request that runs into the
    // same lost session waits for one start.
    sessionRenewals: new Map(),

    // Session ids with a `web_subscribe_updates` request in flight.
    subscribing: new Set(),

    // Whether a connection was ever established: the next `connected` is a
    // reconnect, announced as `reconnected`.
    hasConnected: false,

    eventTarget: new EventTarget(),

    /**
     * Lazy initialiser hook (kept for symmetry with previous API).
     */
    init() {
      this.setupNetworkHandlers();

      if (CONSTANTS.APP.DEBUG) {
        console.log('🔌 WebSocket Manager initialized');
      }
    },

    // ---------------------------------------------------------------------
    // Connection lifecycle
    // ---------------------------------------------------------------------

    /**
     * Point the manager at its server. Takes effect on the next
     * `connect()`; anything but a ws:// / wss:// URL is refused.
     *
     * @param {string} url
     * @returns {boolean} Whether the URL was adopted.
     */
    setServerUrl(url) {
      const value = typeof url === 'string' ? url.trim() : '';
      if (!/^wss?:\/\/[^/\s]+/i.test(value)) return false;
      this.serverUrl = value;
      return true;
    },

    /**
     * Connect to the backend.
     * Performs `web_init` on the server socket then opens the dedicated
     * socket. Pass `{ includeSessions: true }` to inline the catalogue
     * into the handshake response (saves a `web_list_sessions` round-trip
     * during startup).
     * @param {{ includeSessions?: boolean, sessionIds?: string[] }} [options]
     * @returns {Promise<void>}
     */
    async connect(options = {}) {
      if (this.state === STATES.CONNECTING || this.state === STATES.INITIALIZING) {
        return;
      }
      if (this.state === STATES.CONNECTED && this.ws && this.ws.readyState === WebSocket.OPEN) {
        return;
      }

      try {
        this.setState(STATES.INITIALIZING);
        const handshake = await this.requestDedicatedEndpoint(options);
        this.dedicatedEndpoint = { host: handshake.host, port: handshake.port };
        this.initialSessions = handshake.sessions !== undefined ? handshake.sessions : null;

        this.setState(STATES.CONNECTING);
        await this.openDedicatedSocket(this.dedicatedEndpoint);

        this.setState(STATES.CONNECTED);
        this.reconnectAttempts = 0;
        this.processMessageQueue();
        this.emit('connected', { endpoint: this.dedicatedEndpoint });
        if (this.hasConnected) {
          // The server reclaimed the previous connection's sessions; their
          // ids come back through `renewSession` on first use.
          this.emit('reconnected', { endpoint: this.dedicatedEndpoint });
        }
        this.hasConnected = true;

        if (CONSTANTS.APP.DEBUG) {
          console.log(
            `✅ Connected to dedicated Telegram server ws://${this.dedicatedEndpoint.host}:${this.dedicatedEndpoint.port}/`
          );
        }

        // Re-establish live-updates subscriptions on the fresh socket.
        // The backend only knows the previous client; the new connection
        // starts with no listeners attached, so every prior subscription
        // has to be replayed (a session the server reclaimed meanwhile is
        // renewed on the way) — fire-and-forget so a single failure does
        // not block the rest of the boot path.
        this.restoreSubscriptions();
      } catch (error) {
        this.setState(STATES.ERROR);
        console.error('❌ WebSocket connect failed:', error);
        this.emit('error', error);
        throw error;
      }
    },

    /**
     * Perform the `web_init` handshake on the server socket. Resolves
     * with `{host, port, sessions?, sessions_count?}` for the dedicated
     * server; `sessions` is only present when `includeSessions=true` or
     * `sessionIds` was provided.
     *
     * @param {{ includeSessions?: boolean, sessionIds?: string[] }} [options]
     */
    async requestDedicatedEndpoint(options = {}) {
      const basePayload = {};
      if (options && options.includeSessions === true) {
        basePayload.include_sessions = true;
      }
      if (options && Array.isArray(options.sessionIds) && options.sessionIds.length) {
        basePayload.session_ids = options.sessionIds.slice();
      }

      const requestId = Utils.generateId();
      const outboundFrame = JSON.stringify({
        type: METHODS.INIT,
        request_id: requestId,
        module: CONSTANTS.WEBSOCKET.MODULE,
        payload: basePayload,
      });

      return new Promise((resolve, reject) => {
        let settled = false;
        let socket;

        const cleanup = () => {
          if (!socket) return;
          try {
            socket.onopen = null;
            socket.onmessage = null;
            socket.onclose = null;
            socket.onerror = null;
            if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
              socket.close(1000, 'Init complete');
            }
          } catch (_) {
            // Ignore close errors.
          }
        };

        const fail = (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(reason instanceof Error ? reason : new Error(String(reason)));
        };

        const succeed = (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        };

        try {
          socket = new WebSocket(this.serverUrl);
        } catch (error) {
          reject(error);
          return;
        }

        const timer = setTimeout(() => {
          fail(new Error('Init handshake timed out'));
        }, CONSTANTS.WEBSOCKET.INIT_TIMEOUT);

        socket.onopen = () => {
          try {
            socket.send(outboundFrame);
            if (CONSTANTS.APP.DEBUG) {
              console.log('📤 web_init request sent:', requestId);
            }
          } catch (error) {
            clearTimeout(timer);
            fail(error);
          }
        };

        const handleInbound = (raw) => {
          if (settled) return;

          let responseEnvelope;
          try {
            responseEnvelope = JSON.parse(raw);
          } catch (error) {
            clearTimeout(timer);
            fail(new Error('Invalid init response: ' + ((error && error.message) || error)));
            return;
          }

          if (!responseEnvelope || typeof responseEnvelope !== 'object') {
            clearTimeout(timer);
            fail(new Error('Invalid init response envelope'));
            return;
          }
          if (responseEnvelope.request_id && responseEnvelope.request_id !== requestId) {
            // Stale frame from a previous attempt on the same socket;
            // ignore rather than tear the handshake down — the
            // outstanding timer keeps the watchdog armed.
            return;
          }

          clearTimeout(timer);

          if (!responseEnvelope.success) {
            const message = (responseEnvelope.error && responseEnvelope.error.message)
              || 'web_init request rejected';
            fail(new Error(message));
            return;
          }

          const data = responseEnvelope.data || {};
          if (!data.host || !data.port) {
            fail(new Error('web_init response missing host/port'));
            return;
          }

          const result = { host: data.host, port: data.port };
          if (Array.isArray(data.sessions)) {
            result.sessions = data.sessions;
            result.sessions_count = typeof data.sessions_count === 'number'
              ? data.sessions_count
              : data.sessions.length;
          }
          succeed(result);
        };

        socket.onmessage = (event) => {
          handleInbound(event.data);
        };

        socket.onerror = () => {
          clearTimeout(timer);
          fail(new Error('WebSocket error during init'));
        };

        socket.onclose = (closeEvent) => {
          if (settled) return;
          clearTimeout(timer);
          fail(new Error(`WebSocket closed before init completed (code ${closeEvent.code})`));
        };
      });
    },

    /**
     * Open the dedicated Telegram socket and wire up handlers.
     */
    openDedicatedSocket(endpoint) {
      return new Promise((resolve, reject) => {
        const url = `ws://${endpoint.host}:${endpoint.port}/`;
        let socket;

        try {
          socket = new WebSocket(url);
        } catch (error) {
          reject(error);
          return;
        }

        const timer = setTimeout(() => {
          if (socket.readyState !== WebSocket.OPEN) {
            try {
              socket.close();
            } catch (_) {
              // ignore
            }
            reject(new Error(`Connection to dedicated server timed out (${url})`));
          }
        }, CONSTANTS.WEBSOCKET.CONNECTION_TIMEOUT);

        socket.onopen = () => {
          clearTimeout(timer);
          this.ws = socket;
          this.attachSocketHandlers(socket);
          resolve();
        };

        socket.onerror = (error) => {
          clearTimeout(timer);
          if (this.ws !== socket) {
            reject(new Error('Dedicated WebSocket error'));
          }
        };

        socket.onclose = (closeEvent) => {
          clearTimeout(timer);
          if (this.ws !== socket) {
            reject(new Error(`Dedicated WebSocket closed (code ${closeEvent.code})`));
          }
        };
      });
    },

    attachSocketHandlers(socket) {
      socket.onmessage = (event) => this.handleMessage(event);
      socket.onclose = (event) => this.handleClose(event);
      socket.onerror = (event) => this.handleError(event);
    },

    /**
     * Disconnect from the backend and abort pending requests.
     */
    disconnect() {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.failPendingRequests(this.buildTransportError(
        CONSTANTS.ERROR_CODES.CONNECTION_LOST,
        'WebSocket disconnected'
      ));

      // A deliberate disconnect ends the client's use of its sessions:
      // nothing is replayed or renewed on a later connect.
      this.subscriptions.clear();
      this.renewedSessions.clear();

      if (this.ws) {
        try {
          this.ws.close(1000, 'Manual disconnect');
        } catch (_) {
          // ignore
        }
        this.ws = null;
      }

      this.dedicatedEndpoint = null;
      this.setState(STATES.DISCONNECTED);
      this.reconnectAttempts = 0;
    },

    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.emit('state', { state });
    },

    // ---------------------------------------------------------------------
    // Message handling
    // ---------------------------------------------------------------------

    async handleMessage(event) {
      const raw = event.data;
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch (error) {
        console.error('Failed to parse WebSocket message:', error, raw);
        return;
      }

      if (CONSTANTS.APP.DEBUG) {
        console.log('📨 WebSocket message received:', payload);
      }

      const requestId = payload.request_id;
      if (requestId && this.pendingRequests.has(requestId)) {
        const pending = this.pendingRequests.get(requestId);
        this.pendingRequests.delete(requestId);
        clearTimeout(pending.timeoutId);

        if (payload.success) {
          pending.resolve(payload.data === undefined ? null : payload.data);
        } else {
          const error = this.buildError(payload);
          this.noticeAuthorizationError(pending, error);
          pending.reject(error);
        }
        return;
      }

      // Live-updates push frames (`subscribe_updates` channel) are
      // unwrapped into per-update `update` events so the components
      // never have to walk the multi-update envelope themselves.
      if (payload.type === 'telegram_update') {
        this.dispatchUpdate(payload);
        return;
      }

      // Server-pushed event (no request_id or unknown id).
      if (payload.type) {
        this.emit('event', payload);
        return;
      }

      this.emit('message', payload);
    },

    /**
     * Fan-out for `telegram_update` envelopes:
     *   - The first frame after `subscribe_updates` is a
     *     `telegram_updates_state` snapshot; surface it as `updates-state`
     *     so consumers can prime their `pts` / `seq` cursors.
     *   - All subsequent frames carry a `updates[]` vector; emit one
     *     `update` event per parsed sub-update so listeners can switch
     *     on `update_type` directly.
     *
     * Album coalescing: when a batch carries several
     * `updateNewMessage` / `updateNewChannelMessage` entries that share
     * a `grouped_id`, Telegram is delivering a single album split into
     * one message per media item. They're folded into one synthetic
     * update whose `data.media` is the ordered list of every member's
     * media, the caption is taken from the (typically last) entry that
     * carries one, and `data.grouped_message_ids` carries every
     * folded-in message id so deletions/edits can fan out correctly.
     *
     * The envelope's `container` (`updateShort`, `updates`,
     * `updateShortMessage`, ...) and outer `date` are forwarded with
     * every sub-update so consumers can disambiguate the synthesised
     * single-message containers (which carry full peer/text fields)
     * from the generic multi-update vectors (which only ship a
     * constructor + `raw_hex`).
     */
    dispatchUpdate(payload) {
      const envelope = payload && payload.data ? payload.data : {};
      const sessionId = payload.session_id || envelope.session_id || null;

      if (envelope.type === 'telegram_updates_state') {
        const state = envelope.data || {};
        this.emit('updates-state', { session_id: sessionId, state });
        return;
      }

      const updates = Array.isArray(envelope.updates) ? envelope.updates : [];
      if (!updates.length) return;

      const container = envelope.container || null;
      const date = typeof envelope.date === 'number' ? envelope.date : null;
      const incomplete = envelope.incomplete === true;

      const coalesced = this.coalesceAlbumUpdates(updates);

      for (const update of coalesced) {
        if (!update || typeof update !== 'object') continue;
        const updateType = update.update_type || update.type || null;
        if (!updateType) continue;

        // Cross-batch album debounce. Telegram routinely splits a
        // single album into several `telegram_update` envelopes that
        // arrive a few tens of milliseconds apart, each carrying a
        // single `updateNewMessage` with the same `grouped_id`. The
        // synchronous coalescer above only sees one entry per batch,
        // so emitting each one immediately would force the bubble to
        // re-render N times (1 → 2 → 3 photos), which reads as a
        // jarring shrink/grow flicker. The buffer holds grouped
        // entries for a short window (~150 ms) and merges any
        // siblings that arrive within it before emitting a single
        // coalesced update. Non-grouped updates emit straight away.
        const data = update.data || {};
        const isNewMessage =
          updateType === 'updateNewMessage' || updateType === 'updateNewChannelMessage';
        if (isNewMessage && data.grouped_id != null && data.grouped_id !== '') {
          this.bufferAlbumUpdate(sessionId, container, date, incomplete, updateType, data);
          continue;
        }

        this.emit('update', {
          session_id: sessionId,
          container,
          date,
          incomplete,
          update_type: updateType,
          data,
        });
      }
    },

    /**
     * Per-(session, grouped_id) buffer for cross-batch album members.
     *
     * The first arrival creates the buffered entry and schedules a
     * short flush; subsequent arrivals within the window merge into
     * the same entry and reset the timer (sliding window — keep
     * waiting as long as new members keep coming). When the timer
     * fires we emit one coalesced `updateNewMessage` so the chat
     * renderer sees the album in its final shape.
     *
     * `_albumBuffer` is lazily created and cleared on disconnect so
     * lingering timers cannot fire against a stale session.
     */
    bufferAlbumUpdate(sessionId, container, date, incomplete, updateType, data) {
      const FLUSH_DELAY_MS = 150;
      if (!this._albumBuffer) this._albumBuffer = new Map();
      const key = `${sessionId || ''}::${data.grouped_id}`;
      let entry = this._albumBuffer.get(key);

      if (!entry) {
        const seededData = Object.assign({}, data);
        if (Array.isArray(seededData.media)) {
          seededData.media = seededData.media.slice();
        } else if (seededData.media != null) {
          seededData.media = [seededData.media];
        } else {
          seededData.media = [];
        }
        if (!Array.isArray(seededData.grouped_message_ids)) {
          seededData.grouped_message_ids = data.id != null
            ? [data.id]
            : data.message_id != null
            ? [data.message_id]
            : [];
        } else {
          seededData.grouped_message_ids = seededData.grouped_message_ids.slice();
        }
        entry = {
          sessionId,
          container,
          date,
          incomplete,
          updateType,
          data: seededData,
          timer: null,
        };
        this._albumBuffer.set(key, entry);
      } else {
        const tgt = entry.data;
        const incomingMedia = Array.isArray(data.media)
          ? data.media
          : data.media != null
          ? [data.media]
          : [];
        if (incomingMedia.length) tgt.media.push(...incomingMedia);

        const incomingId = data.id != null ? data.id : data.message_id;
        if (incomingId != null && !tgt.grouped_message_ids.includes(incomingId)) {
          tgt.grouped_message_ids.push(incomingId);
        }

        const hasCaption =
          (typeof tgt.text === 'string' && tgt.text.length > 0) ||
          (typeof tgt.text_html === 'string' && tgt.text_html.length > 0);
        const incomingHasCaption =
          (typeof data.text === 'string' && data.text.length > 0) ||
          (typeof data.text_html === 'string' && data.text_html.length > 0);
        if (!hasCaption && incomingHasCaption) {
          tgt.text = data.text;
          tgt.text_html = data.text_html;
          tgt.entities = data.entities;
        }

        // Carry forward the freshest envelope-level metadata. The
        // most recent frame's `incomplete` flag and `date` reflect
        // the latest state of the album stream.
        entry.incomplete = incomplete;
        if (typeof date === 'number') entry.date = date;
      }

      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        if (!this._albumBuffer) return;
        this._albumBuffer.delete(key);
        this.emit('update', {
          session_id: entry.sessionId,
          container: entry.container,
          date: entry.date,
          incomplete: entry.incomplete,
          update_type: entry.updateType,
          data: entry.data,
        });
      }, FLUSH_DELAY_MS);
    },

    /**
     * Drop every pending album batch and cancel its flush timer.
     * Called from the disconnect path so buffered entries never
     * outlive the session they were captured on.
     */
    clearAlbumBuffer() {
      if (!this._albumBuffer) return;
      for (const entry of this._albumBuffer.values()) {
        if (entry && entry.timer) clearTimeout(entry.timer);
      }
      this._albumBuffer.clear();
    },

    /**
     * Fold consecutive `updateNewMessage` / `updateNewChannelMessage`
     * entries that share a `grouped_id` into a single update carrying
     * an ordered `data.media` array. Non-album updates pass through in
     * the original order. The first member of an album anchors the id,
     * sender and reply context; the caption (`text`, `text_html`,
     * `entities`) is taken from the first member that has one — in
     * practice the last item in the batch.
     */
    coalesceAlbumUpdates(updates) {
      const out = [];
      const indexByGroup = new Map();

      for (const update of updates) {
        if (!update || typeof update !== 'object') {
          out.push(update);
          continue;
        }
        const updateType = update.update_type || update.type || null;
        const data = update.data || {};
        const groupedId = data.grouped_id;
        const isNewMessage =
          updateType === 'updateNewMessage' || updateType === 'updateNewChannelMessage';

        if (!isNewMessage || groupedId == null || groupedId === '') {
          out.push(update);
          continue;
        }

        const key = String(groupedId);
        const existing = indexByGroup.get(key);
        const msgId = data.id != null ? data.id : data.message_id;

        if (existing == null) {
          const clonedData = Object.assign({}, data);
          if (clonedData.media != null && !Array.isArray(clonedData.media)) {
            clonedData.media = [clonedData.media];
          } else if (clonedData.media == null) {
            clonedData.media = [];
          } else {
            clonedData.media = clonedData.media.slice();
          }
          clonedData.grouped_message_ids = msgId != null ? [msgId] : [];
          out.push(Object.assign({}, update, { data: clonedData }));
          indexByGroup.set(key, out.length - 1);
          continue;
        }

        const target = out[existing];
        const targetData = target.data;
        if (data.media != null) {
          if (Array.isArray(data.media)) targetData.media.push(...data.media);
          else targetData.media.push(data.media);
        }
        const hasCaption =
          (typeof targetData.text === 'string' && targetData.text.length > 0) ||
          (typeof targetData.text_html === 'string' && targetData.text_html.length > 0);
        const incomingHasCaption =
          (typeof data.text === 'string' && data.text.length > 0) ||
          (typeof data.text_html === 'string' && data.text_html.length > 0);
        if (!hasCaption && incomingHasCaption) {
          targetData.text = data.text;
          targetData.text_html = data.text_html;
          targetData.entities = data.entities;
        }
        if (msgId != null) targetData.grouped_message_ids.push(msgId);
      }

      return out;
    },

    handleClose(event) {
      const wasConnected = this.state === STATES.CONNECTED;
      this.ws = null;

      // The server reclaims every session the client owned once the
      // dedicated socket closes. The subscriptions are kept all the same:
      // replayed after the reconnect, each one meets `NO_SESSION`, has its
      // session renewed (`renewSession`) and goes out again with the new id.
      this.initialSessions = null;
      this.clearAlbumBuffer();

      this.failPendingRequests(this.buildTransportError(
        CONSTANTS.ERROR_CODES.CONNECTION_LOST,
        `Connection closed (code ${event.code})`,
        { closeCode: event.code }
      ));

      this.emit('disconnected', { code: event.code, reason: event.reason });

      if (CONSTANTS.APP.DEBUG) {
        console.log('❌ WebSocket disconnected:', event.code, event.reason);
      }

      if (event.code !== 1000 && wasConnected) {
        this.scheduleReconnect();
      } else if (event.code !== 1000) {
        this.setState(STATES.DISCONNECTED);
      } else {
        this.setState(STATES.DISCONNECTED);
      }
    },

    handleError(event) {
      console.error('WebSocket error:', event);
      this.emit('error', event);
    },

    /**
     * Build a transport-level failure (timeout, socket teardown) with the
     * same shape the protocol errors carry, so every consumer — retry
     * logic, `ErrorPresenter`, logging — can branch on `error.code`
     * instead of parsing the message text.
     */
    buildTransportError(code, message, context = {}) {
      const error = new Error(message);
      error.code = code;
      Object.assign(error, context);
      return error;
    },

    /**
     * Rebuild a protocol failure as an `Error`.
     *
     * Everything the server attached to the failure travels with it: the
     * stable code to branch on, the catalogue description, the raw RPC
     * code and text when a semantic code was promoted over them, and the
     * action the backend suggests instead. `ErrorPresenter` reads these
     * to decide what the failure means; nothing is flattened into the
     * message, because a message is the one field nobody can branch on.
     */
    buildError(payload) {
      const info = payload.error || {};
      const code = info.code || payload.errorCode || CONSTANTS.ERROR_CODES.ACTION_FAILED;
      const message = info.message || code;

      const error = new Error(message);
      error.code = code;
      error.description = info.description;
      error.suggestedAction = info.suggested_action;
      error.rpcError = info.rpc_error;
      error.rpcMessage = info.rpc_message;
      // Whether the failure passes on its own (a proxy refusal the server
      // judged transient), when the server said.
      error.transient = info.transient;
      error.cancelled = !!payload.cancelled;
      error.payload = payload;
      return error;
    },

    /**
     * The authorization error an error carries (CONSTANTS.AUTHORIZATION_ERRORS),
     * or null. The server names it in `code`; a failure it could not classify
     * still carries it in the RPC text (`messages.getDialogs: 401 SESSION_REVOKED`).
     */
    authorizationCode(error) {
      if (!error) return null;
      const known = CONSTANTS.AUTHORIZATION_ERRORS;
      if (known.indexOf(error.code) !== -1) return error.code;
      const match = String(error.message || '').match(/\b\d{3}\s+([A-Z][A-Z0-9_]+)/);
      return match && known.indexOf(match[1]) !== -1 ? match[1] : null;
    },

    /**
     * Announce a request on a session that Telegram refused because the session
     * is no longer signed in: `session-unauthorized` `{ session_id, code, message }`.
     * Nothing else that session is asked can succeed, so it is the account that
     * failed, not this one request.
     */
    noticeAuthorizationError(pending, error) {
      const code = this.authorizationCode(error);
      if (!code || !pending || !pending.sessionId) return;
      document.dispatchEvent(new CustomEvent('session-unauthorized', {
        detail: { session_id: pending.sessionId, code, message: error.message || code },
      }));
    },

    failPendingRequests(error) {
      if (this.pendingRequests.size === 0) return;
      const entries = [...this.pendingRequests.values()];
      this.pendingRequests.clear();
      entries.forEach((entry) => {
        clearTimeout(entry.timeoutId);
        try {
          entry.reject(error);
        } catch (_) {
          // ignore
        }
      });
    },

    scheduleReconnect() {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
      }

      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.setState(STATES.ERROR);
        return;
      }

      this.reconnectAttempts += 1;
      const delay = Math.min(
        CONSTANTS.WEBSOCKET.RECONNECT_INTERVAL * Math.pow(2, this.reconnectAttempts - 1),
        CONSTANTS.WEBSOCKET.MAX_RECONNECT_DELAY
      );

      this.setState(STATES.RECONNECTING);

      if (CONSTANTS.APP.DEBUG) {
        console.log(
          `🔄 Reconnect attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} in ${delay}ms`
        );
      }

      this.reconnectTimer = setTimeout(() => {
        this.emit('reconnecting', { attempt: this.reconnectAttempts });
        this.connect().catch(() => {
          // Failure already broadcast through state/error events.
        });
      }, delay);
    },

    // ---------------------------------------------------------------------
    // Sending
    // ---------------------------------------------------------------------

    /**
     * Send a request and wait for the matching response.
     *
     * A read (CONSTANTS.RETRYABLE_ACTIONS) that Telegram refused with a
     * `*_RETRY` internal error is sent again after a pause — the server
     * asks for exactly that — so a transient refusal never surfaces as a
     * failed load.
     *
     * A request on a session the server no longer has (`NO_SESSION`: the
     * dedicated socket reconnected and the server reclaimed the previous
     * connection's sessions, or someone stopped it) has the session renewed
     * (`renewSession`) and goes out once more with the new id; a renewal
     * that fails reaches the caller with its own cause (a proxy that is
     * down, an account signed out). Every other failure reaches the caller
     * as it is.
     * @param {string} type - Action type.
     * @param {object} payload - Action parameters.
     * @param {object} [options]
     * @param {number} [options.timeout] - Request timeout in ms, per attempt.
     * @returns {Promise<any>} The `data` field of the successful response.
     */
    async request(type, payload = {}, options = {}) {
      const delays = RETRYABLE_ACTIONS.has(type) ? CONSTANTS.WEBSOCKET.SERVER_RETRY_DELAYS : [];
      let current = this.withCurrentSession(payload);
      let renewed = false;
      for (let attempt = 0; ; ) {
        try {
          return await this.requestOnce(type, current, options);
        } catch (error) {
          if (!renewed && this.lostSession(type, current, error)) {
            renewed = true;
            const sessionId = await this.renewSession(current.session_id);
            console.warn(`🔁 ${type}: session ${current.session_id} was gone, repeating on ${sessionId}`);
            current = Object.assign({}, current, { session_id: sessionId });
            continue;
          }
          const retryCode = attempt < delays.length ? this.serverRetryCode(error) : null;
          if (!retryCode) throw error;
          console.warn(`🔁 ${type}: server asked to retry (${retryCode}), repeating in ${delays[attempt]}ms`);
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
          attempt += 1;
        }
      }
    },

    /**
     * `payload` naming the live successor of its `session_id`, when that id
     * was renewed since the caller read it.
     */
    withCurrentSession(payload) {
      if (!payload || !payload.session_id || !this.renewedSessions.has(payload.session_id)) {
        return payload;
      }
      return Object.assign({}, payload, { session_id: this.currentSessionId(payload.session_id) });
    },

    /** The live id a runtime session id stands for now (itself, unless renewed). */
    currentSessionId(sessionId) {
      let id = sessionId;
      const seen = new Set();
      while (this.renewedSessions.has(id) && !seen.has(id)) {
        seen.add(id);
        id = this.renewedSessions.get(id);
      }
      return id;
    },

    /** Whether `error` says the session the request named is gone. */
    lostSession(type, payload, error) {
      return !!(
        error &&
        error.code === CONSTANTS.ERROR_CODES.NO_SESSION &&
        payload &&
        payload.session_id &&
        this.sessionRenewer &&
        !SESSION_LIFECYCLE_METHODS.has(type)
      );
    },

    /**
     * Install the function that starts a session again for a runtime id the
     * server lost: `(staleSessionId) => Promise<newSessionId | null>`.
     */
    setSessionRenewer(renewer) {
      this.sessionRenewer = typeof renewer === 'function' ? renewer : null;
    },

    /**
     * Bring back the session behind `staleSessionId`. Resolves with the id
     * of the session started in its place; rejects with the cause when it
     * cannot be started (or with `NO_SESSION` when nothing owns that id).
     * Concurrent calls for one id share a single start.
     */
    renewSession(staleSessionId) {
      if (this.renewedSessions.has(staleSessionId)) {
        return Promise.resolve(this.currentSessionId(staleSessionId));
      }
      let pending = this.sessionRenewals.get(staleSessionId);
      if (!pending) {
        pending = Promise.resolve()
          .then(() => (this.sessionRenewer ? this.sessionRenewer(staleSessionId) : null))
          .then((sessionId) => {
            if (!sessionId) {
              throw this.buildTransportError(
                CONSTANTS.ERROR_CODES.NO_SESSION,
                `Session ${staleSessionId} is gone and no account owns it`
              );
            }
            if (sessionId !== staleSessionId) this.recordSessionRenewal(staleSessionId, sessionId);
            return sessionId;
          })
          .finally(() => this.sessionRenewals.delete(staleSessionId));
        this.sessionRenewals.set(staleSessionId, pending);
      }
      return pending;
    },

    /**
     * Note that `renewedId` replaced `staleId`: later requests naming the old
     * id go out with the new one, and a live-updates subscription follows it.
     * Announced as `session-renewed` `{ previous_session_id, session_id }`.
     */
    recordSessionRenewal(staleId, renewedId) {
      this.renewedSessions.set(staleId, renewedId);
      if (this.subscriptions.delete(staleId)) {
        this.subscriptions.add(renewedId);
        // A subscribe in flight for the old id repeats itself on the new one;
        // otherwise the listener went with the old session and is re-armed.
        if (!this.subscribing.has(staleId)) {
          this.subscribeUpdates(renewedId).catch((error) => {
            console.warn(`web_subscribe_updates failed for renewed session ${renewedId}:`, error.message || error);
          });
        }
      }
      this.emit('session-renewed', { previous_session_id: staleId, session_id: renewedId });
    },

    /**
     * The `*_RETRY` error an error carries, or null. Telegram answers these
     * as 500s it refused before running the request (MSGID_DECREASE_RETRY,
     * WORKER_BUSY_TOO_LONG_RETRY, ...). The server names the code in
     * `code` or `rpcMessage`; an unclassified failure still carries it in
     * the RPC text (`messages.getHistory: 500 MSGID_DECREASE_RETRY`).
     */
    serverRetryCode(error) {
      if (!error) return null;
      const named = [error.code, error.rpcMessage]
        .find((code) => typeof code === 'string' && /^[A-Z0-9_]+_RETRY$/.test(code));
      if (named) return named;
      const match = String(error.message || '').match(/\b5\d\d\s+([A-Z0-9_]+_RETRY)\b/);
      return match ? match[1] : null;
    },

    /** One request/response round trip — see `request`. */
    requestOnce(type, payload = {}, options = {}) {
      const timeout = options.timeout || CONSTANTS.WEBSOCKET.REQUEST_TIMEOUT;

      return new Promise((resolve, reject) => {
        const requestId = Utils.generateId();
        const message = {
          type,
          request_id: requestId,
          module: CONSTANTS.WEBSOCKET.MODULE,
          payload: this.cleanPayload(payload),
        };

        const timeoutId = setTimeout(() => {
          if (this.pendingRequests.has(requestId)) {
            this.pendingRequests.delete(requestId);
            reject(this.buildTransportError(
              CONSTANTS.ERROR_CODES.REQUEST_TIMEOUT,
              `Request timeout: ${type}`,
              { action: type, timeout }
            ));
          }
        }, timeout);

        this.pendingRequests.set(requestId, {
          resolve, reject, timeoutId, type,
          sessionId: (payload && payload.session_id) || null,
        });

        try {
          this.send(message);

          if (CONSTANTS.APP.DEBUG) {
            console.log('📤 Request sent:', { type, requestId, payload: message.payload });
          }
        } catch (error) {
          clearTimeout(timeoutId);
          this.pendingRequests.delete(requestId);
          reject(error);
        }
      });
    },

    /**
     * Cancel an in-flight action. Sends `stop_action` for the given request id.
     */
    cancelRequest(requestId) {
      if (!requestId) return;
      this.send({
        type: METHODS.STOP_ACTION,
        target_request_id: requestId,
      });
    },

    /**
     * Strip null/undefined values so the backend payload stays minimal.
     */
    cleanPayload(payload) {
      if (!payload || typeof payload !== 'object') {
        return {};
      }
      const cleaned = {};
      for (const [key, value] of Object.entries(payload)) {
        if (value === null || value === undefined) continue;
        cleaned[key] = value;
      }
      return cleaned;
    },

    send(message) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.messageQueue.push(message);
        return;
      }
      this.dispatchFrame(this.ws, message).catch((error) => {
        console.error('Failed to send WebSocket message:', error);
      });
    },

    /**
     * Internal — serialise and write one frame. Returns a promise so callers
     * can chain error handling; failures surface as a rejection rather than a
     * throw so the caller's try/catch shape stays simple.
     */
    async dispatchFrame(socket, message) {
      socket.send(JSON.stringify(message));
    },

    processMessageQueue() {
      // Drain serially, in the order the messages were queued.
      const flush = async () => {
        while (this.messageQueue.length > 0 && this.ws && this.ws.readyState === WebSocket.OPEN) {
          const message = this.messageQueue[0];
          try {
            await this.dispatchFrame(this.ws, message);
            this.messageQueue.shift();
          } catch (error) {
            console.error('Failed to flush queued message:', error);
            break;
          }
        }
      };
      flush().catch((error) => {
        console.error('processMessageQueue error:', error);
      });
    },

    // ---------------------------------------------------------------------
    // Network/visibility helpers
    // ---------------------------------------------------------------------

    setupNetworkHandlers() {
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden && this.state !== STATES.CONNECTED) {
          this.connect().catch(() => {});
        }
      });

      window.addEventListener('online', () => {
        if (this.state !== STATES.CONNECTED) {
          this.connect().catch(() => {});
        }
      });

      window.addEventListener('offline', () => {
        this.emit('offline');
      });
    },

    on(event, handler) {
      this.eventTarget.addEventListener(event, handler);
    },

    off(event, handler) {
      this.eventTarget.removeEventListener(event, handler);
    },

    emit(event, data = null) {
      this.eventTarget.dispatchEvent(new CustomEvent(event, { detail: data }));
    },

    isConnected() {
      return this.state === STATES.CONNECTED && this.ws && this.ws.readyState === WebSocket.OPEN;
    },

    /**
     * Pop the catalogue snapshot inlined into the most recent
     * `web_init` response (or `null` when `include_sessions` was not
     * requested). Single-use so the caller can not accidentally read
     * stale data after a reconnect.
     */
    consumeInitialSessions() {
      const sessions = this.initialSessions;
      this.initialSessions = null;
      return sessions;
    },

    getConnectionState() {
      return {
        state: this.state,
        connected: this.isConnected(),
        endpoint: this.dedicatedEndpoint,
        reconnectAttempts: this.reconnectAttempts,
        maxReconnectAttempts: this.maxReconnectAttempts,
        queueSize: this.messageQueue.length,
        pendingRequests: this.pendingRequests.size,
      };
    },

    // ---------------------------------------------------------------------
    // Domain methods (Telegram API)
    // ---------------------------------------------------------------------

    // Live updates (push channel) -----------------------------------------

    /**
     * Open a `subscribe_updates` listener for the given session. The
     * backend ref-counts listeners per session, so multiple calls with
     * the same `session_id` are cheap (and safe). The id is recorded
     * locally so the manager can replay subscriptions after a
     * reconnect without help from the consumer components.
     */
    subscribeUpdates(sessionId) {
      if (!sessionId) {
        return Promise.reject(new Error('subscribeUpdates requires session_id'));
      }
      const id = this.currentSessionId(sessionId);
      this.subscriptions.add(id);
      this.subscribing.add(id);
      return this.request(METHODS.SUBSCRIBE_UPDATES, { session_id: id })
        .finally(() => this.subscribing.delete(id));
    },

    /**
     * Drop a `subscribe_updates` listener. Pass a `session_id` string
     * (or `{ session_id }` object) to unsubscribe a single session, or
     * `{ all: true }` to drop every subscription owned by this client.
     * The backend tears the listener down once the last subscriber
     * disconnects; calling on a session this client never subscribed
     * to is harmless.
     */
    unsubscribeUpdates(target) {
      let payload;
      if (target && typeof target === 'object' && target.all === true) {
        payload = { all: true };
        this.subscriptions.clear();
      } else if (typeof target === 'string') {
        payload = { session_id: this.currentSessionId(target) };
        this.subscriptions.delete(payload.session_id);
      } else if (target && typeof target === 'object' && target.session_id) {
        payload = { session_id: this.currentSessionId(target.session_id) };
        this.subscriptions.delete(payload.session_id);
      } else {
        return Promise.reject(new Error('unsubscribeUpdates requires session_id or {all:true}'));
      }
      return this.request(METHODS.UNSUBSCRIBE_UPDATES, payload);
    },

    /**
     * Replay every active subscription against the freshly-opened
     * dedicated socket. The server reclaimed the previous connection's
     * sessions, so each replay normally renews its session on the way (see
     * `request`); a subscription whose session cannot be brought back is
     * dropped.
     */
    restoreSubscriptions() {
      if (!this.subscriptions.size) return;
      const sessions = [...this.subscriptions];
      sessions.forEach((sessionId) => {
        this.subscribeUpdates(sessionId).catch((error) => {
          this.subscriptions.delete(sessionId);
          console.warn(`web_subscribe_updates restore failed for ${sessionId}:`, error.message || error);
        });
      });
    },

    /**
     * Listener snapshot — one row per session with subscriber counts.
     */
    getUpdatesStatus() {
      return this.request(METHODS.GET_UPDATES_STATUS, {});
    },

    // Session catalogue (SQLite-backed) -----------------------------------

    /**
     * Fetch every catalogue entry. Catalogue rows hold metadata only —
     * `auth_key` blobs stay on disk in the `.session` file.
     */
    listSessions() {
      return this.request(METHODS.LIST_SESSIONS, {});
    },

    /**
     * Resolve a single catalogue entry by its uuid.
     */
    getSession(id) {
      if (!id) {
        return Promise.reject(new Error('getSession requires a catalogue id'));
      }
      return this.request(METHODS.GET_SESSION, { id });
    },

    /**
     * Insert a new catalogue entry. The backend validates `session_file`
     * against the filesystem; the row is *not* written when validation
     * rejects (see `VALIDATION_FAILED`). Relative paths resolve against
     * `modules/telegram/sessions/`.
     */
    createSession(payload) {
      if (!payload || !payload.name || !payload.session_file) {
        return Promise.reject(new Error('createSession requires name and session_file'));
      }
      return this.request(METHODS.CREATE_SESSION, payload);
    },

    /**
     * Patch a catalogue entry. Only fields named in `fields` are touched;
     * passing a new `session_file` re-runs filesystem validation.
     */
    updateSession(id, fields = {}) {
      if (!id) {
        return Promise.reject(new Error('updateSession requires a catalogue id'));
      }
      return this.request(METHODS.UPDATE_SESSION, { id, ...fields });
    },

    /**
     * Delete a catalogue entry. By default any running MTProto session
     * bound to the same file is also stopped (`stop_running: true`).
     */
    deleteSession(id, options = {}) {
      if (!id) {
        return Promise.reject(new Error('deleteSession requires a catalogue id'));
      }
      const payload = { id };
      if (options.stopRunning === false) payload.stop_running = false;
      return this.request(METHODS.DELETE_SESSION, payload);
    },

    /**
     * Filesystem-only validation for a `.session` file and the
     * accompanying `api_data` descriptor (inline object, inline JSON
     * string, or path). Does not write to the catalogue or touch
     * MTProto; useful for the launcher's "Validate before save".
     */
    validateSession(payload) {
      let body;
      if (typeof payload === 'string') {
        body = { session_file: payload };
      } else if (payload && typeof payload === 'object') {
        body = {};
        if (payload.session_file) body.session_file = payload.session_file;
        if (payload.api_data !== undefined) body.api_data = payload.api_data;
      }
      if (!body || !body.session_file) {
        return Promise.reject(new Error('validateSession requires session_file'));
      }
      return this.request(METHODS.VALIDATE_SESSION, body);
    },

    // Running MTProto sessions --------------------------------------------

    /**
     * Boot the MTProto connection for a catalogue entry. Reuses an
     * existing session if one is already running for the same file.
     * @param {object} payload
     *   - `id`               (required) catalogue uuid
     *   - `proxy_url`        (optional) one-shot proxy override
     *   - `proxy_type` / `proxy_host` / `proxy_port` /
     *     `proxy_username` / `proxy_password`  flattened proxy descriptor
     *   - `proxy`            (optional) full proxy dict alternative
     */
    startSession(payload) {
      if (!payload || !payload.id) {
        return Promise.reject(new Error('startSession requires a catalogue id'));
      }
      return this.request(METHODS.START_SESSION, payload);
    },

    /**
     * Stop a running session. `target` accepts either the runtime
     * `session_id` (string) or `{session_id}` / `{id}` (catalogue id).
     */
    stopSession(target) {
      let payload;
      if (typeof target === 'string') {
        payload = { session_id: target };
      } else if (target && typeof target === 'object') {
        if (target.session_id) payload = { session_id: target.session_id };
        else if (target.id) payload = { id: target.id };
      }
      if (!payload) {
        return Promise.reject(new Error('stopSession requires session_id or catalogue id'));
      }
      return this.request(METHODS.STOP_SESSION, payload);
    },

    /**
     * Snapshot of running MTProto sessions. Pass `{onlyMine: true}` to
     * narrow the result to sessions started by the calling web client.
     */
    getActiveSessions(options = {}) {
      const payload = {};
      if (options && options.onlyMine === true) payload.only_mine = true;
      return this.request(METHODS.GET_ACTIVE_SESSIONS, payload);
    },

    // Account & profile ---------------------------------------------------

    /**
     * Refresh the dynamic display fields (`username`, `first_name`,
     * `phone`, `is_premium`, ...) against the running MTProto session.
     * When a catalogue `id` is supplied the result is also persisted
     * back to the catalogue row.
     *
     * Accepts a runtime `session_id` string for backwards-compat, or
     * an `{id?, session_id?}` object — at least one is required.
     */
    getAccountInfo(target) {
      let payload;
      if (typeof target === 'string') {
        payload = { session_id: target };
      } else if (target && typeof target === 'object') {
        payload = {};
        if (target.id) payload.id = target.id;
        if (target.session_id) payload.session_id = target.session_id;
      }
      if (!payload || (!payload.id && !payload.session_id)) {
        return Promise.reject(new Error('getAccountInfo requires id or session_id'));
      }
      return this.request(METHODS.GET_ACCOUNT_INFO, payload);
    },

    editProfile(sessionId, fields = {}) {
      return this.request(METHODS.EDIT_PROFILE, { session_id: sessionId, ...fields });
    },

    /**
     * Probe whether a public username is available for the calling
     * account. Wraps `account.checkUsername` server-side; intended
     * for pre-flight UX checks (live "available / taken" feedback).
     */
    checkUserUsername(sessionId, username, options = {}) {
      return this.request(
        METHODS.CHECK_USER_USERNAME,
        { session_id: sessionId, username },
        options
      );
    },

    changePrivacy(sessionId, key, value) {
      return this.request(METHODS.CHANGE_PRIVACY, { session_id: sessionId, key, value });
    },

    getPrivacySettings(sessionId, key = 'all') {
      return this.request(METHODS.GET_PRIVACY_SETTINGS, { session_id: sessionId, key });
    },

    // Dialogs / entities --------------------------------------------------

    /**
     * `get_dialogs` request wrapper.
     *
     * Pagination follows the official client's "load more" path: the
     * caller plugs the previous response's `next_offset` triple
     * (`offset_date` + `offset_id` + `offset_peer`) straight back into
     * the next request to fetch the following slice. Omitting it
     * returns the head of the list.
     *
     * `folder_id` is the *server-side* archive flag (`0` = main,
     * `1` = archive); user-defined chat folders surfaced by
     * `get_dialog_filters` are unrelated and applied client-side.
     */
    getDialogs(sessionId, options = {}) {
      const payload = {
        session_id: sessionId,
        limit: options.limit || CONSTANTS.UI.DIALOG_LOAD_LIMIT,
      };
      if (options.folder_id !== undefined) payload.folder_id = options.folder_id;
      else if (options.archived) payload.folder_id = 1;
      if (options.pinned_only) payload.pinned_only = true;
      if (options.offset_date && options.offset_date > 0) {
        payload.offset_date = options.offset_date;
      }
      if (options.offset_id && options.offset_id > 0) {
        payload.offset_id = options.offset_id;
      }
      if (options.offset_peer && typeof options.offset_peer === 'object') {
        payload.offset_peer = options.offset_peer;
      }
      return this.request(METHODS.GET_DIALOGS, payload);
    },

    /**
     * `get_dialog_filters` — fetch the account's user-defined chat
     * folders (the tabs the official client renders above the dialog
     * list). Returns the raw filters array; the caller is responsible
     * for filtering dialogs client-side based on the spec.
     */
    getDialogFilters(sessionId) {
      return this.request(METHODS.GET_DIALOG_FILTERS, { session_id: sessionId });
    },

    /**
     * `get_peer_dialogs` — fetch dialog state (last_message, unread
     * counters, read marks, peer metadata) for an explicit set of
     * peers. Backed by `messages.getPeerDialogs` server-side.
     *
     * Used by the folder-filter system: a filter's `include_peers` /
     * `pinned_peers` may reference peers buried below the
     * `get_dialogs` head, and the only way to surface them is to
     * resolve their dialog state directly. Hard-capped at 100 peers
     * server-side; chunk longer requests at the call site.
     *
     * `targets` accepts the same union the backend documents:
     *   - bare numeric / string ids (`12345`, `"@username"`, `"me"`)
     *   - peer descriptors (`{peer_type, peer_id, access_hash}`)
     *   - URLs (`https://t.me/...`)
     *   - phone numbers (`+790...`)
     *
     * Set `backfill_missing: false` for hot paths where the top
     * message preview isn't required (e.g. unread-counter probe).
     */
    getPeerDialogs(sessionId, targets, options = {}) {
      const list = Array.isArray(targets) ? targets : [targets];
      const payload = {
        session_id: sessionId,
        targets: list,
      };
      if (options.backfill_missing === false) payload.backfill_missing = false;
      return this.request(METHODS.GET_PEER_DIALOGS, payload);
    },

    searchEntities(sessionId, query, limit = 20) {
      return this.request(METHODS.SEARCH_ENTITIES, {
        session_id: sessionId,
        query,
        limit,
      });
    },

    /**
     * `get_top_peers` — fetch the account's frequently-contacted peers
     * for one or more rating categories. Backed by
     * `contacts.getTopPeers` server-side. The forward picker calls this
     * with `forward_users` + `forward_chats` so the server applies the
     * same ranking the official client uses for the "send to..." sheet.
     *
     * `hash` defaults to `0` (no client cache); the backend returns
     * `contacts.topPeers` (or `contacts.topPeersNotModified` when the
     * hash matches — the caller can treat that as "no change").
     */
    getTopPeers(sessionId, options = {}) {
      const payload = {
        session_id: sessionId,
        offset: options.offset != null ? options.offset : 0,
        limit: options.limit != null ? options.limit : 50,
        hash: options.hash != null ? options.hash : 0,
      };
      if (Array.isArray(options.categories) && options.categories.length) {
        payload.categories = options.categories;
      }
      return this.request(METHODS.GET_TOP_PEERS, payload);
    },

    /**
     * Resolve and describe a Telegram entity. When the caller already
     * knows the indicator kind, prefer the explicit form (`{id, phone,
     * username, name, url}`) — it skips backend auto-detection. A
     * bare numeric / numeric-string `target` is auto-promoted to `id`
     * so existing peer-id call sites stay on the fast path.
     */
    getEntityInfo(sessionId, target, options = {}) {
      const payload = { session_id: sessionId };
      if (options && typeof options === 'object') {
        for (const key of ['id', 'phone', 'username', 'name', 'url']) {
          if (options[key] != null && options[key] !== '') payload[key] = options[key];
        }
      }
      if (!payload.id && !payload.phone && !payload.username && !payload.name && !payload.url) {
        if (typeof target === 'number' && Number.isFinite(target)) {
          payload.id = target;
        } else if (typeof target === 'string' && /^-?\d+$/.test(target.trim())) {
          payload.id = target.trim();
        } else if (target != null) {
          payload.target = target;
        }
      }
      return this.request(METHODS.GET_ENTITY_INFO, payload);
    },

    parseUsers(sessionId, target, options = {}) {
      return this.request(METHODS.PARSE_USERS, {
        session_id: sessionId,
        target,
        limit: options.limit || 200,
        offset: options.offset || 0,
      });
    },

    joinTarget(sessionId, target) {
      return this.request(METHODS.JOIN_TARGET, {
        session_id: sessionId,
        target,
      });
    },

    leaveTarget(sessionId, target) {
      return this.request(METHODS.LEAVE_TARGET, {
        session_id: sessionId,
        target,
      });
    },

    deleteChat(sessionId, target, revoke = false) {
      return this.request(METHODS.DELETE_CHAT, {
        session_id: sessionId,
        target,
        revoke,
      });
    },

    renameEntity(sessionId, target, newTitle) {
      return this.request(METHODS.RENAME_ENTITY, {
        session_id: sessionId,
        target,
        new_title: newTitle,
      });
    },

    removeEntity(sessionId, target) {
      return this.request(METHODS.REMOVE_ENTITY, {
        session_id: sessionId,
        target,
      });
    },

    createChannel(sessionId, options = {}) {
      return this.request(METHODS.CREATE_CHANNEL, {
        session_id: sessionId,
        ...options,
      });
    },

    createGroup(sessionId, options = {}) {
      return this.request(METHODS.CREATE_GROUP, {
        session_id: sessionId,
        ...options,
      });
    },

    // Messaging -----------------------------------------------------------

    /**
     * `parse_messages` request wrapper.
     *
     * Anchors (mutually combinable):
     *   - `offset_id`   — start strictly *before* this message id (0 = newest).
     *   - `offset_date` — same, but anchored on a Unix timestamp.
     *   - `add_offset`  — skip N relative to the anchor; negative values
     *                     fetch *forward* (newer), useful for centring a
     *                     slice around a known message (jump-to-reply).
     *   - `min_id` / `max_id` — clamp the returned range; 0 = unbounded.
     *
     * Toggles:
     *   - `mark_read`          — also mark dialog as read.
     *   - `enrich_replies`     — attach reply previews (default true).
     *                            Pass `false` for latency-sensitive polling.
     *   - `include_read_marks` — fetch dialog state and attach `read`
     *                            flags (default true). Pass `false` to
     *                            skip the extra RPC for fast paths.
     */
    parseMessages(sessionId, target, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        limit: options.limit || CONSTANTS.UI.MESSAGE_LOAD_LIMIT,
      };
      if (options.offset_id && options.offset_id > 0) payload.offset_id = options.offset_id;
      if (options.min_id && options.min_id > 0) payload.min_id = options.min_id;
      if (options.max_id && options.max_id > 0) payload.max_id = options.max_id;
      if (options.offset_date && options.offset_date > 0) payload.offset_date = options.offset_date;
      // `add_offset` is a signed integer — guard against `null`/`undefined`
      // explicitly so a legitimate `0` doesn't get dropped, and so callers
      // can pass negatives to fetch a forward window.
      if (typeof options.add_offset === 'number' && Number.isFinite(options.add_offset) && options.add_offset !== 0) {
        payload.add_offset = options.add_offset;
      }
      if (options.mark_read !== undefined) payload.mark_read = !!options.mark_read;
      if (options.enrich_replies !== undefined) payload.enrich_replies = !!options.enrich_replies;
      if (options.include_read_marks !== undefined) payload.include_read_marks = !!options.include_read_marks;
      return this.request(METHODS.PARSE_MESSAGES, payload);
    },

    sendMessage(sessionId, target, message = {}) {
      const payload = {
        session_id: sessionId,
        target,
      };
      if (message.text !== undefined) payload.text = message.text;
      if (message.mode) payload.mode = message.mode;
      if (message.html !== undefined) payload.html = message.html;
      if (message.disable_inline !== undefined) payload.disable_inline = message.disable_inline;
      if (message.content) payload.content = message.content;
      if (message.reply_to !== undefined) payload.reply_to = message.reply_to;
      return this.request(METHODS.SEND_MESSAGE, payload);
    },

    // Comments ------------------------------------------------------------

    /**
     * Describe the comment thread under a channel post: the thread root,
     * its counters and read marks, the discussion group and whether this
     * account can comment there (`access`). A post without comments
     * rejects with `COMMENTS_DISABLED`.
     */
    getDiscussion(sessionId, target, msgId) {
      return this.request(METHODS.GET_DISCUSSION, {
        session_id: sessionId,
        target,
        msg_id: msgId,
      });
    },

    /**
     * One page of comments under a channel post. Anchors mirror
     * `parseMessages`: `offset_id` (page ends before it), `add_offset`
     * (negative reads forward), `min_id` / `max_id` clamps.
     */
    getReplies(sessionId, target, msgId, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        msg_id: msgId,
        limit: options.limit || CONSTANTS.COMMENTS.PAGE_LIMIT,
      };
      if (options.offset_id && options.offset_id > 0) payload.offset_id = options.offset_id;
      if (options.min_id && options.min_id > 0) payload.min_id = options.min_id;
      if (options.max_id && options.max_id > 0) payload.max_id = options.max_id;
      if (typeof options.add_offset === 'number' && Number.isFinite(options.add_offset) && options.add_offset !== 0) {
        payload.add_offset = options.add_offset;
      }
      if (options.enrich_replies !== undefined) payload.enrich_replies = !!options.enrich_replies;
      return this.request(METHODS.GET_REPLIES, payload);
    },

    /**
     * Post a comment under a channel post. `options.reply_to_msg_id`
     * answers a specific comment of the thread instead of the post.
     */
    sendComment(sessionId, target, msgId, text, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        msg_id: msgId,
        text,
      };
      if (options.reply_to_msg_id) payload.reply_to_msg_id = options.reply_to_msg_id;
      if (options.html !== undefined) payload.html = !!options.html;
      if (options.content) payload.content = options.content;
      return this.request(METHODS.SEND_COMMENT, payload, { timeout: CONSTANTS.COMMENTS.SEND_TIMEOUT });
    },

    /**
     * Mark the comments under a post read up to `readMaxId` (a comment
     * id), which clears the unread mark on the post on every device.
     */
    readDiscussion(sessionId, target, msgId, readMaxId) {
      return this.request(METHODS.READ_DISCUSSION, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        read_max_id: readMaxId,
      });
    },

    /**
     * Current views / forwards / comment counters of channel posts. Read
     * without counting a view, unless `options.increment` — the account
     * has seen these posts and each gets its view counted.
     */
    getMessagesViews(sessionId, target, msgIds, options = {}) {
      return this.request(METHODS.GET_MESSAGES_VIEWS, {
        session_id: sessionId,
        target,
        msg_ids: msgIds,
        increment: options.increment === true,
      });
    },

    replyMessage(sessionId, target, msgId, text, options = {}) {
      return this.request(METHODS.REPLY_MESSAGE, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        text,
        ...options,
      });
    },

    editMessage(sessionId, target, msgId, text, options = {}) {
      return this.request(METHODS.EDIT_MESSAGE, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        text,
        html: options.html,
        no_webpage: options.no_webpage,
      });
    },

    /**
     * Delete one or more messages. Pass an `msg_ids` array for a bulk
     * delete or `msg_id` for a single delete.
     */
    deleteMessage(sessionId, target, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        revoke: options.revoke !== false,
      };
      if (Array.isArray(options.msg_ids)) {
        payload.msg_ids = options.msg_ids;
      } else if (options.msg_id != null) {
        payload.msg_id = options.msg_id;
      }
      return this.request(METHODS.DELETE_MESSAGE, payload);
    },

    /**
     * Pin a message in the chat. `silent` defaults to `true` (no
     * service notification), matching API.md.
     */
    pinMessage(sessionId, target, msgId, options = {}) {
      return this.request(METHODS.PIN_MESSAGE, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        silent: options.silent !== false,
        pm_oneside: options.pm_oneside === true,
      });
    },

    /**
     * Unpin a single message (with `msg_id`) or every pinned message
     * in the chat (`unpin_all=true`).
     */
    unpinMessage(sessionId, target, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        silent: options.silent !== false,
        pm_oneside: options.pm_oneside === true,
      };
      if (options.unpin_all) {
        payload.unpin_all = true;
      } else if (options.msg_id != null) {
        payload.msg_id = options.msg_id;
      }
      return this.request(METHODS.UNPIN_MESSAGE, payload);
    },

    /**
     * Server-side search inside a single chat / channel / group.
     * Mirrors API.md's `search_messages` action.
     */
    searchMessages(sessionId, target, options = {}) {
      const payload = {
        session_id: sessionId,
        target,
        query: options.query || '',
        limit: Math.max(1, Math.min(100, options.limit || 20)),
      };
      if (options.offset_id) payload.offset_id = options.offset_id;
      if (options.add_offset) payload.add_offset = options.add_offset;
      if (options.min_date) payload.min_date = options.min_date;
      if (options.max_date) payload.max_date = options.max_date;
      if (options.min_id) payload.min_id = options.min_id;
      if (options.max_id) payload.max_id = options.max_id;
      if (options.filter) payload.filter = options.filter;
      if (Array.isArray(options.keywords) && options.keywords.length) {
        payload.keywords = options.keywords;
      }
      return this.request(METHODS.SEARCH_MESSAGES, payload);
    },

    forwardMessage(sessionId, source, destination, msgId, options = {}) {
      const payload = {
        session_id: sessionId,
        source,
        destination,
        silent: !!options.silent,
        drop_author: !!options.drop_author,
      };
      if (Array.isArray(msgId)) {
        payload.msg_ids = msgId;
      } else {
        payload.msg_id = msgId;
      }
      return this.request(METHODS.FORWARD_MESSAGE, payload);
    },

    /**
     * Set or replace the calling account's reaction on a message.
     * Pass `emoji = ''` (or `null`) to clear the reaction.
     */
    sendReaction(sessionId, target, msgId, emoji, options = {}) {
      return this.request(METHODS.SEND_REACTION, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        emoji: emoji == null ? '' : emoji,
        custom_emoji_id: options.custom_emoji_id || 0,
        big: !!options.big,
      });
    },

    viewMessages(sessionId, target, limit = 20) {
      return this.request(METHODS.VIEW_MESSAGES, {
        session_id: sessionId,
        target,
        limit,
      });
    },

    /**
     * Mark the chat read up to `maxId` — the newest message the user has
     * seen — or the whole history when `maxId` is omitted.
     */
    readHistory(sessionId, target, maxId) {
      const payload = { session_id: sessionId, target };
      if (Number.isFinite(Number(maxId)) && Number(maxId) > 0) payload.max_id = Number(maxId);
      return this.request(METHODS.READ_HISTORY, payload);
    },

    setTyping(sessionId, target) {
      return this.request(METHODS.SET_TYPING, {
        session_id: sessionId,
        target,
      });
    },

    // Contacts / users ---------------------------------------------------

    addContact(sessionId, options = {}) {
      return this.request(METHODS.ADD_CONTACT, {
        session_id: sessionId,
        ...options,
      });
    },

    blockUser(sessionId, target) {
      return this.request(METHODS.BLOCK_USER, {
        session_id: sessionId,
        target,
      });
    },

    unblockUser(sessionId, target) {
      return this.request(METHODS.UNBLOCK_USER, {
        session_id: sessionId,
        target,
      });
    },

    // Bots ---------------------------------------------------------------

    startBot(sessionId, target, startParam) {
      return this.request(METHODS.START_BOT, {
        session_id: sessionId,
        target,
        start_param: startParam,
      });
    },

    getBotButtons(sessionId, target, msgId = 0, limit = 10) {
      return this.request(METHODS.GET_BOT_BUTTONS, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        limit,
      });
    },

    /**
     * Press a bot button. A callback / game press answers with the bot's
     * reply under `answer` ({message, alert, url, cache_time}); it waits for
     * the bot itself, hence the longer budget.
     */
    clickButton(sessionId, target, msgId, options = {}) {
      return this.request(METHODS.CLICK_BUTTON, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        button_text: options.button_text || '',
        button_index: options.button_index !== undefined ? options.button_index : -1,
        button_data: options.button_data || '',
        game: options.game === true ? true : undefined,
        password: options.password || undefined,
      }, { timeout: CONSTANTS.BOTS.CALLBACK_TIMEOUT });
    },

    /**
     * A bot's inline results for `options.query` in chat `options.target`
     * (`options.offset` pages on).
     */
    getInlineResults(sessionId, options = {}) {
      return this.request(METHODS.GET_INLINE_RESULTS, {
        session_id: sessionId,
        bot: options.bot,
        target: options.target,
        query: options.query || '',
        offset: options.offset || undefined,
      }, { timeout: CONSTANTS.BOTS.CALLBACK_TIMEOUT });
    },

    /** Send an inline result the user picked to chat `target`. */
    sendInlineResult(sessionId, target, queryId, resultId, options = {}) {
      return this.request(METHODS.SEND_INLINE_RESULT, {
        session_id: sessionId,
        target,
        query_id: queryId,
        result_id: resultId,
        reply_to: options.replyTo || undefined,
      });
    },

    /** Send the account's own contact card (a `request_phone` button). */
    sharePhone(sessionId, target, options = {}) {
      return this.request(METHODS.SHARE_PHONE, {
        session_id: sessionId,
        target,
        reply_to: options.replyTo || undefined,
      });
    },

    /** Send a location (a `request_geo` button). */
    sendLocation(sessionId, target, location, options = {}) {
      return this.request(METHODS.SEND_LOCATION, {
        session_id: sessionId,
        target,
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy || undefined,
        reply_to: options.replyTo || undefined,
      });
    },

    /** Hand the bot the chats picked for a `request_peer` button. */
    sendRequestedPeers(sessionId, target, msgId, buttonId, peers) {
      return this.request(METHODS.SEND_REQUESTED_PEERS, {
        session_id: sessionId,
        target,
        msg_id: msgId,
        button_id: buttonId,
        peers,
      });
    },

    // Media download / cache --------------------------------------------

    /**
     * Resolve a media descriptor into a same-origin HTTP URL.
     *
     * The call is metadata-only and returns immediately — the
     * backend mints a `cache_key`, registers a lazy Range proxy and
     * answers with `{cache_key, media_url, total_size, mime, ...}`.
     * No Telegram bytes are fetched until the browser issues a
     * `Range:` against `media_url`; then the proxy pulls the
     * requested slab plus a small read-ahead and streams it back.
     *
     * Tiny preview thumbs (≤ 64 KB) are eagerly inlined as base64 by
     * the backend itself; the response carries both the URL and the
     * inline `data` field so the consumer can paint without an
     * extra round-trip.
     *
     * @param {string} sessionId
     * @param {object} options
     *   - `media`         — pre-parsed media descriptor (preferred).
     *   - `target`,`msgId`,`mediaIndex` — fallback when `media` is omitted.
     *   - `thumbSize`     — `preview`/`small`/`medium`/`large`/`huge`/`full` (default `full`).
     */
    downloadMedia(sessionId, options = {}) {
      const payload = { session_id: sessionId };
      if (options.media) payload.media = options.media;
      if (options.target) payload.target = options.target;
      if (options.msgId != null) payload.msg_id = options.msgId;
      if (options.mediaIndex != null) payload.media_index = options.mediaIndex;
      if (options.thumbSize) payload.thumb_size = options.thumbSize;
      return this.request(METHODS.DOWNLOAD_MEDIA, payload, {
        timeout: CONSTANTS.WEBSOCKET.DOWNLOAD_TIMEOUT,
      });
    },

    /**
     * Mark a streaming `cache_key` as abandoned. Stops any active
     * Telegram read iterators, terminates in-flight HTTP Range
     * responses for that key (browser sees the connection close)
     * and frees the per-DC worker. The cache file on disk is left
     * in place for LRU reuse.
     *
     * Used when a media tile scrolls off-screen, the lightbox is
     * closed mid-stream, or the user navigates to a different chat.
     * Safe to call on already-completed or unknown keys (the
     * backend returns `cancelled: false, found: false` without
     * raising).
     */
    cancelDownload(cacheKey) {
      if (!cacheKey) return Promise.resolve(null);
      return this.request(METHODS.CANCEL_DOWNLOAD, { cache_key: cacheKey });
    },

    /**
     * Inspect the on-disk caches.
     */
    getCacheInfo(detailed = false) {
      return this.request(METHODS.GET_CACHE_INFO, { detailed: !!detailed });
    },

    /**
     * Wipe cached files. Defaults to `downloads`. Pass `keys` to
     * remove specific cache entries instead of the whole bucket.
     */
    clearCache(options = {}) {
      const payload = { kind: options.kind || 'downloads' };
      if (Array.isArray(options.keys) && options.keys.length) {
        payload.keys = options.keys;
      }
      return this.request(METHODS.CLEAR_CACHE, payload);
    },

    /**
     * Aggregate module snapshot — catalogue size, live sessions, updates
     * registry, dedicated client servers.
     */
    getStatistics() {
      return this.request(METHODS.GET_STATISTICS, {});
    },

    /**
     * Persist a media item to a user-visible location on disk via
     * the backend's `save_to_disk` action. Distinct from the
     * download cache — this one writes to the user's library.
     */
    saveToDisk(sessionId, options = {}) {
      const payload = { session_id: sessionId };
      if (options.media) payload.media = options.media;
      if (options.target) payload.target = options.target;
      if (options.msgId != null) payload.msg_id = options.msgId;
      if (options.mediaIndex != null) payload.media_index = options.mediaIndex;
      if (options.cacheKey) payload.cache_key = options.cacheKey;
      if (options.path) payload.path = options.path;
      if (options.fileName) payload.file_name = options.fileName;
      if (options.overwrite !== undefined) payload.overwrite = !!options.overwrite;
      return this.request(METHODS.SAVE_TO_DISK, payload, {
        timeout: CONSTANTS.WEBSOCKET.DOWNLOAD_TIMEOUT,
      });
    },

    // ---------------------------------------------------------------------
    // Speech to text
    // ---------------------------------------------------------------------

    /**
     * The language packs and how far each of them is: `{available, packs:
     * [{id, state, size, received, languages, ...}]}`. The three changes
     * below answer the same.
     */
    speechStatus() {
      return this.request(METHODS.SPEECH_STATUS);
    },

    speechDownload(pack) {
      return this.request(METHODS.SPEECH_DOWNLOAD, { pack });
    },

    speechPause(pack) {
      return this.request(METHODS.SPEECH_PAUSE, { pack });
    },

    speechRemove(pack) {
      return this.request(METHODS.SPEECH_REMOVE, { pack });
    },

    /**
     * One piece of sound to text.
     *
     * @param {{pack: string, sound: string, language?: string, job?: string}}
     *   piece - `sound`: base64 of 16-bit mono samples at 16 kHz; `job`: a
     *   name to stop it by.
     * @returns {Promise<{text: string}>}
     */
    speechRecognize(piece, options = {}) {
      return this.request(METHODS.SPEECH_RECOGNIZE, piece, options);
    },

    speechStop(job) {
      return this.request(METHODS.SPEECH_STOP, { job });
    },

    // ---------------------------------------------------------------------
    // Cleanup
    // ---------------------------------------------------------------------

    destroy() {
      this.disconnect();
      this.messageQueue = [];

      if (CONSTANTS.APP.DEBUG) {
        console.log('🔌 WebSocket Manager destroyed');
      }
    },
  };

  manager.init();
  return manager;
})();
