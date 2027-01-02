/**
 * Messenger - Microphone
 *
 * The sound of the microphone for whoever records it: voice messages and
 * video messages. Mono, 48 kHz, in batches of whole codec frames.
 *
 *   const open = await Microphone.open({
 *     onSamples(samples) {},        // Float32Array, about 25 times a second
 *     onEnded() {},                 // unplugged, or taken away by the system
 *   });                             // rejects with a `CaptureError`
 *   await open.close();             // hands over what is left, then lets go
 *
 *   await Microphone.list();        // the microphones to choose from
 *
 * `CaptureError.reason`: 'denied' | 'missing' | 'busy' | 'failed'; its
 * `device`: 'microphone' | 'camera'.
 */
class CaptureError extends Error {
  constructor(reason, cause, device = 'microphone') {
    super(`Recording failed: ${device} ${reason}`);
    this.name = 'CaptureError';
    this.reason = reason;
    this.cause = cause;
    this.device = device;
  }

  /** What `getUserMedia` rejected with, in our words. */
  static from(error, device) {
    if (error instanceof CaptureError) return error;
    return new CaptureError(CaptureError.REASONS[error && error.name] || 'failed', error, device);
  }
}

CaptureError.REASONS = {
  NotAllowedError: 'denied',
  SecurityError: 'denied',
  NotFoundError: 'missing',
  OverconstrainedError: 'missing',
  NotReadableError: 'busy',
  AbortError: 'busy',
};

const Microphone = (function () {
  'use strict';

  const { WORKLET_URL, SAMPLE_RATE, FRAME, BATCH } = CONSTANTS.VOICE;

  function isSupported() {
    return typeof AudioEncoder !== 'undefined'
      && typeof AudioWorkletNode !== 'undefined'
      && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  /**
   * The microphones to choose from, nameless ones left out: until the page
   * has been allowed to record, none has a name.
   */
  async function list() {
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
  async function chosen() {
    const settings = typeof ModalsComponent !== 'undefined' && ModalsComponent.getSettings
      ? ModalsComponent.getSettings()
      : null;
    const name = settings && settings.microphone;
    if (!name) return '';
    const found = (await list()).find((device) => device.label === name);
    return found ? found.deviceId : '';
  }

  async function stream() {
    const audio = {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    };
    const deviceId = await chosen();
    // `ideal`: a microphone that is unplugged gives way to the system's.
    if (deviceId) audio.deviceId = { ideal: deviceId };
    try {
      return await navigator.mediaDevices.getUserMedia({ audio });
    } catch (error) {
      throw CaptureError.from(error);
    }
  }

  async function open({ onSamples, onEnded }) {
    const input = await stream();
    let context = null;
    try {
      context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      await context.audioWorklet.addModule(WORKLET_URL);
      if (context.state === 'suspended') await context.resume();
      const source = context.createMediaStreamSource(input);
      const node = new AudioWorkletNode(context, 'voice-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: { batch: BATCH, frame: FRAME },
      });
      let closed = false;
      let done = null;
      const finished = new Promise((resolve) => { done = resolve; });
      node.port.onmessage = (event) => {
        if (event.data.done) done();
        else onSamples(event.data.samples);
      };
      source.connect(node);
      input.getAudioTracks().forEach((track) => track.addEventListener('ended', () => {
        if (!closed) onEnded();
      }));
      return {
        async close() {
          if (closed) return;
          closed = true;
          node.port.postMessage('flush');
          // The audio thread is gone when the device is: do not wait for it.
          await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 250))]);
          node.port.onmessage = null;
          input.getTracks().forEach((track) => track.stop());
          context.close().catch(() => {});
        },
      };
    } catch (error) {
      input.getTracks().forEach((track) => track.stop());
      if (context) context.close().catch(() => {});
      throw CaptureError.from(error);
    }
  }

  return { isSupported, list, open };
})();

if (typeof window !== 'undefined') {
  window.CaptureError = CaptureError;
  window.Microphone = Microphone;
}
