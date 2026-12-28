// Focus management for the two app-level modal screens (Home and Settings).
// They live outside #app, so the editor can be made inert as one block.

const MODAL_IDS = ['projects-dialog', 'settings-dialog', 'project-info-dialog', 'library-move-dialog', 'project-action-dialog'];
const NARROW = '(max-width: 820px)';
const stack = [];
let started = false;

function isOpen(el) {
  return el && !el.hidden;
}

function focusable(el) {
  return [...el.querySelectorAll(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter((node) => node.tabIndex >= 0 && node.offsetParent !== null && !node.closest('[inert]'));
}

function apply() {
  const app = document.querySelector('#app');
  const top = stack[stack.length - 1] || null;
  const nav = document.getElementById('home-nav');
  // On narrow screens the bottom capsule is the navigation bar shared by Home
  // and Settings; it participates in the top modal's focus scope, so
  // aria-modal must not hide it from assistive tech. Deeper modals (move,
  // project info) make it inert like the background.
  const navBelongs = Boolean(
    top && (top.id === 'projects-dialog' || top.id === 'settings-dialog')
    && window.matchMedia && window.matchMedia(NARROW).matches
  );
  if (app) app.inert = stack.length > 0;
  if (nav) nav.inert = stack.length > 0 && !navBelongs;
  MODAL_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.inert = stack.length > 0 && el !== top;
    if (id === 'projects-dialog' || id === 'settings-dialog') {
      el.setAttribute('aria-modal', el === top && navBelongs ? 'false' : 'true');
    }
  });
}

function push(el) {
  if (!el || stack.includes(el)) return;
  const opener = el._pendingOpener instanceof HTMLElement
    ? el._pendingOpener
    : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  el._pendingOpener = null;
  el._focusOpener = opener;
  stack.push(el);
  apply();
  requestAnimationFrame(() => {
    if (el.hidden) return;
    // A dialog may have already focused a business control (e.g. Settings →
    // sync repo input); never steal that focus on the next frame.
    if (el.contains(document.activeElement) && document.activeElement !== el) return;
    const initial = el.id === 'projects-dialog'
      ? (window.matchMedia(NARROW).matches
        ? el
        : (el.querySelector('#projects-new') || el.querySelector('#home-sync')))
      : (el.querySelector('#settings-shell') || el.querySelector('#settings-close')
        || el.querySelector('#project-info-close') || focusable(el)[0] || el);
    initial?.focus({ preventScroll: true });
  });
}

function pop(el) {
  const index = stack.indexOf(el);
  if (index < 0) return;
  stack.splice(index, 1);
  apply();
  const opener = el._focusOpener;
  el._focusOpener = null;
  // Two frames: the browser first clears focus from the element that just
  // became hidden, then this callback restores it to the opener/fallback.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const top = stack[stack.length - 1] || null;
      const active = document.activeElement;
      // A newer dialog already owns focus.
      if (top && active && top.contains(active)) return;
      const bodyish = !active || active === document.body || active === document.documentElement;
      // Focus intentionally moved to a visible control (e.g. Capsule Home).
      if (!bodyish && !el.contains(active)) return;
      const usable = (node) => Boolean(node && node !== document.body && node !== document.documentElement
        && document.contains(node) && !node.closest('[inert]')
        && (node.getClientRects().length > 0 || node === document.activeElement));
      if (top) {
        const nodes = focusable(top);
        if (usable(opener) && top.contains(opener)) {
          opener.focus({ preventScroll: true });
          return;
        }
        nodes[0]?.focus({ preventScroll: true });
        return;
      }
      if (usable(opener)) {
        opener.focus({ preventScroll: true });
        return;
      }
      // Opener may have been inside a popup menu that closed with the dialog.
      const fallback = document.getElementById('btn-more');
      if (usable(fallback)) fallback.focus({ preventScroll: true });
    });
  });
}

function trapTab(event) {
  if (event.key !== 'Tab') return;
  const top = stack[stack.length - 1];
  if (!top) return;
  const nav = document.getElementById('home-nav');
  const navScope = nav && !nav.inert ? nav : null;
  const nodes = focusable(top).concat(navScope ? focusable(navScope) : []);
  if (!nodes.length) {
    event.preventDefault();
    return;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const active = document.activeElement;
  const inScope = top.contains(active) || Boolean(navScope && navScope.contains(active));
  if (!inScope) {
    event.preventDefault();
    first.focus();
  } else if (active === top) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function initModalFocus() {
  if (started) return;
  started = true;
  MODAL_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    new MutationObserver(() => {
      if (isOpen(el)) push(el);
      else pop(el);
    }).observe(el, { attributes: true, attributeFilter: ['hidden'] });
    if (isOpen(el)) push(el);
  });
  document.addEventListener('keydown', trapTab);
  // The mobile capsule only participates on narrow viewports; crossing the
  // breakpoint while a modal is open must recompute inert/aria-modal.
  window.addEventListener('resize', () => { if (stack.length) apply(); });
  window.matchMedia?.(NARROW).addEventListener?.('change', () => { if (stack.length) apply(); });
}
