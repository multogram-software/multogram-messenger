/**
 * Messenger - Speech Setup
 *
 * Gets the language pack a recording needs. When it is not on this computer
 * yet, a window says what will be downloaded and why, follows the download,
 * and can be put to the background: what the user asked for then goes on by
 * itself once the pack is there.
 *
 *   const found = await SpeechSetup.ensure({ language, chat });
 *   if (found) recognise(found.language);      // null: the user thought better
 *
 *   await SpeechSetup.choose({ language, chat });   // another language first
 */
const SpeechSetup = (function () {
  'use strict';

  // Asked for and waiting for a pack: { language, chat, resolve }.
  let waiting = [];
  let card = null;

  function percent(language) {
    const pack = Speech.packFor(language);
    return pack ? Math.floor(SpeechPackView.share(pack) * 100) : 0;
  }

  /** Packs that got ready: what waited for them goes on. */
  function onPacks(settled) {
    if (card) card.render();
    const arrived = settled.filter((pack) => pack.state === 'ready');
    const broken = settled.filter((pack) => pack.state === 'failed');
    const covers = (packs, language) => packs.some((pack) => pack.languages.includes(language));

    if (arrived.length) {
      const going = waiting.filter((entry) => covers(arrived, entry.language));
      waiting = waiting.filter((entry) => !going.includes(entry));
      if (!card && !settingsOpen()) {
        Toast.show({ messageKey: 'voice.pack.arrived', variant: 'success', dedupeKey: 'speech-arrived' });
      }
      going.forEach((entry) => entry.resolve({ language: entry.language }));
    }
    if (broken.length && !card && !settingsOpen()) {
      Toast.error({
        messageKey: `voice.pack.failed.${String(broken[0].failure || 'network').toLowerCase()}`,
        action: { labelKey: 'voice.pack.action.retry', onClick: () => Speech.download(broken[0].id).catch(report) },
        dedupeKey: `speech-${broken[0].id}`,
      });
    }
  }

  function settingsOpen() {
    const modal = document.getElementById('settings-modal');
    return !!modal && modal.classList.contains('modal-show');
  }

  function report(error) {
    console.error('Speech pack:', error);
    Toast.fromError(error);
  }

  /** The window for one request; resolves like `ensure`. */
  function open(request, { choosing }) {
    return new Promise((resolve) => {
      let language = request.language;
      const body = document.createElement('div');
      body.className = 'speech-setup';
      body.innerHTML = `
        <div class="speech-setup-hero" aria-hidden="true">
          <span class="speech-setup-wave"><i></i><i></i><i></i><i></i><i></i></span>
          <span class="speech-setup-arrow"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg></span>
          <span class="speech-setup-lines"><i></i><i></i><i></i></span>
        </div>
        <p class="speech-setup-text"></p>
        <label class="speech-setup-language">
          <span></span>
          <select></select>
        </label>
        <div class="speech-setup-pack"></div>
      `;
      body.querySelector('.speech-setup-text').textContent = I18n.t(
        choosing ? 'voice.setup.choose_text' : 'voice.setup.text'
      );
      body.querySelector('.speech-setup-language > span').textContent = I18n.t('voice.setup.language');
      const select = body.querySelector('select');
      Speech.languages().forEach(({ code, name }) => {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = name;
        option.selected = code === language;
        select.appendChild(option);
      });
      const view = SpeechPackView.create();
      body.querySelector('.speech-setup-pack').appendChild(view.element);

      const changed = () => language !== request.language;
      const settle = (result) => {
        if (result && changed()) SpeechLanguage.remember(request.chat, result.language);
        resolve(result);
      };

      const dialog = Dialog.open({
        title: I18n.t(choosing ? 'voice.setup.choose_title' : 'voice.setup.title'),
        bodyElement: body,
        buttons: [
          { id: 'close', variant: 'secondary', label: I18n.t('voice.setup.later'), confirmed: false },
          { id: 'main', variant: 'primary', label: I18n.t('voice.setup.download'), confirmed: true, onClick: act },
        ],
        onClose: (result) => {
          card = null;
          const pack = Speech.packFor(language);
          if (result && result.confirmed && pack && pack.state === 'ready') {
            settle({ language });
          } else if (Speech.isMoving(pack)) {
            // Goes on in the background, and so does what waits for it.
            if (changed()) SpeechLanguage.remember(request.chat, language);
            waiting.push({ language, resolve });
          } else {
            settle(null);
          }
        },
      });

      function act() {
        const pack = Speech.packFor(language);
        if (!pack || pack.state === 'ready') return true;
        (pack.state === 'downloading' ? Speech.pause(pack.id) : Speech.download(pack.id)).catch(report);
        return false;
      }

      function render() {
        const pack = Speech.packFor(language);
        if (!pack) return;
        view.render(pack);
        const main = dialog.buttons.get('main');
        const close = dialog.buttons.get('close');
        const labels = {
          absent: ['voice.setup.download', { size: SpeechPackView.megabytes(pack.size) }],
          paused: ['voice.pack.action.resume'],
          failed: ['voice.pack.action.retry'],
          downloading: ['voice.pack.action.pause'],
          checking: ['voice.pack.action.pause'],
          ready: ['voice.setup.recognize'],
        };
        main.textContent = I18n.t(...labels[pack.state]);
        main.disabled = pack.state === 'checking';
        close.textContent = I18n.t(Speech.isMoving(pack) ? 'voice.setup.background' : 'voice.setup.later');
        body.dataset.state = pack.state;
        select.disabled = Speech.isMoving(pack);
        if (typeof FormControls !== 'undefined') FormControls.sync(body);
        // Asked only for the pack: with it here there is nothing to press.
        if (pack.state === 'ready' && !choosing) dialog.close({ confirmed: true });
      }

      select.addEventListener('change', () => {
        language = select.value;
        render();
      });
      card = { render, dialog };
      render();
      // The dialog gives the focus to its first field; here it is the button.
      setTimeout(() => dialog.buttons.get('main').focus(), 60);
    });
  }

  async function request(wanted, options) {
    await Speech.ready();
    if (!Speech.isAvailable()) {
      Toast.show({ messageKey: 'voice.unavailable', variant: 'info' });
      return null;
    }
    const pack = Speech.packFor(wanted.language);
    if (!options.choosing) {
      if (Speech.canRecognize(wanted.language)) return { language: wanted.language };
      // Its download is already running in the background: wait along.
      if (Speech.isMoving(pack) && waiting.length) {
        return new Promise((resolve) => waiting.push({ language: wanted.language, resolve }));
      }
    }
    if (card) card.dialog.close({ confirmed: false });
    return open(wanted, options);
  }

  Speech.subscribe(onPacks);

  return {
    /** The pack for `language`: here already, or downloaded now. */
    ensure: (wanted) => request(wanted, { choosing: false }),
    /** Let the user name the language, then the same. */
    choose: (wanted) => request(wanted, { choosing: true }),
    percent,
  };
})();

if (typeof window !== 'undefined') {
  window.SpeechSetup = SpeechSetup;
}
