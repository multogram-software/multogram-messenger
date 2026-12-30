/**
 * MessageDisintegrate
 *
 * Native "thanos snap" deletion effect for chat bubbles. One
 * animation path, zero rasterisation, zero external dependencies:
 *
 *   1. Deep-clone the bubble into an absolutely-positioned sibling
 *      overlay inside the original's `.bubbles-group`. The clone
 *      inherits the full ancestor CSS cascade so it is visually
 *      identical to the source at frame zero.
 *
 *   2. Apply an SVG `feTurbulence` + `feDisplacementMap` filter to
 *      the overlay. As the displacement `scale` ramps from 0 up,
 *      the bubble's pixels scatter as fine dust — fully GPU-bound
 *      paint, no per-pixel JS work.
 *
 *   3. Drive the overlay's `transform` + `opacity` with the Web
 *      Animations API so the dust rises and fades on the
 *      compositor thread.
 *
 *   4. In parallel, collapse the source bubble's slot with a
 *      `max-height` transition so neighbouring messages flow up
 *      smoothly while the dust drifts.
 *
 * Reliability over fidelity: no snapshot library can blank out a
 * complex bubble here. Cloning a DOM tree always succeeds, regardless
 * of CORS images, custom fonts, shadows, or media tiles.
 *
 * Concurrency: every `run()` registers its own overlay + filter and
 * shares a single `requestAnimationFrame` ticker for the SVG
 * displacement updates, so a 30-message bulk delete stays one RAF
 * loop deep no matter how many bubbles are mid-dissolve.
 */
