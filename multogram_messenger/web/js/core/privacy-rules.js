/**
 * Privacy Rules
 *
 * The privacy vocabulary shared by the view that changes the account's
 * privacy settings (`ProfileModal`) and the one that summarises them
 * (`AccountInfoModal`): the keys Telegram keeps a rule list for, the three
 * standard audiences, and how a `get_privacy_settings` answer reads.
 *
 * Telegram stores each key as an ordered rule list — e.g. "allow these
 * users, then my contacts" — and the backend reports it as
 * `{ value, rules: [{ type, ids? }] }`. Two readings are offered:
 *
 *   - `extractMap`  — one editable value per key: `everybody`, `contacts`,
 *     `nobody`, or `custom` when the list holds user / chat exceptions a
 *     single choice would overwrite;
 *   - `describe`    — the summary Telegram itself shows: the base audience
 *     plus how many users are let in and kept out on top of it.
 */
const PrivacyRules = (function () {
  const KEYS = [
    { key: 'phone_number', labelKey: 'privacy.row_phone_label', hintKey: 'privacy.row_phone_hint' },
    { key: 'last_seen', labelKey: 'privacy.row_last_seen_label', hintKey: 'privacy.row_last_seen_hint' },
    { key: 'profile_photo', labelKey: 'privacy.row_profile_photo_label', hintKey: 'privacy.row_profile_photo_hint' },
    { key: 'bio', labelKey: 'privacy.row_bio_label', hintKey: 'privacy.row_bio_hint' },
    { key: 'birthday', labelKey: 'privacy.row_birthday_label', hintKey: 'privacy.row_birthday_hint' },
    { key: 'forwards', labelKey: 'privacy.row_forwards_label', hintKey: 'privacy.row_forwards_hint' },
    { key: 'chat_invite', labelKey: 'privacy.row_chat_invite_label', hintKey: 'privacy.row_chat_invite_hint' },
    { key: 'phone_call', labelKey: 'privacy.row_phone_call_label', hintKey: 'privacy.row_phone_call_hint' },
    { key: 'voice_messages', labelKey: 'privacy.row_voice_messages_label', hintKey: 'privacy.row_voice_messages_hint' },
  ];

  const OPTIONS = [
    { value: 'everybody', labelKey: 'privacy.rule_everybody' },
    { value: 'contacts', labelKey: 'privacy.rule_contacts_only' },
    { value: 'nobody', labelKey: 'privacy.rule_nobody' },
  ];

  // A rule list no single standard audience describes.
  const CUSTOM_VALUE = 'custom';

  // The answer names some keys the Telegram way (`about`); the UI and the
  // write side use its own names (`bio`).
  const KEY_ALIASES = { about: 'bio' };

  // Every "all users" spelling collapses to `everybody`.
  const VALUE_ALIASES = {
    everybody: 'everybody',
    everyone: 'everybody',
    all: 'everybody',
    contacts: 'contacts',
    nobody: 'nobody',
    disallow_all: 'nobody',
  };

  // Rule types that list users or chats on top of the base audience.
  const ALLOW_RULES = new Set(['allow_users', 'allow_chats', 'allow_chat_participants']);
  const DISALLOW_RULES = new Set(['disallow_users', 'disallow_chats', 'disallow_chat_participants']);

  /** The answer's name for a UI key (`bio` → `about`). */
  function responseKey(uiKey) {
    for (const [alias, ui] of Object.entries(KEY_ALIASES)) {
      if (ui === uiKey) return alias;
    }
    return uiKey;
  }

  /**
   * The `settings` block of a `get_privacy_settings` answer. The backend
   * wraps it as `result.settings`; the unwrapped shapes of older revisions
   * are accepted too, so a server upgrade does not silently break a view.
   */
  function findSettings(response) {
    if (!response || typeof response !== 'object') return null;
    const candidates = [
      response.result && response.result.settings,
      response.settings,
      response.privacy,
      response.result,
      response.data && response.data.result && response.data.result.settings,
      response,
    ];
    for (const source of candidates) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      if (KEYS.some((entry) => source[entry.key] != null || source[responseKey(entry.key)] != null)) {
        return source;
      }
    }
    return null;
  }

  function entryOf(settings, uiKey) {
    const alias = responseKey(uiKey);
    return settings[alias] != null ? settings[alias] : settings[uiKey];
  }

  /**
   * One editable value from any shape a key arrives in (`"nobody"`,
   * `{ value }`, `{ rules }`): a standard audience, `custom` for a list
   * with exceptions, or `null` when it cannot be read.
   */
  function normalise(value) {
    if (value == null) return null;
    if (typeof value === 'string') {
      const v = value.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(VALUE_ALIASES, v)) return VALUE_ALIASES[v];
      if (ALLOW_RULES.has(v) || DISALLOW_RULES.has(v)) return CUSTOM_VALUE;
      return null;
    }
    if (typeof value === 'object') {
      const dominant = value.value || value.visibility || value.access;
      if (typeof dominant === 'string') return normalise(dominant);
      if (Array.isArray(value.rules) && value.rules.length) return normalise(value.rules[0].type);
    }
    return null;
  }

  /** `{ uiKey: editableValue }` for every key the answer carries. */
  function extractMap(response) {
    const settings = findSettings(response);
    if (!settings) return {};
    const map = {};
    KEYS.forEach((entry) => {
      const value = normalise(entryOf(settings, entry.key));
      if (value) map[entry.key] = value;
    });
    return map;
  }

  function ruleCount(rule) {
    const ids = rule.ids || rule.users || rule.chats;
    return Array.isArray(ids) && ids.length ? ids.length : 1;
  }

  /**
   * `{ uiKey: { audience, allowed, excluded } }` — the base audience
   * (`everybody` / `contacts` / `nobody`; a list without one shows nobody,
   * as Telegram reads it) and the number of users or chats let in and kept
   * out on top of it. A key that failed to load is absent.
   */
  function describe(response) {
    const settings = findSettings(response);
    if (!settings) return {};
    const out = {};
    KEYS.forEach((entry) => {
      const raw = entryOf(settings, entry.key);
      if (raw == null) return;
      const rules = raw && typeof raw === 'object' && Array.isArray(raw.rules) ? raw.rules : null;
      if (!rules) {
        const value = normalise(raw);
        if (value && value !== CUSTOM_VALUE) out[entry.key] = { audience: value, allowed: 0, excluded: 0 };
        return;
      }
      let audience = null;
      let allowed = 0;
      let excluded = 0;
      rules.forEach((rule) => {
        const type = String((rule && rule.type) || '').toLowerCase();
        if (ALLOW_RULES.has(type)) allowed += ruleCount(rule);
        else if (DISALLOW_RULES.has(type)) excluded += ruleCount(rule);
        else if (!audience && VALUE_ALIASES[type]) audience = VALUE_ALIASES[type];
      });
      out[entry.key] = { audience: audience || 'nobody', allowed, excluded };
    });
    return out;
  }

  /** i18n key naming an audience value. */
  function labelKeyOf(value) {
    const option = OPTIONS.find((item) => item.value === value);
    return option ? option.labelKey : 'privacy.rule_custom';
  }

  return {
    KEYS,
    OPTIONS,
    CUSTOM_VALUE,
    normalise,
    extractMap,
    describe,
    labelKeyOf,
  };
})();

if (typeof window !== 'undefined') {
  window.PrivacyRules = PrivacyRules;
}
