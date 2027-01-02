/**
 * Messenger - Video Recorder
 *
 * Records a video message: one camera or two, the microphone, and what the
 * user changes on the way. Everything is encoded while it is being recorded,
 * so pausing, watching and sending take no time.
 *
 *   await VideoRecorder.ready();        // this browser can, a camera is there
 *   const recorder = VideoRecorder.create({
 *     shape: 'heart',
 *     two: true,                        // with the second camera
 *     camera: 'name',                   // the one to begin with
 *     effects: true,                    // see below
 *     onLevel(level, seconds) {},
 *     onInterrupted(reason) {},         // paused by itself: 'device', 'limit'
 *     onChange() {},                    // shape, cameras or state
 *   });
 *   await recorder.look();              // the cameras are on, nothing recorded
 *   await recorder.start();             // rejects with a `CaptureError`
 *   await recorder.pause();             // the cameras and the microphone rest
 *   recorder.paint(context, size);      // what is being recorded, now
 *   recorder.outline;                   // its shape now (`VideoShapes`)
 *   await recorder.file();              // so far: Blob
 *   recorder.describe();                // { width, height, events, picture }
 *   recorder.discard();
 *
 * With `effects` the shape and both cameras go into the message as they are,
 * and whoever watches it puts them together (`VideoDisplay`). Without, what
 * the user sees is made into an ordinary picture first: everybody can watch
 * that, but it is a circle and nothing about it can be changed later.
 */
