/**
 * Form Controls Coordinator
 *
 * Central registry for the custom form controls (dropdown, radio,
 * checkbox, number). Each control module registers itself here and
 * receives `enhance(root)` calls for both the initial pass and any
 * subtree later inserted into the DOM.
 *
 * The coordinator owns the single MutationObserver so the four
 * controls don't each set up their own observer on `document.body`.
 * It also exposes `sync(root)` which re-projects the underlying
 * native element's state onto the visual wrapper — used after
 * programmatic value writes (e.g. `applySettings`) where no `change`
 * event is fired.
 */
const FormControls = (function () {
  const registry = [];
  let started = false;
  let observer = null;

  /**
   * Walk a freshly inserted node *and* the node itself, invoking
   * `factory(el)` for each element matching `selector`. The element
   * itself can be the match (root inserted directly), or a descendant.
   */
  function each(root, selector, factory) {
    if (!root) return;
    if (root.nodeType === 1 && typeof root.matches === 'function' && root.matches(selector)) {
      factory(root);
    }
    if (typeof root.querySelectorAll === 'function') {
      root.querySelectorAll(selector).forEach(factory);
    }
  }

  function register(component) {
    if (!component || typeof component.enhance !== 'function') return;
    registry.push(component);
    if (started) {
      try {
        component.enhance(document);
      } catch (error) {
        console.error('FormControls: enhance failed during registration', error);
      }
    }
  }

  function enhance(root) {
    const target = root || document;
    for (const component of registry) {
      try {
        component.enhance(target);
      } catch (error) {
        console.error('FormControls: enhance failed', error);
      }
    }
  }

  /**
   * Force every registered control to re-project the underlying
   * native value onto its visual wrapper. Cheap to call after a
   * batch of programmatic `.value=`/`.checked=` writes.
   */
  function sync(root) {
    const target = root || document;
    for (const component of registry) {
      if (typeof component.sync === 'function') {
        try {
          component.sync(target);
        } catch (error) {
          console.error('FormControls: sync failed', error);
        }
      }
    }
  }

  function handleMutations(mutations) {
    for (const mutation of mutations) {
      if (mutation.type !== 'childList') continue;
      mutation.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;
        enhance(node);
      });
    }
  }

  function start() {
    if (started) return;
    started = true;
    enhance(document);

    if (typeof MutationObserver === 'function' && document.body) {
      observer = new MutationObserver(handleMutations);
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  return {
    register,
    enhance,
    sync,
    each,
  };
})();

if (typeof window !== 'undefined') {
  window.FormControls = FormControls;
}
