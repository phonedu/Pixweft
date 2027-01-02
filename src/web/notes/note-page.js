// Interaction layer: note editor page overlay, block tools, ref jumps, copy,
// export and delete. Never imports Lexical directly — the edit layer arrives
// via the `loadEditor` callback provided by the public facade.

import {
  createNoteStore,
  deriveExcerpt,
  deriveFallbackTitle,
  hasEffectiveContent,
  buildCommittedNoteRecord,
  setNotePinned,
  moveNoteToTrash,
} from './note-store.js';
import {
  createSnapshotManager,
  assembleRef,
  copySnapshotCache,
} from './snapshot.js';
import {
  NOTE_ASSET_MAX_BYTES,
  gcNoteAssets,
  insertImageAsset,
  isQuotaError,
} from './asset-store.js';
import {
  createNoteFormatUI,
  appendBlockTypeItems,
  blockTypeKeyFor,
} from './note-format-bar.js';
import { el, svgIcon } from './notes-ui.js';
import {
  exportNoteMarkdown,
  markdownBaseName,
  markdownFileName,
  buildMarkdownPackage,
  summarizeMarkdownLosses,
} from './markdown.js';
import { summarizeNoteDiff } from './note-diff.js';

function toastHost(host) {
  return (message, options) => {
    if (host && typeof host.toast === 'function') host.toast(message, options);
  };
}

/**
 * @param {object} deps
 * @param {object} deps.store      storage port
 * @param {Function} deps.normalize normalize port
 * @param {object} deps.host       HostPort
 * @param {() => Promise<{createNoteEditor: Function}>} deps.loadEditor
 * @param {() => void} [deps.onLibraryChanged]
 * @param {() => void} [deps.onClosed]
 */
