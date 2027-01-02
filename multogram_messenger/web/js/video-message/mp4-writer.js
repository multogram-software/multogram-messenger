/**
 * Messenger - MP4 Writer
 *
 * Puts encoded pictures (H.264) and sound (AAC or Opus) into an MP4 file with
 * its index in front, so the file plays while it is still arriving. That is
 * also how the server recognises a recording that is ready to be sent.
 *
 *   const blob = Mp4Writer.write({
 *     video: { width, height, ticks, config, chunks },
 *     audio: { rate, channels, codec: 'aac' | 'opus', config, chunks },
 *   });
 *
 * A chunk is `{ data: Uint8Array, time, length, key }`, `time` and `length` in
 * units of the track (`ticks`, `rate`), in the order they were encoded and
 * without pictures that refer to later ones. `config` is what the encoder
 * describes its stream with (`decoderConfig.description`).
 */
const Mp4Writer = (function () {
  'use strict';

  // Units of the movie header.
  const MOVIE_TICKS = 1000;
  // Sound and pictures take turns in the file about this often, seconds.
  const INTERLEAVE = 0.5;
  const IDENTITY = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

  // ----------------------------------------------------------------- bytes

  const u8 = (...values) => Uint8Array.from(values);
  const u16 = (...values) => Uint8Array.from(values.flatMap((value) => [value >> 8, value]));
  const u32 = (...values) => {
    const view = new DataView(new ArrayBuffer(values.length * 4));
    values.forEach((value, index) => view.setUint32(index * 4, value));
    return new Uint8Array(view.buffer);
  };
  const text = (value) => Uint8Array.from(value, (letter) => letter.charCodeAt(0));

  function join(parts) {
    const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let at = 0;
    parts.forEach((part) => {
      whole.set(part, at);
      at += part.length;
    });
    return whole;
  }

  function box(name, ...parts) {
    const body = join(parts);
    return join([u32(body.length + 8), text(name), body]);
  }

  const full = (name, version, flags, ...parts) => box(name, u32((version << 24) | flags), ...parts);

  // ---------------------------------------------------------------- sample tables

  /** Equal neighbours as [count, value] pairs. */
  function runs(values) {
    const found = [];
    values.forEach((value) => {
      const last = found[found.length - 1];
      if (last && last[1] === value) last[0] += 1;
      else found.push([1, value]);
    });
    return found;
  }

  /** The chunks of a track grouped into pieces that lie together in the file. */
  function pieces(track, ticks) {
    const found = [];
    let end = -1;
    track.chunks.forEach((chunk) => {
      if (chunk.time >= end || !found.length) {
        found.push({ track, time: chunk.time / ticks, chunks: [] });
        end = (Math.floor(chunk.time / ticks / INTERLEAVE) + 1) * INTERLEAVE * ticks;
      }
      found[found.length - 1].chunks.push(chunk);
    });
    return found;
  }

  function sampleTable(track, entry) {
    const { chunks, groups } = track;
    const lengths = runs(chunks.map((chunk) => chunk.length));
    // The first group of every run of groups of one size.
    const sizes = groups.map((group) => group.chunks.length);
    const starts = sizes.flatMap((size, index) => (index && sizes[index - 1] === size ? [] : [[index + 1, size, 1]]));
    const keys = chunks.flatMap((chunk, index) => (chunk.key ? [index + 1] : []));
    return box('stbl',
      full('stsd', 0, 0, u32(1), entry),
      full('stts', 0, 0, u32(lengths.length), u32(...lengths.flat())),
      ...(keys.length && keys.length < chunks.length ? [full('stss', 0, 0, u32(keys.length), u32(...keys))] : []),
      full('stsc', 0, 0, u32(starts.length), u32(...starts.flat())),
      full('stsz', 0, 0, u32(0, chunks.length), u32(...chunks.map((chunk) => chunk.data.length))),
      full('stco', 0, 0, u32(groups.length), u32(...groups.map((group) => group.offset))));
  }

  // --------------------------------------------------------- sample entries

  function pictureEntry({ width, height, config }) {
    return box('avc1',
      u8(0, 0, 0, 0, 0, 0), u16(1), new Uint8Array(16),
      u16(width, height), u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32),
      u16(0x18, 0xffff),
      box('avcC', config),
      box('pasp', u32(1, 1)));
  }

  /** A descriptor of MPEG-4 Systems: tag, length, body. */
  const descriptor = (tag, ...parts) => {
    const body = join(parts);
    return join([u8(tag, 0x80, 0x80, 0x80, body.length), body]);
  };

  function aacConfig(config) {
    return full('esds', 0, 0, descriptor(3, u16(2), u8(0),
      descriptor(4, u8(0x40, 0x15, 0, 0, 0), u32(0, 0), descriptor(5, config)),
      descriptor(6, u8(2))));
  }

  /** From the header Opus describes itself with (RFC 7845), other byte order. */
  function opusConfig(config) {
    const head = new DataView(config.buffer, config.byteOffset, config.byteLength);
    const view = new DataView(new ArrayBuffer(11));
    view.setUint8(0, 0);
    view.setUint8(1, head.getUint8(9));
    view.setUint16(2, head.getUint16(10, true));
    view.setUint32(4, head.getUint32(12, true));
    view.setInt16(8, head.getInt16(16, true));
    view.setUint8(10, 0);
    return box('dOps', new Uint8Array(view.buffer));
  }

  function soundEntry({ codec, rate, channels, config }) {
    return box(codec === 'opus' ? 'Opus' : 'mp4a',
      u8(0, 0, 0, 0, 0, 0), u16(1), new Uint8Array(8),
      u16(channels, 16, 0, 0), u32(rate * 0x10000),
      codec === 'opus' ? opusConfig(config) : aacConfig(config));
  }

  // ---------------------------------------------------------------- tracks

  function trackBox(track) {
    const { id, ticks, length, width = 0, height = 0 } = track;
    const sound = track.kind === 'audio';
    return box('trak',
      full('tkhd', 0, 3, u32(0, 0, id, 0, Math.round((length / ticks) * MOVIE_TICKS), 0, 0),
        u16(0, 0, sound ? 0x100 : 0, 0), u32(...IDENTITY), u32(width * 0x10000, height * 0x10000)),
      box('mdia',
        full('mdhd', 0, 0, u32(0, 0, ticks, length), u16(0x55c4, 0)),
        full('hdlr', 0, 0, u32(0), text(sound ? 'soun' : 'vide'), u32(0, 0, 0),
          text(sound ? 'SoundHandler\0' : 'VideoHandler\0')),
        box('minf',
          sound ? full('smhd', 0, 0, u16(0, 0)) : full('vmhd', 0, 1, u16(0, 0, 0, 0)),
          box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
          sampleTable(track, sound ? soundEntry(track) : pictureEntry(track)))));
  }

  function movieBox(tracks) {
    const length = Math.max(...tracks.map((track) => track.length / track.ticks));
    return box('moov',
      full('mvhd', 0, 0, u32(0, 0, MOVIE_TICKS, Math.round(length * MOVIE_TICKS), 0x10000),
        u16(0x100, 0), u32(0, 0), u32(...IDENTITY), new Uint8Array(24), u32(tracks.length + 1)),
      ...tracks.map(trackBox));
  }

  /** What an encoder hands out may be a view or a buffer. */
  const bytesOf = (source) => (ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source));

  function write({ video, audio }) {
    const tracks = [
      { ...video, kind: 'video' },
      ...(audio && audio.chunks.length ? [{ ...audio, kind: 'audio', ticks: audio.rate }] : []),
    ].map((track, index) => {
      const last = track.chunks[track.chunks.length - 1];
      return { ...track, id: index + 1, config: bytesOf(track.config), length: last.time + last.length };
    });
    tracks.forEach((track) => { track.groups = pieces(track, track.ticks); });
    const groups = tracks.flatMap((track) => track.groups).sort((a, b) => a.time - b.time);

    const type = box('ftyp', text('isom'), u32(0x200), text('isomiso2avc1mp41'));
    // The index says where the data is, and the data follows the index: its
    // size does not depend on the numbers in it.
    groups.forEach((group) => { group.offset = 0; });
    let at = type.length + movieBox(tracks).length + 8;
    const start = at;
    groups.forEach((group) => {
      group.offset = at;
      at += group.chunks.reduce((size, chunk) => size + chunk.data.length, 0);
    });
    return new Blob([
      type, movieBox(tracks), u32(at - start + 8), text('mdat'),
      ...groups.flatMap((group) => group.chunks.map((chunk) => chunk.data)),
    ], { type: 'video/mp4' });
  }

  return { write };
})();

if (typeof window !== 'undefined') {
  window.Mp4Writer = Mp4Writer;
}
