/**
 * Messenger - Ogg Opus
 *
 * Puts Opus packets into an Ogg file (RFC 3533, RFC 7845) — what a Telegram
 * voice message is. The packets come straight from the encoder, so a file is
 * ready the moment a recording ends, without encoding anything again.
 *
 *   OggOpus.write(packets, { samples, preSkip });   // Blob, audio/ogg
 *
 * `packets` are `{ data: Uint8Array, duration }`, the duration in samples of
 * the 48 kHz clock Opus counts in; `samples` is how much sound there is, so a
 * player cuts the encoder's padding off the end.
 */
const OggOpus = (function () {
  'use strict';

  const RATE = 48000;
  const PAGE_SAMPLES = RATE;          // about a second a page
  const MAX_SEGMENTS = 255;           // the page's segment table is a byte long
  const DEFAULT_PRE_SKIP = 312;       // the encoder's delay when it names none

  const FLAG_FIRST = 2;
  const FLAG_LAST = 4;

  // Ogg's CRC-32: polynomial 0x04c11db7, not reflected.
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let value = i << 24;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
      }
      table[i] = value >>> 0;
    }
    return table;
  })();

  function checksum(bytes) {
    let value = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      value = ((value << 8) ^ CRC_TABLE[((value >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
    }
    return value;
  }

  const ascii = (text) => Uint8Array.from(text, (char) => char.charCodeAt(0));

  /** How many entries of the segment table a packet takes. */
  const segmentsOf = (packet) => Math.floor(packet.length / 255) + 1;

  function page({ packets, granule, serial, sequence, flags }) {
    const segments = [];
    packets.forEach((packet) => {
      let rest = packet.length;
      while (rest >= 255) {
        segments.push(255);
        rest -= 255;
      }
      segments.push(rest);
    });

    const size = packets.reduce((sum, packet) => sum + packet.length, 0);
    const bytes = new Uint8Array(27 + segments.length + size);
    const view = new DataView(bytes.buffer);
    bytes.set(ascii('OggS'), 0);
    view.setUint8(5, flags);
    view.setBigUint64(6, BigInt(granule), true);
    view.setUint32(14, serial, true);
    view.setUint32(18, sequence, true);
    view.setUint8(26, segments.length);
    bytes.set(segments, 27);
    let offset = 27 + segments.length;
    packets.forEach((packet) => {
      bytes.set(packet, offset);
      offset += packet.length;
    });
    view.setUint32(22, checksum(bytes), true);
    return bytes;
  }

  function identification(preSkip) {
    const bytes = new Uint8Array(19);
    const view = new DataView(bytes.buffer);
    bytes.set(ascii('OpusHead'), 0);
    view.setUint8(8, 1);                // version
    view.setUint8(9, 1);                // channels
    view.setUint16(10, preSkip, true);
    view.setUint32(12, RATE, true);     // the rate before encoding
    return bytes;
  }

  function comments() {
    const vendor = ascii('opus');
    const bytes = new Uint8Array(16 + vendor.length);
    bytes.set(ascii('OpusTags'), 0);
    new DataView(bytes.buffer).setUint32(8, vendor.length, true);
    bytes.set(vendor, 12);
    return bytes;
  }

  function write(packets, options) {
    const preSkip = Number.isFinite(options.preSkip) ? options.preSkip : DEFAULT_PRE_SKIP;
    const end = preSkip + options.samples;
    const serial = Math.floor(Math.random() * 0xffffffff);
    const pages = [];
    const add = (content, granule, flags) => pages.push(
      page({ packets: content, granule, serial, sequence: pages.length, flags })
    );

    add([identification(preSkip)], 0, FLAG_FIRST);
    add([comments()], 0, 0);

    let content = [];
    let segments = 0;
    let pageSamples = 0;
    let granule = 0;
    packets.forEach((packet, index) => {
      const taken = segmentsOf(packet.data);
      if (content.length && segments + taken > MAX_SEGMENTS) {
        add(content, granule, 0);
        content = [];
        segments = pageSamples = 0;
      }
      content.push(packet.data);
      segments += taken;
      pageSamples += packet.duration;
      granule += packet.duration;
      const last = index === packets.length - 1;
      if (last || pageSamples >= PAGE_SAMPLES) {
        add(content, last ? Math.min(granule, end) : granule, last ? FLAG_LAST : 0);
        content = [];
        segments = pageSamples = 0;
      }
    });
    return new Blob(pages, { type: 'audio/ogg' });
  }

  return { write, DEFAULT_PRE_SKIP };
})();

if (typeof window !== 'undefined') {
  window.OggOpus = OggOpus;
}