export function createNotePage({ store, normalize, host, loadEditor, onLibraryChanged, onClosed }) {
  const layer = document.getElementById('notesLayer');
  const chip = document.getElementById('noteReturnChip');
  const toast = toastHost(host);

  let seq = 0;
  let state = null;
  let closing = null;
  let imageAnchorBlockId = null;
  let gcTimer = null;

  // Shared page DOM, built lazily on first open.
  let dom = null;
  let overlayUnregister = null;
  let formatUI = null;
  const coarseQuery = window.matchMedia ? window.matchMedia('(pointer: coarse), (hover: none)') : null;
  let touchMode = Boolean(coarseQuery && coarseQuery.matches);
  let lastPointerType = '';

  function setTouchMode(next) {
    const value = Boolean(next);
    if (value === touchMode) return;
    touchMode = value;
    if (dom) dom.page.classList.toggle('is-touch', touchMode);
    if (formatUI) formatUI.setContext({ touch: touchMode });
    if (state && state.adapter) state.adapter.reportActiveBlock();
  }
  if (coarseQuery) {
    const onCoarseChange = () => {
      if (!lastPointerType) setTouchMode(Boolean(coarseQuery.matches));
    };
    if (typeof coarseQuery.addEventListener === 'function') coarseQuery.addEventListener('change', onCoarseChange);
    else if (typeof coarseQuery.addListener === 'function') coarseQuery.addListener(onCoarseChange);
  }

  function buildDom() {
    if (dom) return dom;
    layer.replaceChildren();

    const page = el('section', 'notes-page');
    page.setAttribute('role', 'dialog');
    page.setAttribute('aria-modal', 'true');
    page.setAttribute('aria-label', '笔记编辑');

    const head = el('header', 'notes-head');
    const back = el('button', 'notes-icon-btn notes-back');
    back.type = 'button';
    back.setAttribute('aria-label', '返回笔记列表');
    back.title = '返回笔记列表';
    back.appendChild(svgIcon('chevronLeft', 20));
    const title = el('input', 'notes-title');
    title.type = 'text';
    title.placeholder = '未命名笔记';
    title.setAttribute('aria-label', '笔记标题');
    title.maxLength = 200;
    title.autocomplete = 'off';
    title.spellcheck = false;
    const more = el('button', 'notes-icon-btn notes-more');
    more.type = 'button';
    more.setAttribute('aria-label', '笔记操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.title = '笔记操作';
    more.appendChild(svgIcon('more', 20));
    head.append(back, title, more);

    const statusBar = el('div', 'notes-savebar');
    const status = el('span', 'notes-save-status', '已保存');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.dataset.state = 'saved';
    const readonlyTip = el('span', 'notes-readonly-tip', '只读：此笔记由更新版本创建');
    readonlyTip.hidden = true;
    statusBar.append(status, readonlyTip);

    const moreMenu = el('div', 'notes-more-menu');
    moreMenu.setAttribute('role', 'menu');
    moreMenu.hidden = true;
    const moreItems = [
      ['rename', '重命名'],
      ['pin', '置顶'],
      ['duplicate', '复制笔记'],
      ['export', '导出 JSON'],
      ['export-md', '导出 Markdown'],
      ['export-md-zip', '导出 Markdown（含图片）'],
      ['delete', '移入回收站'],
    ];
    const moreButtons = {};
    for (const [action, label] of moreItems) {
      const btn = el('button', `notes-more-item${action === 'delete' ? ' is-danger' : ''}`, label);
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.action = action;
      moreButtons[action] = btn;
      moreMenu.appendChild(btn);
    }

    const editorWrap = el('div', 'notes-editor-wrap');
    const editorScroll = el('div', 'notes-editor-scroll');
    const editorRoot = el('div', 'note-editor-root');
    editorRoot.contentEditable = 'true';
    editorRoot.spellcheck = false;
    editorScroll.appendChild(editorRoot);
    editorWrap.appendChild(editorScroll);

    // Read-only fallback (future schemaVersion note).
    const readonlyView = el('div', 'notes-readonly-view');
    readonlyView.hidden = true;
    editorWrap.appendChild(readonlyView);

    const tools = el('div', 'notes-blocktools');
    tools.hidden = true;
    tools.dataset.noteKeepActive = '1';
    const addBtn = el('button', 'notes-tool-btn notes-tool-add');
    addBtn.type = 'button';
    addBtn.setAttribute('aria-label', '在下方插入');
    addBtn.setAttribute('aria-haspopup', 'menu');
    addBtn.title = '在下方插入';
    addBtn.appendChild(svgIcon('plus', 18));
    const moreBlockBtn = el('button', 'notes-tool-btn notes-tool-more');
    moreBlockBtn.type = 'button';
    moreBlockBtn.setAttribute('aria-label', '块操作');
    moreBlockBtn.setAttribute('aria-haspopup', 'menu');
    moreBlockBtn.title = '块操作';
    moreBlockBtn.appendChild(svgIcon('gripVertical', 18));
    tools.append(moreBlockBtn, addBtn);

    const blockMenu = el('div', 'notes-block-menu');
    blockMenu.setAttribute('role', 'menu');
    blockMenu.hidden = true;
    blockMenu.dataset.noteKeepActive = '1';

    const conflictBar = el('div', 'notes-conflict-bar');
    conflictBar.hidden = true;
    const conflictDiff = el('p', 'notes-conflict-diff', '');
    conflictDiff.setAttribute('role', 'status');
    conflictDiff.setAttribute('aria-live', 'polite');
    const keepBtn = el('button', 'notes-conflict-btn notes-conflict-keep', '用此版替换当前');
    keepBtn.type = 'button';
    keepBtn.title = '用冲突副本替换当前笔记，并删除这个副本';
    const discardBtn = el('button', 'notes-conflict-btn notes-conflict-discard is-danger', '保留当前版');
    discardBtn.type = 'button';
    discardBtn.title = '保留当前笔记，只删除这个冲突副本';
    conflictBar.append(conflictDiff, keepBtn, discardBtn);

    // Hidden file picker for inserting local images (PNG/JPEG/WebP/GIF).
    const imageInput = el('input', 'notes-image-input');
    imageInput.type = 'file';
    imageInput.accept = 'image/png,image/jpeg,image/webp,image/gif';
    imageInput.hidden = true;
    imageInput.tabIndex = -1;

    page.append(head, statusBar, moreMenu, editorWrap, conflictBar, tools, blockMenu, imageInput);
    layer.appendChild(page);

    dom = {
      page, back, title, more, status, readonlyTip, moreMenu, moreButtons,
      editorWrap, editorScroll, editorRoot, readonlyView,
      conflictBar, conflictDiff, keepBtn, discardBtn,
      tools, addBtn, moreBlockBtn, blockMenu, imageInput,
    };
    page.classList.toggle('is-touch', touchMode);
    wireStaticDom();
    formatUI = createNoteFormatUI(page, {
      getAdapter: () => (state ? state.adapter : null),
      getState: () => state,
      canInsertSnapshot: (kind) => Boolean(canCapture(kind)),
      onInsertSnapshot: (kind) => { void insertSnapshotKind(kind); },
      onInsertImage: () => { pickImage(); },
      onLayoutChange: () => {
        syncViewportInset();
        if (state && state.adapter) state.adapter.reportActiveBlock();
      },
    });
    formatUI.setContext({ touch: touchMode });
    return dom;
  }

  function wireStaticDom() {
    if (!dom) return;
    // Keep the editor selection and mobile keyboard while tapping block tools/menu.
    const keepFocus = (event) => event.preventDefault();
    for (const node of [dom.tools, dom.blockMenu]) {
      node.addEventListener('pointerdown', keepFocus);
      node.addEventListener('mousedown', keepFocus);
    }
    dom.back.addEventListener('click', () => { void close(); });
    dom.title.addEventListener('input', () => {
      if (!state || !state.noteStore || state.readOnly) return;
      state.noteStore.setTitle(dom.title.value);
    });
    dom.title.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (state && state.adapter) state.adapter.focusBlock(null, 'end');
      }
    });
    dom.more.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!state || state.readOnly) return;
      const open = dom.moreMenu.hidden;
      closeBlockMenu();
      const duplicate = dom.moreButtons.duplicate;
      duplicate.disabled = Boolean(state.draft);
      duplicate.title = state.draft ? '返回保存后可复制' : '';
      const pinBtn = dom.moreButtons.pin;
      const pinned = Boolean(Number(state.pinnedAt) > 0);
      pinBtn.textContent = pinned ? '取消置顶' : '置顶';
      pinBtn.disabled = Boolean(state.draft || state.conflict);
      dom.moreMenu.hidden = !open;
      dom.more.setAttribute('aria-expanded', String(open));
      if (open) dom.moreButtons.rename.focus();
    });
    dom.moreMenu.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-action]');
      if (!btn || !state) return;
      const action = btn.dataset.action;
      closeMoreMenu();
      if (action === 'rename') {
        dom.title.focus();
        dom.title.select();
      } else if (action === 'pin') {
        void togglePin();
      } else if (action === 'duplicate') {
        void duplicateCurrentNote();
      } else if (action === 'export') {
        void exportCurrentNote();
      } else if (action === 'export-md') {
        void exportMarkdownCurrent(false);
      } else if (action === 'export-md-zip') {
        void exportMarkdownCurrent(true);
      } else if (action === 'delete') {
        void deleteCurrentNote();
      }
    });
    dom.addBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!state || state.readOnly || !state.adapter || !state.activeBlockId) return;
      closeMoreMenu();
      openInsertMenu();
    });
    dom.moreBlockBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!state || state.readOnly || !state.adapter || !state.activeBlockId) return;
      closeMoreMenu();
      openBlockMenu();
    });
    dom.blockMenu.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-blockact]');
      if (!btn || !state) return;
      const action = btn.dataset.blockact;
      const kind = btn.dataset.kind || '';
      closeBlockMenu();
      if (action === 'insert') {
        if (kind === 'image') pickImage();
        else void insertSnapshotKind(kind);
      } else if (action === 'delete') {
        deleteActiveBlock();
      } else if (action === 'refresh') {
        void refreshStaleRef(btn.dataset.refId || '');
      }
    });
    dom.editorScroll.addEventListener('scroll', () => {
      if (state && state.adapter) state.adapter.reportActiveBlock();
    });
    dom.editorWrap.addEventListener('scroll', () => {
      if (state && state.adapter) state.adapter.reportActiveBlock();
    }, true);
    dom.keepBtn.addEventListener('click', () => { void keepConflict(); });
    dom.discardBtn.addEventListener('click', () => { void discardConflict(); });
    dom.imageInput.addEventListener('change', () => {
      const file = dom.imageInput.files && dom.imageInput.files[0];
      dom.imageInput.value = '';
      if (file) void insertImageFromFile(file, { afterBlockId: imageAnchorBlockId });
    });
  }

  if (chip) {
    chip.addEventListener('click', (event) => {
      event.preventDefault();
      returnToNote();
    });
    chip.addEventListener('pixweft-notes-return', (event) => {
      event.preventDefault();
      returnToNote();
    });
  }

  // --- Menus / global listeners ---
  function closeMoreMenu() {
    if (!dom) return;
    dom.moreMenu.hidden = true;
    dom.more.setAttribute('aria-expanded', 'false');
  }

  function closeBlockMenu() {
    if (!dom) return;
    dom.blockMenu.hidden = true;
    dom.blockMenu.replaceChildren();
  }

  function onDocPointerDown(event) {
    if (event.pointerType === 'touch' || event.pointerType === 'mouse' || event.pointerType === 'pen') {
      lastPointerType = event.pointerType;
      if (event.pointerType === 'touch') setTouchMode(true);
      else if (event.pointerType === 'mouse') setTouchMode(false);
    }
    if (!dom) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!dom.moreMenu.hidden && !target.closest('.notes-more-menu') && !target.closest('.notes-more')) {
      closeMoreMenu();
    }
    if (!dom.blockMenu.hidden && !target.closest('.notes-block-menu') && !target.closest('.notes-blocktools')) {
      closeBlockMenu();
    }
  }

  function onDocKeyDown(event) {
    if (!state) return;
    if (event.key !== 'Escape') return;
    if (dom && !dom.blockMenu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeBlockMenu();
      (touchMode ? dom.moreBlockBtn : dom.addBtn).focus();
    } else if (dom && !dom.moreMenu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeMoreMenu();
      dom.more.focus();
    }
  }

  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeyDown, true);

  // Flush on page hide / background (shared page + title queue).
  const flushNow = () => {
    if (!state) return;
    if (state.noteStore) void state.noteStore.flush();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') flushNow();
  };
  window.addEventListener('pagehide', flushNow);
  window.addEventListener('beforeunload', flushNow);
  document.addEventListener('visibilitychange', onVisibility);

  const vv = window.visualViewport || null;
  let nativeKeyboardInset = null;
  function syncViewportInset() {
    if (!dom) return;
    const vvInset = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    const inset = Math.max(vvInset, nativeKeyboardInset === null ? 0 : nativeKeyboardInset);
    dom.page.style.setProperty('--notes-kb-inset', `${Math.round(inset)}px`);
    if (state) state.viewportInset = inset;
    if (!state) return;
    const mobile = dom.page.classList.contains('has-mobile-format');
    const extra = mobile ? 176 : 96;
    dom.editorScroll.style.paddingBottom = `${Math.max(extra, inset + extra - 24)}px`;
  }
  if (vv) {
    vv.addEventListener('resize', syncViewportInset);
    vv.addEventListener('scroll', syncViewportInset);
  }
  // Android edge-to-edge WebView does not shrink visualViewport for the IME;
  // MainActivity reports the IME inset in CSS pixels through this event.
  document.addEventListener('pixweft-keyboard-inset', (event) => {
    const value = Number(event && event.detail);
    if (!Number.isFinite(value) || value < 0) return;
    nativeKeyboardInset = value;
    syncViewportInset();
  });

  // --- Status & saved handling ---
  function paintStatus(statusInfo) {
    if (!dom) return;
    const { status, error } = statusInfo;
    dom.status.dataset.state = status === 'error' ? (error && error.kind ? error.kind : 'error') : status;
    if (status === 'saved') dom.status.textContent = '已保存';
    else if (status === 'dirty') dom.status.textContent = '正在编辑…';
    else if (status === 'saving') dom.status.textContent = '保存中…';
    else dom.status.textContent = (error && error.message) || '保存失败';
  }

  // Contract IV-03: UUIDs are compared case-insensitively and canonicalized
  // to lowercase on output, so every ref id map/set uses lowercased keys.
  const refKey = (id) => (typeof id === 'string' ? id.toLowerCase() : '');

  function handleSaved(doc) {
    if (!state) return;
    const savedRefs = Array.isArray(doc.refs) ? doc.refs : [];
    const savedById = new Map();
    for (const ref of savedRefs) {
      if (ref && typeof ref.id === 'string' && ref.id) savedById.set(refKey(ref.id), ref);
    }
    const currentRefs = state.manager.getRefs();
    let liveRefIds = null;
    try {
      const liveDoc = state.adapter ? state.adapter.getDoc() : null;
      if (liveDoc && Array.isArray(liveDoc.blocks)) {
        // Unknown/future block types can carry `ref` too; Rust keeps their refs.
        liveRefIds = liveRefIdsOf(liveDoc);
      }
    } catch { liveRefIds = null; }
    let nextRefs = currentRefs;
    if (liveRefIds) {
      // The editor may have gained or removed blocks while this save was in
      // flight; reconcile against the live document instead of replacing the
      // ref table with the older snapshot.
      nextRefs = [];
      const seen = new Set();
      for (const ref of currentRefs) {
        const key = refKey(ref && ref.id);
        if (!ref || !key || !liveRefIds.has(key) || seen.has(key)) continue;
        nextRefs.push(savedById.get(key) || ref);
        seen.add(key);
      }
      for (const ref of savedRefs) {
        const key = refKey(ref && ref.id);
        if (!ref || !key || !liveRefIds.has(key) || seen.has(key)) continue;
        nextRefs.push(ref);
        seen.add(key);
      }
      // The normalized save drops unused refs; archive them first so an Undo
      // after saving can still restore the block with its ref.
      for (const ref of currentRefs) {
        if (ref && !liveRefIds.has(refKey(ref.id))) archiveRef(ref);
      }
      for (const ref of savedRefs) {
        if (ref && !liveRefIds.has(refKey(ref.id))) archiveRef(ref);
      }
    }
    const beforeIds = currentRefs.map((r) => refKey(r && r.id)).join('|');
    state.manager.setRefs(nextRefs);
    syncAssetRefs(nextRefs);
    const afterIds = state.manager.getRefs().map((r) => refKey(r && r.id)).join('|');
    if (beforeIds !== afterIds && state.adapter) state.adapter.refreshRefs();
    if (typeof onLibraryChanged === 'function') onLibraryChanged();
    scheduleGc();
  }

  // --- Active block & tools ---
  function hideTools() {
    if (!dom) return;
    dom.tools.hidden = true;
    closeBlockMenu();
  }

  function handleActiveBlock(blockId, rect) {
    if (!dom || !state) return;
    state.activeBlockId = blockId || null;
    if (!blockId || !rect || state.readOnly || layer.hidden) {
      hideTools();
      return;
    }
    if (state.formatSelection) {
      hideTools();
      return;
    }
    const vv = window.visualViewport || null;
    const vy = vv ? vv.offsetTop : 0;
    const vh = vv ? vv.height : window.innerHeight;
    const kb = Math.max(0, Number(state.viewportInset) || 0);
    const scrollRect = dom.editorScroll.getBoundingClientRect();
    const topBound = Math.max(scrollRect.top, vy) + 4;
    const bottomBound = Math.min(scrollRect.bottom, vy + vh, window.innerHeight - kb) - 4;
    if (rect.bottom <= topBound || rect.top >= bottomBound) {
      hideTools();
      return;
    }
    dom.tools.hidden = false;
    const width = dom.tools.offsetWidth || (touchMode ? 44 : 66);
    const height = dom.tools.offsetHeight || (touchMode ? 44 : 32);
    let left = rect.left - width - 8;
    if (left < 4) left = 4;
    // Never draw the tools over the text column; hide when the gutter is too narrow.
    if (left + width > rect.left - 4 || bottomBound - topBound < height) {
      hideTools();
      return;
    }
    let top = rect.top;
    top = Math.max(topBound, Math.min(top, bottomBound - height));
    dom.tools.style.left = `${Math.round(left)}px`;
    dom.tools.style.top = `${Math.round(top)}px`;
    // Keep the open menu anchored when scrolling/repositioning.
    if (!dom.blockMenu.hidden) positionBlockMenu();
  }

  const EDITABLE_FORMAT_BLOCKS = new Set(['text', 'heading', 'list', 'todo', 'quote', 'code']);

  function handleFormatState(fs) {
    if (!dom || !state || !formatUI) return;
    state.lastFormat = fs;
    const showBubble = Boolean(
      !touchMode && fs && !state.readOnly && !state.composing
      && fs.focused && fs.hasSelection && fs.selectionRect
    );
    const mobileActive = Boolean(
      touchMode && fs && !state.readOnly && !state.composing
      && fs.focused && fs.canFormat && EDITABLE_FORMAT_BLOCKS.has(fs.blockType)
    );
    const prevSel = state.formatSelection;
    const prevMobile = state.mobileFormatActive;
    state.formatSelection = showBubble;
    state.mobileFormatActive = mobileActive;
    formatUI.updateFormatState(fs);
    if (prevSel !== showBubble || prevMobile !== mobileActive) {
      if (showBubble) hideTools();
      else if (state.adapter) state.adapter.reportActiveBlock();
    }
  }

  function anchorMenu(menu, anchor, preferRight = true) {
    const rect = anchor.getBoundingClientRect();
    menu.style.left = '';
    menu.style.top = '';
    menu.hidden = false;
    const inset = Math.max(0, Number(state && state.viewportInset) || 0);
    const bottomLimit = Math.max(120, window.innerHeight - inset);
    const menuLimit = Math.min(360, Math.max(120, bottomLimit - 16));
    menu.style.maxHeight = `${menuLimit}px`;
    const w = menu.offsetWidth || 220;
    const h = menu.offsetHeight || 100;
    let left = preferRight ? rect.right + 8 : rect.left;
    if (left + w > window.innerWidth - 8) left = Math.max(8, rect.left - w - 8);
    let top = rect.top;
    if (top + h > bottomLimit - 8) top = Math.max(8, bottomLimit - h - 8);
    menu.style.left = `${Math.round(Math.max(8, left))}px`;
    menu.style.top = `${Math.round(Math.max(8, top))}px`;
  }

  function positionBlockMenu() {
    if (!dom || dom.blockMenu.hidden) return;
    anchorMenu(dom.blockMenu, dom.addBtn.classList.contains('is-active') ? dom.addBtn : dom.moreBlockBtn, true);
  }

  function canCapture(kind) {
    if (!host || typeof host.captureSnapshot !== 'function') return null;
    try {
      return host.captureSnapshot(kind);
    } catch {
      return null;
    }
  }

  function openInsertMenu() {
    if (!dom) return;
    closeBlockMenu();
    const menu = dom.blockMenu;
    menu.dataset.mode = 'insert';
    const frameTarget = canCapture('frame');
    const layerTarget = canCapture('layer');
    const items = [
      ['insert', 'frame', '当前画布快照', !frameTarget],
      ['insert', 'layer', '当前图层快照', !layerTarget],
      ['insert', 'image', '插入图片…', false],
    ];
    for (const [action, kind, label, disabled] of items) {
      const btn = el('button', 'notes-menu-item', label);
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.blockact = action;
      btn.dataset.kind = kind;
      btn.disabled = Boolean(disabled);
      if (disabled) btn.title = '当前没有可用的画布';
      menu.appendChild(btn);
    }
    dom.addBtn.classList.add('is-active');
    dom.moreBlockBtn.classList.remove('is-active');
    anchorMenu(menu, dom.addBtn, true);
    const firstEnabled = menu.querySelector('button:not(:disabled)');
    if (firstEnabled) firstEnabled.focus();
  }

  function openBlockMenu() {
    if (!dom || !state || !state.adapter || !state.activeBlockId) return;
    closeBlockMenu();
    const menu = dom.blockMenu;
    menu.dataset.mode = 'block';
    const info = state.adapter.getBlockInfo(state.activeBlockId);
    const blockKey = info ? blockTypeKeyFor(info.type, info) : '';
    if (blockKey) {
      appendBlockTypeItems(menu, {
        currentKey: blockKey,
        onPick: (item) => {
          closeBlockMenu();
          if (!state || !state.adapter) return;
          state.adapter.setBlockType(item.type, item.attrs || {});
          state.adapter.focusEditor?.();
        },
      });
      const sep = el('div', 'notes-block-menu-sep');
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    if (touchMode) {
      const sepInsert = el('div', 'notes-block-menu-sep');
      sepInsert.setAttribute('role', 'separator');
      menu.appendChild(sepInsert);
      const insertLabel = el('div', 'notes-menu-label', '在下方插入');
      menu.appendChild(insertLabel);
      const frameTarget = canCapture('frame');
      const layerTarget = canCapture('layer');
      for (const [kind, label, disabled] of [
        ['frame', '画布快照', !frameTarget],
        ['layer', '图层快照', !layerTarget],
        ['image', '图片…', false],
      ]) {
        const btn = el('button', 'notes-menu-item', label);
        btn.type = 'button';
        btn.setAttribute('role', 'menuitem');
        btn.dataset.blockact = 'insert';
        btn.dataset.kind = kind;
        btn.disabled = Boolean(disabled);
        if (disabled) btn.title = '当前没有可用的画布';
        menu.appendChild(btn);
      }
    }
    if (info && info.type === 'snapshot') {
      const view = state.manager.getView(info.refId);
      if (view && view.status === 'stale') {
        const refresh = el('button', 'notes-menu-item', '刷新快照');
        refresh.type = 'button';
        refresh.setAttribute('role', 'menuitem');
        refresh.dataset.blockact = 'refresh';
        refresh.dataset.refId = info.refId;
        menu.appendChild(refresh);
      }
    }
    const del = el('button', 'notes-menu-item is-danger', '删除块');
    del.type = 'button';
    del.setAttribute('role', 'menuitem');
    del.dataset.blockact = 'delete';
    menu.appendChild(del);
    dom.moreBlockBtn.classList.add('is-active');
    dom.addBtn.classList.remove('is-active');
    anchorMenu(menu, dom.moreBlockBtn, true);
    if (!touchMode) menu.querySelector('button:not(:disabled)')?.focus();
  }

  /** Any block carrying a ref string (snapshot or unknown/future block types). */
  function liveRefIdsOf(doc) {
    const ids = new Set();
    for (const block of doc && Array.isArray(doc.blocks) ? doc.blocks : []) {
      if (block && typeof block.ref === 'string' && block.ref) ids.add(refKey(block.ref));
    }
    return ids;
  }

  function archiveRef(ref) {
    if (!state || !state.refArchive || !ref || typeof ref.id !== 'string' || !ref.id) return;
    state.refArchive.set(refKey(ref.id), ref);
  }

  function pruneOrphanRefs() {
    if (!state || !state.adapter) return;
    const doc = state.adapter.getDoc();
    const used = liveRefIdsOf(doc);
    for (const ref of state.manager.getRefs()) {
      if (!used.has(refKey(ref.id))) {
        // Keep the ref metadata: an Undo can restore the block (refs are not
        // part of Lexical history), and the next save must include it again.
        archiveRef(ref);
        state.manager.removeRef(ref.id);
      }
    }
  }

  /** Bring back refs for blocks restored by Undo/Redo after a delete or save. */
  function adoptArchivedRefs() {
    if (!state || !state.adapter || !state.manager || !state.refArchive || !state.refArchive.size) return false;
    let doc;
    try { doc = state.adapter.getDoc(); } catch { return false; }
    const live = liveRefIdsOf(doc);
    const present = new Set(state.manager.getRefs().map((ref) => refKey(ref.id)));
    const token = seq;
    let added = false;
    for (const id of live) {
      if (present.has(id)) continue;
      const ref = state.refArchive.get(id);
      if (!ref) continue;
      state.manager.addRef(ref);
      present.add(id);
      state.refArchive.delete(id);
      added = true;
      // Refresh the card again once the async resolve lands, otherwise a
      // restored block stays on the pending "检查中…" view until a later redraw.
      void state.manager.resolveOne(ref).then(() => {
        if (token === seq && state && state.adapter) state.adapter.refreshRefs();
      }).catch(() => {});
    }
    if (added) state.adapter.refreshRefs();
    return added;
  }

  function scheduleAdoptArchivedRefs() {
    if (!state || state.adoptQueued) return;
    state.adoptQueued = true;
    queueMicrotask(() => {
      if (!state) return;
      state.adoptQueued = false;
      adoptArchivedRefs();
    });
  }

  function deleteActiveBlock() {
    if (!state || !state.adapter || !state.activeBlockId) return;
    closeBlockMenu();
    state.adapter.removeBlock(state.activeBlockId);
    pruneOrphanRefs();
    if (state.adapter) state.adapter.refreshRefs();
    if (state.noteStore) state.noteStore.markDirty();
    if (state.adapter) state.adapter.reportActiveBlock();
  }

  // --- Snapshot insertion & refresh ---
  async function insertSnapshotKind(kind) {
    if (!state || state.readOnly || !state.adapter || !state.noteStore) return false;
    const token = seq;
    const target = canCapture(kind === 'layer' ? 'layer' : 'frame');
    if (!target) {
      toast('当前没有可用的画布，请先打开一个工程', { kind: 'info' });
      return false;
    }
    const ref = assembleRef(target);
    state.manager.addRef(ref);
    await state.manager.resolveOne(ref);
    if (token !== seq || !state || !state.adapter) return false;
    const after = state.activeBlockId || state.adapter.getLastBlockId();
    state.adapter.insertSnapshotAfter(after, ref.id);
    state.adapter.refreshRefs();
    state.noteStore.markDirty();
    return true;
  }

  // --- Image assets (content-addressed local store) ---
  function assetKey(id) {
    return refKey(id);
  }

  function findAssetRef(refId) {
    if (!state || !state.manager) return null;
    const want = assetKey(refId);
    const ref = state.manager.getRefs().find((item) => assetKey(item.id) === want);
    return ref && ref.kind === 'asset' ? ref : null;
  }

  function getAssetView(refId) {
    if (!state) return null;
    const key = assetKey(refId);
    const view = state.assets.get(key);
    if (view) return view;
    const ref = findAssetRef(refId);
    if (!ref) return { refId, status: 'missing', url: null, name: '' };
    return { refId: ref.id, status: 'pending', url: null, name: typeof ref.name === 'string' ? ref.name : '' };
  }

  async function loadAssetView(ref, token) {
    const key = assetKey(ref.id);
    const name = typeof ref.name === 'string' ? ref.name : '';
    if (!store || typeof store.getNoteAsset !== 'function' || typeof ref.sha256 !== 'string') {
      return { refId: ref.id, status: 'missing', url: null, name };
    }
    let record = null;
    try {
      record = await store.getNoteAsset(ref.sha256);
    } catch {
      record = null;
    }
    if (token !== seq || !state) return null;
    if (!record || !record.data) {
      const missing = { refId: ref.id, status: 'missing', url: null, name };
      state.assets.set(key, missing);
      return missing;
    }
    let url = null;
    try {
      const blob = new Blob([record.data], { type: ref.mime || record.mime || 'image/png' });
      url = URL.createObjectURL(blob);
      state.assetUrls.push(url);
    } catch {
      url = null;
    }
    const view = url
      ? { refId: ref.id, status: 'ok', url, name }
      : { refId: ref.id, status: 'missing', url: null, name };
    state.assets.set(key, view);
    return view;
  }

  function loadAsset(refId) {
    if (!state) return;
    const key = assetKey(refId);
    const ref = findAssetRef(refId);
    if (!ref) return;
    if (state.assetInflight.has(key)) return;
    const current = state.assets.get(key);
    if (current && current.status === 'ok') return;
    state.assetInflight.add(key);
    const token = seq;
    void loadAssetView(ref, token).then((view) => {
      if (token !== seq || !state) return;
      state.assetInflight.delete(key);
      if (view && state.adapter) state.adapter.refreshRefs();
    }).catch(() => {
      if (token === seq && state) state.assetInflight.delete(key);
    });
  }

  function syncAssetRefs(refs) {
    if (!state) return;
    const keep = new Set();
    for (const ref of refs) {
      if (ref && ref.kind === 'asset' && typeof ref.id === 'string') keep.add(assetKey(ref.id));
    }
    for (const [key, view] of [...state.assets.entries()]) {
      if (keep.has(key)) continue;
      if (view && view.url) {
        try { URL.revokeObjectURL(view.url); } catch { /* ignore */ }
        state.assetUrls = state.assetUrls.filter((url) => url !== view.url);
      }
      state.assets.delete(key);
      state.assetInflight.delete(key);
    }
  }

  function discardAssetUrls() {
    if (!state) return;
    for (const url of state.assetUrls) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    state.assetUrls = [];
    state.assets.clear();
    state.assetInflight.clear();
  }

  function scheduleGc(delay = 600) {
    if (typeof store.listNoteAssetKeys !== 'function') return;
    if (gcTimer) clearTimeout(gcTimer);
    gcTimer = setTimeout(() => {
      gcTimer = null;
      void runGc();
    }, delay);
  }

  async function runGc() {
    const extraDocs = [];
    if (state && state.adapter) {
      try { extraDocs.push(state.adapter.getDoc()); } catch { /* live doc unavailable */ }
    }
    try {
      await gcNoteAssets(store, { extraDocs });
    } catch { /* best-effort cleanup */ }
  }

  function pickImage() {
    if (!state || state.readOnly || !dom || !dom.imageInput) return;
    imageAnchorBlockId = state.activeBlockId || (state.adapter ? state.adapter.getLastBlockId() : null);
    closeMoreMenu();
    closeBlockMenu();
    dom.imageInput.click();
  }

  async function insertImageFromFile(file, { afterBlockId = null } = {}) {
    if (!state || state.readOnly || !state.adapter || !state.noteStore) return false;
    const token = seq;
    const fileName = file && typeof file.name === 'string' ? file.name : '';
    if (file && typeof file.size === 'number' && file.size > NOTE_ASSET_MAX_BYTES) {
      toast('图片超过 1 MiB，请缩小或压缩后重试', { kind: 'error' });
      return false;
    }
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      toast('无法读取图片文件', { kind: 'error' });
      return false;
    }
    let inserted;
    try {
      inserted = await insertImageAsset(store, bytes, { name: fileName });
    } catch (error) {
      if (isQuotaError(error)) toast('存储空间不足，无法保存图片；已有笔记不受影响', { kind: 'error' });
      else toast((error && error.message) || '无法插入图片', { kind: 'error' });
      return false;
    }
    if (token !== seq || !state || !state.adapter || !state.noteStore) {
      scheduleGc(0);
      return false;
    }
    const ref = inserted.ref;
    state.manager.addRef(ref);
    const view = await loadAssetView(ref, token);
    if (token !== seq || !state || !state.adapter || !state.noteStore) return false;
    if (view) state.assets.set(assetKey(ref.id), view);
    const anchor = afterBlockId || state.activeBlockId || state.adapter.getLastBlockId();
    state.adapter.insertImageAfter(anchor, ref.id, ref.name || '');
    state.adapter.refreshRefs();
    state.noteStore.markDirty();
    return true;
  }

  async function refreshStaleRef(refId) {
    if (!state || !state.adapter || !state.noteStore) return;
    const want = refKey(refId);
    const ref = state.manager.getRefs().find((item) => refKey(item.id) === want);
    if (!ref) return;
    const token = seq;
    let info = null;
    try {
      info = await host.resolveRef(ref);
    } catch {
      info = null;
    }
    if (token !== seq || !state || !state.adapter) return;
    if (!info || (info.status !== 'ok' && info.status !== 'stale')) {
      await state.manager.refreshOne(refId);
      toast('目标已不存在，无法刷新快照', { kind: 'error' });
      state.adapter.refreshRefs();
      return;
    }
    const nextRef = {
      ...ref,
      canvasW: Number.isFinite(Number(info.canvasW)) ? Number(info.canvasW) : ref.canvasW,
      canvasH: Number.isFinite(Number(info.canvasH)) ? Number(info.canvasH) : ref.canvasH,
      frameIndex: Number.isInteger(info.frameIndex) ? info.frameIndex : ref.frameIndex,
      labelSnapshot: typeof info.currentName === 'string' && info.currentName ? info.currentName : ref.labelSnapshot,
    };
    state.manager.replaceRef(nextRef);
    state.manager.dropThumbnailsFor([refId]);
    await state.manager.resolveOne(nextRef);
    if (token !== seq || !state || !state.adapter) return;
    state.adapter.refreshRefs();
    state.noteStore.markDirty();
    toast('快照已刷新', { kind: 'info' });
  }

  // --- Ref jump & return chip ---
  async function handleOpenRef(refId) {
    if (!state || !state.adapter) return;
    const token = seq;
    const want = refKey(refId);
    const ref = state.manager.getRefs().find((item) => refKey(item.id) === want);
    const view = state.manager.getView(want);
    if (!ref || !view) {
      toast('快照引用缺失', { kind: 'error' });
      return;
    }
    if (view.status === 'missing') {
      toast('目标帧或图层不存在，无法跳转', { kind: 'error' });
      return;
    }
    if (view.status === 'project-missing') {
      toast('工程不在本机，无法跳转', { kind: 'error' });
      return;
    }
    if (view.status === 'deleted') {
      toast('工程已删除，无法跳转', { kind: 'error' });
      return;
    }
    if (view.status === 'unsupported') {
      toast('不支持的引用类型', { kind: 'info' });
      return;
    }
    if (view.status === 'pending') {
      toast('快照仍在检查中，请稍候', { kind: 'info' });
      return;
    }
    state.adapter.rememberSelection();
    const saved = await state.noteStore.flush();
    if (!saved) return; // keep editing until validation/conflict is resolved
    if (!state || token !== seq || !state.adapter) return;
    const target = {
      frameId: ref.frameId,
      layerId: ref.layerId,
      frameIndex: view.frameIndex != null ? view.frameIndex : ref.frameIndex,
    };
    let opened = false;
    try {
      opened = await host.openProject(ref.projectId, target);
    } catch {
      opened = false;
    }
    if (!opened) {
      if (state && token === seq) {
        toast(view.status === 'not-here' ? '拉取工程失败或同步未配置' : '打开工程失败', { kind: 'error' });
      }
      return;
    }
    // The note may have been closed or replaced while the project opened.
    if (!state || token !== seq) return;
    state.returnedToProject = true;
    layer.hidden = true;
    hideTools();
    closeMoreMenu();
    if (chip) {
      chip.hidden = false;
      chip.textContent = '‹ 返回笔记';
      chip.setAttribute('aria-label', '返回笔记');
      requestAnimationFrame(() => { if (chip.isConnected && !chip.hidden) chip.focus(); });
    }
  }

  function returnToNote() {
    if (!state) return;
    state.returnedToProject = false;
    if (chip) chip.hidden = true;
    layer.hidden = false;
    syncViewportInset();
    if (state.adapter) {
      state.adapter.refocus();
      state.adapter.reportActiveBlock();
    } else if (dom && dom.title) {
      dom.title.focus();
    }
    if (state.manager && state.adapter && !state.readOnly) {
      const token = seq;
      void state.manager.resolveAll().then(() => {
        if (token === seq && state && state.adapter) {
          state.adapter.refreshRefs();
          void probeMissingProjects(token);
        }
      }).catch(() => { /* statuses stay as last resolved */ });
    }
  }

  // --- Conflict copy actions ---
  async function keepConflict() {
    if (!state || !state.conflict || !host.keepConflictCopy) return;
    const token = seq;
    const conflictId = state.noteId;
    let result;
    try {
      result = await host.keepConflictCopy(conflictId);
    } catch {
      result = null;
    }
    if (token !== seq || !state) return;
    if (!result || !result.ok) {
      const reason = result && result.reason;
      toast(
        reason === 'conflict' ? '原笔记已在其他标签页修改，请重试'
          : reason === 'not-conflict' ? '冲突副本不存在' : '保留失败，请稍后重试',
        { kind: 'error' }
      );
      return;
    }
    await finishClose({ skipFlush: true, revealList: true, toastMessage: '已保留此版，恢复为普通笔记' });
  }

  async function discardConflict() {
    if (!state || !state.conflict || !host.discardConflictCopy) return;
    const token = seq;
    const conflictId = state.noteId;
    const ok = await host.confirm({
      title: '删除冲突副本',
      message: '删除这份冲突副本？原笔记与云端主笔记不受影响。',
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok || token !== seq || !state) return;
    let result;
    try {
      result = await host.discardConflictCopy(conflictId);
    } catch {
      result = null;
    }
    if (token !== seq || !state) return;
    if (!result || !result.ok) {
      toast('删除冲突副本失败，请稍后重试', { kind: 'error' });
      return;
    }
    await finishClose({ skipFlush: true, revealList: true, toastMessage: '已删除冲突副本' });
  }

  // --- Missing-project probes (non-blocking; offline keeps project-missing) ---
  async function probeMissingProjects(token) {
    if (!state || state.readOnly || !state.manager || typeof host.probeProject !== 'function') return;
    const wanted = new Set();
    for (const ref of state.manager.getRefs()) {
      if (!ref || ref.kind !== 'snapshot' || !ref.projectId) continue;
      const view = state.manager.getView(ref.id);
      if (view && view.status === 'project-missing') wanted.add(ref.projectId);
    }
    if (!wanted.size) return;
    let changed = false;
    for (const projectId of wanted) {
      let probe = null;
      try { probe = await host.probeProject(projectId); } catch { probe = null; }
      if (token !== seq || !state || !state.manager) return;
      const status = probe && (probe.status === 'not-here' || probe.status === 'deleted') ? probe.status : '';
      if (!status) continue;
      if (state.manager.setProjectStatus(projectId, status)) changed = true;
    }
    if (changed && token === seq && state && state.adapter) state.adapter.refreshRefs();
  }

  // --- Pin / duplicate / export / trash ---

  async function togglePin() {
    if (!state || state.readOnly || state.conflict || state.draft) return;
    const noteId = state.noteId;
    const next = !(Number(state.pinnedAt) > 0);
    let updated = null;
    try {
      updated = await setNotePinned(store, noteId, next);
    } catch (error) {
      toast(`置顶失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    if (state && state.noteId === noteId) {
      state.pinnedAt = Number(updated && updated.pinnedAt) || 0;
    }
    toast(next ? '已置顶' : '已取消置顶', { kind: 'info' });
    if (typeof onLibraryChanged === 'function') onLibraryChanged();
  }
  async function duplicateCurrentNote() {
    if (!state || state.readOnly || !state.noteStore) return;
    if (state.draft) {
      toast('草稿返回保存后才能复制', { kind: 'info' });
      return;
    }
    const token = seq;
    const saved = await state.noteStore.flush();
    if (!saved || token !== seq || !state) return;
    const rec = await store.loadNote(state.noteId);
    if (!rec) return;
    let doc;
    try {
      doc = JSON.parse(rec.doc);
    } catch {
      toast('笔记数据无法解析，复制失败', { kind: 'error' });
      return;
    }
    const now = Date.now();
    const refMap = new Map();
    const newRefs = (doc.refs || []).map((ref) => {
      const id = crypto.randomUUID();
      refMap.set(refKey(ref.id), id);
      return { ...ref, id };
    });
    const newBlocks = (doc.blocks || []).map((block) => {
      const copy = { ...block, id: crypto.randomUUID() };
      if (block && typeof block.ref === 'string' && refMap.has(refKey(block.ref))) {
        copy.ref = refMap.get(refKey(block.ref));
      }
      return copy;
    });
    const baseTitle = (doc.title || '').trim();
    const nextDoc = {
      ...doc,
      id: crypto.randomUUID(),
      title: baseTitle ? `${baseTitle} 副本` : '未命名笔记 副本',
      revision: 1,
      createdAt: now,
      updatedAt: now,
      blocks: newBlocks.length ? newBlocks : [{ id: crypto.randomUUID(), type: 'text', runs: [] }],
      refs: newRefs,
    };
    let normalized;
    try {
      normalized = normalize(JSON.stringify(nextDoc));
    } catch (error) {
      toast((error && error.message) || '复制失败', { kind: 'error' });
      return;
    }
    const outDoc = JSON.parse(normalized.json);
    const record = {
      id: outDoc.id,
      title: outDoc.title,
      excerpt: deriveExcerpt(outDoc),
      fallbackTitle: deriveFallbackTitle(outDoc),
      createdAt: outDoc.createdAt,
      updatedAt: outDoc.updatedAt,
      refs: outDoc.refs,
      doc: normalized.json,
    };
    try {
      await store.saveNote(record, null);
    } catch (error) {
      toast((error && error.message) || '复制失败', { kind: 'error' });
      return;
    }
    const pairs = [];
    for (const newRef of outDoc.refs || []) {
      const oldId = [...refMap.entries()].find(([, nid]) => nid === newRef.id)?.[0];
      if (oldId) pairs.push({ fromRefId: oldId, toRefId: newRef.id, toRef: newRef });
    }
    await copySnapshotCache(store, outDoc.id, pairs);
    toast('已复制笔记', { kind: 'info' });
    if (typeof onLibraryChanged === 'function') onLibraryChanged();
  }

  async function exportCurrentNote() {
    if (!state || !state.noteStore) return;
    const saved = await state.noteStore.flush();
    if (!saved) return;
    let doc;
    let exportId = state.noteId;
    if (state.draft) {
      const draft = await store.loadNoteDraft(state.noteId);
      let source = draft && typeof draft.doc === 'string' ? draft.doc : null;
      if (!source && state.adapter) source = JSON.stringify(state.adapter.getDoc());
      if (!source) return;
      try {
        doc = JSON.parse(normalize(source).json);
      } catch {
        toast('草稿数据无法解析，导出失败', { kind: 'error' });
        return;
      }
    } else {
      const rec = await store.loadNote(state.noteId);
      if (!rec) return;
      try {
        doc = JSON.parse(rec.doc);
      } catch {
        toast('笔记数据无法解析，导出失败', { kind: 'error' });
        return;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(doc, null, 2));
    let ok = false;
    try {
      ok = await host.saveBytes(bytes, `${exportId}.json`, 'application/json');
    } catch {
      ok = false;
    }
    if (ok) toast('已导出本笔记 JSON', { kind: 'info' });
    else toast('导出失败或已取消', { kind: 'error' });
  }

  function lossNotice(losses) {
    const summary = summarizeMarkdownLosses(losses);
    if (!summary.total) return '';
    const tail = summary.messages.length ? `（${summary.messages.slice(0, 2).join('；')}）` : '';
    return `；${summary.total} 项内容已降级${tail}`;
  }

  async function exportMarkdownCurrent(includeImages) {
    if (!state || !state.noteStore) return;
    const saved = await state.noteStore.flush();
    if (!saved) return;
    let doc;
    if (state.draft) {
      const draft = await store.loadNoteDraft(state.noteId);
      let source = draft && typeof draft.doc === 'string' ? draft.doc : null;
      if (!source && state.adapter) source = JSON.stringify(state.adapter.getDoc());
      if (!source) return;
      try {
        doc = JSON.parse(normalize(source).json);
      } catch {
        toast('草稿数据无法解析，导出失败', { kind: 'error' });
        return;
      }
    } else {
      const rec = await store.loadNote(state.noteId);
      if (!rec) return;
      try {
        doc = JSON.parse(rec.doc);
      } catch {
        toast('笔记数据无法解析，导出失败', { kind: 'error' });
        return;
      }
    }
    if (!includeImages) {
      const { markdown, losses } = exportNoteMarkdown(doc);
      const bytes = new TextEncoder().encode(markdown);
      let ok = false;
      try {
        ok = await host.saveBytes(bytes, markdownFileName(doc), 'text/markdown');
      } catch {
        ok = false;
      }
      if (ok) toast(`已导出 Markdown${lossNotice(losses)}`, { kind: 'info' });
      else toast('导出失败或已取消', { kind: 'error' });
      return;
    }
    if (!host || typeof host.zipStore !== 'function') {
      toast('当前环境不支持导出 ZIP 压缩包', { kind: 'error' });
      return;
    }
    let pkg;
    try {
      pkg = await buildMarkdownPackage([doc], { store, storeZip: host.zipStore });
    } catch (error) {
      toast((error && error.message) || '导出失败', { kind: 'error' });
      return;
    }
    let ok = false;
    try {
      ok = await host.saveBytes(pkg.bytes, `${markdownBaseName(doc)}.zip`, 'application/zip');
    } catch {
      ok = false;
    }
    if (ok) toast(`已导出 Markdown 压缩包${lossNotice(pkg.losses)}`, { kind: 'info' });
    else toast('导出失败或已取消', { kind: 'error' });
  }

  async function deleteCurrentNote() {
    if (!state || state.readOnly) return;
    if (state.draft) {
      const okDraft = await host.confirm({
        title: '丢弃草稿',
        message: '丢弃这篇尚未保存的草稿？',
        confirmLabel: '丢弃',
        danger: true,
      });
      if (!okDraft || !state) return;
      const draftId = state.noteId;
      await discardDraftStorage(draftId);
      await finishClose({ skipFlush: true, revealList: true, toastMessage: '已丢弃草稿' });
      return;
    }
    const titleText = (state.noteStore.getMeta().title || '').trim() || '未命名笔记';
    const ok = await host.confirm({
      title: '移入回收站',
      message: `将「${titleText}」移入回收站？保留 30 天，可随时恢复。`,
      confirmLabel: '移入回收站',
      danger: true,
    });
    if (!ok || !state) return;
    // Flush the latest content first so the trashed copy is never stale, then
    // stop the save queue before flipping the local record metadata.
    if (state.noteStore) {
      const saved = await state.noteStore.flush();
      if (!saved) {
        toast('笔记尚未保存，未移入回收站', { kind: 'error' });
        return;
      }
    }
    if (!state) return;
    const noteId = state.noteId;
    try {
      await moveNoteToTrash(store, noteId);
    } catch (error) {
      toast(`移入回收站失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    await finishClose({ skipFlush: true, revealList: true, toastMessage: '已移入回收站' });
  }

  // --- Read-only fallback ---
  function renderReadonly(doc, record) {
    dom.title.value = doc.title || '';
    dom.title.disabled = true;
    dom.readonlyTip.hidden = false;
    dom.more.disabled = true;
    dom.editorWrap.hidden = false;
    dom.editorScroll.hidden = true;
    dom.readonlyView.hidden = false;
    dom.readonlyView.replaceChildren();
    for (const block of doc.blocks || []) {
      if (!block) continue;
      if (Array.isArray(block.runs)) {
        const text = block.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('');
        const p = el('p', 'notes-readonly-p', text);
        dom.readonlyView.appendChild(p);
      } else if (block.type === 'text' && typeof block.text === 'string') {
        const p = el('p', 'notes-readonly-p', block.text);
        dom.readonlyView.appendChild(p);
      } else if (block.type === 'code' && typeof block.text === 'string') {
        const p = el('p', 'notes-readonly-p', block.text);
        dom.readonlyView.appendChild(p);
      } else if (block.type === 'divider') {
        const p = el('p', 'notes-readonly-ref', '[分割线]');
        dom.readonlyView.appendChild(p);
      } else if (block.type === 'snapshot') {
        const p = el('p', 'notes-readonly-ref', '[快照引用]');
        dom.readonlyView.appendChild(p);
      } else if (block.type === 'image') {
        const p = el('p', 'notes-readonly-ref', '[图片]');
        dom.readonlyView.appendChild(p);
      } else {
        const p = el('p', 'notes-readonly-ref', `[不支持的块：${block.type || '未知'}]`);
        dom.readonlyView.appendChild(p);
      }
    }
    paintStatus({ status: 'saved', error: null, meta: state ? state.noteStore?.getMeta() : null });
    const isConflict = Boolean(record && record.conflict);
    dom.readonlyTip.textContent = isConflict ? '只读：冲突副本' : '只读：此笔记由更新版本创建';
    dom.conflictBar.hidden = !isConflict;
    dom.status.textContent = isConflict ? '冲突副本' : '只读';
    dom.status.dataset.state = isConflict ? 'conflict' : 'readonly';
    if (isConflict) {
      const token = seq;
      const conflictId = record.id;
      dom.conflictDiff.textContent = '正在与当前版比较差异…';
      dom.conflictDiff.dataset.state = 'comparing';
      void (async () => {
        let summary = null;
        try {
          const mainId = record.conflictOf || doc.id;
          if (mainId) {
            const main = await store.loadNote(mainId);
            if (main && typeof main.doc === 'string') {
              let mainDoc = null;
              try { mainDoc = normalize(main.doc); } catch { mainDoc = null; }
              const parsedMain = mainDoc ? JSON.parse(mainDoc.json) : JSON.parse(main.doc);
              summary = summarizeNoteDiff(parsedMain, doc);
            }
          }
        } catch {
          summary = null;
        }
        if (token !== seq || !dom || !state || state.noteId !== conflictId) return;
        if (!summary) {
          dom.conflictDiff.textContent = '无法读取当前版，差异摘要不可用';
          dom.conflictDiff.dataset.state = 'unknown';
          return;
        }
        dom.conflictDiff.dataset.state = summary.identical ? 'same' : 'diff';
        dom.conflictDiff.textContent = summary.summaryText;
        dom.conflictDiff.title = summary.lines.map((line) => line.text).join('\n');
      })();
    }
  }

  // --- Open / close ---
  async function mount(noteId, record, doc, normalized, { draft = false, mySeq }) {
    buildDom();
    if (chip) chip.hidden = true;
    dom.moreMenu.hidden = true;
    dom.more.setAttribute('aria-expanded', 'false');
    closeBlockMenu();
    hideTools();
    if (formatUI) {
      formatUI.updateFormatState({});
      formatUI.setOpen(true, { readOnly: Boolean(normalized.readOnly || record.conflict) });
      formatUI.setContext({ touch: touchMode, composing: false });
    }
    dom.title.disabled = false;
    dom.more.disabled = false;
    dom.readonlyTip.hidden = true;
    dom.readonlyView.hidden = true;
    dom.readonlyView.replaceChildren();
    dom.conflictBar.hidden = true;
    dom.editorScroll.hidden = false;
    dom.imageInput.value = '';
    dom.title.value = doc.title || '';
    imageAnchorBlockId = null;

    const isConflict = !draft && Boolean(record.conflict);
    state = {
      open: true,
      noteId: isConflict ? record.id : doc.id,
      record,
      doc,
      draft: Boolean(draft),
      draftId: draft ? doc.id : null,
      readOnly: Boolean(!draft && (normalized.readOnly || isConflict)),
      conflict: isConflict,
      pinnedAt: Number(!draft && record.pinnedAt) || 0,
      manager: null,
      assets: new Map(),
      assetUrls: [],
      assetInflight: new Set(),
      refArchive: new Map(),
      adoptQueued: false,
      noteStore: null,
      adapter: null,
      activeBlockId: null,
      returnedToProject: false,
      overlayUnregister: null,
      mobileFormatActive: false,
      formatSelection: false,
      composing: false,
      viewportInset: 0,
      lastFormat: null,
    };

    if (state.readOnly) {
      renderReadonly(doc, record);
      state.overlayUnregister = host.registerOverlay ? host.registerOverlay({ close: () => close() }) : null;
      layer.hidden = false;
      syncViewportInset();
      return true;
    }

    const manager = createSnapshotManager({
      store,
      host,
      noteId: doc.id,
      renderThumbnail: (ref) => host.renderThumbnail(ref),
    });
    state.manager = manager;
    manager.setRefs(doc.refs || []);
    syncAssetRefs(doc.refs || []);
    await manager.resolveAll();
    if (mySeq !== seq || !state) return false;

    const runtimeHost = {
      getRefs: () => manager.getRefs(),
      getRefView: (refId) => manager.getView(refId),
      loadThumbnail: (refId, cb) => manager.ensureThumbnail(refId, cb),
      getAssetView: (refId) => getAssetView(refId),
      loadAsset: (refId) => loadAsset(refId),
      onPasteImage: (file) => { void insertImageFromFile(file); },
      onChange: () => {
        scheduleAdoptArchivedRefs();
        if (state && state.noteStore) state.noteStore.markDirty();
      },
      onCompositionChange: (active) => {
        if (state) state.composing = Boolean(active);
        if (state && state.noteStore) state.noteStore.setComposing(active);
        if (formatUI) formatUI.setContext({ composing: Boolean(active) });
        if (state && state.adapter) state.adapter.reportActiveBlock();
      },
      onOpenRef: (refId) => { void handleOpenRef(refId); },
      onActiveBlockChange: (blockId, rect) => handleActiveBlock(blockId, rect),
      onFormatStateChange: (fs) => handleFormatState(fs),
      getMeta: () => (state && state.noteStore ? state.noteStore.getMeta() : { id: doc.id, title: doc.title, revision: doc.revision, createdAt: doc.createdAt, updatedAt: record.updatedAt || doc.updatedAt }),
      onPasteTooLarge: () => toast('粘贴内容过大，已取消粘贴', { kind: 'error' }),
      toast: (message, options) => toast(message, options),
    };

    state.noteStore = createNoteStore({
      store,
      normalize,
      host,
      buildDoc: () => (state && state.adapter ? state.adapter.getDoc() : doc),
      initialRecord: record,
      initialDoc: doc,
      readOnly: false,
      draft: Boolean(draft),
      onSaved: handleSaved,
      onStatus: (info) => paintStatus(info),
    });
    paintStatus(state.noteStore.getStatus());

    let editorModule;
    try {
      editorModule = await loadEditor();
    } catch (error) {
      toast('编辑器加载失败', { kind: 'error' });
      await finishClose({ skipFlush: true, revealList: false });
      return false;
    }
    if (mySeq !== seq || !state) return false;

    try {
      state.adapter = await editorModule.createNoteEditor(dom.editorRoot, doc, runtimeHost);
    } catch (error) {
      toast('编辑器初始化失败', { kind: 'error' });
      await finishClose({ skipFlush: true, revealList: false });
      return false;
    }
    if (mySeq !== seq || !state) {
      try { state?.adapter?.destroy?.(); } catch { /* ignore */ }
      return false;
    }
    state.overlayUnregister = host.registerOverlay
      ? host.registerOverlay({ close: () => close() })
      : null;
    // Reveal the editor page only after the Lexical adapter is mounted, so
    // early clicks/typing cannot land on the raw contenteditable root.
    layer.hidden = false;
    syncViewportInset();
    if (vv) syncViewportInset();
    void probeMissingProjects(mySeq);
    return true;
  }

  async function open(noteId) {
    if (!noteId) return false;
    if (state) {
      const closed = await close();
      if (!closed) return false;
    }
    if (!layer) {
      toast('笔记页面容器缺失', { kind: 'error' });
      return false;
    }
    const mySeq = ++seq;
    let record;
    try {
      record = await store.loadNote(noteId);
    } catch (error) {
      toast((error && error.message) || '无法读取笔记', { kind: 'error' });
      return false;
    }
    if (!record || !record.doc) {
      toast('笔记不存在或已删除', { kind: 'error' });
      return false;
    }
    let normalized;
    try {
      normalized = normalize(record.doc);
    } catch (error) {
      toast((error && error.message) || '笔记数据损坏，无法打开', { kind: 'error' });
      return false;
    }
    if (mySeq !== seq) return false;
    let doc;
    try {
      doc = JSON.parse(normalized.json);
    } catch {
      toast('笔记数据损坏，无法打开', { kind: 'error' });
      return false;
    }
    return mount(noteId, record, doc, normalized, { draft: false, mySeq });
  }

  async function openDraft(draftOrId) {
    if (!draftOrId) return false;
    if (state) {
      const closed = await close();
      if (!closed) return false;
    }
    if (!layer) {
      toast('笔记页面容器缺失', { kind: 'error' });
      return false;
    }
    const mySeq = ++seq;
    let draft = draftOrId;
    if (typeof draftOrId === 'string') {
      try {
        draft = await store.loadNoteDraft(draftOrId);
      } catch (error) {
        toast((error && error.message) || '无法读取草稿', { kind: 'error' });
        return false;
      }
    }
    if (!draft || (typeof draft.doc !== 'string' && typeof draft.json !== 'string')) {
      toast('草稿不存在或已丢弃', { kind: 'error' });
      return false;
    }
    const source = typeof draft.json === 'string' ? draft.json : draft.doc;
    let normalized;
    try {
      normalized = normalize(source);
    } catch (error) {
      toast((error && error.message) || '草稿数据损坏，无法打开', { kind: 'error' });
      return false;
    }
    if (normalized.readOnly) {
      toast('草稿版本不受支持，无法打开', { kind: 'error' });
      return false;
    }
    let doc;
    try {
      doc = JSON.parse(normalized.json);
    } catch {
      toast('草稿数据损坏，无法打开', { kind: 'error' });
      return false;
    }
    if (mySeq !== seq) return false;
    const record = {
      id: draft.id || doc.id,
      title: doc.title,
      createdAt: Number(draft.createdAt ?? doc.createdAt) || Date.now(),
      updatedAt: Number(draft.updatedAt ?? doc.updatedAt) || Date.now(),
      doc: normalized.json,
    };
    return mount(record.id, record, doc, normalized, { draft: true, mySeq });
  }

  async function discardDraftStorage(noteId) {
    if (!noteId) return;
    try { await store.removeNoteDraft?.(noteId); } catch { /* best effort */ }
    try { await store.removeNoteSnapshotsByNote?.(noteId); } catch { /* best effort */ }
  }

  async function finalizeDraft(current) {
    let liveDoc = null;
    try { liveDoc = current.adapter ? current.adapter.getDoc() : null; } catch { liveDoc = null; }
    if (!liveDoc) liveDoc = current.doc;
    if (current.noteStore) {
      const meta = current.noteStore.getMeta();
      liveDoc = { ...liveDoc, title: meta.title };
    }
    if (!hasEffectiveContent(liveDoc)) {
      await discardDraftStorage(current.noteId);
      return true;
    }
    let built;
    try {
      built = buildCommittedNoteRecord(liveDoc, normalize, Date.now());
    } catch (error) {
      toast((error && error.message) || '笔记校验失败', { kind: 'error' });
      return false;
    }
    try {
      await store.saveNote(built.record, 'absent');
    } catch (error) {
      toast(`保存失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return false;
    }
    try { await store.removeNoteDraft?.(current.noteId); } catch { /* best effort */ }
    return true;
  }

  function flush() {
    if (!state || !state.noteStore) return Promise.resolve(true);
    return state.noteStore.flush();
  }

  async function finishClose({ skipFlush = false, revealList = false, toastMessage = '' } = {}) {
    const current = state;
    if (!current) return true;
    let abandoned = false;
    if (!skipFlush && current.noteStore) {
      const ok = await current.noteStore.flush();
      if (!ok) {
        const abandon = await host.confirm({
          title: '改动尚未保存',
          message: '当前笔记还没有保存成功，关闭将丢失本次未保存的修改。',
          confirmLabel: '放弃修改并关闭',
          danger: true,
        });
        if (!abandon) return false;
        abandoned = true;
      }
    }
    // State may have changed while waiting for flush/confirm.
    if (state !== current) return false;
    if (current.draft && !skipFlush) {
      if (abandoned) {
        await discardDraftStorage(current.noteId);
      } else {
        const done = await finalizeDraft(current);
        if (!done) return false;
      }
      if (state !== current) return false;
    }
    discardAssetUrls();
    state = null;
    seq += 1;
    try { current.adapter?.destroy?.(); } catch { /* ignore */ }
    try { current.noteStore?.dispose?.(); } catch { /* ignore */ }
    try { current.manager?.dispose?.(); } catch { /* ignore */ }
    try { current.overlayUnregister?.(); } catch { /* ignore */ }
    if (chip) chip.hidden = true;
    if (formatUI) formatUI.setOpen(false);
    if (dom) {
      hideTools();
      closeMoreMenu();
      closeBlockMenu();
      dom.editorRoot.replaceChildren();
      dom.title.value = '';
      dom.title.disabled = false;
      dom.more.disabled = false;
      dom.readonlyTip.hidden = true;
      dom.readonlyView.replaceChildren();
      dom.readonlyView.hidden = true;
      dom.conflictBar.hidden = true;
      dom.editorScroll.hidden = false;
      dom.editorWrap.hidden = false;
      dom.status.textContent = '已保存';
      dom.status.dataset.state = 'saved';
    }
    layer.hidden = true;
    scheduleGc(0);
    if (toastMessage) toast(toastMessage, { kind: 'info' });
    if (typeof onLibraryChanged === 'function') onLibraryChanged();
    if (revealList && typeof onClosed === 'function') onClosed();
    return true;
  }

  function close() {
    if (closing) return closing;
    closing = (async () => {
      try {
        return await finishClose({ skipFlush: false, revealList: true });
      } finally {
        closing = null;
      }
    })();
    return closing;
  }

  return {
    open,
    openDraft,
    close,
    flush,
    isOpen: () => Boolean(state && state.open),
    getNoteId: () => (state ? state.noteId : null),
    insertCanvasSnapshot: (kind = 'frame') => insertSnapshotKind(kind),
    refocus: () => { if (state && state.adapter) state.adapter.refocus(); },
    syncDirtyIds: () => {
      if (!state || state.draft || state.readOnly || state.conflict || !state.noteStore) return [];
      const dirty = state.noteStore.isDirty() || state.noteStore.isSaving();
      return dirty ? [state.noteId] : [];
    },
  };
}