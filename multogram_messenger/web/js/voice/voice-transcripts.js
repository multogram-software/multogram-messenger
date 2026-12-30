/**
 * Messenger - Voice Transcripts
 *
 * What is said in a voice message or a video note, as text under it. A button
 * on the player asks for it; the text appears as it is recognised and can be
 * folded away, copied, or read again in another language.
 *
 *   VoiceTranscripts.mount(player);     // a `<voice-message>` / `<video-round>`
 *
 * Transcripts are kept by media for as long as the window is open, and never
 * written anywhere. The players come and go with the list's scrolling (and in
 * several places at once: the chat, a preview, a comment thread), so what
 * they show is always painted from here.
 */
const VoiceTranscripts = (function () {
  'use strict';

  const MAX_SECONDS = CONSTANTS.SPEECH.MAX_SECONDS;
  // Transcripts kept; the oldest go first.
  const MOST = 500;
  // How many messages around are looked at for the language.
  const TEXTS = 40;

  const icon = (body) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICONS = {
    ask: icon('<path d="M3 12h7"/><path d="m7 9 3 3-3 3"/><path d="m12.5 18 4.2-11L21 18"/><path d="M14 14.4h5.5"/>'),
    fold: icon('<path d="m7 14 5-5 5 5"/>'),
    unfold: icon('<path d="m7 10 5 5 5-5"/>'),
    stop: icon('<path d="M8 8l8 8"/><path d="M16 8l-8 8"/>'),
    copy: icon('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>'),
    language: icon('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5S9.6 5.8 12 3.5z"/>'),
  };

  // media id → { state, text, progress, open, cancel }; `state` is 'waiting'
  // (for its language pack), 'working', 'done', 'empty' or 'failed'.
  const transcripts = new Map();

  function keep(id, transcript) {
    transcripts.delete(id);
    transcripts.set(id, transcript);
    if (transcripts.size > MOST) transcripts.delete(transcripts.keys().next().value);
  }

  const players = (id) => document.querySelectorAll(
    `voice-message[data-media-id="${CSS.escape(id)}"], video-round[data-media-id="${CSS.escape(id)}"]`
  );

  // ------------------------------------------------------------------- where

  /** The chat a player's message is in, as the languages are kept by. */
  function chatOf(dialogId) {
    const account = AccountsComponent.getCurrentAccount();
    if (!account || dialogId == null || dialogId === '') return null;
    return `${account.tg_id || account.id}:${dialogId}`;
  }

  /** The texts of the messages around an element, newest last. */
  function textsAround(element) {
    let root = element;
    let found = [];
    while (root && root !== document.body && found.length < 8) {
      root = root.parentElement;
      if (root) found = root.querySelectorAll('.message-text');
    }
    return Array.from(found).slice(-TEXTS).map((node) => node.textContent);
  }

  // -------------------------------------------------------------- recognising

  async function soundOf(player) {
    const options = MediaViewer.resolveOptions(player);
    if (!options) throw new Error('The media cannot be resolved');
    const entry = await MediaCache.resolve(options);
    const answer = await fetch(entry.url);
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    return VoiceSound.decode(await answer.arrayBuffer());
  }

  async function start(player, { choosing = false } = {}) {
    const id = player.dataset.mediaId;
    const chat = chatOf(player.dataset.dialogId);
    const language = SpeechLanguage.resolve({ chat, texts: textsAround(player) });
    const transcript = { state: 'waiting', text: '', progress: null, open: true, cancel: null, language };
    let stopped = false;
    const previous = transcripts.get(id);

    const enter = () => {
      keep(id, transcript);
      paint(id);
    };
    transcript.cancel = () => {
      stopped = true;
      transcripts.delete(id);
      paint(id);
    };
    if (!choosing) enter();

    try {
      const found = await (choosing ? SpeechSetup.choose : SpeechSetup.ensure)({ language, chat });
      if (stopped) return;
      if (!found) {
        // Thought better of it: what was there stays.
        if (!choosing) transcripts.delete(id);
        else if (previous) keep(id, previous);
        paint(id);
        return;
      }
      transcript.language = found.language;
      transcript.state = 'working';
      enter();
      const samples = await soundOf(player);
      if (stopped) return;
      const work = Speech.recognize(samples, {
        language: found.language,
        onProgress: (progress) => {
          transcript.progress = progress;
          transcript.text = progress.text;
          paint(id);
        },
      });
      transcript.cancel = () => {
        stopped = true;
        work.cancel();
        transcripts.delete(id);
        paint(id);
      };
      transcript.text = await work.text;
      if (stopped) return;
      transcript.state = transcript.text ? 'done' : 'empty';
    } catch (error) {
      if (stopped || (error && error.cancelled)) return;
      console.error('Transcript failed:', error);
      transcript.state = 'failed';
    }
    transcript.cancel = null;
    transcript.progress = null;
    paint(id);
  }

  // ------------------------------------------------------------------ drawing

  function buttonOf(transcript) {
    if (!transcript) return { icon: 'ask', label: 'voice.transcript.ask' };
    if (transcript.cancel) return { icon: 'stop', label: 'voice.transcript.stop' };
    return transcript.open
      ? { icon: 'fold', label: 'voice.transcript.fold' }
      : { icon: 'unfold', label: 'voice.transcript.unfold' };
  }

  function noteOf(id, transcript) {
    const { progress } = transcript;
    switch (transcript.state) {
      case 'waiting': {
        const pack = Speech.packFor(transcript.language);
        return Speech.isMoving(pack)
          ? I18n.t('voice.transcript.waiting', { percent: SpeechSetup.percent(transcript.language) })
          : I18n.t('voice.transcript.preparing');
      }
      case 'working':
        return progress && progress.done
          ? I18n.t('voice.transcript.working_share', { percent: Math.round((progress.done / progress.total) * 100) })
          : I18n.t('voice.transcript.working');
      case 'empty':
        return I18n.t('voice.transcript.empty');
      case 'failed':
        return I18n.t('voice.transcript.failed');
      default:
        return '';
    }
  }

  function action(name, key, withText) {
    const label = I18n.t(key);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = withText ? 'transcript-link' : 'transcript-action';
    button.dataset.transcript = name;
    if (withText) {
      button.textContent = label;
    } else {
      button.innerHTML = ICONS[name];
      button.setAttribute('aria-label', label);
      button.setAttribute('data-tooltip', label);
    }
    return button;
  }

  function drawPanel(panel, id, transcript) {
    panel.dataset.state = transcript.state;
    panel.textContent = '';
    if (transcript.text) {
      const text = document.createElement('div');
      text.className = 'transcript-text';
      text.textContent = transcript.text;
      panel.appendChild(text);
    }
    const note = noteOf(id, transcript);
    if (note) {
      const line = document.createElement('div');
      line.className = 'transcript-note';
      line.textContent = note;
      panel.appendChild(line);
    }
    if (transcript.state === 'done') {
      const actions = document.createElement('div');
      actions.className = 'transcript-actions';
      actions.append(action('copy', 'voice.transcript.copy'), action('language', 'voice.transcript.language'));
      panel.appendChild(actions);
    } else if (transcript.state === 'empty') {
      panel.appendChild(action('language', 'voice.transcript.language', true));
    } else if (transcript.state === 'failed') {
      panel.appendChild(action('retry', 'voice.pack.action.retry', true));
    }
  }

  function draw(player) {
    const id = player.dataset.mediaId;
    const button = player.querySelector('.transcribe-btn');
    if (!id || !button) return;
    const transcript = transcripts.get(id);

    const look = buttonOf(transcript);
    if (button.dataset.icon !== look.icon) {
      button.dataset.icon = look.icon;
      button.innerHTML = ICONS[look.icon];
    }
    button.classList.toggle('is-working', !!(transcript && transcript.cancel));
    button.setAttribute('aria-label', I18n.t(look.label));
    button.setAttribute('data-tooltip', I18n.t(look.label));
    button.setAttribute('aria-expanded', String(!!transcript && transcript.open));

    let panel = player.nextElementSibling;
    if (!panel || !panel.classList.contains('voice-transcript')) panel = null;
    if (!transcript || !transcript.open) {
      if (panel) panel.remove();
      return;
    }
    if (!panel) {
      panel = document.createElement('div');
      panel.className = 'voice-transcript';
      panel.setAttribute('aria-live', 'polite');
      player.after(panel);
    }
    panel.dataset.media = id;
    drawPanel(panel, id, transcript);
  }

  function paint(id) {
    players(id).forEach(draw);
  }

  /** Give a player its button, and the transcript it has. Idempotent. */
  function mount(player) {
    if (!player || !player.dataset || !player.dataset.mediaId) return;
    if (!player.querySelector('.transcribe-btn')) {
      if ((parseFloat(player.dataset.duration) || 0) > MAX_SECONDS) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'transcribe-btn';
      const host = player.querySelector('.voice-message-top') || player;
      host.appendChild(button);
      Speech.ready();
    }
    draw(player);
  }

  // ------------------------------------------------------------------- clicks

  function playerOf(target) {
    const panel = target.closest('.voice-transcript');
    return panel ? panel.previousElementSibling : target.closest('voice-message, video-round');
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      Toast.show({ messageKey: 'voice.transcript.copied', variant: 'success' });
    } catch (error) {
      Toast.error({ messageKey: 'voice.transcript.copy_failed' });
    }
  }

  // On the document: the list redraws its messages from saved markup, and
  // buttons in it have to go on working.
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element
      ? event.target.closest('.transcribe-btn, [data-transcript]')
      : null;
    // While messages are being selected a click selects.
    if (!target || target.closest('.selection-mode')) return;
    const player = playerOf(target);
    if (!player) return;
    event.preventDefault();
    event.stopPropagation();

    const id = player.dataset.mediaId;
    const transcript = transcripts.get(id);
    const name = target.dataset.transcript;
    if (name === 'copy') copy(transcript ? transcript.text : '');
    else if (name === 'language') start(player, { choosing: true });
    else if (name === 'retry' || !transcript) start(player);
    else if (transcript.cancel) transcript.cancel();
    else {
      transcript.open = !transcript.open;
      paint(id);
    }
  }, true);

  // The share of a pack that is still coming.
  Speech.subscribe(() => transcripts.forEach((transcript, id) => {
    if (transcript.state === 'waiting') paint(id);
  }));
  window.addEventListener('languageChanged', () => {
    document.querySelectorAll('voice-message, video-round').forEach(draw);
  });

  return { mount, chatOf, textsAround };
})();

if (typeof window !== 'undefined') {
  window.VoiceTranscripts = VoiceTranscripts;
}
