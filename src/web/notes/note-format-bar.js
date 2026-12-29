// Interaction layer: formatting surfaces for the note editor.
// Every button is a projection of the single format state emitted by the
// editor adapter; this module never imports Lexical or the public facade.

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  bold: ['M6 4h8a4 4 0 0 1 0 8H6z', 'M6 12h9a4 4 0 0 1 0 8H6z'],
  italic: ['M19 4h-9', 'M14 20H5', 'M15 4 9 20'],
  strike: ['M16 4H9a3 3 0 0 0-2.83 4', 'M14 12a4 4 0 0 1 0 8H6', 'M4 12h16'],
  code: ['M16 18l6-6-6-6', 'M8 6l-6 6 6 6'],
  link: [
    'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71',
    'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  ],
  undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11'],
  redo: ['M15 14l5-5-5-5', 'M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H13'],
  heading: ['M6 12h12', 'M6 20V4', 'M18 20V4'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  ordered: ['M10 6h11', 'M10 12h11', 'M10 18h11', 'M4 6h1v4', 'M4 10h2', 'M6 18H4c0-1 2-2 2-3s-1-1.5-2-1'],
  check: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
  quote: ['M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z', 'M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z'],
  minus: ['M5 12h14'],
  terminal: ['M4 17l6-6-6-6', 'M12 19h8'],
  plus: ['M5 12h14', 'M12 5v14'],
  chevronDown: ['M6 9l6 6 6-6'],
  chevronLeft: ['M15 18l-6-6 6-6'],
  collapse: ['M18 15l-6-6-6 6'],
  paragraph: ['M13 4v16', 'M17 4v16', 'M19 4H9.5a4.5 4.5 0 0 0 0 9H13'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
};

export const BLOCK_TYPE_ITEMS = [
  { key: 'text', type: 'text', label: '段落', icon: 'paragraph' },
  { key: 'h1', type: 'heading', attrs: { level: 1 }, label: '标题 1', icon: 'heading' },
  { key: 'h2', type: 'heading', attrs: { level: 2 }, label: '标题 2', icon: 'heading' },
  { key: 'h3', type: 'heading', attrs: { level: 3 }, label: '标题 3', icon: 'heading' },
  { key: 'bullet', type: 'list', attrs: { ordered: false }, label: '无序列表', icon: 'list' },
  { key: 'ordered', type: 'list', attrs: { ordered: true }, label: '有序列表', icon: 'ordered' },
  { key: 'todo', type: 'todo', label: '待办', icon: 'check' },
  { key: 'quote', type: 'quote', label: '引用', icon: 'quote' },
  { key: 'code', type: 'code', label: '代码块', icon: 'terminal' },
  { key: 'divider', type: 'divider', label: '分割线', icon: 'minus' },
];

const BLOCK_LABELS = new Map(BLOCK_TYPE_ITEMS.map((item) => [item.key, item.label]));

export function blockTypeKeyFor(type, attrs = {}) {
  if (type === 'text') return 'text';
  if (type === 'heading') {
    const level = attrs && Number.isInteger(attrs.level) ? attrs.level : 1;
    return level >= 1 && level <= 3 ? `h${level}` : 'h3';
  }
  if (type === 'list') return attrs && attrs.ordered ? 'ordered' : 'bullet';
  if (type === 'todo') return 'todo';
  if (type === 'quote') return 'quote';
  if (type === 'code') return 'code';
  if (type === 'divider') return 'divider';
  return '';
}

export function blockTypeLabelFor(fs) {
  const key = blockTypeKeyFor(fs && fs.blockType, fs && fs.blockAttrs);
  return BLOCK_LABELS.get(key) || '文本';
}

export function validateLinkHref(raw) {
  const href = typeof raw === 'string' ? raw.trim() : '';
  if (!href) return { ok: false, message: '请输入链接地址' };
  if (new TextEncoder().encode(href).length > 2048) {
    return { ok: false, message: '链接过长（最多 2048 字节）' };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(href)) {
    return { ok: false, message: '链接不能包含空格或控制字符' };
  }
  if (!/^(https?:\/\/|mailto:)/i.test(href)) {
    return { ok: false, message: '仅支持 http://、https:// 或 mailto: 链接' };
  }
  return { ok: true, href };
}

function svgIcon(name, size = 20) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of ICON_PATHS[name] || []) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function keepSelection(container) {
  const guard = (event) => {
    const target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea')) return;
    event.preventDefault();
  };
  container.addEventListener('pointerdown', guard);
  container.addEventListener('mousedown', guard);
}

function makeIconButton({ label, icon, fmt = '', action = '', block = '', text = '', extraClass = '' }) {
  const btn = el('button', `notes-fmt-btn${extraClass ? ` ${extraClass}` : ''}`);
  btn.type = 'button';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  if (fmt) btn.dataset.fmt = fmt;
  if (action) btn.dataset.fmtaction = action;
  if (block) btn.dataset.blocktype = block;
  btn.setAttribute('aria-pressed', 'false');
  if (text) btn.appendChild(el('span', 'notes-fmt-text', text));
  else btn.appendChild(svgIcon(icon || 'paragraph'));
  return btn;
}

export function appendBlockTypeItems(menu, { currentKey = '', onPick, includeIcons = true } = {}) {
  const buttons = [];
  for (const item of BLOCK_TYPE_ITEMS) {
    const btn = el('button', 'notes-menu-item notes-blocktype-item');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', item.key === currentKey ? 'true' : 'false');
    btn.dataset.blocktype = item.key;
    if (item.key === currentKey) btn.classList.add('is-current');
    if (includeIcons) btn.appendChild(svgIcon(item.icon, 18));
    btn.appendChild(el('span', 'notes-blocktype-label', item.label));
    btn.addEventListener('click', () => {
      if (typeof onPick === 'function') onPick(item);
    });
    menu.appendChild(btn);
    buttons.push(btn);
  }
  return buttons;
}

export function createNoteFormatUI(page, opts = {}) {
  const getAdapter = () => (typeof opts.getAdapter === 'function' ? opts.getAdapter() : null);
  const getCurrent = () => (typeof opts.getState === 'function' ? opts.getState() : null);
  const notifyLayout = () => { if (typeof opts.onLayoutChange === 'function') opts.onLayoutChange(); };
  const canInsertSnapshot = (kind) => (
    typeof opts.canInsertSnapshot === 'function' ? Boolean(opts.canInsertSnapshot(kind)) : false
  );

  const ctx = {
    open: false,
    readOnly: false,
    composing: false,
    touch: false,
    keyboardInset: 0,
  };
  let formatState = {
    marks: [], mixed: [], blockType: 'text', blockAttrs: {}, linkHref: null,
    canFormat: false, hasSelection: false, focused: false, selectionRect: null,
  };
  let formatMenuOpen = false;
  let mobilePanel = '';
  let linkOpen = false;
  let linkAnchor = null;
  let bubbleVisible = false;

  // --- Desktop constant (collapsible) format bar ---
  const dock = el('div', 'notes-format-dock');
  dock.hidden = true;
  dock.dataset.noteKeepActive = '1';
  keepSelection(dock);

  const bar = el('div', 'notes-formatbar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '文本格式');

  const blockBtn = el('button', 'notes-fmt-btn notes-fmt-block');
  blockBtn.type = 'button';
  blockBtn.dataset.fmtaction = 'block-menu';
  blockBtn.setAttribute('aria-haspopup', 'menu');
  blockBtn.setAttribute('aria-expanded', 'false');
  blockBtn.setAttribute('aria-label', '块类型：段落');
  blockBtn.title = '块类型';
  const blockGlyph = el('span', 'notes-fmt-aa', 'Aa');
  const blockLabel = el('span', 'notes-fmt-blocklabel', '段落');
  blockBtn.append(blockGlyph, blockLabel, svgIcon('chevronDown', 16));

  const markDefs = [
    ['bold', '粗体', 'bold'],
    ['italic', '斜体', 'italic'],
    ['strike', '删除线', 'strike'],
    ['code', '行内代码', 'code'],
  ];
  const barMarkBtns = markDefs.map(([fmt, label, icon]) => makeIconButton({ label, icon, fmt }));
  const barLinkBtn = makeIconButton({ label: '链接', icon: 'link', action: 'link' });
  barLinkBtn.removeAttribute('aria-pressed');
  const barUndoBtn = makeIconButton({ label: '撤销', icon: 'undo', action: 'undo' });
  barUndoBtn.removeAttribute('aria-pressed');
  const barRedoBtn = makeIconButton({ label: '重做', icon: 'redo', action: 'redo' });
  barRedoBtn.removeAttribute('aria-pressed');
  const collapseBtn = makeIconButton({ label: '收起格式栏', icon: 'collapse', action: 'collapse' });
  collapseBtn.removeAttribute('aria-pressed');

  bar.append(blockBtn, el('span', 'notes-fmt-sep'));
  for (const btn of barMarkBtns) bar.append(btn);
  bar.append(barLinkBtn, el('span', 'notes-fmt-sep'), barUndoBtn, barRedoBtn, collapseBtn);

  const expandBtn = el('button', 'notes-format-expand', '格式');
  expandBtn.type = 'button';
  expandBtn.dataset.fmtaction = 'expand';
  expandBtn.setAttribute('aria-label', '展开格式栏');
  expandBtn.title = '展开格式栏';
  expandBtn.hidden = true;
  expandBtn.append(svgIcon('paragraph', 18), el('span', 'notes-format-expand-label', '格式'));

  dock.append(bar, expandBtn);
  const moreMenu = page.querySelector('.notes-more-menu');
  if (moreMenu && moreMenu.parentNode === page) page.insertBefore(dock, moreMenu);
  else page.appendChild(dock);

  let collapsed = false;
  try {
    collapsed = localStorage.getItem('pixweft:notes:formatbar') === 'collapsed';
  } catch { collapsed = false; }

  function applyCollapsed() {
    bar.hidden = collapsed;
    expandBtn.hidden = !collapsed;
    dock.classList.toggle('is-collapsed', collapsed);
  }
  function setCollapsed(next) {
    collapsed = Boolean(next);
    try {
      localStorage.setItem('pixweft:notes:formatbar', collapsed ? 'collapsed' : 'expanded');
    } catch { /* preference is best-effort */ }
    applyCollapsed();
  }
  applyCollapsed();

  // --- Desktop selection bubble ---
  const bubble = el('div', 'notes-sel-bubble');
  bubble.hidden = true;
  bubble.dataset.noteKeepActive = '1';
  bubble.setAttribute('role', 'toolbar');
  bubble.setAttribute('aria-label', '文字格式');
  keepSelection(bubble);
  for (const btn of [...barMarkBtns, barLinkBtn]) {
    const clone = btn.cloneNode(true);
    // cloneNode keeps the svg and dataset; listeners are attached by delegation below.
    bubble.appendChild(clone);
  }

  // --- Shared block type menu (constant bar Aa) ---
  const formatMenu = el('div', 'notes-format-menu');
  formatMenu.hidden = true;
  formatMenu.dataset.noteKeepActive = '1';
  formatMenu.setAttribute('role', 'menu');
  formatMenu.setAttribute('aria-label', '块类型');
  keepSelection(formatMenu);

  // --- Link popover ---
  const linkPop = el('div', 'notes-link-pop');
  linkPop.hidden = true;
  linkPop.dataset.noteKeepActive = '1';
  linkPop.setAttribute('role', 'dialog');
  linkPop.setAttribute('aria-label', '编辑链接');
  const linkLabel = el('label', 'notes-link-label', '链接地址');
  linkLabel.htmlFor = 'notesLinkUrl';
  const linkInput = el('input', 'notes-link-input');
  linkInput.id = 'notesLinkUrl';
  linkInput.type = 'url';
  linkInput.inputMode = 'url';
  linkInput.autocomplete = 'off';
  linkInput.spellcheck = false;
  linkInput.placeholder = 'https://… 或 mailto:…';
  const linkError = el('div', 'notes-link-error');
  linkError.setAttribute('role', 'alert');
  linkError.hidden = true;
  const linkRow = el('div', 'notes-link-row');
  const linkApply = el('button', 'notes-link-btn notes-link-apply', '应用');
  linkApply.type = 'button';
  linkApply.dataset.linkact = 'apply';
  const linkRemove = el('button', 'notes-link-btn notes-link-remove', '移除');
  linkRemove.type = 'button';
  linkRemove.dataset.linkact = 'remove';
  const linkCancel = el('button', 'notes-link-btn notes-link-cancel', '取消');
  linkCancel.type = 'button';
  linkCancel.dataset.linkact = 'cancel';
  linkRow.append(linkApply, linkRemove, linkCancel);
  linkPop.append(linkLabel, linkInput, linkError, linkRow);
  keepSelection(linkPop);

  // --- Mobile keyboard-above format bar + in-place panels ---
  const mobileDock = el('div', 'notes-mobile-dock');
  mobileDock.hidden = true;
  mobileDock.dataset.noteKeepActive = '1';
  keepSelection(mobileDock);
  const mobilePanelEl = el('div', 'notes-mobile-panel');
  mobilePanelEl.hidden = true;
  mobilePanelEl.setAttribute('role', 'toolbar');
  mobilePanelEl.setAttribute('aria-label', '格式面板');
  const mobileMain = el('div', 'notes-mobile-bar');
  mobileMain.setAttribute('role', 'toolbar');
  mobileMain.setAttribute('aria-label', '文本格式');
  const mainDefs = [
    ['insert', '插入', 'insert', 'plus', '＋'],
    ['block', '文本', 'block', 'heading', 'Tт'],
    ['marks', '文字', 'marks', 'bold', 'Aa'],
    ['list', '列表', 'list', 'list', ''],
  ];
  const mobileMainBtns = {};
  for (const [panel, label, icon, iconName, glyph] of mainDefs) {
    const btn = el('button', 'notes-mobile-key notes-mobile-panelbtn');
    btn.type = 'button';
    btn.dataset.mobilepanel = panel;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', 'false');
    btn.title = label;
    const visual = el('span', 'notes-mobile-key-icon');
    if (glyph === '＋') visual.textContent = '＋';
    else if (glyph === 'Tт') visual.textContent = 'Tт';
    else if (glyph === 'Aa') visual.textContent = 'Aa';
    else visual.appendChild(svgIcon(iconName, 20));
    btn.append(visual, el('span', 'notes-mobile-key-label', label));
    mobileMain.appendChild(btn);
    mobileMainBtns[panel] = btn;
  }
  const mobileUndo = makeIconButton({ label: '撤销', icon: 'undo', action: 'undo', extraClass: 'notes-mobile-key' });
  mobileUndo.removeAttribute('aria-pressed');
  mobileUndo.append(el('span', 'notes-mobile-key-label', '撤销'));
  const mobileRedo = makeIconButton({ label: '重做', icon: 'redo', action: 'redo', extraClass: 'notes-mobile-key' });
  mobileRedo.removeAttribute('aria-pressed');
  mobileRedo.append(el('span', 'notes-mobile-key-label', '重做'));
  const mobileDone = makeIconButton({ label: '完成', icon: 'check', action: 'done', extraClass: 'notes-mobile-key notes-mobile-done' });
  mobileDone.removeAttribute('aria-pressed');
  mobileDone.append(el('span', 'notes-mobile-key-label', '完成'));
  const mobileActions = el('span', 'notes-mobile-actions');
  mobileActions.append(mobileUndo, mobileRedo, mobileDone);
  mobileMain.appendChild(mobileActions);
  mobileDock.append(mobilePanelEl, mobileMain);

  page.append(bubble, formatMenu, linkPop, mobileDock);

  // --- State painting ---
  function editableBlock(fs) {
    return ['text', 'heading', 'list', 'todo', 'quote', 'code'].includes(fs && fs.blockType);
  }

  function syncMarkButtons(root, fs) {
    const marks = new Set(Array.isArray(fs.marks) ? fs.marks : []);
    const mixed = new Set(Array.isArray(fs.mixed) ? fs.mixed : []);
    for (const btn of root.querySelectorAll('[data-fmt]')) {
      const mark = btn.dataset.fmt;
      const pressed = marks.has(mark);
      btn.disabled = ctx.readOnly || !fs.canFormat;
      btn.classList.toggle('is-active', pressed);
      btn.classList.toggle('is-mixed', !pressed && mixed.has(mark));
      btn.setAttribute('aria-pressed', mixed.has(mark) ? 'mixed' : (pressed ? 'true' : 'false'));
    }
    const linkPressed = Boolean(fs.linkHref);
    const linkMixed = mixed.has('link');
    for (const btn of root.querySelectorAll('[data-fmtaction="link"]')) {
      btn.disabled = ctx.readOnly || !fs.canFormat || !fs.hasSelection;
      btn.classList.toggle('is-active', linkPressed);
      btn.classList.toggle('is-mixed', !linkPressed && linkMixed);
      btn.setAttribute('aria-pressed', linkMixed ? 'mixed' : (linkPressed ? 'true' : 'false'));
    }
  }

  function syncBlockTriggers(fs) {
    const editable = editableBlock(fs) && fs.canFormat;
    const label = blockTypeLabelFor(fs);
    const currentKey = blockTypeKeyFor(fs.blockType, fs.blockAttrs);
    blockBtn.disabled = ctx.readOnly || !editable;
    blockBtn.setAttribute('aria-label', `块类型：${label}`);
    blockLabel.textContent = label;
    for (const btn of mobilePanelEl.querySelectorAll('[data-mobile-block]')) {
      const key = btn.dataset.mobileBlock;
      const pressed = key === currentKey;
      btn.classList.toggle('is-active', pressed);
      btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      btn.disabled = ctx.readOnly || !fs.canFormat;
    }
    for (const btn of formatMenu.querySelectorAll('[data-blocktype]')) {
      const key = btn.dataset.blocktype;
      const pressed = key === currentKey;
      btn.classList.toggle('is-current', pressed);
      btn.setAttribute('aria-checked', pressed ? 'true' : 'false');
    }
    for (const panel of ['block', 'list']) {
      const btn = mobileMainBtns[panel];
      if (!btn) continue;
      const active = mobilePanel === panel;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-expanded', active ? 'true' : 'false');
    }
    const marksBtn = mobileMainBtns.marks;
    if (marksBtn) {
      const active = mobilePanel === 'marks';
      marksBtn.classList.toggle('is-active', active);
      marksBtn.setAttribute('aria-expanded', active ? 'true' : 'false');
    }
  }

  function positionBubble(fs) {
    const rect = fs.selectionRect;
    if (!rect) return false;
    const vv = window.visualViewport || null;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const vx = vv ? vv.offsetLeft : 0;
    const vy = vv ? vv.offsetTop : 0;
    const head = page.querySelector('.notes-head');
    const headRect = head ? head.getBoundingClientRect() : null;
    const dockRect = !dock.hidden ? dock.getBoundingClientRect() : null;
    const topBound = Math.max(headRect ? headRect.bottom : 0, dockRect ? dockRect.bottom : 0);
    if (rect.bottom <= topBound || rect.top >= vy + vh || rect.right <= vx || rect.left >= vx + vw) {
      return false;
    }
    bubble.hidden = false;
    const w = bubble.offsetWidth || 232;
    const h = bubble.offsetHeight || 40;
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(vx + 8, Math.min(left, vx + vw - w - 8));
    let top;
    if (rect.top < 64) top = rect.bottom + 12;
    else top = rect.top - h - 8;
    if (top + h < topBound + 4 || top + h > vy + vh - 4) return false;
    top = Math.max(vy + 4, Math.min(top, vy + vh - h - 8));
    bubble.style.left = `${Math.round(left)}px`;
    bubble.style.top = `${Math.round(top)}px`;
    return true;
  }

  function positionFloating(panel, anchorRect) {
    const vv = window.visualViewport || null;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const vx = vv ? vv.offsetLeft : 0;
    const vy = vv ? vv.offsetTop : 0;
    const w = panel.offsetWidth || 220;
    const h = panel.offsetHeight || 120;
    let left = Math.max(vx + 8, Math.min(anchorRect.left, vx + vw - w - 8));
    let top = anchorRect.top - h - 8;
    if (top < vy + 8) top = Math.min(anchorRect.bottom + 8, vy + vh - h - 8);
    top = Math.max(vy + 8, Math.min(top, vy + vh - h - 8));
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  function applyVisibility() {
    const editable = editableBlock(formatState);
    dock.hidden = !ctx.open || ctx.readOnly || ctx.touch || page.classList.contains('is-touch');
    const showMobile = Boolean(ctx.open && ctx.touch && !ctx.readOnly && formatState.canFormat
      && editable && formatState.focused && !ctx.composing);
    mobileDock.hidden = !showMobile;
    page.classList.toggle('has-mobile-format', showMobile);
    const bubbleWanted = Boolean(
      ctx.open && !ctx.readOnly && !ctx.touch && !ctx.composing && !linkOpen
      && formatState.canFormat && formatState.hasSelection && formatState.selectionRect
      && formatState.focused
    );
    let shown = false;
    if (bubbleWanted) shown = positionBubble(formatState);
    if (!shown) bubble.hidden = true;
    if (bubbleVisible !== shown) {
      bubbleVisible = shown;
      notifyLayout();
    }
    if (!showMobile && mobilePanel) closeMobilePanel();
    if (!showMobile) page.classList.remove('has-mobile-format');
  }

  function updateFormatState(next) {
    formatState = {
      marks: [], mixed: [], blockType: 'text', blockAttrs: {}, linkHref: null,
      canFormat: false, hasSelection: false, focused: false, selectionRect: null,
      ...(next || {}),
    };
    syncMarkButtons(bar, formatState);
    syncMarkButtons(bubble, formatState);
    syncMarkButtons(mobileDock, formatState);
    syncBlockTriggers(formatState);
    applyVisibility();
    if (linkOpen && formatState.linkHref !== undefined) {
      // Keep the remove button meaningful for the link under the caret.
      linkRemove.hidden = !formatState.linkHref;
    }
  }

  // --- Shared actions ---
  function focusEditor() {
    const adapter = getAdapter();
    if (adapter) {
      if (typeof adapter.focusEditor === 'function') adapter.focusEditor();
      else adapter.refocus?.();
    }
  }

  function closeFormatMenu() {
    formatMenuOpen = false;
    formatMenu.hidden = true;
    formatMenu.replaceChildren();
    blockBtn.setAttribute('aria-expanded', 'false');
  }

  function closeMobilePanel() {
    mobilePanel = '';
    mobilePanelEl.hidden = true;
    mobilePanelEl.replaceChildren();
    for (const btn of Object.values(mobileMainBtns)) {
      btn.classList.remove('is-active');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function closeLink({ restoreFocus = false } = {}) {
    if (!linkOpen) return;
    linkOpen = false;
    linkPop.hidden = true;
    linkError.hidden = true;
    linkAnchor = null;
    if (restoreFocus) focusEditor();
    updateFormatState(formatState);
  }

  function applyBlockItem(item) {
    const adapter = getAdapter();
    if (!adapter || !item) return;
    adapter.setBlockType(item.type, item.attrs || {});
    closeFormatMenu();
    if (ctx.touch && mobilePanel) closeMobilePanel();
    focusEditor();
  }

  function runAction(action, trigger = null) {
    const adapter = getAdapter();
    if (!adapter || ctx.readOnly) return;
    if (action === 'link') {
      openLinkPop(trigger);
    } else if (action === 'undo') {
      if (typeof adapter.undo === 'function') adapter.undo();
    } else if (action === 'redo') {
      if (typeof adapter.redo === 'function') adapter.redo();
    } else if (action === 'collapse') {
      closeFormatMenu();
      setCollapsed(true);
    } else if (action === 'expand') {
      setCollapsed(false);
    } else if (action === 'block-menu') {
      toggleFormatMenu();
    } else if (action === 'done') {
      closeMobilePanel();
      if (typeof adapter.blurEditor === 'function') adapter.blurEditor();
      else if (adapter.focusEditor) adapter.focusEditor();
    }
  }

  function toggleFormatMenu() {
    if (!formatMenuOpen) openFormatMenu();
    else closeFormatMenu();
  }

  function openFormatMenu() {
    if (ctx.readOnly || !formatState.canFormat || !editableBlock(formatState)) return;
    closeFormatMenu();
    formatMenuOpen = true;
    const currentKey = blockTypeKeyFor(formatState.blockType, formatState.blockAttrs);
    appendBlockTypeItems(formatMenu, {
      currentKey,
      onPick: (item) => applyBlockItem(item),
    });
    formatMenu.hidden = false;
    const rect = blockBtn.getBoundingClientRect();
    positionFloating(formatMenu, rect);
    blockBtn.setAttribute('aria-expanded', 'true');
    const current = formatMenu.querySelector('[aria-checked="true"]') || formatMenu.querySelector('button');
    if (current) current.focus();
  }

  function openLinkPop(trigger) {
    if (ctx.readOnly || !formatState.canFormat || !formatState.hasSelection) return;
    // Capture the trigger rect before closing the mobile panel that owns it.
    const triggerRect = trigger && trigger.getBoundingClientRect ? trigger.getBoundingClientRect() : null;
    closeFormatMenu();
    if (ctx.touch) closeMobilePanel();
    linkOpen = true;
    linkError.hidden = true;
    linkError.textContent = '';
    linkAnchor = triggerRect && (triggerRect.width || triggerRect.height)
      ? triggerRect
      : { left: window.innerWidth / 2 - 140, top: window.innerHeight / 2, bottom: window.innerHeight / 2, right: window.innerWidth / 2 };
    linkInput.value = formatState.linkHref || '';
    linkRemove.hidden = !formatState.linkHref;
    linkPop.hidden = false;
    positionFloating(linkPop, linkAnchor);
    updateFormatState(formatState);
    linkInput.focus();
    try { linkInput.select(); } catch { /* select is best-effort */ }
  }

  function showLinkError(message) {
    linkError.textContent = message;
    linkError.hidden = !message;
  }

  function submitLink() {
    const result = validateLinkHref(linkInput.value);
    if (!result.ok) {
      showLinkError(result.message);
      return;
    }
    const adapter = getAdapter();
    if (!adapter) return;
    showLinkError('');
    adapter.setLink(result.href);
    closeLink();
    focusEditor();
  }

  function removeLink() {
    const adapter = getAdapter();
    if (!adapter) return;
    adapter.setLink(null);
    closeLink();
    focusEditor();
  }

  // --- Delegated button handlers ---
  function handleSurfaceClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('button');
    if (!btn) return;
    if (btn.dataset.fmt) {
      event.preventDefault();
      if (ctx.readOnly) return;
      const adapter = getAdapter();
      if (adapter) adapter.formatText(btn.dataset.fmt);
      return;
    }
    if (btn.dataset.fmtaction) {
      event.preventDefault();
      runAction(btn.dataset.fmtaction, btn);
      return;
    }
    if (btn.dataset.mobilepanel) {
      event.preventDefault();
      const panel = btn.dataset.mobilepanel;
      if (mobilePanel === panel) closeMobilePanel();
      else openMobilePanel(panel);
      return;
    }
    if (btn.dataset.mobileBlock) {
      event.preventDefault();
      const item = BLOCK_TYPE_ITEMS.find((entry) => entry.key === btn.dataset.mobileBlock);
      if (item) applyBlockItem(item);
      return;
    }
    if (btn.dataset.mobileinsert) {
      event.preventDefault();
      const kind = btn.dataset.mobileinsert;
      if (kind === 'snapshot-frame' || kind === 'snapshot-layer') {
        closeMobilePanel();
        if (typeof opts.onInsertSnapshot === 'function' && canInsertSnapshot(kind === 'snapshot-frame' ? 'frame' : 'layer')) {
          opts.onInsertSnapshot(kind === 'snapshot-frame' ? 'frame' : 'layer');
        }
      }
      return;
    }
    if (btn.dataset.linkact) {
      event.preventDefault();
      const act = btn.dataset.linkact;
      if (act === 'apply') submitLink();
      else if (act === 'remove') removeLink();
      else { closeLink({ restoreFocus: true }); }
    }
  }

  bar.addEventListener('click', handleSurfaceClick);
  bubble.addEventListener('click', handleSurfaceClick);
  mobileDock.addEventListener('click', handleSurfaceClick);
  expandBtn.addEventListener('click', () => setCollapsed(false));

  linkApply.addEventListener('click', submitLink);
  linkRemove.addEventListener('click', removeLink);
  linkCancel.addEventListener('click', () => closeLink({ restoreFocus: true }));
  linkInput.addEventListener('input', () => {
    if (linkError.hidden) return;
    const result = validateLinkHref(linkInput.value);
    if (result.ok) showLinkError('');
    else showLinkError(result.message);
  });
  linkInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitLink();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeLink({ restoreFocus: true });
    }
  });

  function buildPanelButton({ label, icon, dataset, pressed = null, action = null, disabled = false, text = '' }) {
    const btn = el('button', 'notes-mobile-item');
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    for (const [key, value] of Object.entries(dataset || {})) btn.dataset[key] = value;
    if (pressed !== null) btn.setAttribute('aria-pressed', pressed ? 'true' : 'false');
    if (action) btn.dataset.fmtaction = action;
    btn.disabled = disabled;
    if (text) btn.appendChild(el('span', 'notes-mobile-item-glyph', text));
    else btn.appendChild(svgIcon(icon || 'paragraph', 20));
    btn.appendChild(el('span', 'notes-mobile-item-label', label));
    return btn;
  }

  function openMobilePanel(name) {
    mobilePanel = name;
    mobilePanelEl.replaceChildren();
    mobilePanelEl.hidden = false;
    const currentKey = blockTypeKeyFor(formatState.blockType, formatState.blockAttrs);
    if (name === 'marks') {
      for (const [fmt, label, icon] of markDefs) {
        const btn = buildPanelButton({
          label, icon, dataset: { fmt }, pressed: formatState.marks.includes(fmt),
          disabled: ctx.readOnly || !formatState.canFormat,
        });
        btn.classList.add('notes-mobile-item-mark');
        mobilePanelEl.appendChild(btn);
      }
      const linkBtn = buildPanelButton({
        label: '链接', icon: 'link', dataset: { fmtaction: 'link' },
        pressed: Boolean(formatState.linkHref),
        disabled: ctx.readOnly || !formatState.canFormat || !formatState.hasSelection,
      });
      linkBtn.dataset.fmt = '';
      delete linkBtn.dataset.fmt;
      linkBtn.setAttribute('aria-pressed', formatState.linkHref ? 'true' : 'false');
      mobilePanelEl.appendChild(linkBtn);
    } else if (name === 'block') {
      for (const item of BLOCK_TYPE_ITEMS) {
        const btn = buildPanelButton({
          label: item.label, icon: item.icon,
          dataset: { mobileBlock: item.key },
          pressed: item.key === currentKey,
        });
        mobilePanelEl.appendChild(btn);
      }
    } else if (name === 'list') {
      for (const key of ['bullet', 'ordered', 'todo']) {
        const item = BLOCK_TYPE_ITEMS.find((entry) => entry.key === key);
        const btn = buildPanelButton({
          label: item.label, icon: item.icon,
          dataset: { mobileBlock: item.key },
          pressed: item.key === currentKey,
        });
        mobilePanelEl.appendChild(btn);
      }
    } else if (name === 'insert') {
      for (const item of BLOCK_TYPE_ITEMS) {
        if (item.key === 'text' || item.key === 'h1' || item.key === 'h2' || item.key === 'h3') continue;
        const btn = buildPanelButton({
          label: item.label, icon: item.icon,
          dataset: { mobileBlock: item.key },
          pressed: item.key === currentKey,
        });
        mobilePanelEl.appendChild(btn);
      }
      const frame = buildPanelButton({
        label: '当前画布快照', icon: 'plus',
        dataset: { mobileinsert: 'snapshot-frame' },
        disabled: !canInsertSnapshot('frame'),
      });
      const layer = buildPanelButton({
        label: '当前图层快照', icon: 'plus',
        dataset: { mobileinsert: 'snapshot-layer' },
        disabled: !canInsertSnapshot('layer'),
      });
      mobilePanelEl.append(frame, layer);
    }
    syncMarkButtons(mobileDock, formatState);
    syncBlockTriggers(formatState);
    for (const [panel, btn] of Object.entries(mobileMainBtns)) {
      const active = panel === name;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-expanded', active ? 'true' : 'false');
    }
    notifyLayout();
  }

  // --- Global listeners ---
  const onDocPointerDown = (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const insideFormat = Boolean(target.closest('.notes-format-dock, .notes-format-menu, .notes-sel-bubble, .notes-mobile-dock, .notes-link-pop'));
    if (formatMenuOpen && !target.closest('.notes-format-menu') && !target.closest('[data-fmtaction="block-menu"]')) {
      closeFormatMenu();
    }
    if (linkOpen && !insideFormat) {
      closeLink();
    }
    if (mobilePanel && !target.closest('.notes-mobile-dock')) {
      closeMobilePanel();
    }
  };
  const onDocKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    if (linkOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeLink({ restoreFocus: true });
    } else if (formatMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeFormatMenu();
      blockBtn.focus();
    } else if (mobilePanel) {
      event.preventDefault();
      event.stopPropagation();
      closeMobilePanel();
    }
  };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeyDown, true);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      closeFormatMenu();
      closeMobilePanel();
      if (linkOpen) closeLink();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  const onViewportChange = () => {
    if (!ctx.open) return;
    updateFormatState(formatState);
    if (linkOpen && linkAnchor) positionFloating(linkPop, linkAnchor);
  };
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
  }

  return {
    setOpen(open, { readOnly = false } = {}) {
      ctx.open = Boolean(open);
      ctx.readOnly = Boolean(readOnly);
      if (!ctx.open) {
        closeFormatMenu();
        closeMobilePanel();
        if (linkOpen) closeLink();
        mobileDock.hidden = true;
        bubble.hidden = true;
        dock.hidden = true;
        page.classList.remove('has-mobile-format');
      }
      applyVisibility();
    },
    setContext(next = {}) {
      if (Object.prototype.hasOwnProperty.call(next, 'touch')) ctx.touch = Boolean(next.touch);
      if (Object.prototype.hasOwnProperty.call(next, 'readOnly')) ctx.readOnly = Boolean(next.readOnly);
      if (Object.prototype.hasOwnProperty.call(next, 'composing')) ctx.composing = Boolean(next.composing);
      if (Object.prototype.hasOwnProperty.call(next, 'keyboardInset')) {
        ctx.keyboardInset = Math.max(0, Number(next.keyboardInset) || 0);
        page.style.setProperty('--notes-kb-inset', `${Math.round(ctx.keyboardInset)}px`);
      }
      applyVisibility();
    },
    updateFormatState,
    syncViewport(inset) {
      ctx.keyboardInset = Math.max(0, Number(inset) || 0);
      page.style.setProperty('--notes-kb-inset', `${Math.round(ctx.keyboardInset)}px`);
      onViewportChange();
    },
    closeAll() {
      closeFormatMenu();
      closeMobilePanel();
      if (linkOpen) closeLink();
    },
  };
}
