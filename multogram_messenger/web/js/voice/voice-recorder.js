/**
 * Messenger - Voice Recorder
 *
 * Records the microphone into a voice message: Opus in Ogg, mono, encoded
 * while the user speaks, so pausing, listening and sending take no time
 * however long the recording is.
 *
 *   const recorder = VoiceRecorder.create({
 *     onLevel(level, seconds) {},       // about 25 times a second
 *     onInterrupted(reason) {},         // paused by itself: 'device', 'limit'
 *   });
 *   await recorder.start();             // rejects with a `CaptureError`
 *   await recorder.pause();             // the microphone is let go
 *   await recorder.start();             // goes on where it stopped
 *   await recorder.file();              // what is recorded so far: Blob
 *   recorder.discard();
 */
const VoiceRecorder = (function () {
  'use strict';

  const { SAMPLE_RATE, FRAME, BITRATE, MAX_SECONDS } = CONSTANTS.VOICE;

  class Recording {
    constructor(handlers) {
      this.handlers = handlers || {};
      this.packets = [];
      this.levels = [];
      this.samples = 0;
      this.padding = 0;
      this.preSkip = undefined;
      this.written = null;
      this.encoder = null;
      this.microphone = null;
      this.starting = null;
      this.discarded = false;
    }

    get seconds() {
      return this.samples / SAMPLE_RATE;
    }

    get active() {
      return !!this.microphone;
    }

    /** As long as a voice message can be. */
    get full() {
      return this.seconds >= MAX_SECONDS;
    }

    // ------------------------------------------------------------- control

    start() {
      if (this.microphone) return Promise.resolve();
      if (!this.starting) {
        this.starting = this.open().finally(() => { this.starting = null; });
      }
      return this.starting;
    }

    async open() {
      if (!this.encoder) this.encoder = this.openEncoder();
      const microphone = await Microphone.open({
        onSamples: (samples) => this.take(samples),
        onEnded: () => this.interrupt('device'),
      });
      if (this.discarded) {
        microphone.close();
        throw new CaptureError('failed');
      }
      this.microphone = microphone;
    }

    /** Stop taking sound and let the microphone go; keeps what there is. */
    async pause() {
      if (this.starting) await this.starting.catch(() => {});
      const { microphone } = this;
      this.microphone = null;
      if (microphone) await microphone.close();
    }

    async interrupt(reason) {
      if (!this.microphone) return;
      await this.pause();
      if (!this.discarded && this.handlers.onInterrupted) this.handlers.onInterrupted(reason);
    }

    /** What is recorded so far, as a voice message file. */
    async file() {
      if (this.written && this.written.samples === this.samples) return this.written.blob;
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
      this.written = { samples, blob };
      return blob;
    }

    discard() {
      this.discarded = true;
      this.pause().finally(() => {
        if (this.encoder && this.encoder.state !== 'closed') this.encoder.close();
        this.encoder = null;
        this.packets = [];
        this.written = null;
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
          this.interrupt('device');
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

      const peak = VoiceSound.peak(samples);
      this.levels.push(peak);
      if (this.handlers.onLevel) this.handlers.onLevel(peak, this.seconds);
      if (this.full) this.interrupt('limit');
    }
  }

  return {
    isSupported: Microphone.isSupported,
    create: (handlers) => new Recording(handlers),
  };
})();

if (typeof window !== 'undefined') {
  window.VoiceRecorder = VoiceRecorder;
}
