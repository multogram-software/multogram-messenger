/**
 * Messenger - Video Scene
 *
 * Draws one moment of a video message: the big picture in its shape, the
 * small one in a round window over it, and the two while they change places.
 * The same code draws a message that plays, one that is being recorded and
 * the picture sent where a message cannot carry two cameras.
 *
 *   VideoScene.paint(context, size, source, frame, scene);
 *   VideoScene.paint(context, size, source, frame, scene, { masked: false });
 *
 * `source` is anything a canvas draws — a video, an image, another canvas —
 * and holds the whole frame `{ width, height }`, in whatever resolution.
 * `scene` comes from `VideoDisplay`. Not `masked`, the big picture fills the
 * square: whoever shows it cuts the shape out.
 */
const VideoScene = (function () {
  'use strict';

  // The small picture, in parts of the message's side.
  const WINDOW = 0.18;
  const HIDDEN_WINDOW = 0.02;
  // How far from the straight line the two pass each other.
  const SWING = 0.18;
  const BEND = 0.42;
  // When the one in front becomes the one behind.
  const EXCHANGE = [0.36, 0.64];

  const blend = (from, to, share) => from + (to - from) * share;

  function smooth(from, to, value) {
    const share = Math.max(0, Math.min(1, (value - from) / (to - from)));
    return share * share * (3 - 2 * share);
  }

  function dimensions(source) {
    return {
      width: source.videoWidth || source.naturalWidth || source.displayWidth || source.width,
      height: source.videoHeight || source.naturalHeight || source.displayHeight || source.height,
    };
  }

  /** One camera's picture, cut out by an outline around a centre. */
  function picture(context, source, scale, rect, outline, place, size, lifted, alpha) {
    const x = place.x * size;
    const y = place.y * size;
    const radius = place.radius * size;
    if (radius < 0.5 || alpha <= 0) return;
    context.save();
    context.globalAlpha = alpha;
    if (lifted > 0) {
      context.save();
      context.globalAlpha = alpha * lifted;
      VideoShapes.trace(context, outline, x, y, radius);
      context.shadowColor = 'rgba(0, 0, 0, 0.45)';
      context.shadowBlur = radius * 0.22;
      context.shadowOffsetY = radius * 0.08;
      context.fillStyle = '#000';
      context.fill();
      context.restore();
    }
    if (outline) {
      VideoShapes.trace(context, outline, x, y, radius);
      context.clip();
    }
    // The centred square of the rect.
    const side = Math.min(rect.width, rect.height);
    context.drawImage(source,
      (rect.x + (rect.width - side) / 2) * scale.x, (rect.y + (rect.height - side) / 2) * scale.y,
      side * scale.x, side * scale.y,
      x - radius, y - radius, radius * 2, radius * 2);
    if (lifted > 0) {
      context.globalAlpha = alpha * lifted * 0.17;
      context.lineWidth = Math.max(1, radius * 0.03);
      context.strokeStyle = '#fff';
      VideoShapes.trace(context, outline, x, y, radius);
      context.stroke();
    }
    context.restore();
  }

  function paint(context, size, source, frame, scene, { masked = true } = {}) {
    const real = dimensions(source);
    context.clearRect(0, 0, size, size);
    if (!real.width || !real.height) return;
    context.imageSmoothingQuality = 'high';
    const scale = { x: real.width / frame.width, y: real.height / frame.height };
    const circle = VideoShapes.outline('circle');
    const { small, swap, presence } = scene;
    const big = { x: 0.5, y: 0.5, radius: 0.5 };

    if (!small || presence <= 0) {
      picture(context, source, scale, swap > 0.5 && small ? small : scene.full,
        masked ? scene.outline : null, big, size, 0, 1);
      return;
    }

    const tiny = { x: scene.centre.x, y: scene.centre.y, radius: blend(HIDDEN_WINDOW, WINDOW, presence) };
    if (swap <= 0 || swap >= 1) {
      const [behind, front] = swap <= 0 ? [scene.full, small] : [small, scene.full];
      picture(context, source, scale, behind, masked ? scene.outline : null, big, size, 0, 1);
      picture(context, source, scale, front, circle, tiny, size, presence, Math.min(1, presence * 2));
      return;
    }

    // Each goes its own way around the other; the one that grows does it
    // late, the one that shrinks early, so neither covers the other for long.
    const dx = big.x - tiny.x;
    const dy = big.y - tiny.y;
    const distance = Math.hypot(dx, dy) || 1;
    const swing = Math.min(SWING, distance * BEND) * Math.sin(Math.PI * swap);
    const travel = (from, to, side, share) => ({
      x: blend(from.x, to.x, swap) + (-dy / distance) * swing * side,
      y: blend(from.y, to.y, swap) + (dx / distance) * swing * side,
      radius: blend(from.radius, to.radius, share),
    });
    const leaving = () => picture(context, source, scale, scene.full,
      VideoShapes.mix(scene.outline, circle, swap), travel(big, tiny, 1, 1 - (1 - swap) ** 2.5),
      size, presence * swap, 1);
    const coming = (alpha) => picture(context, source, scale, small,
      VideoShapes.mix(circle, scene.outline, swap), travel(tiny, big, -1, swap ** 2.5),
      size, presence * (1 - swap), alpha);

    // The one that comes is in front at first and behind at the end.
    const behind = smooth(EXCHANGE[0], EXCHANGE[1], swap);
    if (behind >= 1) {
      coming(1);
      leaving();
      return;
    }
    if (behind > 0) coming(1);
    leaving();
    coming(1 - behind);
  }

  return { paint, WINDOW };
})();

if (typeof window !== 'undefined') {
  window.VideoScene = VideoScene;
}
