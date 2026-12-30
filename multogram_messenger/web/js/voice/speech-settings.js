/**
 * Messenger - Speech Settings
 *
 * The «Voice» section of the settings: the microphone, the language to expect
 * and the language packs on this computer. The two choices are saved with the
 * rest of the settings (`ModalsComponent`); a pack is downloaded, paused or
 * removed at once.
 */
const SpeechSettings = (function () {
  'use strict';

  const MODAL = 'settings-modal';
  const views = new Map();
  let shown = false;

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
    const devices = VoiceRecorder.isSupported() ? await VoiceRecorder.microphones() : [];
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
    byId('voice-settings').classList.toggle('hidden', !available && !VoiceRecorder.isSupported());
    if (!available) return;
    Speech.packs().forEach((pack) => {
      let view = views.get(pack.id);
      if (!view) {
        view = SpeechPackView.create({ onAction: act, credit: true });
        views.set(pack.id, view);
        host.appendChild(view.element);
      }
      view.render(pack);
    });
  }

  async function show() {
    shown = true;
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
  Speech.subscribe(() => { if (shown) renderPacks(); });
  window.addEventListener('languageChanged', () => {
    if (!shown) return;
    renderPacks();
    renderLanguages(byId('speech-language').value);
  });

  return { values };
})();

if (typeof window !== 'undefined') {
  window.SpeechSettings = SpeechSettings;
}
