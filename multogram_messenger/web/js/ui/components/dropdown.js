/**
 * Dropdown Component
 *
 * Replaces native `<select>` elements with a styled toggle + popup
 * list. The original `<select>` stays in the DOM (visually hidden
 * inside the wrapper) so:
 *   - `getElementById(...)` lookups in the rest of the app still
 *     return the canonical element;
 *   - `.value` / `.options` reads keep working;
 *   - `FormData` collection inside a parent `<form>` stays correct.
 *
 * Variants are picked from the element itself:
 *   - `multiple` attribute or `data-variant="multiple"` → multi-select
 *     popup with checkmarks; the toggle shows a "N selected" summary.
 *   - everything else → classic single-select.
 *
 * Opt out of enhancement with `data-no-enhance` on the `<select>`.
 */
const DropdownControl = (function () {
  const SELECTOR = 'select:not([data-no-enhance]):not([data-enhanced])';
  const instances = new WeakMap();
  let outsideHandlersBound = false;

  function create(select) {
    if (!select || instances.has(select)) return instances.get(select) || null;
    if (select.hasAttribute('data-enhanced')) return null;
    select.setAttribute('data-enhanced', 'true');

    const isMultiple = select.multiple || select.getAttribute('data-variant') === 'multiple';

    const wrapper = document.createElement('div');
    wrapper.className = 'dropdown';
    wrapper.dataset.variant = isMultiple ? 'multiple' : 'default';
    if (select.disabled) wrapper.classList.add('disabled');

    select.parentNode.insertBefore(wrapper, select);
    wrapper.appendChild(select);
    select.classList.add('dropdown-native');
    select.setAttribute('aria-hidden', 'true');
    select.tabIndex = -1;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'dropdown-toggle';
    toggle.setAttribute('aria-haspopup', 'listbox');
    toggle.setAttribute('aria-expanded', 'false');
    if (select.disabled) toggle.disabled = true;

    const labelEl = document.createElement('span');
    labelEl.className = 'dropdown-label';
    toggle.appendChild(labelEl);

    const arrow = document.createElement('span');
    arrow.className = 'dropdown-arrow';
    arrow.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6"/></svg>';
    toggle.appendChild(arrow);

    wrapper.appendChild(toggle);

    const menu = document.createElement('div');
    menu.className = 'dropdown-menu';
    menu.setAttribute('role', 'listbox');
    if (isMultiple) menu.setAttribute('aria-multiselectable', 'true');
    wrapper.appendChild(menu);

    const instance = {
      select,
      wrapper,
      toggle,
      labelEl,
      menu,
      isMultiple,
      open: false,
    };
    instances.set(select, instance);

    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (select.disabled) return;
      toggleMenu(instance);
    });

    toggle.addEventListener('keydown', (event) => {
      if (select.disabled) return;
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu(instance);
        focusItem(instance, 0);
      }
    });

    select.addEventListener('change', () => {
      buildItems(instance);
      syncDisplay(instance);
    });

    buildItems(instance);
    syncDisplay(instance);

    return instance;
  }

  function buildItems(instance) {
    const { select, menu, isMultiple } = instance;
    menu.innerHTML = '';

    Array.from(select.options).forEach((option, index) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'dropdown-option';
      item.setAttribute('role', 'option');
      item.dataset.value = option.value;
      item.dataset.index = String(index);
      item.tabIndex = -1;
      if (option.disabled) {
        item.classList.add('disabled');
        item.setAttribute('aria-disabled', 'true');
      }

      if (isMultiple) {
        const mark = document.createElement('span');
        mark.className = 'dropdown-check';
        mark.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" d="M5 12l5 5L20 7"/></svg>';
        item.appendChild(mark);
      }

      const text = document.createElement('span');
      text.className = 'dropdown-option-label';
      // Mirror i18n metadata from the source <option> so the cloned
      // label re-translates on language change instead of showing the
      // value captured at first render.
      const i18nKey = option.getAttribute('data-i18n');
      if (i18nKey) {
        text.setAttribute('data-i18n', i18nKey);
        const params = option.getAttribute('data-i18n-params');
        if (params) text.setAttribute('data-i18n-params', params);
        text.textContent = (typeof I18n !== 'undefined' && I18n.t)
          ? I18n.t(i18nKey)
          : option.textContent;
      } else {
        text.textContent = option.textContent;
      }
      item.appendChild(text);

      item.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (option.disabled || select.disabled) return;
        selectOption(instance, index);
      });

      menu.appendChild(item);
    });
  }

  function selectOption(instance, index) {
    const { select, isMultiple } = instance;
    const option = select.options[index];
    if (!option) return;

    if (isMultiple) {
      option.selected = !option.selected;
      syncDisplay(instance);
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      if (select.selectedIndex !== index) {
        select.selectedIndex = index;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        syncDisplay(instance);
      }
      closeMenu(instance);
      instance.toggle.focus();
    }
  }

  function syncDisplay(instance) {
    const { select, labelEl, menu, isMultiple } = instance;
    const placeholderFallback = 'Select…';
    const placeholderTranslated = (typeof I18n !== 'undefined' && I18n.t)
      ? (I18n.t('form.select_placeholder') !== 'form.select_placeholder' ? I18n.t('form.select_placeholder') : placeholderFallback)
      : placeholderFallback;
    const placeholder = select.getAttribute('data-placeholder') || placeholderTranslated;
    const options = Array.from(select.options);

    if (isMultiple) {
      const selected = options.filter((o) => o.selected);
      if (selected.length === 0) {
        labelEl.textContent = placeholder;
        labelEl.classList.add('placeholder');
      } else if (selected.length === 1) {
        labelEl.textContent = selected[0].textContent;
        labelEl.classList.remove('placeholder');
      } else {
        const summaryFallback = `${selected.length} selected`;
        const summary = (typeof I18n !== 'undefined' && I18n.t)
          ? (() => {
              const value = I18n.t('form.multi_selected_count', { count: selected.length });
              return value && value !== 'form.multi_selected_count' ? value : summaryFallback;
            })()
          : summaryFallback;
        labelEl.textContent = summary;
        labelEl.classList.remove('placeholder');
      }
    } else {
      const current = options[select.selectedIndex] || options.find((o) => o.value === select.value);
      if (current) {
        labelEl.textContent = current.textContent;
        labelEl.classList.remove('placeholder');
      } else {
        labelEl.textContent = placeholder;
        labelEl.classList.add('placeholder');
      }
    }

    Array.from(menu.children).forEach((item, index) => {
      const option = options[index];
      if (!option) return;
      const isSelected = isMultiple ? option.selected : index === select.selectedIndex;
      item.classList.toggle('selected', isSelected);
      if (!isMultiple) item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    });

    instance.wrapper.classList.toggle('disabled', !!select.disabled);
    instance.toggle.disabled = !!select.disabled;
  }

  function toggleMenu(instance) {
    if (instance.open) closeMenu(instance);
    else openMenu(instance);
  }

  function openMenu(instance) {
    if (instance.open) return;
    closeAll();
    instance.open = true;
    instance.wrapper.classList.add('open');
    instance.toggle.setAttribute('aria-expanded', 'true');

    // Flip up if the menu would overflow the viewport.
    requestAnimationFrame(() => {
      positionMenu(instance);
      revealChosen(instance);
    });
  }

  function positionMenu(instance) {
    const { wrapper, menu } = instance;
    wrapper.classList.remove('drop-up');
    const toggleRect = instance.toggle.getBoundingClientRect();
    const menuHeight = menu.offsetHeight;
    const spaceBelow = window.innerHeight - toggleRect.bottom;
    const spaceAbove = toggleRect.top;
    if (spaceBelow < menuHeight + 12 && spaceAbove > spaceBelow) {
      wrapper.classList.add('drop-up');
    }
  }

  /** A long list opens at the chosen option, not at its beginning. */
  function revealChosen({ menu }) {
    const chosen = menu.querySelector('.dropdown-option.selected');
    if (chosen) menu.scrollTop = chosen.offsetTop - (menu.clientHeight - chosen.offsetHeight) / 2;
  }

  function closeMenu(instance) {
    if (!instance.open) return;
    instance.open = false;
    instance.wrapper.classList.remove('open', 'drop-up');
    instance.toggle.setAttribute('aria-expanded', 'false');
  }

  function closeAll() {
    document.querySelectorAll('.dropdown.open').forEach((el) => {
      const select = el.querySelector('select');
      const inst = select && instances.get(select);
      if (inst) closeMenu(inst);
    });
  }

  function focusItem(instance, index) {
    const items = instance.menu.querySelectorAll('.dropdown-option:not(.disabled)');
    if (!items.length) return;
    const target = items[Math.max(0, Math.min(items.length - 1, index))];
    if (target) target.focus();
  }

  function bindGlobalHandlers() {
    if (outsideHandlersBound) return;
    outsideHandlersBound = true;

    // Re-sync toggle labels and rebuilt menu items after a language
    // switch — the source <option> textContent is updated by I18n,
    // but the cloned dropdown widget needs an explicit refresh.
    window.addEventListener('languageChanged', () => syncAll());

    document.addEventListener('mousedown', (event) => {
      const open = document.querySelectorAll('.dropdown.open');
      if (!open.length) return;
      open.forEach((wrapper) => {
        if (!wrapper.contains(event.target)) {
          const select = wrapper.querySelector('select');
          const inst = select && instances.get(select);
          if (inst) closeMenu(inst);
        }
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const open = document.querySelectorAll('.dropdown.open');
      if (!open.length) return;
      // The key is spent on the list: the dialog around it stays open.
      event.preventDefault();
      event.stopImmediatePropagation();
      open.forEach((wrapper) => {
        const select = wrapper.querySelector('select');
        const inst = select && instances.get(select);
        if (inst) {
          closeMenu(inst);
          inst.toggle.focus();
        }
      });
    });
  }

  function syncAll(root) {
    const target = root || document;
    target.querySelectorAll('select[data-enhanced]').forEach((select) => {
      const inst = instances.get(select);
      if (inst) syncDisplay(inst);
    });
  }

  bindGlobalHandlers();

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
  window.DropdownControl = DropdownControl;
}
