/**
 * Messenger - Error Presenter
 *
 * Turns any thrown value into a normalised, human-facing descriptor.
 * This is the single place that decides *what* a failure means; the UI
 * layer (`StateView`, `Banner`, `Toast`) only decides how that meaning
 * is drawn.
 *
 * A descriptor is a plain object:
 *
 *   {
 *     kind,           // machine-readable class of failure (see KINDS)
 *     severity,       // 'error' | 'warning' — drives the visual tone
 *     titleKey,       // i18n key for the headline
 *     descriptionKey, // i18n key for the one-line explanation
 *     params,         // i18n interpolation params for both strings
 *     icon,           // icon name for the surface, null for the default
 *     code,           // stable error code when one could be resolved
 *     detail,         // raw technical text, shown behind a disclosure
 *     retryAfter,     // seconds to wait before retrying, when known
 *     retryable       // whether re-running the same action can succeed
 *   }
 *
 * Usage:
 *   const info = ErrorPresenter.describe(error, { action: 'get_dialogs' });
 *   StateView.error(host, info);
 *   Toast.fromError(error, { action: 'get_dialogs' });
 */
const ErrorPresenter = (function () {
  const KINDS = {
    TIMEOUT: 'timeout',
    CONNECTION: 'connection',
    AUTH: 'auth',
    SESSION_CONFLICT: 'session_conflict',
    SESSION_IN_USE: 'session_in_use',
    PROXY: 'proxy',
    RATE_LIMIT: 'rate_limit',
    PERMISSION: 'permission',
    NOT_FOUND: 'not_found',
    VALIDATION: 'validation',
    SERVER: 'server',
    CANCELLED: 'cancelled',
    UNKNOWN: 'unknown',
  };

  /**
   * Presentation profile per kind. `retryable` gates the retry action a
   * caller may attach: a flood wait or a permission denial does not get
   * better by pressing a button, so those states offer no retry.
   *
   * `icon` names a glyph from the shared feedback icon set when the
   * variant's default (a cross or a triangle) would say less than a
   * specific one — a padlock for a permission wall, a dead link for a
   * dropped socket.
   */
  const PROFILES = {
    [KINDS.TIMEOUT]: {
      severity: 'warning',
      titleKey: 'errors.timeout_title',
      descriptionKey: 'errors.timeout_description',
      icon: 'clock',
      retryable: true,
    },
    [KINDS.CONNECTION]: {
      severity: 'warning',
      titleKey: 'errors.connection_title',
      descriptionKey: 'errors.connection_description',
      icon: 'offline',
      retryable: true,
    },
    [KINDS.AUTH]: {
      severity: 'error',
      titleKey: 'errors.auth_title',
      descriptionKey: 'errors.auth_description',
      icon: 'lock',
      retryable: false,
    },
    [KINDS.SESSION_CONFLICT]: {
      severity: 'error',
      titleKey: 'errors.session_conflict_title',
      descriptionKey: 'errors.session_conflict_description',
      icon: 'lock',
      retryable: false,
    },
    // The account is fine — another program on this machine has it open,
    // and the server refused a second connection rather than let Telegram
    // revoke the session. Closing it there makes a retry succeed.
    [KINDS.SESSION_IN_USE]: {
      severity: 'warning',
      titleKey: 'errors.session_in_use_title',
      descriptionKey: 'errors.session_in_use_description',
      icon: 'lock',
      retryable: true,
    },
    // The account's proxy would not open the connection to Telegram. The
    // server already retried the refusals that pass on their own; one it
    // reports as lasting (`transient: false`) needs the proxy settings
    // changed and gets its own sentence, without a retry (see `describe`).
    [KINDS.PROXY]: {
      severity: 'warning',
      titleKey: 'errors.proxy_title',
      descriptionKey: 'errors.proxy_description',
      icon: 'offline',
      retryable: true,
    },
    [KINDS.RATE_LIMIT]: {
      severity: 'warning',
      titleKey: 'errors.rate_limit_title',
      descriptionKey: 'errors.rate_limit_description',
      icon: 'clock',
      retryable: false,
    },
    [KINDS.PERMISSION]: {
      severity: 'warning',
      titleKey: 'errors.permission_title',
      descriptionKey: 'errors.permission_description',
      icon: 'lock',
      retryable: false,
    },
    [KINDS.NOT_FOUND]: {
      severity: 'warning',
      titleKey: 'errors.not_found_title',
      descriptionKey: 'errors.not_found_description',
      icon: 'search',
      retryable: false,
    },
    [KINDS.VALIDATION]: {
      severity: 'warning',
      titleKey: 'errors.validation_title',
      descriptionKey: 'errors.validation_description',
      icon: null,
      retryable: false,
    },
    [KINDS.SERVER]: {
      severity: 'error',
      titleKey: 'errors.server_title',
      descriptionKey: 'errors.server_description',
      icon: null,
      retryable: true,
    },
    [KINDS.CANCELLED]: {
      severity: 'warning',
      titleKey: 'errors.cancelled_title',
      descriptionKey: 'errors.cancelled_description',
      icon: null,
      retryable: true,
    },
    [KINDS.UNKNOWN]: {
      severity: 'error',
      titleKey: 'errors.unknown_title',
      descriptionKey: 'errors.unknown_description',
      icon: null,
      retryable: true,
    },
  };

  /**
   * Exact backend / transport codes mapped onto kinds. Only codes whose
   * meaning is not derivable from their name live here — everything else
   * is covered by `CODE_FAMILIES` below, so a code the backend adds
   * tomorrow still lands on a sensible state instead of a raw string.
   */
  const CODE_KINDS = {
    REQUEST_TIMEOUT: KINDS.TIMEOUT,
    TIMEOUT: KINDS.TIMEOUT,

    CONNECTION_LOST: KINDS.CONNECTION,
    CONNECT_FAILED: KINDS.CONNECTION,
    NETWORK_ERROR: KINDS.CONNECTION,
    SERVER_START_FAILED: KINDS.CONNECTION,
    STREAM_SERVER_DOWN: KINDS.CONNECTION,
    NO_FREE_PORT: KINDS.CONNECTION,

    AUTH_KEY_INVALID: KINDS.AUTH,
    AUTH_KEY_UNREGISTERED: KINDS.AUTH,
    SESSION_PASSWORD_NEEDED: KINDS.AUTH,
    SESSION_REVOKED: KINDS.AUTH,
    SESSION_EXPIRED: KINDS.AUTH,
    USER_DEACTIVATED: KINDS.AUTH,
    USER_DEACTIVATED_BAN: KINDS.AUTH,
    PHONE_NUMBER_BANNED: KINDS.AUTH,
    SESSION_NOT_FOUND: KINDS.AUTH,
    NO_SESSION: KINDS.AUTH,
    SESSION_START_FAILED: KINDS.AUTH,
    START_SESSION_ERROR: KINDS.AUTH,

    AUTH_KEY_DUPLICATED: KINDS.SESSION_CONFLICT,
    SESSION_IN_USE: KINDS.SESSION_IN_USE,

    PROXY_ERROR: KINDS.PROXY,

    SLOWMODE_WAIT: KINDS.RATE_LIMIT,
    TAKEOUT_INIT_DELAY: KINDS.RATE_LIMIT,

    CHANNEL_PRIVATE: KINDS.PERMISSION,
    USER_PRIVACY_RESTRICTED: KINDS.PERMISSION,
    PRIVACY_PREMIUM_REQUIRED: KINDS.PERMISSION,
    PREMIUM_ACCOUNT_REQUIRED: KINDS.PERMISSION,
    USER_IS_BLOCKED: KINDS.PERMISSION,
    YOU_BLOCKED_USER: KINDS.PERMISSION,
    USER_BANNED_IN_CHANNEL: KINDS.PERMISSION,
    CHAT_RESTRICTED: KINDS.PERMISSION,

    FILE_NOT_FOUND: KINDS.NOT_FOUND,
    MESSAGE_NOT_FOUND: KINDS.NOT_FOUND,
    USERNAME_NOT_OCCUPIED: KINDS.NOT_FOUND,
    INVITE_HASH_EXPIRED: KINDS.NOT_FOUND,
    INPUT_USER_DEACTIVATED: KINDS.NOT_FOUND,

    MESSAGE_NOT_MODIFIED: KINDS.VALIDATION,
    MESSAGE_EDIT_TIME_EXPIRED: KINDS.VALIDATION,
    MESSAGE_EMPTY: KINDS.VALIDATION,
    EMPTY_MESSAGE: KINDS.VALIDATION,
    LOOKUP_REQUIRED: KINDS.VALIDATION,
    TARGET_REQUIRED: KINDS.VALIDATION,

    ACTION_CANCELLED: KINDS.CANCELLED,

    ACTION_FAILED: KINDS.SERVER,
    TELEGRAM_ACTION_ERROR: KINDS.SERVER,
    EXECUTE_ERROR: KINDS.SERVER,
    HANDLER_ERROR: KINDS.SERVER,
    UNKNOWN_ACTION: KINDS.SERVER,
    INTERNAL_ERROR: KINDS.SERVER,
  };

  /**
   * Shape-based classification for codes absent from the exact table.
   * The backend's RPC catalogue holds several hundred codes that follow
   * a small number of naming conventions, so matching the convention
   * covers far more ground than enumerating the catalogue — and keeps
   * covering it as the catalogue grows.
   *
   * Order matters: the first match wins, so the narrow patterns
   * (`FLOOD_WAIT_30`) precede the broad ones (`*_INVALID`).
   */
  const CODE_FAMILIES = [
    { kind: KINDS.RATE_LIMIT, pattern: /^(FLOOD|SLOWMODE|TAKEOUT)_/ },
    { kind: KINDS.AUTH, pattern: /^(AUTH|SESSION|PHONE_CODE|PHONE_NUMBER|PASSWORD|TWO_FA)_/ },
    { kind: KINDS.PERMISSION, pattern: /(FORBIDDEN|_RESTRICTED|_BANNED|_PRIVACY_|ADMIN_REQUIRED|_PROTECTED)/ },
    { kind: KINDS.NOT_FOUND, pattern: /(_NOT_FOUND|_NOT_OCCUPIED|_EXPIRED|_DELETED|_UNOCCUPIED)$/ },
    { kind: KINDS.VALIDATION, pattern: /(_INVALID|_TOO_LONG|_TOO_MUCH|_TOO_SHORT|_EMPTY|_REQUIRED|_DUPLICATE|_UNSUPPORTED)$/ },
    { kind: KINDS.VALIDATION, pattern: /^(MISSING|INVALID|VALIDATION)_/ },
    { kind: KINDS.CONNECTION, pattern: /^(CONNECTION|NETWORK|SOCKET|TRANSPORT)_/ },
  ];

  /**
   * Fallback classification for errors that reach us without a code —
   * DOM exceptions, transport failures raised before the protocol layer
   * had a chance to attach one, third-party library rejections.
   */
  const MESSAGE_PATTERNS = [
    { kind: KINDS.TIMEOUT, pattern: /\btimeout\b|\btimed out\b/i },
    { kind: KINDS.CANCELLED, pattern: /\baborted\b|\bcancelled\b|\bcanceled\b/i },
    { kind: KINDS.PROXY, pattern: /\bsocks\b|\bproxy\b/i },
    { kind: KINDS.CONNECTION, pattern: /websocket|network|offline|disconnect|connection (closed|lost|refused)|failed to fetch/i },
    { kind: KINDS.RATE_LIMIT, pattern: /flood|too many requests|rate limit/i },
    { kind: KINDS.AUTH, pattern: /unauthor|auth key|session (expired|revoked)/i },
    { kind: KINDS.PERMISSION, pattern: /forbidden|not allowed|permission denied|private/i },
    { kind: KINDS.NOT_FOUND, pattern: /not found|404/i },
  ];

  /**
   * Telegram renders RPC failures as `<method>: <status> <CODE>`, which
   * reaches us verbatim whenever the backend could not promote it to a
   * semantic code. Recovering the code from that text is what turns
   * "messages.getDialogs: 406 AUTH_KEY_DUPLICATED" into a state the user
   * can act on.
   */
  const RPC_CODE_PATTERN = /(?:^|[\s:(])(\d{3})\s+([A-Z][A-Z0-9_]{2,})/;
  const BARE_CODE_PATTERN = /^([A-Z][A-Z0-9_]{2,})$/;
  // Telegram suffixes wait-style codes with the delay: `FLOOD_WAIT_42`,
  // `SLOWMODE_WAIT_10`, `TAKEOUT_INIT_DELAY_86400`. Only those families
  // carry a number that means seconds, so the split is scoped to them —
  // a numeric suffix elsewhere (`PHONE_MIGRATE_5`) is a datacentre id,
  // not a delay.
  const WAIT_SUFFIX_PATTERN = /^([A-Z][A-Z0-9_]*(?:WAIT|DELAY))_(\d+)$/;

  /**
   * Read the code the payload carried, if any. The transport attaches
   * `code`; protocol envelopes use `error.code`; some legacy callsites
   * pass `errorCode`.
   */
  function resolveCode(error) {
    if (!error || typeof error !== 'object') return null;
    if (error.code) return String(error.code);
    if (error.errorCode) return String(error.errorCode);
    if (error.error && error.error.code) return String(error.error.code);
    return null;
  }

  /**
   * The raw technical line kept for the "details" disclosure. A backend
   * description is preferred over the terse message because it is what
   * actually helps when a user forwards a screenshot.
   */
  function resolveDetail(error) {
    if (error == null) return '';
    if (typeof error === 'string') return error.trim();
    if (typeof error !== 'object') return String(error);

    const parts = [];
    if (error.description) parts.push(String(error.description));
    const message = error.message ? String(error.message) : '';
    if (message && !parts.includes(message)) parts.push(message);
    if (!parts.length && error.reason) parts.push(String(error.reason));
    return parts.join(' — ').trim();
  }

  /**
   * Recover a stable code from free-form error text. Returns null when
   * the text carries nothing code-shaped, so the caller can fall back to
   * message-pattern classification.
   */
  function extractCode(text) {
    if (!text) return null;
    const trimmed = String(text).trim();

    const bare = trimmed.match(BARE_CODE_PATTERN);
    if (bare) return bare[1];

    const rpc = trimmed.match(RPC_CODE_PATTERN);
    if (rpc) return rpc[2];

    return null;
  }

  /**
   * Split a wait-style code into its stem and delay: `FLOOD_WAIT_42`
   * classifies as `FLOOD_WAIT` and reports 42 seconds. Codes without a
   * numeric suffix pass through untouched.
   */
  function splitWaitCode(code) {
    if (!code) return { code, seconds: null };
    const match = code.match(WAIT_SUFFIX_PATTERN);
    if (!match) return { code, seconds: null };
    const seconds = Number(match[2]);
    return {
      code: match[1],
      seconds: Number.isFinite(seconds) ? seconds : null,
    };
  }

  function kindForCode(code) {
    if (!code) return null;
    if (CODE_KINDS[code]) return CODE_KINDS[code];
    const family = CODE_FAMILIES.find((entry) => entry.pattern.test(code));
    return family ? family.kind : null;
  }

  function classify(code, detail, error) {
    if (error && typeof error === 'object' && error.cancelled) return KINDS.CANCELLED;

    const byCode = kindForCode(code);
    if (byCode) return byCode;

    if (error && error.name === 'AbortError') return KINDS.CANCELLED;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return KINDS.CONNECTION;

    if (detail) {
      const match = MESSAGE_PATTERNS.find((entry) => entry.pattern.test(detail));
      if (match) return match.kind;
    }

    return code ? KINDS.SERVER : KINDS.UNKNOWN;
  }

  function translate(key, params) {
    if (!key) return '';
    if (typeof I18n === 'undefined' || typeof I18n.t !== 'function') return '';
    const value = I18n.t(key, params || {});
    return value && value !== key ? value : '';
  }

  /**
   * Render a wait in the coarsest unit that still reads precisely — a
   * two-minute flood wait is "2 min", not "120 seconds".
   */
  function formatWait(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) {
      return translate('errors.wait_seconds', { count: seconds }) || seconds + ' s';
    }
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) {
      return translate('errors.wait_minutes', { count: minutes }) || minutes + ' min';
    }
    const hours = Math.ceil(minutes / 60);
    return translate('errors.wait_hours', { count: hours }) || hours + ' h';
  }

  /**
   * Whether the value already is a descriptor produced by `describe`.
   * Lets `title` / `summary` accept either end of the pipeline.
   */
  function isDescriptor(value) {
    return Boolean(value && typeof value === 'object' && value.kind && value.titleKey);
  }

  /**
   * Normalise any thrown value into a presentation descriptor.
   *
   * @param {*} error - Error instance, protocol payload, or string.
   * @param {object} [context] - Overrides merged into the descriptor.
   *   `action` names the request that failed and is prepended to the
   *   technical detail so support can tell which call broke; the other
   *   fields (`titleKey`, `descriptionKey`, `severity`, `retryable`, …)
   *   let a caller specialise a generic failure for its own surface.
   * @returns {object} descriptor
   */
  function describe(error, context = {}) {
    if (isDescriptor(error)) return Object.assign({}, error, context);

    const detail = resolveDetail(error);
    // A code declared by the payload wins; otherwise recover one from the
    // text, which is where raw Telegram RPC failures carry theirs.
    const declared = resolveCode(error);
    const generic = !declared || declared === 'ACTION_FAILED' || declared === 'EXECUTE_ERROR';
    const resolved = splitWaitCode(generic ? (extractCode(detail) || declared) : declared);
    const code = resolved.code;

    const kind = context.kind || classify(code, detail, error);
    const profile = PROFILES[kind] || PROFILES[KINDS.UNKNOWN];

    const retryAfter = context.retryAfter != null
      ? context.retryAfter
      : (resolved.seconds != null ? resolved.seconds : readRetryAfter(error));

    const params = Object.assign({}, context.params || {});
    if (retryAfter != null && params.wait == null) {
      const wait = formatWait(retryAfter);
      if (wait) params.wait = wait;
    }

    // A proxy refusal that will repeat until its settings change.
    const lasting = kind === KINDS.PROXY && readTransient(error) === false;

    // A wait we can name deserves a sentence that names it; without one
    // the generic "try again later" line stays.
    const descriptionKey = context.descriptionKey
      || (kind === KINDS.RATE_LIMIT && params.wait
        ? 'errors.rate_limit_description_wait'
        : lasting ? 'errors.proxy_description_settings' : profile.descriptionKey);

    // The action is prefixed only when the message does not already name
    // it — transport errors embed the request type in their text, and
    // "get_dialogs · Request timeout: get_dialogs" helps nobody.
    const action = typeof context.action === 'string' ? context.action : '';
    const detailParts = [];
    if (action && !detail.includes(action)) detailParts.push(action);
    if (detail) detailParts.push(detail);

    return {
      kind,
      severity: context.severity || profile.severity,
      titleKey: context.titleKey || profile.titleKey,
      descriptionKey,
      params,
      icon: context.icon || profile.icon || null,
      code,
      detail: detailParts.join(' · '),
      retryAfter,
      retryable: context.retryable != null ? context.retryable : profile.retryable && !lasting,
    };
  }

  /**
   * Whether the failure passes on its own, as the server judged it
   * (`transient` on a `PROXY_ERROR`); null when it did not say.
   */
  function readTransient(error) {
    if (!error || typeof error !== 'object') return null;
    if (typeof error.transient === 'boolean') return error.transient;
    const info = error.payload && error.payload.error;
    return info && typeof info.transient === 'boolean' ? info.transient : null;
  }

  /**
   * Seconds the backend asked us to wait, under any of the field names
   * the server and Telegram use for it.
   */
  function readRetryAfter(error) {
    if (!error || typeof error !== 'object') return null;
    const candidates = [error.retry_after, error.retryAfter, error.seconds, error.timeout_seconds];
    const found = candidates.find((value) => Number.isFinite(Number(value)) && Number(value) > 0);
    return found != null ? Number(found) : null;
  }

  /**
   * One-line translated summary — the form used by transient
   * notifications, where there is no room for a title/description pair.
   */
  function summary(error, context = {}) {
    const info = describe(error, context);
    return translate(info.descriptionKey, info.params)
      || translate(info.titleKey, info.params)
      || info.detail
      || translate('errors.unknown_error')
      || 'Unknown error';
  }

  /**
   * Translated headline. Accepts either a raw error or an already
   * normalised descriptor.
   */
  function title(error, context = {}) {
    const info = describe(error, context);
    return translate(info.titleKey, info.params)
      || translate('errors.unknown_error')
      || 'Unknown error';
  }

  /**
   * Translated explanation line, empty when the catalogue has none.
   */
  function description(error, context = {}) {
    const info = describe(error, context);
    return translate(info.descriptionKey, info.params);
  }

  function isRetryable(error, context = {}) {
    return describe(error, context).retryable;
  }

  return {
    KINDS,
    describe,
    summary,
    title,
    description,
    isRetryable,
  };
})();

if (typeof window !== 'undefined') {
  window.ErrorPresenter = ErrorPresenter;
}
