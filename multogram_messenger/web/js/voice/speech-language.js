/**
 * Messenger - Speech Language
 *
 * Which language to expect in a recording. The recogniser of the European
 * languages hears it by itself, the others are told — and which of them is
 * needed at all follows from the language. Unless the user chose one, for the
 * chat or in the settings, it is read off the messages of the chat: people
 * speak what they write.
 *
 *   SpeechLanguage.resolve({ chat, texts });   // 'ru'
 *   SpeechLanguage.remember(chat, 'uk');       // chosen for this chat
 *   SpeechLanguage.name('uk');                 // 'Ukrainian', in the
 *                                              // interface language
 *   SpeechLanguage.list(['ru', 'uk']);         // 'Russian, Ukrainian'
 */
const SpeechLanguage = (function () {
  'use strict';

  const AUTO = 'auto';

  // Letters only one of the languages has, looked for before the script.
  const LETTERS = [
    ['uk', /[їєґ]/i],
    ['be', /ў/i],
    ['kk', /[әұһ]/i],
    ['tg', /[ҳҷӣӯ]/i],
    ['uz', /[ўқғҳ]/i],
    ['ky', /[ңөү]/i],
    ['bg', /ъ[тгнлрв]\b/i],
    ['fa', /[پچژگی]/],
    ['yue', /[嘅咗喺唔冇哋]/],
    ['ja', /[\u3040-\u30ff]/],
    ['ko', /[\uac00-\ud7af\u1100-\u11ff]/],
    ['az', /ə/i],
    ['tr', /[ğı]|İ/],
    ['vi', /[ơưđăạảấầẩậắằẳặẹẻẽếềểệỉịọỏốồổộớờởợụủứừửựỳỵỷỹ]/i],
  ];

  const SCRIPTS = [
    ['ru', /[\u0400-\u04ff]/g],
    ['ar', /[\u0600-\u06ff]/g],
    ['zh', /[\u4e00-\u9fff]/g],
    ['hi', /[\u0900-\u097f]/g],
    ['th', /[\u0e00-\u0e7f]/g],
    ['hy', /[\u0530-\u058f]/g],
    ['ka', /[\u10a0-\u10ff]/g],
    ['el', /[\u0370-\u03ff]/g],
    ['he', /[\u0590-\u05ff]/g],
    ['latin', /[a-z\u00c0-\u024f\u1e00-\u1eff]/gi],
  ];

  // Everyday words, for the languages plain Latin letters do not tell apart.
  const WORDS = [
    ['id', /\b(yang|dan|tidak|nggak|gak|aku|kamu|saya|bisa|sudah|udah|dengan|untuk|apa|ini|itu|juga|banget)\b/gi],
    ['fil', /\b(ang|ng|mga|naman|kasi|hindi|ako|ikaw|lang|siya|salamat|po|yung|para)\b/gi],
    ['uz', /\b(va|bilan|uchun|emas|kerak|qanday|rahmat|salom|yaxshi|men|sen|bor|yo['‘’ʻ]q|bo['‘’ʻ]ladi)\b/gi],
  ];

  // A message says more the longer it is, up to a point.
  const LONGEST = 200;
  // Chats a language is remembered for; the oldest choice goes first.
  const MOST_CHATS = 200;

  /** The language of one text, or null when nothing speaks for one. */
  function languageOf(text) {
    let script = null;
    let most = 0;
    SCRIPTS.forEach(([code, pattern]) => {
      const count = (text.match(pattern) || []).length;
      if (count > most) {
        most = count;
        script = code;
      }
    });
    if (!script || most < 3) return null;
    if (script === 'latin') {
      const named = LETTERS.find(([code, pattern]) => ['az', 'tr', 'vi'].includes(code) && pattern.test(text));
      if (named) return named[0];
      const spoken = WORDS
        .map(([code, pattern]) => [code, (text.match(pattern) || []).length])
        .sort((a, b) => b[1] - a[1])[0];
      return spoken[1] >= 2 ? spoken[0] : 'en';
    }
    const named = LETTERS.find(([code, pattern]) => {
      if (['az', 'tr', 'vi'].includes(code)) return false;
      return pattern.test(text);
    });
    if (named) return named[0];
    // Ukrainian and Belarusian without their own letters still have this one.
    if (script === 'ru' && /і/i.test(text)) return /ы/i.test(text) ? 'be' : 'uk';
    return script;
  }

  /** The language most of the texts are in, or null. */
  function detect(texts) {
    const weight = new Map();
    (texts || []).forEach((text) => {
      const plain = String(text || '').replace(/https?:\/\/\S+|[@#]\w+/g, ' ');
      const code = languageOf(plain);
      if (code) weight.set(code, (weight.get(code) || 0) + Math.min(LONGEST, plain.length));
    });
    let best = null;
    weight.forEach((value, code) => {
      if (!best || value > weight.get(best)) best = code;
    });
    return best;
  }

  function chosen() {
    const settings = typeof ModalsComponent !== 'undefined' && ModalsComponent.getSettings
      ? ModalsComponent.getSettings()
      : null;
    return (settings && settings.speechLanguage) || AUTO;
  }

  function remembered() {
    const saved = StateStore.get(CONSTANTS.STATE_KEYS.SPEECH, null);
    return Array.isArray(saved && saved.chats) ? saved.chats : [];
  }

  /** Expect this language in the chat from now on. */
  function remember(chat, code) {
    if (!chat) return;
    const chats = remembered().filter(([key]) => key !== chat);
    chats.push([chat, code]);
    StateStore.set(CONSTANTS.STATE_KEYS.SPEECH, { chats: chats.slice(-MOST_CHATS) });
  }

  /**
   * The language to expect in a recording.
   *
   * @param {{chat?: string, texts?: string[]}} where - the chat it belongs to
   *   and the messages around it.
   */
  function resolve({ chat, texts }) {
    const own = remembered().find(([key]) => key === chat);
    if (own) return own[1];
    if (chosen() !== AUTO) return chosen();
    return detect(texts) || locale();
  }

  const locale = () => (typeof I18n !== 'undefined' && I18n.current) || 'en';

  const capital = (text) => text.charAt(0).toLocaleUpperCase(locale()) + text.slice(1);

  /** As it is written inside a sentence: 'Ukrainian', but «украинский». */
  function plainName(code) {
    try {
      return new Intl.DisplayNames([locale()], { type: 'language' }).of(code);
    } catch (_) {
      return code;
    }
  }

  const name = (code) => capital(plainName(code));

  /** Several languages in a row: «Русский, украинский, английский». */
  const list = (codes) => capital(codes.map(plainName).join(', '));

  return { AUTO, detect, resolve, remember, chosen, name, list };
})();

if (typeof window !== 'undefined') {
  window.SpeechLanguage = SpeechLanguage;
}