(function () {
  'use strict';

  if (typeof window === 'undefined') return;

  const SETTINGS = {
    // Total dust animation (ms). Tuned so the rise + fade lands
    // right when `max-height` finishes shutting the slot.
    duration: 820,
    // Slot collapse — `max-height` from current to 0. Triggers
    // sibling reflow each frame; bounded count keeps it cheap.
    collapseDuration: 320,
    // How far the dust drifts up over its lifetime (CSS px).
    riseDistance: 36,
    // Horizontal drift (a subtle bias keeps it from looking robotic).
    sideDrift: 10,
    // Peak SVG `feDisplacementMap` scale. Bigger = wilder dispersion.
    peakDisplacement: 150,
    // `feTurbulence` `baseFrequency`. Lower = larger blobs, higher =
    // finer grain. 0.022 reads as fine dust on typical bubble sizes.
    turbulenceFreq: 0.022,
    // z-index for the overlay layer — above bubbles, below modals.
    overlayZIndex: 5000,
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  let svgDefs = null;
  let filterCounter = 0;

  function ensureSvgDefs() {
    if (svgDefs && svgDefs.isConnected) return svgDefs;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;overflow:hidden';
    svgDefs = document.createElementNS(SVG_NS, 'defs');
    svg.appendChild(svgDefs);
    document.body.appendChild(svg);
    return svgDefs;
  }

  function createDustFilter() {
    const defs = ensureSvgDefs();
    filterCounter++;
    const id = 'msg-dust-' + filterCounter;
    const filter = document.createElementNS(SVG_NS, 'filter');
    filter.setAttribute('id', id);
    // Expand the filter region so displaced pixels remain visible
    // beyond the bubble's own bounding box.
    filter.setAttribute('x', '-50%');
    filter.setAttribute('y', '-50%');
    filter.setAttribute('width', '200%');
    filter.setAttribute('height', '200%');
    filter.setAttribute('color-interpolation-filters', 'sRGB');

    const turb = document.createElementNS(SVG_NS, 'feTurbulence');
    turb.setAttribute('type', 'fractalNoise');
    turb.setAttribute('baseFrequency', String(SETTINGS.turbulenceFreq));
    turb.setAttribute('numOctaves', '2');
    turb.setAttribute('seed', String((Math.random() * 1000) | 0));
    turb.setAttribute('result', 'noise');

    const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
    disp.setAttribute('in', 'SourceGraphic');
    disp.setAttribute('in2', 'noise');
    disp.setAttribute('scale', '0');
    disp.setAttribute('xChannelSelector', 'R');
    disp.setAttribute('yChannelSelector', 'G');

    filter.appendChild(turb);
    filter.appendChild(disp);
    defs.appendChild(filter);
    return { id, filter, disp };
  }

  function destroyDustFilter(filter) {
    if (filter && filter.parentNode) filter.parentNode.removeChild(filter);
  }

  // ---------------------------------------------------------------
  // Shared RAF ticker — one loop drives every active displacement
  // scale, no matter how many bubbles are dissolving in parallel.
  // ---------------------------------------------------------------

  const activeAnims = [];
  let tickerHandle = 0;

  function scheduleAnim(entry) {
    activeAnims.push(entry);
    if (!tickerHandle) tickerHandle = requestAnimationFrame(runTicker);
  }

  function runTicker() {
    tickerHandle = 0;
    const now = performance.now();
    for (let i = activeAnims.length - 1; i >= 0; i--) {
      const a = activeAnims[i];
      const t = Math.min(1, (now - a.start) / a.duration);
      // Hold-then-burst easing: the bubble keeps its shape for the
      // first 35% of the animation, then the dust explodes outward.
      // Reads more like a snap than a steady ramp.
      const eased = t < 0.35
        ? (t / 0.35) * (t / 0.35) * 0.18
        : 0.18 + ((t - 0.35) / 0.65) * 0.82;
      a.disp.setAttribute('scale', String(eased * a.peak));
      if (t >= 1) activeAnims.splice(i, 1);
    }
    if (activeAnims.length) tickerHandle = requestAnimationFrame(runTicker);
  }

  // ---------------------------------------------------------------
  // Clone fidelity helpers — restore canvas + video frames that
  // cloneNode leaves blank (animated stickers, gallery video tiles).
  // ---------------------------------------------------------------

  function copyCanvasContents(orig, clone) {
    const origCanvases = orig.querySelectorAll('canvas');
    if (!origCanvases.length) return;
    const cloneCanvases = clone.querySelectorAll('canvas');
    const n = Math.min(origCanvases.length, cloneCanvases.length);
    for (let i = 0; i < n; i++) {
      const oc = origCanvases[i];
      const cc = cloneCanvases[i];
      if (oc.width === 0 || oc.height === 0) continue;
      try {
        cc.width = oc.width;
        cc.height = oc.height;
        cc.getContext('2d').drawImage(oc, 0, 0);
      } catch (_) {
        /* tainted canvas — leave the clone blank, dust filter masks it */
      }
    }
  }

  function pauseClonedVideos(clone) {
    const videos = clone.querySelectorAll('video');
    for (let i = 0; i < videos.length; i++) {
      try {
        videos[i].pause();
        videos[i].removeAttribute('autoplay');
        videos[i].muted = true;
      } catch (_) { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------
  // Slot collapse — animates the source bubble's max-height down to
  // zero so the surrounding chat reflows up smoothly while the dust
  // drifts. Runs in parallel with the dust; the caller detaches the
  // empty slot once `run()` resolves.
  // ---------------------------------------------------------------

  function collapseSlot(element, durationMs) {
    return new Promise((resolve) => {
      const rect = element.getBoundingClientRect();
      const easing = 'cubic-bezier(0.4, 0, 0.2, 1)';
      element.style.overflow = 'hidden';
      element.style.maxHeight = rect.height + 'px';
      element.style.pointerEvents = 'none';
      element.style.transition =
        'max-height ' + durationMs + 'ms ' + easing + ', ' +
        'margin-top ' + durationMs + 'ms ' + easing + ', ' +
        'margin-bottom ' + durationMs + 'ms ' + easing + ', ' +
        'padding-top ' + durationMs + 'ms ' + easing + ', ' +
        'padding-bottom ' + durationMs + 'ms ' + easing;
      // The original is hidden by the caller — set after we've read
      // the rect so the layout reading isn't perturbed by it.
      element.style.visibility = 'hidden';
      // Next frame: kick off the collapse so the transition picks up
      // the starting `max-height` we just locked in.
      requestAnimationFrame(() => {
        element.style.maxHeight = '0px';
        element.style.marginTop = '0px';
        element.style.marginBottom = '0px';
        element.style.paddingTop = '0px';
        element.style.paddingBottom = '0px';
      });
      setTimeout(resolve, durationMs + 16);
    });
  }

  // ---------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------

  async function run(element) {
    if (!element || !element.isConnected) return;
    // Re-entrancy guard: a late echo could fire `run()` twice on the
    // same node — first call already dissolves it, second is a no-op.
    if (element.classList.contains('disintegrating')) return;

    element.classList.add('disintegrating');
    const list = document.getElementById('messages-list');
    if (list) list.classList.add('disintegrate-animating');

    const releaseHostClasses = () => {
      if (list && !list.querySelector('.disintegrating')) {
        list.classList.remove('disintegrate-animating');
      }
    };

    const parent = element.parentElement;
    const rect = element.getBoundingClientRect();

    // Defensive fall-through: detached, microscopic, or no animation
    // budget — still collapse cleanly so deletion completes visually.
    if (!parent || rect.width < 4 || rect.height < 4) {
      try {
        await collapseSlot(element, SETTINGS.collapseDuration);
      } finally {
        releaseHostClasses();
      }
      return;
    }

    // Anchor the overlay against the original's offset parent — that
    // is the positioned `.bubbles-group` per `chat.css`. Same parent
    // means the same CSS cascade resolves against the clone, so it
    // looks identical to the source.
    const offsetParent = element.offsetParent || parent;
    const parentRect = offsetParent.getBoundingClientRect();
    const localLeft = rect.left - parentRect.left;
    const localTop = rect.top - parentRect.top;

    const clone = element.cloneNode(true);
    clone.removeAttribute('id');
    clone.classList.remove('disintegrating');
    clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    // Strip any inline state the original carried so the clone sits
    // flush in the overlay.
    clone.style.position = 'static';
    clone.style.margin = '0';
    clone.style.transform = '';
    clone.style.transition = 'none';
    clone.style.opacity = '';
    clone.style.visibility = 'visible';
    clone.style.pointerEvents = 'none';
    clone.style.maxHeight = '';

    copyCanvasContents(element, clone);
    pauseClonedVideos(clone);

    const overlay = document.createElement('div');
    overlay.className = 'disintegrate-ghost';
    overlay.style.cssText = [
      'position:absolute',
      'left:' + localLeft + 'px',
      'top:' + localTop + 'px',
      'width:' + rect.width + 'px',
      'height:' + rect.height + 'px',
      'pointer-events:none',
      'z-index:' + SETTINGS.overlayZIndex,
      'will-change:transform,opacity,filter',
    ].join(';');
    overlay.appendChild(clone);
    offsetParent.appendChild(overlay);

    // Kick off the slot collapse in parallel. `collapseSlot` also
    // sets visibility: hidden on the original so the user only sees
    // the overlay dust.
    collapseSlot(element, SETTINGS.collapseDuration);

    // Attach the dust filter and start dispersing.
    const { id, filter, disp } = createDustFilter();
    overlay.style.filter = 'url(#' + id + ')';

    // Transform + opacity ride the compositor via WAAPI — no JS per
    // frame. The intermediate keyframe holds the bubble briefly so
    // the dust "snap" reads, then the fade hits as the dispersion
    // peaks.
    const anim = overlay.animate(
      [
        { transform: 'translate(0, 0)', opacity: 1 },
        {
          transform:
            'translate(' + (SETTINGS.sideDrift * 0.35) + 'px, ' +
            (-SETTINGS.riseDistance * 0.28) + 'px)',
          opacity: 1,
          offset: 0.35,
        },
        {
          transform:
            'translate(' + SETTINGS.sideDrift + 'px, ' +
            (-SETTINGS.riseDistance) + 'px)',
          opacity: 0,
        },
      ],
      {
        duration: SETTINGS.duration,
        easing: 'cubic-bezier(0.4, 0, 0.6, 1)',
        fill: 'forwards',
      }
    );

    const entry = {
      disp,
      peak: SETTINGS.peakDisplacement,
      duration: SETTINGS.duration,
      start: performance.now(),
    };
    scheduleAnim(entry);

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try { anim.cancel(); } catch (_) { /* anim already finished */ }
        const idx = activeAnims.indexOf(entry);
        if (idx !== -1) activeAnims.splice(idx, 1);
        try { overlay.remove(); } catch (_) { /* already detached */ }
        destroyDustFilter(filter);
        releaseHostClasses();
        resolve();
      };
      anim.onfinish = finish;
      // Safety net for backgrounded tabs (WAAPI/RAF may stall).
      const total = Math.max(SETTINGS.duration, SETTINGS.collapseDuration) + 400;
      setTimeout(finish, total);
    });
  }

  function configure(overrides) {
    if (!overrides || typeof overrides !== 'object') return;
    for (const key of Object.keys(overrides)) {
      if (key in SETTINGS) SETTINGS[key] = overrides[key];
    }
  }

  // Kept for API parity — the native path has no snapshot to warm.
  function precomputeSnapshot() { /* no-op */ }

  window.MessageDisintegrate = {
    run,
    precomputeSnapshot,
    configure,
  };
})();
