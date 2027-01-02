/**
 * Messenger - Video Booth
 *
 * The panel over the message field where a video message is made: what the
 * cameras see, cut out as it will be sent, and under it the shapes and the
 * cameras. A light runs along the outline for as long as there is room left.
 *
 *   const booth = VideoBooth.open(host, recorder, { reason });
 *   booth.update();                     // the recorder changed
 *   booth.review(url);                  // a media element that plays what is
 *                                       // recorded, its picture in the booth
 *   booth.endReview();
 *   booth.element;
 *   booth.close();
 *
 * `reason` tells why shapes are not to be had here (`VideoEffects`); '' when
 * they are. The window of the second camera can be dragged to a corner; a
 * press on it makes the two change places.
 *
 * What was chosen is remembered for the next message: `VideoBooth.choice()`.
 */
const VideoBooth = (function () {
  'use strict';

  const { MAX_SECONDS, TICKS } = CONSTANTS.VIDEO_MESSAGE;
  const KEY = CONSTANTS.STATE_KEYS.VIDEO_MESSAGE;

  // The preview's own units: the outline leaves room for the light around it.
  const BOX = 100;
  const RADIUS = 48.6;
  // A press that moves less than this is not a drag, CSS pixels.
  const STILL = 5;
  // A little outside the window counts as on it.
  const REACH = 1.2;

  const svg = (body) => '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" '
    + `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

  const ICONS = {
    two: svg('<rect x="3" y="6" width="13" height="14" rx="3"/><circle cx="17" cy="7.5" r="4.2" fill="var(--video-booth-back)"/><path d="M17 5.9v3.2M15.4 7.5h3.2"/>'),
    one: svg('<rect x="3" y="6" width="13" height="14" rx="3"/><circle cx="17" cy="7.5" r="4.2" fill="var(--video-booth-back)"/><path d="M15.4 7.5h3.2"/>'),
    swap: svg('<path d="M4.5 9.5A8 8 0 0 1 19 8"/><path d="M19.5 3.8V8h-4.2"/><path d="M19.5 14.5A8 8 0 0 1 5 16"/><path d="M4.5 20.2V16h4.2"/>'),
  };

  function choice() {
    return { shape: 'circle', two: false, camera: '', ...(StateStore.get(KEY, null) || {}) };
  }

  function label(button, key) {
    const text = I18n.t(key);
    button.setAttribute('data-tooltip', text);
    button.setAttribute('aria-label', text);
  }

  class Booth {
    constructor(host, recorder, { reason = '' } = {}) {
      this.recorder = recorder;
      this.reason = reason;
      this.player = null;             // plays what is recorded
      this.display = null;            // and how it is to be shown
      this.outline = null;
      this.frame = 0;
      this.build();
      host.appendChild(this.element);
      this.unsubscribe = Camera.subscribe(() => this.update());
      this.update();
      const step = () => {
        this.paint();
        this.frame = requestAnimationFrame(step);
      };
      step();
    }

    build() {
      const element = document.createElement('div');
      element.className = 'video-booth';
      element.setAttribute('role', 'group');
      element.setAttribute('aria-label', I18n.t('video_message.title'));
      element.innerHTML = `
        <div class="video-booth-stage">
          <span class="video-booth-wait" aria-hidden="true"></span>
          <svg class="video-booth-light" viewBox="0 0 ${BOX} ${BOX}" aria-hidden="true">
            <path class="video-booth-track"/>
            <path class="video-booth-run" pathLength="1" stroke-dasharray="1" stroke-dashoffset="1"/>
          </svg>
          <canvas class="video-booth-picture" aria-hidden="true"></canvas>
        </div>
        <div class="video-booth-tools">
          ${VideoShapePicker.markup(this.recorder.shape, this.reason)}
          <div class="video-booth-cameras">
            <button type="button" class="video-shape" data-action="two" data-tooltip-placement="top"></button>
            <button type="button" class="video-shape" data-action="swap" data-tooltip-placement="top">${ICONS.swap}</button>
          </div>
        </div>
      `;
      const find = (name) => element.querySelector(name);
      this.element = element;
      this.stage = find('.video-booth-stage');
      this.canvas = find('.video-booth-picture');
      this.context = this.canvas.getContext('2d');
      this.track = find('.video-booth-track');
      this.run = find('.video-booth-run');
      this.cameras = find('.video-booth-cameras');
      this.two = find('[data-action="two"]');
      this.swap = find('[data-action="swap"]');

      // The field keeps the focus: its keys go on working.
      element.addEventListener('mousedown', (event) => event.preventDefault());
      element.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (button && !button.disabled) this.act(button);
      });
      this.stage.addEventListener('pointermove', (event) => {
        this.stage.classList.toggle('is-over-window', this.isOverWindow(event));
      });
      this.stage.addEventListener('pointerdown', (event) => this.grab(event));
    }

    // ------------------------------------------------------------- choices

    act(button) {
      const { recorder } = this;
      const { action } = button.dataset;
      if (action === 'shape') {
        const shape = VideoShapePicker.choose(button, this.reason);
        if (shape) recorder.setShape(shape);
      } else if (action === 'two') recorder.setTwo(!recorder.two);
      else if (action === 'swap') recorder.swap();
    }

    remember() {
      const { recorder } = this;
      // Where shapes cannot be chosen, the last choice is not forgotten.
      const shape = this.reason ? choice().shape : recorder.shape;
      const next = { shape, two: recorder.wantsTwo, camera: recorder.cameraName || choice().camera };
      if (JSON.stringify(next) !== JSON.stringify(choice())) StateStore.set(KEY, next);
    }

    update() {
      const { recorder } = this;
      const resting = !recorder.fresh && !recorder.active;
      this.element.classList.toggle('is-recording', recorder.active);
      VideoShapePicker.mark(this.element, recorder.shape);
      this.cameras.hidden = Camera.count() < 2;
      const icon = recorder.two ? 'one' : 'two';
      if (this.two.dataset.icon !== icon) {
        this.two.dataset.icon = icon;
        this.two.innerHTML = ICONS[icon];
      }
      this.two.classList.toggle('is-selected', recorder.two);
      this.two.setAttribute('aria-pressed', String(recorder.two));
      this.two.disabled = resting || !recorder.canChangeTwo;
      this.swap.disabled = resting;
      label(this.two, recorder.two ? 'video_message.second_off'
        : recorder.canChangeTwo ? 'video_message.second_on' : 'video_message.second_before');
      label(this.swap, recorder.two ? 'video_message.swap' : 'video_message.switch');
      if (recorder.ready) this.remember();
      // The shape can still change when the recording is over.
      if (this.player) this.display = this.describe();
    }

    // -------------------------------------------------------------- window

    place(event) {
      const box = this.stage.getBoundingClientRect();
      return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
    }

    isOverWindow(event) {
      const shown = (this.recorder.active || this.recorder.fresh) && this.recorder.window;
      if (!shown) return false;
      const { x, y } = this.place(event);
      return Math.hypot(x - shown.x, y - shown.y) <= shown.radius * REACH;
    }

    grab(event) {
      if (event.button || !this.isOverWindow(event)) return;
      const { stage, recorder } = this;
      const shown = recorder.window;
      const from = this.place(event);
      let moved = false;
      stage.setPointerCapture(event.pointerId);
      const move = (next) => {
        if (!moved && Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < STILL) return;
        moved = true;
        stage.classList.add('is-dragging');
        const at = this.place(next);
        recorder.moveWindow(shown.x + at.x - from.x, shown.y + at.y - from.y);
      };
      const done = (last) => {
        stage.removeEventListener('pointermove', move);
        stage.removeEventListener('pointerup', done);
        stage.removeEventListener('pointercancel', done);
        stage.classList.remove('is-dragging');
        if (moved) recorder.dropWindow();
        else if (last.type === 'pointerup') recorder.swap();
      };
      stage.addEventListener('pointermove', move);
      stage.addEventListener('pointerup', done);
      stage.addEventListener('pointercancel', done);
    }

    // ------------------------------------------------------------- picture

    describe() {
      const { width, height, events } = this.recorder.describe();
      const display = VideoDisplay.create(events, { width, height, ticks: TICKS });
      return { frame: { width, height }, at: (seconds) => display.at(seconds) };
    }

    /** Play what is recorded: its picture takes the place of the cameras'. */
    review(url) {
      const player = document.createElement('video');
      player.playsInline = true;
      player.src = url;
      player.className = 'video-booth-player';
      // Until its first picture is there, the last one stays.
      player.addEventListener('loadeddata', () => {
        if (!player.isConnected) return;
        this.display = this.describe();
        this.player = player;
      });
      this.stage.appendChild(player);
      return player;
    }

    endReview() {
      this.player = null;
      this.stage.querySelectorAll('video').forEach((player) => player.remove());
    }

    paint() {
      const { canvas, context, recorder, player } = this;
      const size = Math.round(canvas.clientWidth * (window.devicePixelRatio || 1));
      if (!size) return;
      if (canvas.width !== size) {
        canvas.width = size;
        canvas.height = size;
      }
      let { outline } = recorder;
      let seconds = recorder.seconds;
      if (player) {
        const scene = this.display.at(player.currentTime);
        ({ outline } = scene);
        seconds = player.currentTime;
        VideoScene.paint(context, size, player, this.display.frame, scene);
      } else recorder.paint(context, size);
      this.element.classList.toggle('is-waiting', !player && !recorder.drawn);

      if (outline !== this.outline) {
        this.outline = outline;
        const line = VideoShapes.path(outline, BOX / 2, BOX / 2, RADIUS);
        this.track.setAttribute('d', line);
        this.run.setAttribute('d', line);
      }
      const whole = player ? recorder.seconds : MAX_SECONDS;
      const share = Math.min(1, seconds / whole);
      this.run.style.strokeDashoffset = 1 - share;
      this.run.style.visibility = share > 0 ? 'visible' : 'hidden';
    }

    close() {
      cancelAnimationFrame(this.frame);
      this.unsubscribe();
      const { element } = this;
      element.classList.add('is-leaving');
      const gone = () => element.remove();
      element.addEventListener('animationend', gone, { once: true });
      setTimeout(gone, 250);
    }
  }

  return {
    open: (host, recorder, options) => new Booth(host, recorder, options),
    choice,
  };
})();

if (typeof window !== 'undefined') {
  window.VideoBooth = VideoBooth;
}
