/**
 * Messenger - Capture Processor
 *
 * The microphone's samples on their way out of the audio thread: mono, in
 * batches of whole codec frames. Loaded by `VoiceRecorder` as an AudioWorklet
 * module, so it is a file of its own and stays outside the bundle.
 *
 * Messages in:  'flush' — hand over what is left (filled up with silence),
 *                         then stop.
 * Messages out: { samples: Float32Array } and, after a flush, { done: true }.
 */
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const settings = (options && options.processorOptions) || {};
    this.frame = settings.frame || 960;
    this.batch = new Float32Array(settings.batch || 1920);
    this.filled = 0;
    this.running = true;
    this.port.onmessage = (event) => {
      if (event.data !== 'flush' || !this.running) return;
      this.running = false;
      if (this.filled) {
        // Whole frames only: the rest of the last one is silence.
        this.send(Math.ceil(this.filled / this.frame) * this.frame);
      }
      this.port.postMessage({ done: true });
    };
  }

  send(length) {
    const samples = this.batch.slice(0, length);
    this.port.postMessage({ samples }, [samples.buffer]);
    this.batch.fill(0);
    this.filled = 0;
  }

  process(inputs) {
    if (!this.running) return false;
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      let read = 0;
      while (read < channel.length) {
        const count = Math.min(channel.length - read, this.batch.length - this.filled);
        this.batch.set(channel.subarray(read, read + count), this.filled);
        read += count;
        this.filled += count;
        if (this.filled === this.batch.length) this.send(this.filled);
      }
    }
    return true;
  }
}

registerProcessor('voice-capture', CaptureProcessor);
