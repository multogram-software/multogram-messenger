/**
 * Radio Component
 *
 * Replaces native `<input type="radio">` with a styled visual while
 * keeping the native input in the DOM (hidden) so its name/value is
 * still picked up by forms and id-based lookups.
 *
 * Variants — set on the input itself or on a parent host via
 * `data-radio-variant`:
 *   - `default` / `classic` → circle with a centred dot.
 *   - `cards` → card-style block, the wrapping label is the card.
 *   - `chips` → pill-shaped tag, useful for filter-style selectors.
 *
 * Opt out with `data-no-enhance` on the input.
 */
const RadioControl = (function () {
  const SELECTOR = 'input[type="radio"]:not([data-no-enhance]):not([data-enhanced])';

  function resolveVariant(input) {
    const own = input.getAttribute('data-variant');
    if (own) return own;
    const host = input.closest('[data-radio-variant]');
    if (host) return host.getAttribute('data-radio-variant') || 'default';
    return 'default';
  }

  function create(input) {
    if (!input || input.hasAttribute('data-enhanced')) return;
    input.setAttribute('data-enhanced', 'true');

    const variant = resolveVariant(input);
    const parent = input.parentElement;
    const wrappingLabel = parent && parent.tagName === 'LABEL' ? parent : null;

    let host;
    if (wrappingLabel) {
      host = wrappingLabel;
    } else {
      host = document.createElement('label');
      input.parentNode.insertBefore(host, input);
      host.appendChild(input);
    }

    host.classList.add('radio', `radio-${variant}`);
    input.classList.add('radio-native');

    const visual = document.createElement('span');
    visual.className = 'radio-mark';
    visual.setAttribute('aria-hidden', 'true');
    visual.innerHTML = '<span class="radio-dot"></span>';

    if (input.nextSibling) {
      input.parentNode.insertBefore(visual, input.nextSibling);
    } else {
      input.parentNode.appendChild(visual);
    }

    const sync = () => {
      host.classList.toggle('checked', input.checked);
      host.classList.toggle('disabled', input.disabled);
    };

    input.addEventListener('change', () => {
      sync();
      // The browser unchecks every other radio in the group silently —
      // no `change` event is dispatched on those. Reproject all
      // siblings so their visual catches up.
      if (input.checked && input.name) {
        syncGroup(input);
      }
    });

    sync();
  }

  function syncGroup(input) {
    const scope = input.form || document;
    const escape = window.CSS && CSS.escape ? CSS.escape : (s) => s.replace(/"/g, '\\"');
    const peers = scope.querySelectorAll(`input[type="radio"][name="${escape(input.name)}"][data-enhanced]`);
    peers.forEach((peer) => {
      if (peer === input) return;
      const host = peer.closest('.radio');
      if (host) host.classList.toggle('checked', peer.checked);
    });
  }

  function syncAll(root) {
    const target = root || document;
    target.querySelectorAll('input[type="radio"][data-enhanced]').forEach((input) => {
      const host = input.closest('.radio');
      if (!host) return;
      host.classList.toggle('checked', input.checked);
      host.classList.toggle('disabled', input.disabled);
    });
  }

  if (typeof FormControls !== 'undefined') {
    FormControls.register({
      enhance(root) {
        FormControls.each(root, SELECTOR, create);
      },
      sync(root) {
        syncAll(root);
      },
    });
  }

  return { create, syncAll };
})();

if (typeof window !== 'undefined') {
  window.RadioControl = RadioControl;
}
