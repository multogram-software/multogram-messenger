/**
 * Video Shapes
 *
 * The outlines a video message can have: a circle, a heart, a hexagon and a
 * squircle. An outline is the distance from the centre to the edge in every
 * direction, so any two of them can be mixed — that is how one shape turns
 * into another.
 *
 *   VideoShapes.NAMES;                          // ['circle', 'heart', ...]
 *   VideoShapes.outline('heart');               // distances, 0..1 of the radius
 *   VideoShapes.mix(outlineA, outlineB, 0.5);   // half-way between the two
 *   VideoShapes.path(outline, 110, 110, 105);   // SVG path around a centre
 *   VideoShapes.clip('heart');                  // CSS `clip-path` of any size
 *   VideoShapes.trace(context, outline, x, y, radius);   // canvas path
 */
const VideoShapes = (function () {
  'use strict';

  const TURN = Math.PI * 2;
  // Directions an outline is known in, clockwise from the top.
  const RAYS = 512;
  // Every n-th of them is enough to draw it.
  const STEP = 4;
  // How much of its square each shape takes.
  const FIT = { heart: 0.96 };

  const NAMES = ['circle', 'heart', 'hexagon', 'squircle'];

  const cache = new Map();

  // ------------------------------------------------------------- measuring

  /** The distance to a closed line around the centre, in every direction. */
  function measure(points) {
    const radii = new Float64Array(RAYS);
    for (let ray = 0; ray < RAYS; ray += 1) {
      const angle = (ray / RAYS) * TURN;
      const dx = Math.sin(angle);
      const dy = -Math.cos(angle);
      let distance = 0;
      for (let index = 0; index < points.length; index += 1) {
        const [ax, ay] = points[index];
        const [bx, by] = points[(index + 1) % points.length];
        const ex = bx - ax;
        const ey = by - ay;
        const across = dx * ey - dy * ex;
        if (Math.abs(across) < 1e-12) continue;
        const along = (ax * ey - ay * ex) / across;
        const share = (ax * dy - ay * dx) / across;
        if (along > 0 && share >= -1e-9 && share <= 1 + 1e-9) distance = Math.max(distance, along);
      }
      radii[ray] = distance;
    }
    return radii;
  }

  /** Round off what is sharper than about `width` radians. */
  function soften(radii, width) {
    const reach = Math.ceil((width * 3 * RAYS) / TURN);
    const weights = [];
    let total = 0;
    for (let offset = -reach; offset <= reach; offset += 1) {
      const weight = Math.exp(-0.5 * ((offset * TURN) / RAYS / width) ** 2);
      weights.push(weight);
      total += weight;
    }
    return radii.map((_, ray) => weights.reduce(
      (sum, weight, index) => sum + weight * radii[(ray + index - reach + RAYS) % RAYS], 0) / total);
  }

  /** The same on the left and on the right. */
  const mirror = (radii) => radii.map((value, ray) => (value + radii[(RAYS - ray) % RAYS]) / 2);

  function normalize(radii, size = 1) {
    const largest = radii.reduce((most, value) => Math.max(most, value), 0);
    return radii.map((value) => (value / largest) * size);
  }

  /** The centre of the area inside a closed line. */
  function centre(points) {
    let area = 0;
    let x = 0;
    let y = 0;
    points.forEach(([ax, ay], index) => {
      const [bx, by] = points[(index + 1) % points.length];
      const part = ax * by - bx * ay;
      area += part;
      x += (ax + bx) * part;
      y += (ay + by) * part;
    });
    return [x / (area * 3), y / (area * 3)];
  }

  // ---------------------------------------------------------------- shapes

  const SHAPES = {
    circle: () => new Float64Array(RAYS).fill(1),

    squircle: () => Float64Array.from({ length: RAYS }, (_, ray) => {
      const angle = (ray / RAYS) * TURN;
      return (Math.abs(Math.sin(angle)) ** 3.5 + Math.abs(Math.cos(angle)) ** 3.5) ** (-1 / 3.5);
    }),

    /** A corner at the top; the corners are arcs. */
    hexagon() {
      const arc = 0.3;
      const inset = 1 - arc / Math.sin(TURN / 6);
      const points = [];
      for (let corner = 0; corner < 6; corner += 1) {
        const middle = (corner / 6) * TURN;
        for (let part = -8; part <= 8; part += 1) {
          const angle = middle + (part / 8) * (TURN / 12);
          points.push([
            Math.sin(middle) * inset + Math.sin(angle) * arc,
            -Math.cos(middle) * inset - Math.cos(angle) * arc,
          ]);
        }
      }
      return mirror(soften(measure(points), 0.04));
    },

    /** The well-known curve, fuller than it is, its point and its notch
     *  rounded: most of the picture stays in sight. */
    heart() {
      const points = Array.from({ length: 720 }, (_, index) => {
        const t = (index / 720) * TURN;
        return [
          16 * Math.sin(t) ** 3,
          -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)),
        ];
      });
      const [x, y] = centre(points);
      const radii = normalize(measure(points.map((point) => [point[0] - x, point[1] - y])));
      return mirror(soften(radii.map((value) => 0.48 + 0.52 * value), 0.12));
    },
  };

  function outline(name) {
    const known = Object.prototype.hasOwnProperty.call(SHAPES, name) ? name : 'circle';
    if (!cache.has(known)) cache.set(known, normalize(SHAPES[known](), FIT[known]));
    return cache.get(known);
  }

  function mix(from, to, share) {
    if (share <= 0) return from;
    if (share >= 1) return to;
    return from.map((value, ray) => value + (to[ray] - value) * share);
  }

  // --------------------------------------------------------------- drawing

  function corners(radii, x, y, radius) {
    const points = [];
    for (let ray = 0; ray < RAYS; ray += STEP) {
      const angle = (ray / RAYS) * TURN;
      points.push([x + Math.sin(angle) * radii[ray] * radius, y - Math.cos(angle) * radii[ray] * radius]);
    }
    return points;
  }

  const between = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

  /** As an SVG path: clockwise, starting at the top. */
  function path(radii, x, y, radius) {
    const points = corners(radii, x, y, radius);
    const text = (point) => point.map((value) => Number(value.toFixed(2))).join(' ');
    const curves = points.slice(1).map((point, index) => (
      `Q${text(point)} ${text(between(point, points[(index + 2) % points.length]))}`));
    return `M${text(points[0])}L${text(between(points[0], points[1]))}${curves.join('')}Z`;
  }

  function trace(context, radii, x, y, radius) {
    const points = corners(radii, x, y, radius);
    const start = between(points[points.length - 1], points[0]);
    context.beginPath();
    context.moveTo(start[0], start[1]);
    points.forEach((point, index) => {
      const end = between(point, points[(index + 1) % points.length]);
      context.quadraticCurveTo(point[0], point[1], end[0], end[1]);
    });
    context.closePath();
  }

  /** For an element of any size. `scale` below 1 leaves a margin. */
  function clip(name, scale = 1) {
    const points = corners(outline(name), 50, 50, 50 * scale)
      .map(([x, y]) => `${x.toFixed(2)}% ${y.toFixed(2)}%`);
    return `polygon(${points.join(', ')})`;
  }

  return { NAMES, outline, mix, path, trace, clip, isKnown: (name) => NAMES.includes(name) };
})();

if (typeof window !== 'undefined') {
  window.VideoShapes = VideoShapes;
}
