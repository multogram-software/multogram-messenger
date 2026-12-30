/**
 * Messenger - Speech Pack View
 *
 * One language pack as the user sees it — what it is for, how big it is, how
 * far its download is — the same in the settings and in the window that
 * offers to download it.
 *
 *   const view = SpeechPackView.create({ onAction(action, pack) {}, credit: true });
 *   host.appendChild(view.element);
 *   view.render(pack);
 *   SpeechPackView.languages(pack);     // 'Russian, Ukrainian, … and 22 more'
 */
const SpeechPackView = (function () {
  'use strict';

  // The languages a pack is known by; the rest follow as a number.
  const LEADING = {
    europe: ['ru', 'uk', 'en', 'de', 'es'],
    asia: ['id', 'hi', 'tr', 'fa', 'ar'],
    'central-asia': ['kk', 'uz', 'az', 'be', 'hy'],
  };

  const ICONS = {
    download: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="7" y="6" width="3.4" height="12" rx="1.2"/><rect x="13.6" y="6" width="3.4" height="12" rx="1.2"/></svg>',
    remove: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="m6 7 1 12a1.5 1.5 0 0 0 1.5 1.4h7A1.5 1.5 0 0 0 17 19l1-12"/></svg>',
    ready: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  };

  /** What can be done with a pack in each state, the main action first. */
  const ACTIONS = {
    absent: ['download'],
    paused: ['resume', 'remove'],
    failed: ['retry', 'remove'],
    downloading: ['pause'],
    checking: [],
    ready: ['remove'],
  };

  const ACTION_ICONS = { download: 'download', resume: 'download', retry: 'download', pause: 'pause', remove: 'remove' };

  function megabytes(bytes) {
    return I18n.t('voice.megabytes', { count: Math.max(1, Math.round(bytes / 1048576)) });
  }

  /** The best known languages of a pack, and how many more there are. */
  function languages(pack) {
    const leading = (LEADING[pack.id] || pack.languages.slice(0, 5))
      .filter((code) => pack.languages.includes(code));
    const names = SpeechLanguage.list(leading);
    const more = pack.languages.length - leading.length;
    return more > 0 ? I18n.t('voice.pack.languages_more', { languages: names, count: more }) : names;
  }

  /** Every language of a pack, for a tooltip. */
  function allLanguages(pack) {
    return SpeechLanguage.list(pack.languages);
  }

  const share = (pack) => Math.min(1, pack.received / pack.size);

  function status(pack) {
    switch (pack.state) {
      case 'downloading':
      case 'paused':
        return I18n.t(`voice.pack.${pack.state}`, {
          received: megabytes(pack.received), size: megabytes(pack.size),
        });
      case 'checking':
        return I18n.t('voice.pack.checking');
      case 'failed':
        return I18n.t(`voice.pack.failed.${String(pack.failure || 'network').toLowerCase()}`);
      case 'ready':
        return I18n.t('voice.pack.ready', { size: megabytes(pack.size) });
      default:
        return megabytes(pack.size);
    }
  }

  function create(options = {}) {
    const element = document.createElement('div');
    element.className = 'speech-pack';
    element.innerHTML = `
      <div class="speech-pack-row">
        <div class="speech-pack-text">
          <div class="speech-pack-title"></div>
          <div class="speech-pack-credit" hidden></div>
          <div class="speech-pack-status"><span class="speech-pack-ready">${ICONS.ready}</span><span class="speech-pack-status-text"></span></div>
        </div>
        <div class="speech-pack-actions"></div>
      </div>
      <div class="speech-pack-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100"><span></span></div>
    `;
    const title = element.querySelector('.speech-pack-title');
    const text = element.querySelector('.speech-pack-status-text');
    const actions = element.querySelector('.speech-pack-actions');
    const progress = element.querySelector('.speech-pack-progress');
    const credit = element.querySelector('.speech-pack-credit');
    let shown = '';

    actions.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (button && options.onAction) options.onAction(button.dataset.action, Speech.packById(element.dataset.pack));
    });

    return {
      element,
      render(pack) {
        element.dataset.pack = pack.id;
        element.dataset.state = pack.state;
        title.textContent = languages(pack);
        title.setAttribute('data-tooltip', allLanguages(pack));
        text.textContent = status(pack);
        // The models are other people's work, given away under licences
        // that ask to say whose.
        if (options.credit && credit.hidden) {
          const link = document.createElement('a');
          link.href = pack.page;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = pack.model;
          credit.append(link, ` · ${pack.authors} · ${pack.license}`);
          credit.hidden = false;
        }
        const percent = Math.round(share(pack) * 100);
        progress.setAttribute('aria-valuenow', String(percent));
        progress.firstElementChild.style.width = `${share(pack) * 100}%`;

        // Rebuilt only when they change: a button under the pointer must
        // not be swapped at every step of the progress.
        const wanted = options.onAction ? ACTIONS[pack.state] || [] : [];
        const key = `${I18n.current}:${wanted.join()}`;
        if (key === shown) return;
        shown = key;
        actions.innerHTML = wanted.map((action) => `
          <button type="button" class="btn-icon speech-pack-action is-${action}" data-action="${action}"
            data-tooltip="${I18n.t(`voice.pack.action.${action}`)}" aria-label="${I18n.t(`voice.pack.action.${action}`)}">
            ${ICONS[ACTION_ICONS[action]]}
          </button>`).join('');
      },
    };
  }

  return { create, languages, megabytes, share };
})();

if (typeof window !== 'undefined') {
  window.SpeechPackView = SpeechPackView;
}
