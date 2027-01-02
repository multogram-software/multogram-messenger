/**
 * Messenger - Voice Composer
 *
 * The microphone of a message field. With the field empty it takes the place
 * of the send button and records a voice message; with text in it, it stays
 * beside the send button and what is said is added to the text. Beside it, a
 * camera records a video message. While recording, a bar takes over the field:
 *
 *   🗑  ● 0:07  ▂▅▇▃▂▆▅▂  ⏸  [→ text]  [send]
 *
 * Paused, the recording can be listened to, gone on with, sent or turned into
 * text. It belongs to its chat: leaving the chat pauses it, coming back shows
 * it again, and one thrown away can be taken back from the notice.
 *
 * A video message has a booth over the field (`VideoBooth`). It opens with
 * the cameras on and nothing recorded, for the user to choose a shape and see
 * themselves first.
 *
 * Keys, while recording: Enter sends, Space pauses and goes on, Escape pauses
 * and then throws away. Before a video message, Enter and Space start it.
 *
 *   const voice = VoiceComposer.attach(area, {
 *     sendButton,                    // the field's own send button
 *     chat: () => 'account:dialog',  // whose recording it is, null: no chat
 *     texts: () => [...],            // messages around, for the language
 *     canSend: () => true,           // voice messages are allowed here
 *     canSendVideo: () => true,      // and video messages; optional
 *     canType: () => true,           // the field takes text
 *     isEmpty: () => true,           // nothing to send in the field
 *     insert(text) {},               // add recognised text to the field
 *     send(recording) {},            // { kind, blob, seconds } and for a voice
 *                                    // { waveform }, for a video { width,
 *                                    // height, events, picture }
 *     focus() {},                    // back to the field
 *   });
 *   voice.update();                  // the field or the permissions changed
 *   voice.sync();                    // another chat is open
 *   voice.destroy();
 */
