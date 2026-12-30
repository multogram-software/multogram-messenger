/**
 * Messenger - Links
 *
 * What a link in the messenger points to, and how it opens. One place
 * decides it for every surface — message text, bot buttons, stories, mini
 * apps, profile pages:
 *
 *   - a Telegram link (`t.me`, `telegram.me`, `telegram.dog`, a
 *     `<username>.t.me` subdomain, `tg://`) stays in the messenger: it opens
 *     the chat, bot or invite it names (`LinkNavigator`);
 *   - any other page opens in the system's default browser, the way every
 *     desktop application hands a link over (`openExternal`) — never in a
 *     window of the messenger's own shell. Bot mini apps are the exception
 *     and are not links: they run in the account's own web view, on its
 *     proxy (`AccountNetwork`).
 *
 * Links reach the client in several spellings — a URL entity carries the
 * text as typed (`t.me/name_bot`, `example.com/page`), a text link its
 * target — so every check starts from `normalize`, which gives the absolute
 * form.
 *
 *   Links.normalize('t.me/name_bot')        → 'https://t.me/name_bot'
 *   Links.isTelegram('https://name.t.me/')  → true
 *   Links.toTelegramUrl('http://www.telegram.me/name') → 'https://t.me/name'
 *   await Links.openExternal('https://example.com');
 */
const Links = (function () {
  'use strict';

  // Hosts Telegram serves its own links from.
  const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);

  // Schemes the system may be handed: web pages, mail and phone links.
  const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:']);

  // A bare host (with a dot and a TLD) at the start of a schemeless link.
  const BARE_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:[/?#]|$)/i;

  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

  function parse(href) {
    try {
      return new URL(href);
    } catch (_) {
      return null;
    }
  }

  /**
   * The absolute form of a link, or '' when it names nothing that can be
   * opened. A schemeless `host/path` becomes `https://host/path`;
   * whitespace or control characters inside make it no link at all.
   */
  function normalize(raw) {
    const value = String(raw == null ? '' : raw).trim();
    if (!value || /[\s\u0000-\u001f\u007f�]/.test(value)) return '';
    if (/^tg:/i.test(value)) return value;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
      const url = parse(value);
      return url ? value : '';
    }
    if (value.startsWith('//')) return parse('https:' + value) ? 'https:' + value : '';
    if (BARE_HOST.test(value)) {
      const absolute = 'https://' + value;
      return parse(absolute) ? absolute : '';
    }
    return '';
  }

  /** The Telegram user name a `<username>.t.me` host stands for, or ''. */
  function subdomainUsername(host) {
    const match = /^([a-z0-9_]{4,32})\.t\.me$/i.exec(host);
    return match && match[1].toLowerCase() !== 'www' ? match[1] : '';
  }

  function telegramHost(url) {
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (TELEGRAM_HOSTS.has(host)) return host;
    return subdomainUsername(host) ? host : '';
  }

  /** Whether the link is Telegram's own: it opens inside the messenger. */
  function isTelegram(raw) {
    const href = normalize(raw);
    if (!href) return false;
    if (/^tg:/i.test(href)) return true;
    const url = parse(href);
    return !!url && (url.protocol === 'http:' || url.protocol === 'https:') && !!telegramHost(url);
  }

  /**
   * One spelling for every Telegram web link: `https://t.me/<path>`
   * (`www.`, `telegram.me`, `telegram.dog`, `http:` and the
   * `<username>.t.me/<path>` subdomain form folded onto it). `tg:` links and
   * anything else come back normalised but otherwise as they are.
   */
  function toTelegramUrl(raw) {
    const href = normalize(raw);
    if (!href || /^tg:/i.test(href)) return href;
    const url = parse(href);
    if (!url || !telegramHost(url)) return href;
    const username = subdomainUsername(url.hostname.toLowerCase());
    const path = username ? `/${username}${url.pathname === '/' ? '' : url.pathname}` : url.pathname;
    return `https://t.me${path}${url.search}${url.hash}`;
  }

  /** A page on the web — not one the local server serves (media, files). */
  function isWebPage(raw) {
    const url = parse(normalize(raw));
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
    return !LOCAL_HOSTS.has(url.hostname.toLowerCase());
  }

  /** Whether the link may be handed to the system (web page, mail, phone). */
  function isExternal(raw) {
    const href = normalize(raw);
    const url = parse(href);
    if (!url || !EXTERNAL_SCHEMES.has(url.protocol)) return false;
    return url.protocol === 'mailto:' || url.protocol === 'tel:' || isWebPage(href);
  }

  /**
   * Open a link in the application the system has for it — the default
   * browser for a web page. In the desktop shell this goes through its
   * `shellAPI`; a plain browser opens a new tab. Rejects for a link the
   * system is not handed (`INVALID_URL`) or one the shell refused.
   */
  async function openExternal(raw) {
    const href = normalize(raw);
    if (!isExternal(href)) {
      const error = new Error('This link cannot be opened');
      error.code = 'INVALID_URL';
      throw error;
    }
    const shell = typeof window !== 'undefined' ? window.shellAPI : null;
    if (shell && typeof shell.openExternal === 'function') {
      const answer = await shell.openExternal(href);
      if (answer && answer.success === false) {
        throw new Error(answer.error || 'The system did not open the link');
      }
      return;
    }
    window.open(href, '_blank', 'noopener,noreferrer');
  }

  return {
    normalize,
    isTelegram,
    toTelegramUrl,
    isWebPage,
    isExternal,
    openExternal,
  };
})();

if (typeof window !== 'undefined') {
  window.Links = Links;
}
