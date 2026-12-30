/**
 * Checkbox Component
 *
 * Replaces native `<input type="checkbox">` with a styled visual.
 * The native input is preserved (visually hidden) so:
 *   - id-based lookups continue to resolve;
 *   - `.checked` reads/writes still work;
 *   - keyboard accessibility (focus + space) is inherited from the
 *     real input.
 *
 * Variants — set on the input itself or on a parent host via
 * `data-checkbox-variant`:
 *   - `default` / `classic` → square box with a tick.
 *   - `cards` → card-style block with the label as the card body.
 *
 * Opt out with `data-no-enhance` on the input.
 */
const CheckboxControl = (function () {
  const SELECTOR = 'input[type="checkbox"]:not([data-no-enhance]):not([data-enhanced])';

  function resolveVariant(input) {
    const own = input.getAttribute('data-variant');
    if (own) return own;
    const host = input.closest('[data-checkbox-variant]');
    if (host) return host.getAttribute('data-checkbox-variant') || 'default';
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

    host.classList.add('checkbox', `checkbox-${variant}`);
    input.classList.add('checkbox-native');

    const visual = document.createElement('span');
    visual.className = 'checkbox-box';
    visual.setAttribute('aria-hidden', 'true');
    visual.innerHTML = '<svg class="checkbox-tick" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" d="M5 12l5 5L20 7"/></svg>';

    // Visual goes immediately after the input so the label text still
    // flows naturally next to it.
    if (input.nextSibling) {
      input.parentNode.insertBefore(visual, input.nextSibling);
    } else {
      input.parentNode.appendChild(visual);
    }

    const sync = () => {
      host.classList.toggle('checked', input.checked);
      host.classList.toggle('disabled', input.disabled);
      host.classList.toggle('indeterminate', !!input.indeterminate);
    };

    input.addEventListener('change', sync);
    sync();
  }

  function syncAll(root) {
    const target = root || document;
    target.querySelectorAll('input[type="checkbox"][data-enhanced]').forEach((input) => {
      const host = input.closest('.checkbox');
      if (!host) return;
      host.classList.toggle('checked', input.checked);
      host.classList.toggle('disabled', input.disabled);
      host.classList.toggle('indeterminate', !!input.indeterminate);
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
  window.CheckboxControl = CheckboxControl;
}
