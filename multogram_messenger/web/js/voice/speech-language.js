/**
 * Messenger - Speech Language
 *
 * Which language to expect in a recording. Most recognisers have to be told,
 * and which of them is needed at all follows from the language. Unless the
 * user chose one, for the chat or in the settings, it is read off the messages
 * of the chat: people speak what they write.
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
    ['sr', /[ђћ]/i],
    ['mk', /[ѓќѕ]/i],
    ['tt', /җ/i],
    ['ba', /[ҡҙҫ]/i],
    ['kk', /[әұһ]/i],
    ['tg', /[ҳҷӣӯ]/i],
    ['uz', /[ўқғҳ]/i],
    ['ky', /ң/i],
    ['mn', /[өү]/i],
    ['bg', /ъ[бвгджзклмнпрстфхцчшщ]/i],
    ['ur', /[ٹڈڑںے]/],
    ['fa', /[پچژگی]/],
    ['yue', /[嘅咗喺唔冇哋]/],
    ['ja', /[\u3040-\u30ff]/],
    ['ko', /[\uac00-\ud7af\u1100-\u11ff]/],
  ];

  // The same among those written in Latin letters.
  const LATIN_LETTERS = [
    ['az', /ə/i],
    ['tr', /[ğı]|İ/],
    ['pl', /[łśźżń]/i],
    ['hr', /ć/i],
    ['vi', /[ơưđạảấầẩậắằẳặẹẻẽếềểệỉịọỏốồổộớờởợụủứừửựỳỵỷỹ]/i],
    ['cs', /[ěřů]/i],
    ['sk', /[ľĺŕ]/i],
    ['hu', /[őű]/i],
    ['ro', /[țșţă]/i],
    ['lv', /[āēīļņķģ]/i],
    ['lt', /[ėįų]/i],
    ['is', /[ðþ]/i],
    ['de', /ß/],
    ['es', /[ñ¿¡]/i],
    ['pt', /[ãõ]/i],
  ];

  const SCRIPTS = [
    ['ru', /[\u0400-\u04ff]/g],
    ['ar', /[\u0600-\u06ff]/g],
    ['zh', /[\u4e00-\u9fff]/g],
    ['ja', /[\u3040-\u30ff]/g],
    ['ko', /[\uac00-\ud7af\u1100-\u11ff]/g],
    ['hi', /[\u0900-\u097f]/g],
    ['th', /[\u0e00-\u0e7f]/g],
    ['hy', /[\u0530-\u058f]/g],
    ['ka', /[\u10a0-\u10ff]/g],
    ['el', /[\u0370-\u03ff]/g],
    ['he', /[\u0590-\u05ff]/g],
    ['bn', /[\u0980-\u09ff]/g],
    ['pa', /[\u0a00-\u0a7f]/g],
    ['gu', /[\u0a80-\u0aff]/g],
    ['or', /[\u0b00-\u0b7f]/g],
    ['ta', /[\u0b80-\u0bff]/g],
    ['te', /[\u0c00-\u0c7f]/g],
    ['kn', /[\u0c80-\u0cff]/g],
    ['ml', /[\u0d00-\u0d7f]/g],
    ['si', /[\u0d80-\u0dff]/g],
    ['lo', /[\u0e80-\u0eff]/g],
    ['my', /[\u1000-\u109f]/g],
    ['km', /[\u1780-\u17ff]/g],
    ['am', /[\u1200-\u137f]/g],
    ['latin', /[a-z\u00c0-\u024f\u1e00-\u1eff]/gi],
  ];

  // Everyday words, for the languages their letters do not tell apart.
  const WORDS = Object.entries({
    en: 'the and you is it that to of in for have are was this what not with your but just can will we they i',
    de: 'der die das und ich du ist nicht ein eine es mit auf für wir sie auch ja nein was wie aber hast habe',
    fr: 'le les des et je tu est pas un une vous nous que qui pour dans avec mais oui non ça sur c’est j’ai très',
    es: 'el los las y que es no un una por para con pero como está muy yo tú lo gracias hola bien cuando si',
    it: 'il gli che di è non un una per con ma sono come questo anche grazie ciao bene sì perché hai ho molto',
    pt: 'o os as e que não um uma por para com mas como está muito eu você obrigado isso também sim tem vou',
    nl: 'de het een en ik je is niet van dat met voor maar ook wat hoe ben heb hebt dank wel nog naar zijn',
    sv: 'och att det är jag du inte en ett som på med för har vi kan men också tack hej vad hur ska',
    no: 'og det er jeg du ikke en et som på med for har vi kan men også takk hei hva hvordan skal hvor',
    da: 'og det er jeg du ikke en et som på med for har vi kan men også tak hej hvad hvordan skal noget',
    fi: 'ja on ei se että en minä sinä mutta kun niin olen hän tämä mitä kiitos hyvä nyt vain oli myös kyllä',
    et: 'ja on ei see et ma sa aga kui mis ka olen ta nii tere aitäh hästi siis juba oli ning kas',
    pl: 'i w nie to na się że jest z do jak ale co tak ja mam dziękuję cześć czy tylko już dla',
    cs: 'a je to se na že v ne jsem ale jak co tak já ty děkuji ahoj už jen nebo protože jste',
    sk: 'a je to sa na že v nie som ale ako čo tak ja ty ďakujem ahoj už len alebo pretože ste',
    hr: 'i je to se na da u ne sam ali kako što tako ja ti hvala bok već samo ili jer smo nije',
    sl: 'in je to se na da v ne sem ali kako kaj tako jaz ti hvala živjo že samo ker smo ni pa',
    hu: 'a az és nem hogy egy is van de ez én te meg mit köszönöm szia csak már igen jó még vagy',
    ro: 'și si nu este un o cu la pe ce eu tu dar mai pentru din sunt am mulțumesc salut bine foarte',
    sq: 'dhe në është nuk një me për të që unë ti po jo çfarë si faleminderit mirë jam kam edhe',
    tr: 've bir bu ne için ben sen çok ama var yok evet hayır teşekkürler merhaba iyi da de mi gibi',
    id: 'yang dan tidak nggak gak aku kamu saya bisa sudah udah dengan untuk apa ini itu juga banget',
    fil: 'ang ng mga naman kasi hindi ako ikaw lang siya salamat po yung para',
    uz: 'va bilan uchun emas kerak qanday rahmat salom yaxshi men sen bor yo‘q bo‘ladi',
  }).map(([code, words]) => [code, new Set(words.split(' '))]);

  // A message says more the longer it is, up to a point.
  const LONGEST = 200;
  // Chats a language is remembered for; the oldest choice goes first.
  const MOST_CHATS = 200;

  /** By its everyday words; English needs none to be thought of. */
  function languageOfWords(text) {
    const words = text.toLowerCase().replace(/['‘ʻ`]/g, '’').match(/[\p{L}’]+/gu) || [];
    const apostrophes = (word) => word.replace('’', '‘');
    let best = 'en';
    let most = 1;
    WORDS.forEach(([code, known]) => {
      const count = words.filter((word) => known.has(word) || known.has(apostrophes(word))).length;
      if (count > most) {
        most = count;
        best = code;
      }
    });
    return best;
  }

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
    const letters = script === 'latin' ? LATIN_LETTERS : LETTERS;
    const named = letters.find(([, pattern]) => pattern.test(text));
    if (named) return named[0];
    if (script === 'latin') return languageOfWords(text);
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

  /** As it is written inside a sentence: 'Ukrainian', but «украинский».
   *  Browsers do not name every language: those are in our own texts. */
  function plainName(code) {
    let known = code;
    try {
      known = new Intl.DisplayNames([locale()], { type: 'language' }).of(code);
    } catch (_) {
      // Named below.
    }
    if (known !== code) return known;
    const key = `voice.language_names.${code}`;
    const own = I18n.t(key);
    return own === key ? code : own;
  }

  const name = (code) => capital(plainName(code));

  /** Several languages in a row: «Русский, украинский, английский». */
  const list = (codes) => capital(codes.map(plainName).join(', '));

  return { AUTO, detect, resolve, remember, chosen, name, list };
})();

if (typeof window !== 'undefined') {
  window.SpeechLanguage = SpeechLanguage;
}
