/**
 * Messenger - Speech Settings
 *
 * The «Voice» section of the settings: the microphone, the language to expect
 * and the language packs. The two choices are saved with the rest of the
 * settings (`ModalsComponent`); a pack is downloaded, paused or removed at
 * once.
 *
 * A few packs are listed as they are. Of many, those on this computer are, and
 * the others are found by their language.
 */
const SpeechSettings = (function () {
  'use strict';

  const MODAL = 'settings-modal';
  // More packs than this are not listed one under another.
  const MOST_LISTED = 6;
  const views = new Map();
  let shown = false;
  // The language whose packs are offered.
  let sought = '';

  const byId = (id) => document.getElementById(id);

  function option(value, text) {
    const element = document.createElement('option');
    element.value = value;
    element.textContent = text;
    return element;
  }

  /** Fill a select, keeping its first entry and what is chosen. */
  function fill(select, entries, value) {
    const first = select.options[0];
    select.textContent = '';
    select.append(first, ...entries.map((entry) => option(entry.value, entry.text)));
    select.value = value;
    if (select.selectedIndex < 0) select.value = first.value;
    // Rebuilds the menu drawn over the select.
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function renderMicrophones() {
    const select = byId('voice-microphone');
    const row = byId('voice-microphone-row');
    if (!select || !row) return;
    const devices = Microphone.isSupported() ? await Microphone.list() : [];
    const names = new Set(devices.map((device) => device.label));
    row.classList.toggle('hidden', names.size < 2);
    // One that is unplugged now stays chosen.
    const saved = ModalsComponent.getSettings().microphone || '';
    if (saved) names.add(saved);
    fill(select, Array.from(names, (name) => ({ value: name, text: name })), saved);
  }

  function renderLanguages(value) {
    const select = byId('speech-language');
    if (!select) return;
    const entries = Speech.languages().map(({ code, name }) => ({ value: code, text: name }));
    fill(select, entries, value);
    const offered = byId('speech-pack-language');
    fill(offered, entries.filter((entry) => entry.value !== offered.options[0].value), sought);
  }

  /** The first entry of the list of offers: the language most likely meant. */
  function seek() {
    const chosen = SpeechLanguage.chosen();
    sought = chosen === SpeechLanguage.AUTO ? I18n.current : chosen;
    const first = byId('speech-pack-language').options[0];
    first.value = sought;
    first.textContent = SpeechLanguage.name(sought);
  }

  async function act(name, pack) {
    if (!pack) return;
    try {
      if (name === 'remove') {
        if (pack.state === 'ready') {
          const agreed = await Dialog.confirm(
            I18n.t('voice.pack.remove_message', { languages: SpeechPackView.languages(pack) }),
            { titleKey: 'voice.pack.remove_title', okLabelKey: 'voice.pack.action.remove', danger: true }
          );
          if (!agreed) return;
        }
        await Speech.remove(pack.id);
      } else if (name === 'pause') {
        await Speech.pause(pack.id);
      } else {
        await Speech.download(pack.id);
      }
    } catch (error) {
      console.error('Speech pack:', error);
      Toast.fromError(error);
    }
  }

  function renderPacks() {
    const host = byId('speech-packs');
    if (!host) return;
    const available = Speech.isAvailable();
    byId('speech-settings').classList.toggle('hidden', !available);
    byId('voice-settings').classList.toggle('hidden', !available && !Microphone.isSupported());
    if (!available) return;
    const packs = Speech.packs();
    const many = packs.length > MOST_LISTED;
    const listed = many ? packs.filter((pack) => pack.state !== 'absent') : packs;
    const offered = packs.filter((pack) => !listed.includes(pack) && pack.languages.includes(sought));
    place(host, listed);
    place(byId('speech-pack-offers'), offered);
    byId('speech-packs-title').classList.toggle('hidden', !listed.length);
    byId('speech-pack-search').classList.toggle('hidden', !many);
  }

  /** Show the packs in their order; those already there stay untouched. */
  function place(host, packs) {
    const elements = packs.map((pack) => {
      if (!views.has(pack.id)) views.set(pack.id, SpeechPackView.create({ onAction: act, credit: true }));
      const view = views.get(pack.id);
      view.render(pack);
      return view.element;
    });
    const same = elements.length === host.children.length
      && elements.every((element, index) => element === host.children[index]);
    if (!same) host.replaceChildren(...elements);
  }

  async function show() {
    shown = true;
    seek();
    renderPacks();
    renderMicrophones();
    await Speech.refresh().catch(() => {});
    if (!shown) return;
    renderPacks();
    renderLanguages(SpeechLanguage.chosen());
  }

  /** The two choices as the section shows them, for saving. */
  function values() {
    const saved = ModalsComponent.getSettings();
    // A list that is not on screen has nothing to say about the choice.
    const read = (id, row, value) => {
      const select = byId(id);
      const hidden = !select || byId(row).classList.contains('hidden');
      return hidden ? value : select.value;
    };
    return {
      microphone: read('voice-microphone', 'voice-microphone-row', saved.microphone),
      speechLanguage: read('speech-language', 'speech-settings', saved.speechLanguage),
    };
  }

  document.addEventListener('modal-shown', (event) => {
    if (event.detail.modalId === MODAL) show();
  });
  document.addEventListener('modal-hiding', (event) => {
    if (event.detail.modalId === MODAL) shown = false;
  });
  document.addEventListener('change', (event) => {
    if (!shown || event.target.id !== 'speech-pack-language' || event.target.value === sought) return;
    sought = event.target.value;
    renderPacks();
  });
  Speech.subscribe(() => { if (shown) renderPacks(); });
  window.addEventListener('languageChanged', () => {
    if (!shown) return;
    const first = byId('speech-pack-language').options[0];
    first.textContent = SpeechLanguage.name(first.value);
    renderPacks();
    renderLanguages(byId('speech-language').value);
  });

  return { values };
})();

if (typeof window !== 'undefined') {
  window.SpeechSettings = SpeechSettings;
}