const VideoRecorder = (function () {
  'use strict';

  const {
    SIDE, SMALL_SIDE, GAP, FRAME_RATE, KEY_INTERVAL, BITRATE, BITRATE_TWO, SOUND_BITRATE,
    TICKS, MAX_SECONDS, MAX_EVENTS,
  } = CONSTANTS.VIDEO_MESSAGE;
  const { SAMPLE_RATE, BATCH } = CONSTANTS.VOICE;
  const SOUND_FRAME = 1024;

  const ONE = { width: SIDE, height: SIDE, big: { x: 0, y: 0, side: SIDE } };
  const TWO_HEIGHT = Math.floor((SIDE + GAP + SMALL_SIDE + 15) / 16) * 16;
  const TWO = {
    width: SIDE,
    height: TWO_HEIGHT,
    big: { x: 0, y: TWO_HEIGHT - SIDE, side: SIDE },
    small: { x: 0, y: 0, side: SMALL_SIDE },
  };

  // Best first.
  const PICTURE_CODECS = ['avc1.64001f', 'avc1.4d001f', 'avc1.42e01f'];
  // An event belongs to the picture that shows it: it is set a little before.
  const AHEAD = 0.004;
  // Small differences of the cameras' clocks must not drop every other picture.
  const SHORTEST = 0.8 / FRAME_RATE;

  let support = null;
  let pictureCodec = '';
  let soundCodec = '';

  const pictureConfig = (codec, { width, height, two }) => ({
    codec,
    width,
    height,
    bitrate: two ? BITRATE_TWO : BITRATE,
    framerate: FRAME_RATE,
    avc: { format: 'avc' },
  });

  const soundConfig = (codec) => ({
    codec, sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: SOUND_BITRATE,
  });

  async function first(codecs, Encoder, config) {
    for (const codec of codecs) {
      const answer = await Encoder.isConfigSupported(config(codec)).catch(() => null);
      if (answer && answer.supported) return codec;
    }
    return '';
  }

  /** Whether this browser can record a video message at all; asked once. */
  function ready() {
    if (!support) {
      support = (async () => {
        if (!Microphone.isSupported() || typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
          return false;
        }
        pictureCodec = await first(PICTURE_CODECS, VideoEncoder,
          (codec) => pictureConfig(codec, { ...TWO, two: true }));
        // Where the system has no AAC encoder, Opus: every new client plays it.
        soundCodec = await first(['mp4a.40.2', 'opus'], AudioEncoder, soundConfig);
        return !!pictureCodec && !!soundCodec;
      })();
    }
    return support;
  }

  const track = (slot) => ({ x: slot.x * 10, y: slot.y * 10, w: slot.side * 10, h: slot.side * 10 });

  class Recording {
    constructor(options) {
      this.options = options;
      this.effects = !!options.effects;
      this.shape = this.effects && VideoShapes.isKnown(options.shape) ? options.shape : 'circle';
      this.wantsTwo = !!options.two;
      this.preferred = options.camera || '';

      // The cameras: the first is the one the message begins with.
      this.cameras = [null, null];
      this.swapped = false;
      this.corner = { left: false, bottom: false };
      this.place = null;              // of the window while it is dragged

      this.frame = ONE;
      this.canvas = document.createElement('canvas');
      this.drawn = false;
      this.baked = null;
      this.live = null;               // VideoDisplay of what is on screen
      this.exchanged = false;         // the second camera is in the big slot
      this.settles = 0;               // when a change is over, ms
      this.born = performance.now();

      this.pictures = [];
      this.sounds = [];
      this.levels = [];
      this.events = [];
      this.pending = [];              // changes the next picture will show
      this.samples = 0;
      this.origin = 0;
      this.lastTime = -1;
      this.lastKey = -Infinity;
      this.written = null;
      this.picture = '';

      this.microphone = null;
      this.encoders = null;
      this.recording = false;
      this.starting = null;
      this.discarded = false;
    }

    get seconds() {
      return Math.min(MAX_SECONDS, this.samples / SAMPLE_RATE);
    }

    get two() {
      return this.wantsTwo && !!this.cameras[1];
    }

    /** The cameras have been on. */
    get ready() {
      return !!this.live;
    }

    /** The camera to begin with the next time. */
    get cameraName() {
      const camera = this.main();
      return camera ? camera.name : '';
    }

    /** Nothing recorded yet: everything can still be chosen. */
    get fresh() {
      return !this.samples && !this.recording;
    }

    /** As long as a video message can be. */
    get full() {
      return this.samples >= MAX_SECONDS * SAMPLE_RATE;
    }

    /** Whether the second camera can be turned on or off now. */
    get canChangeTwo() {
      return this.fresh || !this.effects || this.frame === TWO;
    }

    get outline() {
      return this.live ? this.live.at(this.clock()).outline : VideoShapes.outline(this.shape);
    }

    changed() {
      if (this.options.onChange && !this.discarded) this.options.onChange();
    }

    // ------------------------------------------------------------- cameras

    async openCamera(index, id) {
      const camera = await Camera.open(id, {
        onPicture: () => { if (this.main() === camera) this.draw(); },
        onEnded: () => this.lost(camera),
      });
      if (this.discarded || this.resting) {
        camera.close();
        throw new CaptureError('failed', null, 'camera');
      }
      this.cameras[index] = camera;
      return camera;
    }

    /** The camera that fills the message. */
    main() {
      return this.cameras[this.swapped ? 1 : 0];
    }

    /** Turn the cameras on without recording. */
    look() {
      if (!this.looking) {
        this.looking = this.openCameras().finally(() => { this.looking = null; });
      }
      return this.looking;
    }

    async openCameras() {
      this.resting = false;
      if (!this.cameras[0]) {
        let id = this.ids && this.ids[0];
        if (!id) id = ((await Camera.list()).find((camera) => camera.name && camera.name === this.preferred) || {}).id;
        await this.openCamera(0, id);
      }
      if (this.wantsTwo && !this.cameras[1]) await this.openSecond();
      if (this.fresh) this.compose();
      this.changed();
    }

    async openSecond() {
      const others = (await Camera.list()).filter((camera) => camera.id !== this.cameras[0].id);
      const id = (this.ids && this.ids[1]) || (others[0] && others[0].id);
      try {
        if (!id) throw new CaptureError('missing', null, 'camera');
        await this.openCamera(1, id);
        return true;
      } catch (error) {
        // One camera is better than none.
        this.wantsTwo = false;
        this.swapped = false;
        console.warn('The second camera did not open:', error);
        if (this.options.onSecondFailed) this.options.onSecondFailed(error);
        return false;
      }
    }

    closeCameras() {
      this.ids = this.cameras.map((camera, index) => (camera ? camera.id : this.ids && this.ids[index]));
      this.cameras.forEach((camera) => camera && camera.close());
      this.cameras = [null, null];
    }

    lost(camera) {
      const index = this.cameras.indexOf(camera);
      if (index < 0) return;
      if (index === 1 && !this.swapped) {
        this.setTwo(false);
        return;
      }
      if (this.recording) this.interrupt('device');
      else this.closeCameras();
      this.changed();
    }

    // ------------------------------------------------------------- choices

    /** Lay the frame out anew: only while nothing is recorded. */
    compose() {
      this.frame = this.two ? TWO : ONE;
      this.exchanged = this.swapped;
      this.live = VideoDisplay.create(this.opening(), { ...this.frame, ticks: TICKS });
      this.born = performance.now();
    }

    /** What is so at the beginning, as events. */
    opening() {
      const at = { pts: 0, instant: true };
      return [
        ...(this.frame === TWO ? [
          { ...at, type: 'track_map', ...this.tracks() },
          { ...at, type: 'layout', pip: this.two, swapped: this.swapped },
        ] : []),
        ...(this.shape === 'circle' ? [] : [{ ...at, type: 'shape', shape: this.shape }]),
        ...(this.corner.left || this.corner.bottom ? [{ ...at, type: 'pip_corner', ...this.corner }] : []),
      ];
    }

    /** Which slot each camera is in. */
    tracks() {
      const { big, small } = this.frame;
      return this.exchanged
        ? { primary: track(small), secondary: track(big) }
        : { primary: track(big), secondary: track(small) };
    }

    /** Show a change at once and put it into the message with the next picture. */
    apply(change) {
      if (!this.live) return;
      this.live.add({ pts: Math.round(this.clock() * TICKS), ...change });
      if (this.samples || this.recording) this.pending.push(change);
    }

    /** The time of what is on screen, seconds. */
    clock() {
      return (performance.now() - this.born) / 1000;
    }

    /** While recording the message changes from here on; at rest all of it
     *  gets the shape, the part that is there already included. */
    setShape(name) {
      if (!this.effects || !VideoShapes.isKnown(name) || name === this.shape) return;
      this.shape = name;
      const change = { type: 'shape', shape: name };
      if (this.recording || !this.samples) this.apply(change);
      else {
        const others = (events) => events.filter((event) => event.type !== 'shape');
        this.live.add({ pts: Math.round(this.clock() * TICKS), ...change });
        this.pending = others(this.pending);
        this.events = [
          ...(name === 'circle' ? [] : [{ pts: 0, instant: true, ...change }]),
          ...others(this.events),
        ];
      }
      this.changed();
    }

    async setTwo(on) {
      if (on === this.wantsTwo || this.changing || !this.canChangeTwo || !this.cameras[0]) return;
      this.changing = true;
      try {
        if (on) {
          this.wantsTwo = true;
          if (!this.cameras[1] && !(await this.openSecond())) return;
          if (this.discarded) return;
          if (this.fresh) {
            this.compose();
            // It comes in, as it will in a message.
            this.live.events = this.live.events.filter((event) => event.type !== 'layout');
            this.apply({ type: 'layout', pip: true, swapped: this.swapped });
          } else {
            this.layOutTwo();
            this.apply({ type: 'layout', pip: true, swapped: this.swapped });
          }
        } else {
          this.wantsTwo = false;
          this.apply({ type: 'layout', pip: false, swapped: this.swapped });
          this.changed();
          await new Promise((resolve) => setTimeout(resolve, VideoDisplay.CHANGE * 1000 + 40));
          this.dropHidden();
          if (this.fresh && !this.discarded && this.cameras[0]) this.compose();
        }
      } finally {
        this.changing = false;
        this.changed();
      }
    }

    /** A message of one camera becomes one of two: only without effects,
     *  where the frame is ours alone and never leaves this page. */
    layOutTwo() {
      if (this.frame === TWO) return;
      this.frame = TWO;
      this.exchanged = this.swapped;
      this.apply({ type: 'track_map', instant: true, ...this.tracks() });
    }

    /** The camera nobody sees goes off, and nothing of it is left in the
     *  message. The one that stays is the first again, where it can be. */
    dropHidden() {
      const hidden = this.swapped ? 0 : 1;
      if (this.cameras[hidden]) this.cameras[hidden].close();
      this.cameras[hidden] = null;
      if (hidden === 0 && this.fresh) {
        this.cameras = [this.cameras[1], null];
        this.swapped = false;
        this.ids = null;
      }
    }

    /** With two cameras they change places, with one the next takes over. */
    async swap() {
      if (this.changing) return;
      if (this.two) {
        this.swapped = !this.swapped;
        this.apply({ type: 'layout', pip: true, swapped: this.swapped });
        this.settles = performance.now() + VideoDisplay.SWAP * 1000 + 30;
        this.changed();
        return;
      }
      const cameras = await Camera.list();
      const index = this.swapped ? 1 : 0;
      const current = this.cameras[index];
      if (!current || cameras.length < 2) return;
      this.changing = true;
      try {
        const at = cameras.findIndex((camera) => camera.id === current.id);
        const next = cameras[(at + 1) % cameras.length];
        await this.openCamera(index, next.id);
        current.close();
      } catch (error) {
        console.warn('The other camera did not open:', error);
        if (this.options.onSecondFailed) this.options.onSecondFailed(error);
      } finally {
        this.changing = false;
        this.changed();
      }
    }

    /** The window under the finger: its centre, parts of the message. */
    moveWindow(x, y) {
      if (!this.two) return;
      const inside = (value) => Math.max(VideoScene.WINDOW, Math.min(1 - VideoScene.WINDOW, value));
      this.place = { x: inside(x), y: inside(y) };
      const shown = this.swapped === this.exchanged ? this.frame.big : this.frame.small;
      this.apply({
        type: 'pip_move',
        x: Math.round(this.place.x * shown.side * 10),
        y: Math.round(this.place.y * shown.side * 10),
      });
    }

    /** Let go, it goes to the nearest corner. */
    dropWindow() {
      if (!this.place) return;
      this.corner = { left: this.place.x < 0.5, bottom: this.place.y > 0.5 };
      this.place = null;
      this.apply({ type: 'pip_corner', ...this.corner });
    }

    /** Where the window is now, parts of the message; null without one. */
    get window() {
      if (!this.two || !this.live) return null;
      const { centre } = this.live.at(this.clock());
      return { ...centre, radius: VideoScene.WINDOW };
    }

    // ------------------------------------------------------------- picture

    /** The cameras' newest pictures, each in its slot. */
    drawFrame() {
      const { canvas, frame } = this;
      if (canvas.width !== frame.width || canvas.height !== frame.height) {
        canvas.width = frame.width;
        canvas.height = frame.height;
      }
      const context = canvas.getContext('2d', { alpha: false });
      context.imageSmoothingQuality = 'high';
      this.cameras.forEach((camera, index) => {
        const slot = frame.small && (index === 1) !== this.exchanged ? frame.small : frame.big;
        if (!frame.small && index !== (this.swapped ? 1 : 0)) return;
        const source = camera && camera.picture;
        if (source) this.drawn = true;
        else {
          if (frame.small) {
            context.fillStyle = '#000';
            context.fillRect(slot.x, slot.y, slot.side, slot.side);
          }
          return;
        }
        const width = source.displayWidth || source.videoWidth;
        const height = source.displayHeight || source.videoHeight;
        const side = Math.min(width, height);
        context.drawImage(source, (width - side) / 2, (height - side) / 2, side, side,
          slot.x, slot.y, slot.side, slot.side);
      });
      return canvas;
    }

    draw() {
      if (!this.live) return;
      // Changed places for good: the camera that is seen whole gets the
      // better part of the frame.
      const settled = this.frame === TWO && this.exchanged !== this.swapped
        && performance.now() >= this.settles;
      if (settled) {
        this.exchanged = this.swapped;
        this.apply({ type: 'track_map', instant: true, ...this.tracks() });
      }
      this.drawFrame();
      if (this.recording) this.encode(settled);
    }

    /** What the message looks like now, on any canvas. Paused, it stays as
     *  it was. */
    paint(context, size) {
      if (!this.live || !this.drawn) {
        context.clearRect(0, 0, size, size);
        return;
      }
      VideoScene.paint(context, size, this.canvas, this.frame, this.live.at(this.clock()));
    }

    /** The picture without its shape, as a file of its own or to encode. */
    flatten(canvas, size) {
      if (canvas.width !== size) {
        canvas.width = size;
        canvas.height = size;
      }
      VideoScene.paint(canvas.getContext('2d'), size, this.canvas, this.frame,
        this.live.at(this.clock()), { masked: false });
      return canvas;
    }

    encode(settled) {
      const { encoders } = this;
      if (!this.origin || !encoders || encoders.picture.encodeQueueSize > FRAME_RATE / 3) return;
      const time = this.lastTime < 0 ? 0 : this.origin.time + (performance.now() - this.origin.at) / 1000;
      if (time >= MAX_SECONDS || (this.lastTime >= 0 && time - this.lastTime < SHORTEST)) return;

      if (this.lastTime < 0) {
        this.events = this.effects ? this.opening() : [];
        this.pending = [];
        this.picture = this.flatten(document.createElement('canvas'), SIDE / 2).toDataURL('image/jpeg', 0.8);
      } else if (this.effects) {
        const pts = Math.round(Math.max(0, time - AHEAD) * TICKS);
        // Of several moves between two pictures only the last is seen.
        const seen = this.pending.filter((change, index, all) => (
          change.type !== 'pip_move' || !all.slice(index + 1).some((later) => later.type === 'pip_move')));
        this.events.push(...seen.map((change) => ({ pts, instant: false, ...change })));
      }
      this.pending = [];

      const source = this.effects ? this.canvas
        : this.flatten(this.baked || (this.baked = document.createElement('canvas')), SIDE);
      const keyFrame = settled || this.again || time - this.lastKey >= KEY_INTERVAL;
      const picture = new VideoFrame(source, { timestamp: Math.round(time * 1e6), alpha: 'discard' });
      encoders.picture.encode(picture, { keyFrame });
      picture.close();
      if (keyFrame) this.lastKey = time;
      this.again = false;
      this.lastTime = time;
    }

    // ------------------------------------------------------------- control

    get active() {
      return this.recording;
    }

    start() {
      if (this.recording) return Promise.resolve();
      if (!this.starting) {
        this.starting = this.open().finally(() => { this.starting = null; });
      }
      return this.starting;
    }

    async open() {
      if (this.full) return;
      await this.look();
      if (!this.encoders) this.encoders = this.openEncoders();
      this.origin = 0;
      // The first picture after a pause does not lean on the one before it.
      this.again = true;
      const microphone = await Microphone.open({
        onSamples: (samples) => this.take(samples),
        onEnded: () => this.interrupt('device'),
      });
      if (this.discarded || this.resting) {
        microphone.close();
        throw new CaptureError('failed');
      }
      this.microphone = microphone;
      this.recording = true;
      this.changed();
    }

    /** Stop, and let the cameras and the microphone go; keeps what there is. */
    async pause() {
      this.resting = true;
      if (this.starting) await this.starting.catch(() => {});
      const { microphone } = this;
      this.recording = false;
      this.microphone = null;
      if (this.place) this.dropWindow();
      this.closeCameras();
      if (microphone) await microphone.close();
      this.changed();
    }

    async interrupt(reason) {
      if (!this.recording) return;
      await this.pause();
      if (!this.discarded && this.options.onInterrupted) this.options.onInterrupted(reason);
    }

    discard() {
      this.discarded = true;
      this.pause().finally(() => {
        if (this.encoders) {
          Object.values(this.encoders).forEach((encoder) => encoder.state !== 'closed' && encoder.close());
        }
        this.encoders = null;
        this.pictures = [];
        this.sounds = [];
        this.written = null;
      });
    }

    // ------------------------------------------------------------ encoding

    openEncoders() {
      const output = (chunks, config) => (chunk, metadata) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        chunks.push({ data, time: chunk.timestamp / 1e6, key: chunk.type === 'key' });
        const description = metadata && metadata.decoderConfig && metadata.decoderConfig.description;
        if (description && !this[config]) this[config] = description;
      };
      const error = (problem) => {
        console.error('Video message encoder:', problem);
        this.broken = true;
        this.interrupt('device');
      };
      const picture = new VideoEncoder({ output: output(this.pictures, 'pictureConfig'), error });
      const size = this.effects ? this.frame : ONE;
      picture.configure(pictureConfig(pictureCodec, { ...size, two: size === TWO }));
      const sound = new AudioEncoder({ output: output(this.sounds, 'soundConfig'), error });
      sound.configure(soundConfig(soundCodec));
      return { picture, sound };
    }

    take(samples) {
      if (!this.encoders || this.broken || this.discarded) return;
      if (!this.origin) {
        // From here on the sound's clock is the message's.
        this.origin = { at: performance.now(), time: (this.samples + BATCH) / SAMPLE_RATE };
      }
      const room = MAX_SECONDS * SAMPLE_RATE - this.samples;
      if (room <= 0) return;
      const part = samples.length > room ? samples.subarray(0, room) : samples;
      const data = new AudioData({
        format: 'f32-planar',
        sampleRate: SAMPLE_RATE,
        numberOfFrames: part.length,
        numberOfChannels: 1,
        timestamp: Math.round((this.samples * 1e6) / SAMPLE_RATE),
        data: part,
      });
      this.encoders.sound.encode(data);
      data.close();
      this.samples += part.length;
      const peak = VoiceSound.peak(part);
      this.levels.push(peak);
      if (this.options.onLevel) this.options.onLevel(peak, this.seconds);
      if (this.full) this.interrupt('limit');
    }

    /** Chunks with the time and the length of each in units of the track. */
    measured(chunks, ticks, usual) {
      const end = Math.round((this.samples / SAMPLE_RATE) * ticks);
      let before = 0;
      const times = chunks.map((chunk) => {
        before = Math.max(before, Math.round(chunk.time * ticks));
        const time = before;
        before += 1;
        return time;
      });
      return chunks.map((chunk, index) => ({
        ...chunk,
        time: times[index],
        length: index + 1 < times.length ? times[index + 1] - times[index]
          : usual || Math.max(1, end - times[index]),
      }));
    }

    async file() {
      if (this.written && this.written.samples === this.samples) return this.written.blob;
      // The camera gave nothing: there is a sound but nothing to see.
      if (this.lastTime < 0) throw new CaptureError('failed', null, 'camera');
      if (!this.broken) {
        await Promise.all(Object.values(this.encoders).map((encoder) => encoder.flush()));
      }
      const { samples } = this;
      const size = this.effects ? this.frame : ONE;
      const opus = soundCodec === 'opus';
      const blob = Mp4Writer.write({
        video: {
          width: size.width,
          height: size.height,
          ticks: TICKS,
          config: this.pictureConfig,
          chunks: this.measured(this.pictures, TICKS),
        },
        audio: {
          rate: SAMPLE_RATE,
          channels: 1,
          codec: opus ? 'opus' : 'aac',
          config: this.soundConfig,
          chunks: this.measured(this.sounds, SAMPLE_RATE, opus ? CONSTANTS.VOICE.FRAME : SOUND_FRAME),
        },
      });
      this.written = { samples, blob };
      return blob;
    }

    /** The events of the message: no more than Telegram takes, and none
     *  where they would only say what goes without saying. */
    eventList() {
      let { events } = this;
      const moves = events.filter((event) => event.type === 'pip_move');
      const spare = events.length - MAX_EVENTS;
      if (spare > 0) {
        // Of a long drag every n-th place is enough; where it ended stays.
        const keep = Math.max(1, moves.length - spare);
        const kept = new Set(Array.from({ length: keep }, (_, index) => (
          moves[Math.round(((index + 1) * moves.length) / keep) - 1])));
        events = events.filter((event) => event.type !== 'pip_move' || kept.has(event));
      }
      return VideoDisplay.create(events, { ...this.frame, ticks: TICKS }).isPlain ? [] : events;
    }

    describe() {
      const size = this.effects ? this.frame : ONE;
      return { width: size.width, height: size.height, events: this.eventList(), picture: this.picture };
    }
  }

  return {
    ready,
    create: (options) => new Recording(options || {}),
    MAX_SECONDS,
  };
})();

if (typeof window !== 'undefined') {
  window.VideoRecorder = VideoRecorder;
}
