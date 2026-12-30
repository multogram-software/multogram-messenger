/**
 * Messenger - Voice Recorder
 *
 * Records the microphone into a voice message: Opus in Ogg, mono, encoded
 * while the user speaks, so pausing, listening and sending take no time
 * however long the recording is.
 *
 *   const recorder = VoiceRecorder.create({
 *     onLevel(level, seconds) {},       // about 25 times a second
 *     onInterrupted() {},               // the microphone went away; paused
 *   });
 *   await recorder.start();             // rejects with a `VoiceError`
 *   await recorder.pause();             // the microphone is let go
 *   await recorder.start();             // goes on where it stopped
 *   await recorder.sound();             // what is recorded so far: Blob
 *   recorder.discard();
 *
 * `VoiceError.reason`: 'denied' | 'missing' | 'busy' | 'failed'.
 */
class VoiceError extends Error {
  constructor(reason, cause) {
    super(`Recording failed: ${reason}`);
    this.name = 'VoiceError';
    this.reason = reason;
    this.cause = cause;
  }
}

const VoiceRecorder = (function () {
  'use strict';

  const { WORKLET_URL, SAMPLE_RATE, FRAME, BATCH, BITRATE, MAX_SECONDS } = CONSTANTS.VOICE;

  const REASONS = {
    NotAllowedError: 'denied',
    SecurityError: 'denied',
    NotFoundError: 'missing',
    OverconstrainedError: 'missing',
    NotReadableError: 'busy',
    AbortError: 'busy',
  };

  function isSupported() {
    return typeof AudioEncoder !== 'undefined'
      && typeof AudioWorkletNode !== 'undefined'
      && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  /**
   * The microphones to choose from, nameless ones left out: until the page
   * has been allowed to record, none has a name.
   */
  async function microphones() {
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (_) { /* there is nothing to choose from */ }
    return devices.filter((device) => device.kind === 'audioinput'
      && device.label && !['default', 'communications'].includes(device.deviceId));
  }

  /**
   * The id of the microphone chosen in the settings; '' is the system's. The
   * choice is a name: the ids are new each time the page is loaded.
   */
  async function chosenMicrophone() {
    const settings = typeof ModalsComponent !== 'undefined' && ModalsComponent.getSettings
      ? ModalsComponent.getSettings()
      : null;
    const name = settings && settings.microphone;
    if (!name) return '';
    const found = (await microphones()).find((device) => device.label === name);
    return found ? found.deviceId : '';
  }

  async function openMicrophone() {
    const audio = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    const deviceId = await chosenMicrophone();
    // `ideal`: a microphone that is unplugged gives way to the system's.
    if (deviceId) audio.deviceId = { ideal: deviceId };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (error) {
      throw new VoiceError(REASONS[error && error.name] || 'failed', error);
    }
  }

  class Recording {
    constructor(handlers) {
      this.handlers = handlers || {};
      this.packets = [];
      this.levels = [];
      this.samples = 0;
      this.padding = 0;
      this.preSkip = undefined;
      this.file = null;
      this.encoder = null;
      this.capture = null;
      this.starting = null;
      this.discarded = false;
    }

    get seconds() {
      return this.samples / SAMPLE_RATE;
    }

    get active() {
      return !!this.capture;
    }

    // ------------------------------------------------------------- control

    start() {
      if (this.capture) return Promise.resolve();
      if (!this.starting) {
        this.starting = this.open().finally(() => { this.starting = null; });
      }
      return this.starting;
    }

    async open() {
      const stream = await openMicrophone();
      let context = null;
      try {
        if (this.discarded) throw new VoiceError('failed');
        context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
        await context.audioWorklet.addModule(WORKLET_URL);
        if (context.state === 'suspended') await context.resume();
        if (this.discarded) throw new VoiceError('failed');
        if (!this.encoder) this.encoder = this.openEncoder();

        const source = context.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(context, 'voice-capture', {
          numberOfInputs: 1,
          numberOfOutputs: 0,
          channelCount: 1,
          channelCountMode: 'explicit',
          processorOptions: { batch: BATCH, frame: FRAME },
        });
        const capture = { stream, context, node, done: null };
        capture.finished = new Promise((resolve) => { capture.done = resolve; });
        node.port.onmessage = (event) => {
          if (event.data.done) capture.done();
          else this.take(event.data.samples);
        };
        source.connect(node);
        // Unplugged, or taken away in the system's settings.
        stream.getAudioTracks().forEach((track) => track.addEventListener('ended', () => {
          if (this.capture === capture) this.interrupt();
        }));
        this.capture = capture;
      } catch (error) {
        stream.getTracks().forEach((track) => track.stop());
        if (context) context.close().catch(() => {});
        throw error instanceof VoiceError ? error : new VoiceError('failed', error);
      }
    }

    /** Stop taking sound and let the microphone go; keeps what there is. */
    async pause() {
      if (this.starting) await this.starting.catch(() => {});
      const capture = this.capture;
      if (!capture) return;
      this.capture = null;
      capture.node.port.postMessage('flush');
      // The audio thread is gone when the device is: do not wait for it.
      await Promise.race([capture.finished, new Promise((resolve) => setTimeout(resolve, 250))]);
      capture.node.port.onmessage = null;
      capture.stream.getTracks().forEach((track) => track.stop());
      capture.context.close().catch(() => {});
    }

    async interrupt() {
      await this.pause();
      if (!this.discarded && this.handlers.onInterrupted) this.handlers.onInterrupted();
    }

    /** What is recorded so far, as a voice message file. */
    async sound() {
      if (this.file && this.file.samples === this.samples) return this.file.blob;
      if (this.encoder && this.encoder.state === 'configured') await this.encoder.flush();
      const samples = this.samples;
      const blob = OggOpus.write(this.packets, {
        samples: samples + this.padding,
        preSkip: this.preSkip,
      });
      // The encoder fills up with silence when it is flushed. If the
      // recording goes on, that silence stays inside it and counts.
      const encoded = this.packets.reduce((sum, packet) => sum + packet.duration, 0);
      this.padding = Math.max(0, encoded - samples);
      this.file = { samples, blob };
      return blob;
    }

    discard() {
      this.discarded = true;
      this.pause().finally(() => {
        if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
        this.encoder = null;
        this.packets = [];
        this.file = null;
      });
    }

    // --------------------------------------------------------------- sound

    openEncoder() {
      const encoder = new AudioEncoder({
        output: (chunk, metadata) => {
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          this.packets.push({ data, duration: Math.round((chunk.duration * SAMPLE_RATE) / 1e6) || FRAME });
          this.readPreSkip(metadata);
        },
        error: (error) => {
          console.error('Voice encoder:', error);
          this.encoder = null;
          this.interrupt();
        },
      });
      encoder.configure({
        codec: 'opus',
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        bitrate: BITRATE,
        opus: { application: 'voip', signal: 'voice', frameDuration: (FRAME * 1e6) / SAMPLE_RATE },
      });
      return encoder;
    }

    /** The encoder's delay, from the header it describes the stream with. */
    readPreSkip(metadata) {
      if (this.preSkip !== undefined) return;
      const description = metadata && metadata.decoderConfig && metadata.decoderConfig.description;
      if (!description) return;
      const bytes = ArrayBuffer.isView(description)
        ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
        : new Uint8Array(description);
      if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 8)) === 'OpusHead') {
        this.preSkip = bytes[10] | (bytes[11] << 8);
      }
    }

    take(samples) {
      if (!this.encoder || this.discarded) return;
      const data = new AudioData({
        format: 'f32-planar',
        sampleRate: SAMPLE_RATE,
        numberOfFrames: samples.length,
        numberOfChannels: 1,
        timestamp: Math.round((this.samples * 1e6) / SAMPLE_RATE),
        data: samples,
      });
      this.encoder.encode(data);
      data.close();
      this.samples += samples.length;

      let peak = 0;
      for (let i = 0; i < samples.length; i += 1) peak = Math.max(peak, Math.abs(samples[i]));
      this.levels.push(peak);
      if (this.handlers.onLevel) this.handlers.onLevel(peak, this.seconds);
      if (this.seconds >= MAX_SECONDS && this.capture) this.interrupt();
    }
  }

  return {
    isSupported,
    microphones,
    create: (handlers) => new Recording(handlers),
  };
})();

if (typeof window !== 'undefined') {
  window.VoiceError = VoiceError;
  window.VoiceRecorder = VoiceRecorder;
}
