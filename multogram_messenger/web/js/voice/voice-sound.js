/**
 * Messenger - Voice Sound
 *
 * Sound as the speech recogniser takes it: mono, 16 kHz. One way in for
 * everything — a recording made here, a voice message, a video note — through
 * the browser's own decoder, and cutting at the pauses, since a long sound is
 * recognised piece by piece.
 *
 *   const samples = await VoiceSound.decode(blob);     // Float32Array
 *   VoiceSound.pieces(samples);                        // [Float32Array, ...]
 *   VoiceSound.toBase64(piece);                        // 16-bit little-endian
 *   VoiceSound.peak(samples);                          // 0…1
 *   VoiceSound.waveform(levels);                       // Telegram's, as hex
 */
const VoiceSound = (function () {
  'use strict';

  const { SAMPLE_RATE, PIECE_SECONDS, PIECE_MAX_SECONDS } = CONSTANTS.SPEECH;

  // Loudness is looked at in windows of 20 ms.
  const WINDOW = SAMPLE_RATE / 50;
  // Below this a whole sound counts as silence (about -54 dB).
  const SILENCE = 0.002;

  // Telegram's waveform: a hundred values of five bits.
  const WAVEFORM_VALUES = 100;
  const WAVEFORM_MAX = 31;
  const WAVEFORM_FLOOR = 2500 / 32768;

  async function decode(source) {
    const data = source instanceof Blob ? await source.arrayBuffer() : source;
    // The context's rate is the rate the sound is decoded to.
    const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    const sound = await context.decodeAudioData(data);
    if (sound.numberOfChannels === 1) return sound.getChannelData(0);
    const mono = new Float32Array(sound.length);
    for (let channel = 0; channel < sound.numberOfChannels; channel += 1) {
      const samples = sound.getChannelData(channel);
      for (let i = 0; i < mono.length; i += 1) mono[i] += samples[i] / sound.numberOfChannels;
    }
    return mono;
  }

  /** Loudness (root mean square) of each window. */
  function loudness(samples) {
    const values = new Float32Array(Math.ceil(samples.length / WINDOW));
    for (let index = 0; index < values.length; index += 1) {
      const start = index * WINDOW;
      const end = Math.min(samples.length, start + WINDOW);
      let sum = 0;
      for (let i = start; i < end; i += 1) sum += samples[i] * samples[i];
      values[index] = Math.sqrt(sum / (end - start));
    }
    return values;
  }

  /**
   * The quietest place between two windows: the lowest average over a fifth
   * of a second, so a word is not cut at a short stop inside it.
   */
  function quietest(values, from, to) {
    const span = 10;
    let best = to;
    let lowest = Infinity;
    for (let index = from; index + span <= to; index += 1) {
      let sum = 0;
      for (let i = 0; i < span; i += 1) sum += values[index + i];
      if (sum <= lowest) {
        lowest = sum;
        best = index + span / 2;
      }
    }
    return best;
  }

  /** The sound in pieces short enough to recognise; none for silence. */
  function pieces(samples) {
    const values = loudness(samples);
    const audible = (from, to) => {
      for (let i = from; i < to; i += 1) if (values[i] > SILENCE) return true;
      return false;
    };
    const most = PIECE_MAX_SECONDS * 50;
    const usual = PIECE_SECONDS * 50;
    const result = [];
    let start = 0;
    while (start < values.length) {
      const left = values.length - start;
      // The last cut leaves no tail of a second or two on its own.
      const end = left <= most ? values.length
        : quietest(values, start + Math.min(usual, Math.floor(left / 2)) - 5 * 50, start + most);
      if (audible(start, end)) {
        result.push(samples.subarray(start * WINDOW, Math.min(samples.length, end * WINDOW)));
      }
      start = end;
    }
    return result;
  }

  function toBase64(samples) {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples.length; i += 1) {
      const value = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(i * 2, Math.round(value < 0 ? value * 32768 : value * 32767), true);
    }
    let text = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      text += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(text);
  }

  /** The loudest moment of a sound, 0…1. */
  function peak(samples) {
    let loudest = 0;
    for (let i = 0; i < samples.length; i += 1) loudest = Math.max(loudest, Math.abs(samples[i]));
    return loudest;
  }

  /** The loudest moment in each of `count` equal parts, 0…1 of the usual peak. */
  function outline(levels, count) {
    if (!levels.length) return new Array(count).fill(0);
    const peaks = new Array(count);
    for (let index = 0; index < count; index += 1) {
      const from = Math.floor((index * levels.length) / count);
      const to = Math.max(from + 1, Math.floor(((index + 1) * levels.length) / count));
      peaks[index] = levels.slice(from, to).reduce((most, level) => Math.max(most, level), 0);
    }
    const average = peaks.reduce((sum, value) => sum + value, 0) / count;
    const scale = Math.max(average * 1.8, WAVEFORM_FLOOR);
    return peaks.map((value) => Math.min(1, value / scale));
  }

  /** Telegram's waveform of a voice message, as hex. */
  function waveform(levels) {
    const bytes = new Uint8Array(Math.ceil((WAVEFORM_VALUES * 5) / 8));
    outline(levels, WAVEFORM_VALUES).forEach((level, index) => {
      const value = Math.round(level * WAVEFORM_MAX);
      const bit = index * 5;
      const byte = bit >> 3;
      const shift = bit & 7;
      bytes[byte] |= (value << shift) & 0xff;
      if (shift > 3) bytes[byte + 1] |= value >> (8 - shift);
    });
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  return { decode, pieces, toBase64, peak, outline, waveform };
})();

if (typeof window !== 'undefined') {
  window.VoiceSound = VoiceSound;
}
