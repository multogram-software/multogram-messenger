/**
 * Messenger - Menu Placement
 *
 * Places floating menus so they are always entirely visible: the menu is
 * measured at its natural size, set against the space the window actually
 * offers, flipped to the side with room and, when even that is not enough,
 * kept inside the window and capped to scroll internally. Coordinates are
 * viewport-relative (`position: fixed`), so page scroll and the positioned
 * ancestors of the anchor never shift the result.
 *
 *   MenuPlacement.atPoint(menu, { x, y });                     // context menu at the cursor
 *   MenuPlacement.alongRect(menu, rect, { side: 'bottom', align: 'end' });   // under a button
 *   MenuPlacement.alongRect(menu, rect, { side: 'right' });   // submenu beside its item
 *
 * The menu must be rendered (not `display: none`) when placed; its CSS
 * entrance transform does not matter — layout size is what is measured.
 */
const MenuPlacement = (function () {
  // Minimum distance kept between a menu and the window edge.
  const MARGIN = 8;

  /** The visible window area, scrollbars excluded. */
  function viewport() {
    const root = document.documentElement;
    return {
      width: (root && root.clientWidth) || window.innerWidth,
      height: (root && root.clientHeight) || window.innerHeight,
    };
  }

  /**
   * Natural size of `menu`, with any cap from a previous placement lifted
   * and limited to what the window can show.
   */
  function measure(menu, view, margin) {
    menu.style.position = 'fixed';
    menu.style.maxWidth = '';
    menu.style.maxHeight = '';
    const maxWidth = view.width - 2 * margin;
    const maxHeight = view.height - 2 * margin;
    let width = menu.offsetWidth;
    let height = menu.offsetHeight;
    if (width > maxWidth) {
      menu.style.maxWidth = `${maxWidth}px`;
      width = maxWidth;
    }
    if (height > maxHeight) {
      // Taller than the window: the content scrolls inside the cap.
      menu.style.maxHeight = `${maxHeight}px`;
      height = maxHeight;
    }
    return { width, height };
  }

  /**
   * Position along one axis. `preferred` / `fallback` are the two
   * candidate starts (e.g. right of the cursor / left of it); the first
   * that fits wins, otherwise the menu is pinned inside the window.
   * Returns `[start, flipped]`.
   */
  function fit(preferred, fallback, size, extent, margin) {
    if (preferred >= margin && preferred + size <= extent - margin) return [preferred, false];
    if (fallback >= margin && fallback + size <= extent - margin) return [fallback, true];
    const pinned = Math.min(Math.max(margin, preferred), extent - margin - size);
    return [Math.max(margin, pinned), pinned !== preferred];
  }

  function apply(menu, left, top, originX, originY) {
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
    // The entrance animation grows from the corner nearest the anchor.
    menu.style.transformOrigin = `${originX} ${originY}`;
  }

  /**
   * Place `menu` at a point — the cursor of a right-click. Opens to the
   * bottom-right of the point, flips left / up where the window is too
   * small on that side, and is pinned inside the window otherwise.
   */
  function atPoint(menu, point, options = {}) {
    const margin = options.margin != null ? options.margin : MARGIN;
    const view = viewport();
    const { width, height } = measure(menu, view, margin);
    const x = Math.min(Math.max(point.x, 0), view.width);
    const y = Math.min(Math.max(point.y, 0), view.height);
    const [left, flippedX] = fit(x, x - width, width, view.width, margin);
    const [top, flippedY] = fit(y, y - height, height, view.height, margin);
    apply(menu, left, top, flippedX ? 'right' : 'left', flippedY ? 'bottom' : 'top');
  }

  /**
   * Place `menu` against an anchor rectangle.
   *
   * @param {HTMLElement} menu
   * @param {DOMRect} rect - Anchor, viewport coordinates.
   * @param {object} [options]
   * @param {'bottom'|'right'} [options.side='bottom'] - Preferred side of
   *   the anchor; flips to the opposite side when there is no room.
   * @param {'start'|'end'} [options.align='start'] - Cross-axis alignment
   *   with the anchor (`end` lines up right / bottom edges).
   * @param {number} [options.gap=4] - Distance from the anchor.
   * @param {number} [options.offset=0] - Cross-axis shift (a submenu lifts
   *   by its own padding so its first item lines up with the parent item).
   */
  function alongRect(menu, rect, options = {}) {
    const margin = options.margin != null ? options.margin : MARGIN;
    const side = options.side || 'bottom';
    const align = options.align || 'start';
    const gap = options.gap != null ? options.gap : 4;
    const offset = options.offset || 0;
    const view = viewport();
    const { width, height } = measure(menu, view, margin);

    if (side === 'right') {
      const [left, flippedX] = fit(rect.right + gap, rect.left - gap - width, width, view.width, margin);
      const start = align === 'end' ? rect.bottom - height : rect.top - offset;
      const [top] = fit(start, rect.bottom - height + offset, height, view.height, margin);
      apply(menu, left, top, flippedX ? 'right' : 'left', 'top');
      return;
    }

    const [top, flippedY] = fit(rect.bottom + gap, rect.top - gap - height, height, view.height, margin);
    const start = align === 'end' ? rect.right - width : rect.left - offset;
    const [left] = fit(start, rect.right - width, width, view.width, margin);
    apply(menu, left, top, align === 'end' ? 'right' : 'left', flippedY ? 'bottom' : 'top');
  }

  /**
   * The point a context event refers to. Pointer events carry it; a
   * keyboard-opened context menu (Menu key, Shift+F10) reports 0/0, so
   * the target element's lower-left corner stands in for it.
   */
  function pointFromEvent(event) {
    if (event && (event.clientX || event.clientY)) return { x: event.clientX, y: event.clientY };
    const target = event && event.target && event.target.getBoundingClientRect ? event.target : null;
    if (target) {
      const rect = target.getBoundingClientRect();
      return { x: rect.left + Math.min(24, rect.width / 2), y: rect.top + Math.min(rect.height, 32) };
    }
    const view = viewport();
    return { x: view.width / 2, y: view.height / 2 };
  }

  return {
    MARGIN,
    viewport,
    atPoint,
    alongRect,
    pointFromEvent,
  };
})();