const VoiceComposer = (function () {
  'use strict';

  const { MIN_SECONDS, UNDO_DURATION } = CONSTANTS.VOICE;
  const MAX_SPEECH_SECONDS = CONSTANTS.SPEECH.MAX_SECONDS;

  // The live waveform, in CSS pixels — the rail of a voice message.
  const BAR = 3;
  const GAP = 2;
  const STEP = BAR + GAP;
  // How often the recorder reports a level.
  const LEVEL_MS = (CONSTANTS.VOICE.BATCH / CONSTANTS.VOICE.SAMPLE_RATE) * 1000;

  const svg = (size, body, filled) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" ${
    filled ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
  }>${body}</svg>`;

  const ICONS = {
    microphone: svg(22, '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3"/>'),
    camera: svg(22, '<rect x="2.8" y="6" width="12.4" height="12" rx="3.4"/><path d="m15.2 10.6 4.5-2.7a1 1 0 0 1 1.5.9v6.4a1 1 0 0 1-1.5.9l-4.5-2.7"/>'),
    record: svg(20, '<circle cx="12" cy="12" r="6.5"/>', true),
    discard: svg(20, '<path d="M4 7h16"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/><path d="m6 7 1 12a1.5 1.5 0 0 0 1.5 1.4h7A1.5 1.5 0 0 0 17 19l1-12"/>'),
    pause: svg(20, '<rect x="6.8" y="5.5" width="3.8" height="13" rx="1.4"/><rect x="13.4" y="5.5" width="3.8" height="13" rx="1.4"/>', true),
    play: svg(20, '<path d="M9.55 6.04 17.93 11.1a1.05 1.05 0 0 1 0 1.8l-8.38 5.06A1.05 1.05 0 0 1 8 17.06V6.94a1.05 1.05 0 0 1 1.55-.9z"/>', true),
    text: svg(20, '<path d="M4 6h16"/><path d="M4 11h9"/><path d="M4 16h6"/><path d="m13.5 20 3.6-9 3.6 9"/><path d="M14.7 17.2h4.8"/>'),
    send: svg(18, '<path d="M2,21L23,12L2,3V10L17,12L2,14V21Z"/>', true),
    cancel: svg(20, '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>'),
  };

  const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function time(seconds) {
    const whole = Math.floor(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  }

  // What the two kinds of recording are called.
  const TEXTS = {
    voice: {
      title: 'voice.recording', continue: 'voice.continue', listen: 'voice.listen', send: 'voice.send',
      interrupted: 'voice.interrupted', failed: 'voice.error.failed',
    },
    video: {
      title: 'video_message.recording', continue: 'video_message.continue', listen: 'video_message.watch',
      send: 'video_message.send', interrupted: 'video_message.interrupted', limit: 'video_message.limit',
      failed: 'video_message.error.failed',
    },
  };

  /** Why a recording did not start, in words. */
  const problem = (error) => (
    `${error.device === 'camera' ? 'video_message' : 'voice'}.error.${error.reason || 'failed'}`);

  /** Every composer's recordings: chat → { recorder, ... } waiting there. */
  const kept = new Map();

  // One microphone, one recording at a time: { field, take }.
  let live = null;

  const release = (take) => { if (live && live.take === take) live = null; };

  // -------------------------------------------------------------- waveform

  /** The bars of a recording: running while it goes, a seek bar after. */
  class Rail {
    constructor(canvas, onSeek) {
      this.canvas = canvas;
      this.context = canvas.getContext('2d');
      this.levels = [];
      this.running = false;
      this.progress = null;
      this.frame = 0;
      this.arrived = 0;
      this.outline = [];
      this.outlined = 0;
      this.observer = new ResizeObserver(() => this.draw());
      this.observer.observe(canvas);
      canvas.addEventListener('pointerdown', (event) => {
        if (this.running || !onSeek) return;
        canvas.setPointerCapture(event.pointerId);
        const seek = (moved) => {
          const box = canvas.getBoundingClientRect();
          onSeek(Math.max(0, Math.min(1, (moved.clientX - box.left) / box.width)));
        };
        seek(event);
        const done = () => {
          canvas.removeEventListener('pointermove', seek);
          canvas.removeEventListener('pointerup', done);
          canvas.removeEventListener('pointercancel', done);
        };
        canvas.addEventListener('pointermove', seek);
        canvas.addEventListener('pointerup', done);
        canvas.addEventListener('pointercancel', done);
      });
    }

    show(levels, running) {
      this.levels = levels;
      this.running = running;
      this.arrived = performance.now();
      this.draw();
      this.animate();
    }

    animate() {
      cancelAnimationFrame(this.frame);
      if (!this.running || calm()) return;
      const step = () => {
        this.draw();
        this.frame = requestAnimationFrame(step);
      };
      this.frame = requestAnimationFrame(step);
    }

    /** A new level: the rail moves on by one. */
    push() {
      this.arrived = performance.now();
      if (calm()) this.draw();
    }

    draw() {
      const { canvas, context } = this;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (!width || !height) return;
      const ratio = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);

      const style = getComputedStyle(canvas);
      const count = Math.floor((width + GAP) / STEP);
      const paint = (x, level, colour, alpha) => {
        const tall = Math.max(BAR, level * height);
        context.globalAlpha = alpha;
        context.fillStyle = colour;
        context.beginPath();
        context.roundRect(x, (height - tall) / 2, BAR, tall, BAR / 2);
        context.fill();
      };
      const accent = style.getPropertyValue('--accent-color').trim() || style.color;
      const muted = style.color;

      if (this.running) {
        // Two levels a bar. The bars glide between arrivals and fade out
        // at the left edge, where the older ones leave.
        const { levels } = this;
        const total = Math.ceil(levels.length / 2);
        const half = Math.min(0.5, (performance.now() - this.arrived) / (LEVEL_MS * 2));
        const glide = calm() ? STEP : ((levels.length % 2 ? 0 : 0.5) + half) * STEP;
        for (let index = 0; index <= count + 1; index += 1) {
          const x = width - BAR - index * STEP + STEP - glide;
          const bar = total - 1 - index;
          const edge = Math.min(1, Math.max(0, x / 48));
          if (bar < 0) paint(x, 0, muted, 0.35 * edge);
          else {
            const level = Math.max(levels[bar * 2], levels[bar * 2 + 1] || 0);
            paint(x, Math.min(1, Math.sqrt(level) * 1.15), accent, edge);
          }
        }
        return;
      }
      if (this.outline.length !== count || this.outlined !== this.levels.length) {
        this.outline = VoiceSound.outline(this.levels, count);
        this.outlined = this.levels.length;
      }
      this.outline.forEach((level, index) => {
        const ahead = this.progress !== null && index / count >= this.progress;
        paint(index * STEP, level, ahead ? muted : accent, ahead ? 0.55 : 1);
      });
    }

    destroy() {
      cancelAnimationFrame(this.frame);
      this.observer.disconnect();
    }
  }

  // ----------------------------------------------------------------- field

  class Field {
    constructor(area, options) {
      this.area = area;
      this.options = options;
      this.take = null;           // the recording shown in the bar
      this.bar = null;
      this.chat = null;
      this.button = document.createElement('button');
      this.button.type = 'button';
      this.button.className = 'btn-icon voice-btn';
      this.button.hidden = true;
      this.button.innerHTML = ICONS.microphone;
      this.button.setAttribute('data-tooltip-placement', 'top');
      this.button.addEventListener('click', () => this.begin());
      options.sendButton.before(this.button);
      this.camera = this.cameraButton();

      this.onKey = (event) => this.handleKey(event);
      document.addEventListener('keydown', this.onKey, true);
      this.unsubscribe = Speech.subscribe(() => this.update());
      Speech.ready();
      this.sync();
    }

    /** The button of video messages; null where the field sends none. */
    cameraButton() {
      if (!this.options.canSendVideo) return null;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-icon voice-btn';
      button.hidden = true;
      button.innerHTML = ICONS.camera;
      button.setAttribute('data-tooltip-placement', 'top');
      ['tooltip', 'aria-label'].forEach((name) => {
        button.setAttribute(name === 'tooltip' ? 'data-tooltip' : name, I18n.t('video_message.record'));
        button.setAttribute(`data-i18n-${name}`, 'video_message.record');
      });
      button.addEventListener('click', () => this.beginVideo());
      this.button.before(button);
      this.unwatch = Camera.subscribe(() => this.update());
      VideoRecorder.ready().then((can) => {
        this.films = can;
        this.update();
      });
      return button;
    }

    // ------------------------------------------------------------- button

    /** What the microphone does now: 'message', 'text' or null. */
    get purpose() {
      const { canSend, canType, isEmpty } = this.options;
      if (!VoiceRecorder.isSupported() || !this.options.chat()) return null;
      if (isEmpty() && canSend()) return 'message';
      return canType() && Speech.isAvailable() ? 'text' : null;
    }

    update() {
      const purpose = this.purpose;
      this.button.hidden = !purpose;
      if (this.camera) this.camera.hidden = !this.canFilm;
      // Alone, it stands where the send button does.
      this.area.classList.toggle('has-voice-only', !!purpose && this.options.isEmpty());
      const label = purpose === 'text' ? 'voice.dictate' : 'voice.record';
      if (this.button.getAttribute('data-i18n-tooltip') !== label) {
        ['data-tooltip', 'aria-label'].forEach((name) => this.button.setAttribute(name, I18n.t(label)));
        this.button.setAttribute('data-i18n-tooltip', label);
        this.button.setAttribute('data-i18n-aria-label', label);
      }
      if (this.take) this.render();
    }

    /** Whether a video message can be made here now. */
    get canFilm() {
      const { chat, isEmpty, canSendVideo } = this.options;
      return !!this.films && Camera.count() > 0 && !!chat() && isEmpty() && canSendVideo();
    }

    /** The language the speech in this chat is in, by all signs. */
    wanted() {
      const { chat } = this;
      return { chat, language: SpeechLanguage.resolve({ chat, texts: this.options.texts() }) };
    }

    /** Another chat is open: its recording, if one waits there. */
    sync() {
      const chat = this.options.chat();
      if (chat !== this.chat) {
        this.leave();
        this.chat = chat;
        const take = chat && kept.get(chat);
        if (take) {
          kept.delete(chat);
          this.show(take);
        }
      }
      this.update();
    }

    /** Put the recording aside for its chat. */
    leave() {
      const take = this.take;
      if (!take) return;
      this.hide();
      this.stopRecognition(take);
      this.stopListening(take);
      take.state = 'paused';
      const short = take.recorder.seconds < MIN_SECONDS;
      take.recorder.pause();
      release(take);
      if (short) take.recorder.discard();
      else kept.set(this.chat, take);
    }

    // ---------------------------------------------------------- recording

    async begin() {
      const { purpose } = this;
      if (this.take || !purpose) return;
      // Here speech can only become text. What that needs comes before the
      // words, and its arrival does not start a recording by itself.
      const wanted = this.wanted();
      if (purpose === 'text' && !Speech.canRecognize(wanted.language)) {
        const found = await SpeechSetup.ensure(wanted);
        if (found) Toast.show({ messageKey: 'voice.pack.arrived', variant: 'success', dedupeKey: 'speech-arrived' });
        return;
      }
      const take = this.newTake('voice', purpose);
      take.recorder = VoiceRecorder.create(this.handlers(take));
      this.show(take);
      await this.record(take);
    }

    newTake(kind, purpose) {
      return {
        kind,
        state: 'starting',
        purpose,
        recorder: null,
        player: null,
        job: null,
        progress: null,
      };
    }

    handlers(take) {
      return {
        onLevel: (level, seconds) => {
          if (this.take !== take || !this.bar) return;
          this.bar.rail.push();
          this.bar.time.textContent = time(seconds);
        },
        onInterrupted: (reason) => this.interrupted(take, reason),
      };
    }

    /** Open the booth: the cameras go on, nothing is recorded yet. */
    async beginVideo() {
      if (this.take || this.opening || !this.canFilm) return;
      this.opening = true;
      const { chat } = this;
      const { allowed, reason } = await VideoEffects.check();
      this.opening = false;
      if (this.take || this.chat !== chat || !this.canFilm) return;
      const take = this.newTake('video', 'message');
      take.state = 'ready';
      take.reason = reason;
      take.recorder = VideoRecorder.create({
        ...VideoBooth.choice(),
        effects: allowed,
        ...this.handlers(take),
        onChange: () => {
          if (this.take !== take) return;
          take.booth.update();
          this.render();
        },
        onSecondFailed: (error) => {
          const messageKey = error.reason === 'missing' ? 'video_message.second_missing' : problem(error);
          Toast.show({ messageKey, variant: 'info', dedupeKey: 'second-camera' });
        },
      });
      if (!(await this.claim(take, () => this.show(take)))) return;
      try {
        await take.recorder.look();
      } catch (error) {
        release(take);
        if (take.gone || this.take !== take) return;
        console.warn('The camera did not open:', error);
        Toast.error({ messageKey: problem(error) });
        this.drop(take);
      }
    }

    /** Nothing else records or plays from now on. */
    async claim(take, show) {
      if (typeof PlaybackController !== 'undefined') PlaybackController.pause();
      if (live && live.take !== take) await live.field.pause(live.take);
      if (show && !this.take) show();
      if (this.take !== take) return false;
      live = { field: this, take };
      return true;
    }

    /** Start, or go on after a pause. */
    async record(take) {
      this.stopListening(take);
      // Listening to something while recording would record that too.
      if (!(await this.claim(take))) return;
      take.state = 'starting';
      this.render();
      try {
        await take.recorder.start();
      } catch (error) {
        release(take);
        if (take.gone) return;
        console.warn('Recording did not start:', error);
        Toast.error({ messageKey: problem(error) });
        if (take.recorder.seconds > 0) {
          take.state = 'paused';
          if (this.take === take) this.render();
        } else {
          this.drop(take);
        }
        return;
      }
      if (this.take !== take || take.state !== 'starting') {
        // Left or paused while the microphone was being opened.
        take.recorder.pause();
        release(take);
        return;
      }
      take.state = 'recording';
      this.render();
    }

    async pause(take) {
      // A booth with nothing recorded in it has nothing to keep.
      if (take.state === 'ready') take.field.drop(take);
      if (take.state !== 'recording' && take.state !== 'starting') return;
      take.state = 'paused';
      await take.recorder.pause();
      release(take);
      if (this.take === take) this.render();
    }

    interrupted(take, reason) {
      release(take);
      if (take.state === 'recording') take.state = 'paused';
      if (this.take !== take) return;
      this.render();
      const messageKey = TEXTS[take.kind][reason === 'limit' ? 'limit' : 'interrupted'];
      if (messageKey) Toast.show({ messageKey, variant: 'info' });
    }

    // --------------------------------------------------------- outcomes

    /** Whether the chat takes a recording of this kind. */
    takes(kind) {
      return kind === 'video' ? this.options.canSendVideo() : this.options.canSend();
    }

    async send(take) {
      if (take.busy || !this.takes(take.kind)) return;
      take.busy = true;
      this.stopListening(take);
      await this.pause(take);
      // The chat was left meanwhile: the recording waits there, unsent.
      const left = () => this.take !== take;
      if (left()) {
        take.busy = false;
        return;
      }
      if (take.recorder.seconds < MIN_SECONDS) {
        this.drop(take);
        Toast.show({ messageKey: 'voice.too_short', variant: 'info' });
        return;
      }
      try {
        const { recorder } = take;
        const blob = await recorder.file();
        if (left()) {
          take.busy = false;
          return;
        }
        const recording = {
          kind: take.kind,
          blob,
          seconds: recorder.seconds,
          ...(take.kind === 'video' ? recorder.describe() : { waveform: VoiceSound.waveform(recorder.levels) }),
        };
        this.drop(take);
        this.options.send(recording);
      } catch (error) {
        console.error('Recording could not be finished:', error);
        take.busy = false;
        Toast.error({ messageKey: TEXTS[take.kind].failed });
      }
    }

    async toText(take) {
      if (take.busy || take.job) return;
      this.stopListening(take);
      await this.pause(take);
      if (this.take !== take) return;
      if (take.recorder.seconds < MIN_SECONDS) {
        this.drop(take);
        Toast.show({ messageKey: 'voice.too_short', variant: 'info' });
        return;
      }
      if (take.recorder.seconds > MAX_SPEECH_SECONDS) {
        Toast.show({ messageKey: 'voice.too_long', params: { count: MAX_SPEECH_SECONDS / 60 }, variant: 'info' });
        return;
      }
      const wanted = this.wanted();
      const job = { cancel() { job.stopped = true; } };
      take.job = job;
      const current = () => this.take === take && take.job === job && !job.stopped;
      try {
        const found = await SpeechSetup.ensure(wanted);
        if (!current()) return;
        if (!found) {
          take.job = null;
          this.render();
          return;
        }
        take.state = 'recognizing';
        take.progress = { done: 0, total: 0, text: '' };
        this.render();
        const samples = await VoiceSound.decode(await take.recorder.file());
        if (!current()) return;
        const work = Speech.recognize(samples, {
          language: found.language,
          onProgress: (progress) => {
            if (!current()) return;
            take.progress = progress;
            this.renderProgress(take);
          },
        });
        job.cancel = () => {
          job.stopped = true;
          work.cancel();
        };
        const text = await work.text;
        if (!current()) return;
        if (!text) {
          this.backToPaused(take);
          Toast.show({ messageKey: 'voice.nothing_heard', variant: 'info' });
          return;
        }
        this.drop(take);
        this.options.insert(text);
      } catch (error) {
        if (!current()) return;
        console.error('Speech to text failed:', error);
        this.backToPaused(take);
        Toast.error({
          messageKey: 'voice.recognition_failed',
          action: { labelKey: 'voice.pack.action.retry', onClick: () => { if (this.take === take) this.toText(take); } },
        });
      }
    }

    backToPaused(take) {
      take.job = null;
      take.progress = null;
      take.state = 'paused';
      this.render();
    }

    stopRecognition(take) {
      if (take.job) take.job.cancel();
      take.job = null;
      take.progress = null;
    }

    /** Throw the recording away; a notice offers it back for a while. */
    discard(take) {
      const chat = this.chat;
      const worthIt = take.recorder.seconds >= 2;
      this.stopRecognition(take);
      this.stopListening(take);
      if (!worthIt) {
        this.drop(take);
        this.options.focus();
        return;
      }
      take.state = 'paused';
      take.recorder.pause();
      release(take);
      this.hide();
      this.options.focus();
      let restored = false;
      Toast.show({
        messageKey: 'voice.discarded',
        variant: 'info',
        duration: UNDO_DURATION,
        dedupe: false,
        action: {
          labelKey: 'voice.restore',
          onClick: () => {
            restored = true;
            if (this.chat === chat && !this.take && this.area.isConnected) this.show(take);
            else if (!kept.has(chat)) kept.set(chat, take);
          },
        },
      });
      setTimeout(() => { if (!restored) take.recorder.discard(); }, UNDO_DURATION + 1000);
    }

    /** The recording is done with. */
    drop(take) {
      take.gone = true;
      this.stopRecognition(take);
      this.stopListening(take);
      release(take);
      take.recorder.discard();
      if (this.take === take) this.hide();
    }

    // ---------------------------------------------------------- listening

    async listen(take) {
      if (take.player) {
        if (take.player.paused) await take.player.play();
        else take.player.pause();
        return;
      }
      if (typeof PlaybackController !== 'undefined') PlaybackController.pause();
      const url = URL.createObjectURL(await take.recorder.file());
      if (this.take !== take || take.state !== 'paused') {
        URL.revokeObjectURL(url);
        return;
      }
      const player = take.booth ? take.booth.review(url) : new Audio(url);
      take.player = player;
      take.playerUrl = url;
      const paint = () => {
        if (this.take !== take || !this.bar || take.player !== player) return;
        this.bar.rail.progress = player.currentTime / take.recorder.seconds;
        this.bar.rail.draw();
        this.bar.time.textContent = time(player.currentTime);
        if (!player.paused) requestAnimationFrame(paint);
      };
      player.addEventListener('play', () => { this.render(); paint(); });
      player.addEventListener('pause', () => this.render());
      player.addEventListener('ended', () => { this.stopListening(take); this.render(); });
      await player.play().catch((error) => {
        console.warn('The recording could not be played:', error);
        this.stopListening(take);
      });
    }

    seek(share) {
      const take = this.take;
      if (!take || take.state !== 'paused') return;
      const move = () => {
        if (!take.player) return;
        take.player.currentTime = share * take.recorder.seconds;
        this.bar.rail.progress = share;
        this.bar.rail.draw();
        this.bar.time.textContent = time(take.player.currentTime);
      };
      if (take.player) move();
      else this.listen(take).then(move);
    }

    stopListening(take) {
      if (!take.player) return;
      const player = take.player;
      take.player = null;
      player.pause();
      if (take.booth) take.booth.endReview();
      URL.revokeObjectURL(take.playerUrl);
      if (this.take === take && this.bar) this.bar.rail.progress = null;
    }

    // ---------------------------------------------------------------- bar

    show(take) {
      this.take = take;
      take.field = this;
      if (take.kind === 'video') {
        take.booth = VideoBooth.open(this.area.parentElement, take.recorder, { reason: take.reason });
      }
      const element = document.createElement('div');
      element.className = 'voice-bar';
      element.tabIndex = -1;
      element.setAttribute('role', 'group');
      element.setAttribute('aria-label', I18n.t(TEXTS[take.kind].title));
      element.innerHTML = `
        <button type="button" class="btn-icon voice-bar-discard" data-act="discard">${ICONS.discard}</button>
        <button type="button" class="btn-icon voice-bar-listen" data-act="listen">${ICONS.play}</button>
        <span class="voice-bar-dot" aria-hidden="true"></span>
        <span class="voice-bar-time" role="timer">0:00</span>
        <span class="voice-bar-rail"><canvas></canvas></span>
        <span class="voice-bar-words" aria-live="polite"></span>
        <span class="voice-bar-hint"></span>
        <button type="button" class="btn-icon voice-bar-toggle" data-act="toggle"></button>
        <button type="button" class="btn-icon voice-bar-text" data-act="text">${ICONS.text}</button>
        <button type="button" class="send-btn voice-bar-send" data-act="send">${ICONS.send}</button>
      `;
      // Above the bar: beside a button a tooltip would cover the waveform.
      element.querySelectorAll('button').forEach((button) => button.setAttribute('data-tooltip-placement', 'top'));
      const part = (name) => element.querySelector(`.voice-bar-${name}`);
      this.bar = {
        element,
        discard: part('discard'),
        listen: part('listen'),
        time: part('time'),
        words: part('words'),
        hint: part('hint'),
        toggle: part('toggle'),
        text: part('text'),
        send: part('send'),
        rail: new Rail(element.querySelector('canvas'), (share) => this.seek(share)),
      };
      element.addEventListener('click', (event) => {
        const button = event.target.closest('[data-act]');
        if (button && !button.disabled) this.act(button.dataset.act);
      });
      this.area.appendChild(element);
      this.area.classList.add('is-recording');
      this.render();
      element.focus({ preventScroll: true });
    }

    hide() {
      if (this.bar) {
        this.bar.rail.destroy();
        this.bar.element.remove();
      }
      if (this.take && this.take.booth) {
        this.take.booth.close();
        this.take.booth = null;
      }
      this.bar = null;
      this.take = null;
      this.area.classList.remove('is-recording');
    }

    act(name) {
      const take = this.take;
      if (!take) return;
      if (name === 'discard') {
        // While recognising, the cross only gives up the text.
        if (take.state === 'recognizing') {
          this.stopRecognition(take);
          this.backToPaused(take);
        } else {
          this.discard(take);
        }
      } else if (name === 'listen') this.listen(take);
      else if (name === 'toggle') {
        if (take.state === 'paused') this.record(take);
        else this.pause(take);
      } else if (name === 'text') this.toText(take);
      else if (name === 'send') {
        if (take.state === 'ready') this.record(take);
        else if (this.sends(take)) this.send(take);
        else this.toText(take);
      }
    }

    /** Whether the round button sends; otherwise it turns into text. */
    sends(take) {
      return take.purpose === 'message' && this.takes(take.kind);
    }

    render() {
      const { take, bar } = this;
      if (!take || !bar) return;
      const running = take.state === 'recording' || take.state === 'starting';
      const ready = take.state === 'ready';
      const playing = !!take.player && !take.player.paused;
      const sends = this.sends(take);
      const texts = TEXTS[take.kind];
      const label = (button, key) => {
        button.setAttribute('data-tooltip', I18n.t(key));
        button.setAttribute('aria-label', I18n.t(key));
      };
      const icon = (button, name) => {
        if (button.dataset.icon === name) return;
        button.dataset.icon = name;
        button.innerHTML = ICONS[name];
      };

      bar.element.dataset.state = take.state;
      const recognizing = take.state === 'recognizing';
      icon(bar.discard, recognizing || ready ? 'cancel' : 'discard');
      label(bar.discard, recognizing ? 'voice.cancel' : ready ? 'video_message.close' : 'voice.discard');
      icon(bar.listen, playing ? 'pause' : 'play');
      label(bar.listen, playing ? 'voice.pause' : texts.listen);
      icon(bar.toggle, running ? 'pause' : take.kind === 'video' ? 'camera' : 'microphone');
      label(bar.toggle, running ? 'voice.pause' : texts.continue);
      bar.toggle.hidden = !running && take.recorder.full;
      label(bar.text, 'voice.to_text');
      bar.text.hidden = take.kind === 'video' || !sends || !Speech.isAvailable() || !this.options.canType();
      bar.hint.textContent = ready ? I18n.t(take.reason ? 'video_message.ready' : 'video_message.choose') : '';
      icon(bar.send, ready ? 'record' : sends ? 'send' : 'text');
      label(bar.send, ready ? 'video_message.start' : sends ? texts.send : 'voice.to_text');
      bar.send.classList.toggle('is-record', ready);
      // Nothing to send yet, or on its way already.
      bar.send.disabled = ready ? !take.recorder.ready : take.state === 'starting' && !take.recorder.seconds;

      if (!take.player) bar.time.textContent = time(take.recorder.seconds);
      bar.rail.show(take.recorder.levels, running);
      this.renderProgress(take);
    }

    renderProgress(take) {
      const { bar } = this;
      if (!bar) return;
      const progress = take.progress;
      if (!progress) {
        bar.words.textContent = '';
        return;
      }
      // Nothing is known of the first piece until it is there.
      const share = progress.done ? ` ${Math.round((progress.done / progress.total) * 100)}%` : '';
      // The end of what is there: the newest words are the ones to read.
      bar.words.textContent = progress.text
        ? `${progress.text.slice(-160)} …${share}`
        : `${I18n.t('voice.recognizing')}${share}`;
      bar.words.scrollLeft = bar.words.scrollWidth;
    }

    // --------------------------------------------------------------- keys

    handleKey(event) {
      const take = this.take;
      if (!take || !this.bar || event.defaultPrevented || event.isComposing) return;
      if (!this.area.isConnected || !this.area.offsetParent) return;
      if (document.body.classList.contains('modal-open') || document.querySelector('.dialog-overlay-show')) return;
      const target = event.target;
      const inside = this.bar.element.contains(target)
        || (!!take.booth && take.booth.element.contains(target));
      if (!inside && target !== document.body) return;
      // A focused button is pressed by the browser itself.
      const onButton = inside && target.closest('button');
      let handled = true;
      if (event.key === 'Escape') {
        if (take.state === 'recognizing' || take.state === 'ready') this.act('discard');
        else if (take.state === 'paused') this.discard(take);
        else this.pause(take);
      } else if (event.key === 'Enter' && !onButton) {
        this.act('send');
      } else if (event.key === ' ' && !onButton) {
        if (take.state === 'ready') this.act('send');
        else if (take.state !== 'recognizing' && !(take.state === 'paused' && take.recorder.full)) this.act('toggle');
      } else {
        handled = false;
      }
      if (!handled) return;
      event.preventDefault();
      event.stopPropagation();
      if (this.bar) this.bar.element.focus({ preventScroll: true });
    }

    destroy() {
      this.leave();
      document.removeEventListener('keydown', this.onKey, true);
      this.unsubscribe();
      if (this.unwatch) this.unwatch();
      if (this.camera) this.camera.remove();
      this.button.remove();
      this.area.classList.remove('has-voice-only', 'is-recording');
    }
  }

  return {
    attach: (area, options) => new Field(area, options),
    isRecording: () => !!live,
  };
})();

if (typeof window !== 'undefined') {
  window.VoiceComposer = VoiceComposer;
}
