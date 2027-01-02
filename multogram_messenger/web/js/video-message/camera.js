/**
 * Messenger - Camera
 *
 * The cameras of this computer and the newest picture of an open one.
 *
 *   await Camera.list();                       // [{ id, name }]
 *   Camera.count();                            // how many, as last heard
 *   Camera.subscribe(() => {});                // one came or went
 *
 *   const camera = await Camera.open(id, {     // rejects with a `CaptureError`
 *     onPicture() {},                          // `camera.picture` is a new one
 *     onEnded() {},                            // unplugged, or taken away
 *   });
 *   camera.picture;                            // drawable, or null at first
 *   camera.name;
 *   camera.close();
 */
const Camera = (function () {
  'use strict';

  let known = [];
  let watching = false;
  const listeners = new Set();

  async function list() {
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (_) { /* there is nothing to choose from */ }
    known = devices.filter((device) => device.kind === 'videoinput')
      .map((device) => ({ id: device.deviceId, name: device.label }));
    return known;
  }

  async function refresh() {
    const before = known.length;
    await list();
    if (known.length !== before) listeners.forEach((listener) => listener());
  }

  /** Keep `count()` true from now on. */
  function subscribe(listener) {
    listeners.add(listener);
    if (!watching && navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      watching = true;
      navigator.mediaDevices.addEventListener('devicechange', refresh);
      refresh();
    }
    return () => listeners.delete(listener);
  }

  /** Pictures as the camera gives them, also while the page is in the back. */
  function readTrack(track, onPicture) {
    const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
    let picture = null;
    let closed = false;
    (async () => {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        if (closed) {
          value.close();
          break;
        }
        if (picture) picture.close();
        picture = value;
        onPicture();
      }
    })().catch(() => { /* the track is over */ });
    return {
      get picture() { return picture; },
      close() {
        closed = true;
        reader.cancel().catch(() => {});
        if (picture) picture.close();
        picture = null;
      },
    };
  }

  /** The same through a video element, where tracks cannot be read. */
  function readElement(stream, onPicture) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    let closed = false;
    const next = () => video.requestVideoFrameCallback(() => {
      if (closed) return;
      onPicture();
      next();
    });
    next();
    video.play().catch(() => {});
    return {
      get picture() { return video.videoWidth ? video : null; },
      close() {
        closed = true;
        video.srcObject = null;
      },
    };
  }

  async function open(id, { onPicture, onEnded }) {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          ...(id ? { deviceId: { exact: id } } : {}),
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: CONSTANTS.VIDEO_MESSAGE.FRAME_RATE },
        },
      });
    } catch (error) {
      throw CaptureError.from(error, 'camera');
    }
    const [track] = stream.getVideoTracks();
    let closed = false;
    // Until the page may use a camera, it is not told of every one.
    refresh();
    track.addEventListener('ended', () => {
      if (!closed) onEnded();
    });
    const source = typeof MediaStreamTrackProcessor !== 'undefined'
      ? readTrack(track, onPicture)
      : readElement(stream, onPicture);
    return {
      // The one asked for, or the system's choice: known once it is open.
      id: track.getSettings().deviceId || id,
      name: track.label,
      get picture() { return source.picture; },
      close() {
        closed = true;
        source.close();
        track.stop();
      },
    };
  }

  return { list, open, subscribe, count: () => known.length };
})();

if (typeof window !== 'undefined') {
  window.Camera = Camera;
}
