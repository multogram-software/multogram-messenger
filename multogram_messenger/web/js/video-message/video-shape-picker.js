/**
 * Messenger - Video Shape Picker
 *
 * A row of the shapes a video message can have, for the booth and for an
 * attached video alike.
 *
 *   VideoShapePicker.markup(selected, reason);   // HTML of the row
 *   VideoShapePicker.choose(button, reason);     // a press: the name, or ''
 *   VideoShapePicker.mark(root, selected);       // show another choice
 *
 * With a `reason` (`VideoEffects`) only the circle is to be had: the others
 * stay in sight, locked, and say why.
 */
const VideoShapePicker = (function () {
  'use strict';

  const LOCK = '<svg class="video-shape-lock" viewBox="0 0 24 24" width="10" height="10" fill="currentColor" aria-hidden="true"><path d="M7 10V7.5a5 5 0 0 1 10 0V10h.5A1.5 1.5 0 0 1 19 11.5v8a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-8A1.5 1.5 0 0 1 6.5 10H7zm2.2 0h5.6V7.5a2.8 2.8 0 0 0-5.6 0V10z"/></svg>';

  const icon = (name) => '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">'
    + `<path d="${VideoShapes.path(VideoShapes.outline(name), 12, 12, 9)}"/></svg>`;

  const isLocked = (name, reason) => !!reason && name !== 'circle';

  function option(name, selected, reason) {
    const locked = isLocked(name, reason);
    const text = I18n.t(locked ? `video_message.locked.${reason}` : `video_message.shapes.${name}`);
    return `<button type="button" class="video-shape${name === selected ? ' is-selected' : ''}" role="radio"
      data-action="shape" data-shape="${name}" aria-checked="${name === selected}" aria-disabled="${locked}"
      aria-label="${text}" data-tooltip="${text}" data-tooltip-placement="top">${icon(name)}${locked ? LOCK : ''}</button>`;
  }

  const markup = (selected, reason = '') => (
    `<span class="video-shapes" role="radiogroup" aria-label="${I18n.t('video_message.shape')}">`
    + `${VideoShapes.NAMES.map((name) => option(name, selected, reason)).join('')}</span>`);

  function choose(button, reason) {
    const { shape } = button.dataset;
    if (!isLocked(shape, reason)) return shape;
    Toast.show({ messageKey: `video_message.locked.${reason}`, variant: 'info', dedupeKey: 'video-shape' });
    return '';
  }

  function mark(root, selected) {
    root.querySelectorAll('[data-shape]').forEach((button) => {
      const chosen = button.dataset.shape === selected;
      button.setAttribute('aria-checked', String(chosen));
      button.classList.toggle('is-selected', chosen);
    });
  }

  return { markup, choose, mark };
})();

if (typeof window !== 'undefined') {
  window.VideoShapePicker = VideoShapePicker;
}
