/**
 * Messenger - Video Face
 *
 * What a video message looks like in its bubble when it is more than a
 * circle: a shape, two cameras, or both, drawn over its video as the events
 * of the message say (`VideoDisplay`).
 *
 *   VideoFace.markup(details);              // the ring around it, as SVG
 *   VideoFace.dress(element, details);      // its shape for the styles
 *   const face = VideoFace.attach(element); // null for a plain circle
 *   face.still(image);                      // the picture before it plays
 *   face.follow(video);                     // draw what the video shows
 *   face.rest();                            // it stopped: the picture again
 *   face.destroy();
 *
 * `details` is the message's media: { display_events, width, height }.
 */
const VideoFace = (function () {
  'use strict';

  // The ring's own units and where it runs: inside the edge of a circle, and
  // around a shape, under its picture, so that a second camera covers it.
  const BOX = 220;
  const RADIUS = 105;
  const RADIUS_AROUND = 107.6;
  // The picture of a message with two cameras is drawn larger than it is
  // shown: the window in it has details of its own.
  const MAX_RATIO = 2;

  const plain = (() => {
    const top = BOX / 2 - RADIUS;
    return `M${BOX / 2} ${top}a${RADIUS} ${RADIUS} 0 1 1 0 ${RADIUS * 2}a${RADIUS} ${RADIUS} 0 1 1 0 ${-RADIUS * 2}`;
  })();

  const line = (outline) => VideoShapes.path(outline, BOX / 2, BOX / 2, RADIUS_AROUND);

  function displayOf(details, ticks) {
    const { display_events: events, width, height } = details || {};
    if (!Array.isArray(events) || !events.length) return null;
    const display = VideoDisplay.create(events, { width: width || 1, height: height || 1, ticks });
    return display.isPlain ? null : display;
  }

  function markup(details) {
    const display = displayOf(details);
    const ring = display ? line(VideoShapes.outline(display.shape)) : plain;
    return `<svg class="progress-ring" viewBox="0 0 ${BOX} ${BOX}" aria-hidden="true">
        <path class="progress-ring-circle" stroke="white" stroke-opacity="0.32" stroke-width="5"
              fill="none" pathLength="1" d="${ring}"/>
      </svg>`;
  }

  function dress(element, details) {
    const display = displayOf(details);
    element.classList.toggle('is-shaped', !!display);
    if (display) element.style.setProperty('--video-shape', VideoShapes.clip(display.shape));
    return display;
  }

  class Face {
    constructor(element, details) {
      this.element = element;
      this.details = details;
      this.display = dress(element, details);
      this.ring = element.querySelector('.progress-ring-circle');
      this.outline = null;
      this.image = null;
      this.video = null;
      this.pending = 0;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'video-round-canvas';
      this.canvas.setAttribute('aria-hidden', 'true');
      this.context = this.canvas.getContext('2d');
      element.insertBefore(this.canvas, element.firstChild);
    }

    paint(source, seconds) {
      const { canvas, context, element, details } = this;
      const side = Math.round(element.clientWidth * Math.min(MAX_RATIO, window.devicePixelRatio || 1));
      if (!side) return;
      if (canvas.width !== side) {
        canvas.width = side;
        canvas.height = side;
      }
      const scene = this.display.at(seconds);
      VideoScene.paint(context, side, source, { width: details.width, height: details.height }, scene);
      if (scene.outline !== this.outline) {
        this.outline = scene.outline;
        if (this.ring) this.ring.setAttribute('d', line(scene.outline));
      }
    }

    still(image) {
      this.image = image;
      const show = () => {
        if (!this.video && image.naturalWidth) this.paint(image, 0);
      };
      if (!this.listening) {
        this.listening = show;
        image.addEventListener('load', show);
      }
      if (image.complete) show();
    }

    follow(video) {
      if (!video || this.video === video) return;
      this.rest();
      this.video = video;
      const next = () => {
        this.pending = video.requestVideoFrameCallback((_, { mediaTime }) => {
          if (this.video !== video) return;
          this.paint(video, mediaTime);
          next();
        });
      };
      next();
      // Moved here with a picture on it already.
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) this.paint(video, video.currentTime);
      if (!this.display.isStill) this.learnTicks(video);
    }

    /** When the later events happen is counted in the file's own units. */
    learnTicks(video) {
      const read = async () => {
        try {
          const ticks = await VideoDisplay.ticksOf(video.currentSrc);
          if (ticks) this.display = displayOf(this.details, ticks);
        } catch (error) {
          console.warn('The changes of a video message are not shown:', error);
        }
      };
      if (video.currentSrc) read();
      else video.addEventListener('loadedmetadata', read, { once: true });
    }

    rest() {
      const { video } = this;
      if (!video) return;
      video.cancelVideoFrameCallback(this.pending);
      this.video = null;
      if (this.listening) this.listening();
    }

    destroy() {
      this.rest();
      if (this.listening) this.image.removeEventListener('load', this.listening);
      this.canvas.remove();
    }
  }

  /** For an element with `data-display`, `data-width` and `data-height`. */
  function attach(element) {
    const { display, width, height } = element.dataset;
    if (!display || !Number(width) || !Number(height)) return null;
    let events = null;
    try {
      events = JSON.parse(display);
    } catch (_) { /* as if it had none */ }
    const details = { display_events: events, width: Number(width), height: Number(height) };
    return displayOf(details) ? new Face(element, details) : null;
  }

  return { markup, dress, attach };
})();

if (typeof window !== 'undefined') {
  window.VideoFace = VideoFace;
}
