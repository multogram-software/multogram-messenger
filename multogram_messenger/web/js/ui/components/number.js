/**
 * Number Input Component
 *
 * Wraps native `<input type="number">` with explicit decrease /
 * increase buttons and clamps the value against `min`/`max`/`step`
 * on blur. Numeric coercion is forgiving: empty input is preserved,
 * non-numeric edits are reverted.
 *
 * The native input is preserved in place so id-based lookups and
 * `.value` reads keep working. Steppers respect `min`/`max` by
 * disabling the relevant button when the bound is reached.
 *
 * Opt out with `data-no-enhance` on the input.
 */
const NumberInputControl = (function () {
  const SELECTOR = 'input[type="number"]:not([data-no-enhance]):not([data-enhanced])';

  function readBounds(input) {
    const minRaw = input.getAttribute('min');
    const maxRaw = input.getAttribute('max');
    const stepRaw = input.getAttribute('step');
    const min = minRaw !== null && minRaw !== '' && Number.isFinite(parseFloat(minRaw))
      ? parseFloat(minRaw) : -Infinity;
    const max = maxRaw !== null && maxRaw !== '' && Number.isFinite(parseFloat(maxRaw))
      ? parseFloat(maxRaw) : Infinity;
    let step = 1;
    if (stepRaw && stepRaw !== 'any') {
      const parsed = parseFloat(stepRaw);
      if (Number.isFinite(parsed) && parsed > 0) step = parsed;
    }
    return { min, max, step };
  }

  function decimalsOf(step) {
    const str = String(step);
    const dot = str.indexOf('.');
    return dot === -1 ? 0 : str.length - dot - 1;
  }

  function create(input) {
    if (!input || input.hasAttribute('data-enhanced')) return;
    input.setAttribute('data-enhanced', 'true');

    const wrapper = document.createElement('div');
    wrapper.className = 'number-input';
    if (input.disabled) wrapper.classList.add('disabled');

    input.parentNode.insertBefore(wrapper, input);

    const decreaseBtn = document.createElement('button');
    decreaseBtn.type = 'button';
    decreaseBtn.className = 'number-btn number-decrease';
    decreaseBtn.setAttribute('aria-label', I18n.t('form.decrease'));
    decreaseBtn.setAttribute('data-i18n-aria-label', 'form.decrease');
    decreaseBtn.textContent = '−';

    const increaseBtn = document.createElement('button');
    increaseBtn.type = 'button';
    increaseBtn.className = 'number-btn number-increase';
    increaseBtn.setAttribute('aria-label', I18n.t('form.increase'));
    increaseBtn.setAttribute('data-i18n-aria-label', 'form.increase');
    increaseBtn.textContent = '+';

    wrapper.appendChild(decreaseBtn);
    wrapper.appendChild(input);
    wrapper.appendChild(increaseBtn);
    input.classList.add('number-native');

    const updateButtons = () => {
      const { min, max } = readBounds(input);
      const raw = parseFloat(input.value);
      const valid = Number.isFinite(raw);
      decreaseBtn.disabled = input.disabled || (valid && raw <= min);
      increaseBtn.disabled = input.disabled || (valid && raw >= max);
      wrapper.classList.toggle('disabled', !!input.disabled);
    };

    const formatValue = (value) => {
      const { step } = readBounds(input);
      const decimals = decimalsOf(step);
      return decimals > 0 ? value.toFixed(decimals) : String(Math.round(value));
    };

    const clamp = (value) => {
      const { min, max } = readBounds(input);
      if (Number.isNaN(value)) return null;
      if (value < min) return min;
      if (value > max) return max;
      return value;
    };

    const commit = (value) => {
      const clamped = clamp(value);
      if (clamped === null) return;
      input.value = formatValue(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      updateButtons();
    };

    const stepValue = (direction) => {
      const { step, min, max } = readBounds(input);
      const current = parseFloat(input.value);
      const base = Number.isFinite(current)
        ? current
        : (Number.isFinite(min) ? min : 0);
      const next = base + direction * step;
      const bounded = Math.max(min, Math.min(max, next));
      commit(bounded);
    };

    decreaseBtn.addEventListener('click', () => {
      if (input.disabled) return;
      stepValue(-1);
      input.focus();
    });
    increaseBtn.addEventListener('click', () => {
      if (input.disabled) return;
      stepValue(1);
      input.focus();
    });

    input.addEventListener('input', updateButtons);

    input.addEventListener('blur', () => {
      if (input.value === '') {
        updateButtons();
        return;
      }
      const parsed = parseFloat(input.value);
      if (!Number.isFinite(parsed)) {
        const { min } = readBounds(input);
        commit(Number.isFinite(min) ? min : 0);
        return;
      }
      const clamped = clamp(parsed);
      if (clamped !== null && (clamped !== parsed || formatValue(clamped) !== input.value)) {
        commit(clamped);
      } else {
        updateButtons();
      }
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        stepValue(1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        stepValue(-1);
      }
    });

    updateButtons();
  }

  function syncAll(root) {
    const target = root || document;
    target.querySelectorAll('input[type="number"][data-enhanced]').forEach((input) => {
      const wrapper = input.closest('.number-input');
      if (!wrapper) return;
      const decrease = wrapper.querySelector('.number-decrease');
      const increase = wrapper.querySelector('.number-increase');
      const { min, max } = readBounds(input);
      const raw = parseFloat(input.value);
      const valid = Number.isFinite(raw);
      if (decrease) decrease.disabled = input.disabled || (valid && raw <= min);
      if (increase) increase.disabled = input.disabled || (valid && raw >= max);
      wrapper.classList.toggle('disabled', !!input.disabled);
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
  window.NumberInputControl = NumberInputControl;
}
