/**
 * Messenger - Video Display
 *
 * What a video message shows at each moment. A message may come with a list
 * of events — a shape, a second camera in a window, the two changing places —
 * and this turns the list into a scene for any moment of the video.
 *
 *   const display = VideoDisplay.create(events, { width, height, ticks });
 *   display.isPlain;          // a circle with one picture in it, all along
 *   display.isStill;          // nothing changes on the way
 *   display.at(seconds);      // the scene, see below
 *   display.add(event);       // one more, while a message is being recorded
 *
 *   await VideoDisplay.ticksOf(url);   // the time scale of a file's video
 *
 * An event is `{ pts, instant, type, ... }` as the server describes it (API.md,
 * "How a video message is shown"). `ticks` is how many units of `pts` make a
 * second; distances in events are tenths of a pixel.
 *
 * A scene:
 *   {
 *     outline,                 // of the whole message (`VideoShapes`)
 *     full, small,             // where the cameras are in the frame, pixels:
 *                              // { x, y, width, height }; `small` may be null
 *     swap,                    // 0..1: how far `small` has become the big one
 *     presence,                // 0..1: how much of the small picture is there
 *     centre: { x, y },        // of the small picture, parts of the message
 *   }
 */
const VideoDisplay = (function () {
  'use strict';

  // Seconds a change takes, unless it is instant.
  const SWAP = 0.46;
  const CHANGE = 0.3;
  // From the middle of the message to the small picture in a corner.
  const CORNER = 0.44 * Math.SQRT1_2;
  const TENTHS = 10;

  /** A CSS-like easing curve. */
  function easing(x1, y1, x2, y2) {
    const curve = (t, a, b) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t * t * b + t ** 3;
    return (share) => {
      if (share <= 0) return 0;
      if (share >= 1) return 1;
      let low = 0;
      let high = 1;
      for (let step = 0; step < 24; step += 1) {
        const middle = (low + high) / 2;
        if (curve(middle, x1, x2) < share) low = middle;
        else high = middle;
      }
      return curve((low + high) / 2, y1, y2);
    };
  }

  const easeSwap = easing(0.3, 0, 0.2, 1);
  const easeChange = easing(0.25, 0.1, 0.25, 1);

  const corner = (left, bottom) => ({
    x: 0.5 + (left ? -CORNER : CORNER),
    y: 0.5 + (bottom ? CORNER : -CORNER),
  });

  const rect = (track) => track && {
    x: track.x / TENTHS, y: track.y / TENTHS, width: track.w / TENTHS, height: track.h / TENTHS,
  };

  const blend = (from, to, share) => from + (to - from) * share;

  class Display {
    constructor(events, { width, height, ticks }) {
      this.ticks = ticks || 1000;
      const side = Math.min(width, height);
      this.whole = { x: (width - side) / 2, y: (height - side) / 2, width: side, height: side };
      this.events = [];
      (events || []).forEach((event) => this.add(event));
    }

    add(event) {
      this.events.push({ ...event, time: (Number(event.pts) || 0) / this.ticks });
    }

    /** What is so from the first moment on. */
    get opening() {
      return this.events.filter((event) => event.time === 0);
    }

    get isStill() {
      return this.events.every((event) => event.time === 0);
    }

    get isPlain() {
      return this.events.every((event) => (
        (event.type === 'shape' && event.shape === 'circle')
        || (event.type === 'layout' && !event.pip && !event.swapped)
        || event.type === 'pip_corner'));
    }

    /** The shape it starts with. */
    get shape() {
      const first = this.opening.filter((event) => event.type === 'shape').pop();
      return first ? first.shape : 'circle';
    }

    at(seconds) {
      // Each value goes from what it was to what the last event made it.
      const value = (start) => ({ from: start, to: start, time: 0, instant: true });
      const shape = value('circle');
      const presence = value(0);
      const swap = value(0);
      const place = value(corner(false, false));
      let full = this.whole;
      let small = null;
      const turn = (state, next, event, ease = easeChange, length = CHANGE) => {
        const share = state.instant ? 1 : ease((event.time - state.time) / length);
        // Interrupted on its way, it goes on from where it is.
        if (typeof state.to === 'number') state.from = blend(state.from, state.to, share);
        else if (typeof state.to === 'object') {
          state.from = { x: blend(state.from.x, state.to.x, share), y: blend(state.from.y, state.to.y, share) };
        } else state.from = state.to;
        state.to = next;
        state.time = event.time;
        state.instant = !!event.instant;
      };

      for (const event of this.events) {
        if (event.time > seconds) break;
        if (event.type === 'shape') turn(shape, event.shape, event);
        else if (event.type === 'track_map') {
          full = rect(event.primary);
          small = rect(event.secondary) || null;
        } else if (event.type === 'layout') {
          if (+event.pip !== presence.to) turn(presence, +event.pip, event);
          if (+event.swapped !== swap.to) turn(swap, +event.swapped, event, easeSwap, SWAP);
        } else if (event.type === 'pip_corner') turn(place, corner(event.left, event.bottom), event);
        else if (event.type === 'pip_move') {
          const shown = (swap.to && small) || full;
          turn(place, { x: event.x / TENTHS / shown.width, y: event.y / TENTHS / shown.height },
            { ...event, instant: true });
        }
      }

      const share = (state, ease, length) => (state.instant ? 1 : ease((seconds - state.time) / length));
      const moved = share(place, easeChange, CHANGE);
      return {
        outline: VideoShapes.mix(VideoShapes.outline(shape.from), VideoShapes.outline(shape.to),
          share(shape, easeChange, CHANGE)),
        full,
        small,
        presence: small ? blend(presence.from, presence.to, share(presence, easeChange, CHANGE)) : 0,
        swap: small ? blend(swap.from, swap.to, share(swap, easeSwap, SWAP)) : 0,
        centre: { x: blend(place.from.x, place.to.x, moved), y: blend(place.from.y, place.to.y, moved) },
      };
    }
  }

  // ------------------------------------------------------------ time scale

  // The index of a file is small; where it is not in front, its place is
  // known after the first read.
  const HEAD = 64 * 1024;
  const LARGEST_INDEX = 4 * 1024 * 1024;

  const name = (view, at) => String.fromCharCode(
    view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));

  /** The boxes of a part of a file: [{ name, start, end }]. */
  function boxes(view, start, end) {
    const found = [];
    let at = start;
    while (at + 8 <= end) {
      let size = view.getUint32(at);
      let body = at + 8;
      if (size === 1 && at + 16 <= end) {
        size = Number(view.getBigUint64(at + 8));
        body = at + 16;
      } else if (size === 0) size = end - at;
      if (size < 8) break;
      found.push({ name: name(view, at + 4), start: body, end: at + size });
      at += size;
    }
    return found;
  }

  function videoTicks(view, index) {
    const inside = (box, wanted) => boxes(view, box.start, Math.min(box.end, view.byteLength))
      .filter((one) => one.name === wanted);
    for (const track of inside(index, 'trak')) {
      const [media] = inside(track, 'mdia');
      if (!media) continue;
      const [handler] = inside(media, 'hdlr');
      const [header] = inside(media, 'mdhd');
      if (!handler || !header || name(view, handler.start + 8) !== 'vide') continue;
      return view.getUint32(header.start + (view.getUint8(header.start) === 1 ? 20 : 12));
    }
    return 0;
  }

  async function read(url, from, length) {
    const answer = await fetch(url, { headers: { Range: `bytes=${from}-${from + length - 1}` } });
    if (!answer.ok) throw new Error(`The file could not be read: ${answer.status}`);
    const data = await answer.arrayBuffer();
    // A server that ignores the range sends the file from its beginning.
    return answer.status === 206 || !from ? data : data.slice(from, from + length);
  }

  async function ticksOf(url) {
    let view = new DataView(await read(url, 0, HEAD));
    let base = 0;
    let found = boxes(view, 0, view.byteLength);
    let index = found.find((box) => box.name === 'moov');
    if (!index && found.length) {
      // Behind the data: read on from where the last box seen ends.
      base = found[found.length - 1].end;
      view = new DataView(await read(url, base, HEAD));
      found = boxes(view, 0, view.byteLength);
      index = found.find((box) => box.name === 'moov');
    }
    if (!index) return 0;
    if (index.end > view.byteLength && index.end <= LARGEST_INDEX) {
      view = new DataView(await read(url, base, index.end));
    }
    return videoTicks(view, index);
  }

  return {
    create: (events, frame) => new Display(events, frame),
    ticksOf,
    SWAP,
    CHANGE,
  };
})();

if (typeof window !== 'undefined') {
  window.VideoDisplay = VideoDisplay;
}
