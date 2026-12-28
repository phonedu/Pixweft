// Edit layer: the ONLY module allowed to import the Lexical vendor bundle.
// It owns the DOM editor, block ids (NodeState `pid`) and plain-text export.
// Host capabilities arrive via the injected runtime (no host shell imports).

import {
  createEditor,
  registerRichText,
  registerHistory,
  createEmptyHistoryState,
  createState,
  $getState,
  $setState,
  $getRoot,
  $getSelection,
  $setSelection,
  $isRangeSelection,
  $isNodeSelection,
  $isParagraphNode,
  $isTextNode,
  $isLineBreakNode,
  $isElementNode,
  $getNodeByKey,
  $nodesOfType,
  $createParagraphNode,
  $createTextNode,
  $createLineBreakNode,
  $createRangeSelection,
  $createPoint,
  $createNodeSelection,
  HISTORIC_TAG,
  PASTE_COMMAND,
  FORMAT_TEXT_COMMAND,
  UNDO_COMMAND,
  REDO_COMMAND,
  CLEAR_HISTORY_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  COMMAND_PRIORITY_HIGH,
  DecoratorNode,
  ParagraphNode,
} from '../vendor/lexical.mjs';

const pidState = createState('pid', {
  parse: (value) => (typeof value === 'string' ? value : ''),
});

const PASTE_SOFT_LIMIT = 256 * 1024;
const SNAPSHOT_MARKER = 'pixweft-snapshot';

let runtime = null;

function newId() {
  return crypto.randomUUID();
}

function $pid(node) {
  if (!node) return '';
  return $getState(node, pidState) || '';
}

function $setPid(node, pid) {
  $setState(node, pidState, pid || '');
  return node;
}

function statusText(status) {
  switch (status) {
    case 'ok': return '可用';
    case 'stale': return '已过期·尺寸已变';
    case 'missing': return '目标缺失';
    case 'project-missing': return '工程不在本机';
    case 'not-here': return '未在此设备';
    case 'deleted': return '已删除';
    case 'unsupported': return '不支持的引用';
    default: return '检查中';
  }
}

function buildSnapshotCard(refId, blockId = '') {
  const host = runtime;
  const refs = host && typeof host.getRefs === 'function' ? host.getRefs() : [];
  const want = typeof refId === "string" ? refId.toLowerCase() : "";
  const ref = refs.find((item) => item && typeof item.id === "string" && item.id.toLowerCase() === want) || null;
  const view = host && typeof host.getRefView === 'function' ? host.getRefView(refId) : null;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'notes-ref-card';
  btn.dataset.refId = refId || '';
  btn.dataset.blockId = blockId || '';
  btn.setAttribute('contenteditable', 'false');

  if (!ref) {
    const status = 'missing';
    btn.dataset.status = status;
    btn.setAttribute('aria-label', '快照引用缺失 · 目标缺失');
    const text = document.createElement('span');
    text.className = 'notes-ref-text';
    const name = document.createElement('span');
    name.className = 'notes-ref-name';
    name.textContent = '快照引用缺失';
    const sub = document.createElement('span');
    sub.className = 'notes-ref-sub';
    sub.textContent = '引用记录不存在';
    text.append(name, sub);
    btn.appendChild(text);
    btn.addEventListener('mousedown', (event) => event.preventDefault());
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    return btn;
  }

  const status = view && view.status ? view.status : (ref.kind === 'snapshot' ? 'pending' : 'unsupported');
  btn.dataset.status = status;
  btn.dataset.kind = ref.kind || '';

  const labelSnapshot = typeof ref.labelSnapshot === 'string' ? ref.labelSnapshot : '';
  const currentName = view && typeof view.currentName === 'string' ? view.currentName : '';
  const displayName = currentName || labelSnapshot || '未命名工程';
  const renamed = Boolean(view && view.renamed && currentName && labelSnapshot && currentName !== labelSnapshot);

  const frameIndex = view && Number.isInteger(view.frameIndex)
    ? view.frameIndex
    : (Number.isInteger(ref.frameIndex) ? ref.frameIndex : 0);
  const frameText = `第 ${frameIndex + 1} 帧`;
  let subtitle = '';
  if (status === 'missing') subtitle = ref.layerId ? '帧 / 层不存在' : '帧不存在';
  else if (status === 'project-missing') subtitle = '工程不在本机';
  else if (status === 'not-here') subtitle = '未在此设备';
  else if (status === 'deleted') subtitle = '工程已删除';
  else if (status === 'unsupported') subtitle = '此版本不支持该引用类型';
  else if (status === 'pending') subtitle = '检查中…';
  else {
    const nowDims = status === 'stale' && view && view.canvasW && view.canvasH
      ? `（现 ${view.canvasW}×${view.canvasH}）`
      : '';
    subtitle = `${ref.canvasW} × ${ref.canvasH} · ${frameText}${ref.layerId ? ' · 图层' : ''}${nowDims}`;
  }

  const nameText = renamed ? `${currentName}（原名：${labelSnapshot}）` : displayName;
  const aria = `${nameText} · ${status === 'missing' ? subtitle : frameText} · ${statusText(status)}`;
  btn.setAttribute('aria-label', aria);
  btn.setAttribute('title', aria);

  const thumb = document.createElement('span');
  thumb.className = 'notes-ref-thumb';
  const img = document.createElement('img');
  img.alt = '';
  img.hidden = true;
  img.decoding = 'async';
  thumb.appendChild(img);

  const text = document.createElement('span');
  text.className = 'notes-ref-text';
  const nameRow = document.createElement('span');
  nameRow.className = 'notes-ref-name-row';
  const name = document.createElement('span');
  name.className = 'notes-ref-name';
  name.textContent = nameText;
  nameRow.appendChild(name);
  if (renamed) {
    const tag = document.createElement('span');
    tag.className = 'notes-ref-renamed';
    tag.textContent = '已改名';
    nameRow.appendChild(tag);
  }
  const sub = document.createElement('span');
  sub.className = 'notes-ref-sub';
  sub.textContent = subtitle;
  text.append(nameRow, sub);

  const badge = document.createElement('span');
  badge.className = 'notes-ref-badge';
  badge.dataset.status = status;
  badge.textContent = statusText(status);

  btn.append(thumb, text, badge);

  btn.addEventListener('mousedown', (event) => {
    // Keep the editor selection/focus intact before opening the project.
    event.preventDefault();
  });
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (runtime && typeof runtime.onOpenRef === 'function') runtime.onOpenRef(refId);
  });
  btn.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      if (runtime && typeof runtime.onOpenRef === 'function') runtime.onOpenRef(refId);
    }
  });

  if (status === 'ok' || status === 'stale') {
    if (runtime && typeof runtime.loadThumbnail === 'function') {
      runtime.loadThumbnail(refId, (dataUrl) => {
        if (!btn.isConnected || !dataUrl) return;
        img.src = dataUrl;
        img.hidden = false;
        thumb.classList.add('has-thumb');
      });
    }
  }

  return btn;
}

class SnapshotNode extends DecoratorNode {
  $config() {
    return this.config('pixweft-snapshot', {
      extends: DecoratorNode,
      inline: false,
    });
  }

  static getType() {
    return 'pixweft-snapshot';
  }

  static clone(node) {
    return new SnapshotNode(node.__refId, node.__key);
  }

  static importJSON(serialized) {
    return new SnapshotNode(typeof serialized.refId === 'string' ? serialized.refId : '');
  }

  constructor(refId, key) {
    super(key);
    this.__refId = typeof refId === 'string' ? refId : '';
  }

  exportJSON() {
    return {
      type: 'pixweft-snapshot',
      version: 1,
      refId: this.__refId,
    };
  }

  createDOM() {
    const dom = document.createElement('div');
    dom.className = 'notes-snapshot-block';
    dom.setAttribute('contenteditable', 'false');
    return dom;
  }

  updateDOM() {
    return false;
  }

  isInline() {
    return false;
  }

  isKeyboardSelectable() {
    return true;
  }

  getTextContent() {
    return '[快照]';
  }

  decorate() {
    const node = this.getLatest ? this.getLatest() : this;
    return buildSnapshotCard(this.__refId, $pid(node));
  }

  getRefId() {
    return this.getLatest().__refId;
  }
}

class UnsupportedNode extends DecoratorNode {
  $config() {
    return this.config('pixweft-unsupported', {
      extends: DecoratorNode,
      inline: false,
    });
  }

  static getType() {
    return 'pixweft-unsupported';
  }

  static clone(node) {
    return new UnsupportedNode(node.__raw, node.__key);
  }

  static importJSON(serialized) {
    const raw = serialized && serialized.raw && typeof serialized.raw === 'object'
      ? serialized.raw
      : { type: 'unknown' };
    return new UnsupportedNode(raw);
  }

  constructor(raw, key) {
    super(key);
    this.__raw = raw && typeof raw === 'object' ? JSON.parse(JSON.stringify(raw)) : { type: 'unknown' };
  }

  exportJSON() {
    return { type: 'pixweft-unsupported', version: 1, raw: this.__raw };
  }

  createDOM() {
    const dom = document.createElement('div');
    dom.className = 'notes-unsupported-block';
    dom.setAttribute('contenteditable', 'false');
    return dom;
  }

  updateDOM() {
    return false;
  }

  isInline() {
    return false;
  }

  isKeyboardSelectable() {
    return true;
  }

  getTextContent() {
    return '[不支持的块]';
  }

  getRaw() {
    return this.getLatest().__raw;
  }

  decorate() {
    const el = document.createElement('div');
    el.className = 'notes-unsupported-block-inner';
    el.setAttribute('contenteditable', 'false');
    el.setAttribute('role', 'note');
    const rawType = this.__raw && typeof this.__raw.type === 'string' ? this.__raw.type : '未知类型';
    el.textContent = `不支持的块（${rawType}）`;
    el.setAttribute('aria-label', `不支持的块：${rawType}`);
    return el;
  }
}

function collectText(node, out) {
  if ($isTextNode(node)) {
    out.push(node.getTextContent());
    return;
  }
  if ($isLineBreakNode(node)) {
    out.push('\n');
    return;
  }
  if ($isElementNode(node)) {
    for (const child of node.getChildren()) collectText(child, out);
    return;
  }
  if (typeof node.getTextContent === 'function') {
    const text = node.getTextContent();
    if (typeof text === 'string' && text && text !== '[快照]' && text !== '[不支持的块]') out.push(text);
  }
}

function $findBlockByPid(root, blockId) {
  if (!blockId) return null;
  for (const child of root.getChildren()) {
    if ($pid(child) === blockId) return child;
  }
  return null;
}

function $hydrateDoc(root, doc, extras = null) {
  // Remove existing children.
  if (extras instanceof Map) extras.clear();
  for (const child of root.getChildren()) child.remove();
  const blocks = Array.isArray(doc && doc.blocks) && doc.blocks.length
    ? doc.blocks
    : [{ id: newId(), type: 'text', runs: [] }];
  const seenPids = new Set();
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    let pid = typeof block.id === 'string' && block.id ? block.id : '';
    if (!pid || seenPids.has(pid)) pid = newId();
    seenPids.add(pid);
    if (block.type === 'text') {
      // Keep unknown fields on known blocks so a save writes them back.
      if (extras instanceof Map) {
        const extra = {};
        const known = Array.isArray(block.runs) ? ['id', 'type', 'runs'] : ['id', 'type', 'text'];
        for (const key of Object.keys(block)) {
          if (!known.includes(key)) extra[key] = block[key];
        }
        if (Object.keys(extra).length) extras.set(pid, extra);
      }
      const p = $createParagraphNode();
      $setPid(p, pid);
      const text = Array.isArray(block.runs)
        ? block.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('')
        : (typeof block.text === 'string' ? block.text : '');
      const segments = text.split('\n');
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i]) p.append($createTextNode(segments[i]));
        if (i < segments.length - 1) p.append($createLineBreakNode());
      }
      root.append(p);
    } else if (block.type === 'snapshot') {
      if (extras instanceof Map) {
        const extra = {};
        for (const key of Object.keys(block)) {
          if (key !== 'id' && key !== 'type' && key !== 'ref') extra[key] = block[key];
        }
        if (Object.keys(extra).length) extras.set(pid, extra);
      }
      const node = new SnapshotNode(typeof block.ref === 'string' ? block.ref : '');
      $setPid(node, pid);
      root.append(node);
    } else {
      const node = new UnsupportedNode(block);
      $setPid(node, pid);
      root.append(node);
    }
  }
  if (root.getChildrenSize() === 0) {
    const p = $createParagraphNode();
    $setPid(p, newId());
    root.append(p);
  }
}

/**
 * @param {HTMLElement} container
 * @param {object} doc  normalized NoteDoc
 * @param {object} host runtime callbacks:
 *   getRefs(), getRefView(refId), loadThumbnail(refId, cb), onChange(reason),
 *   onOpenRef(refId), onActiveBlockChange(blockId, rect), getMeta(),
 *   onPasteTooLarge(), toast(message)
 */
export async function createNoteEditor(container, doc, host) {
  runtime = host || {};
  const fallbackPids = new Map();
  const blockExtras = new Map();
  const fallbackPidFor = (key) => {
    let id = fallbackPids.get(key);
    if (!id) {
      id = newId();
      fallbackPids.set(key, id);
    }
    return id;
  };

  const editor = createEditor({
    namespace: 'pixweft-notes',
    nodes: [SnapshotNode, UnsupportedNode],
    onError: (error) => {
      // Lexical errors should never silently corrupt the page; surface in console.
      if (typeof console !== 'undefined' && console.error) console.error('[notes]', error);
    },
  });

  registerRichText(editor);
  registerHistory(editor, createEmptyHistoryState(), 500);

  // Every paragraph/snapshot/unsupported node keeps a stable notes block id.
  const ensurePidTransform = (node) => {
    if (!$pid(node)) $setPid(node, newId());
  };
  const unregisterTransforms = [
    editor.registerNodeTransform(ParagraphNode, ensurePidTransform),
    editor.registerNodeTransform(SnapshotNode, ensurePidTransform),
    editor.registerNodeTransform(UnsupportedNode, ensurePidTransform),
  ];

  // Initial hydration must not be undoable or mark the note dirty.
  editor.update(() => {
    $hydrateDoc($getRoot(), doc, blockExtras);
  }, { tag: HISTORIC_TAG, skipTransforms: true, discrete: true });

  editor.setRootElement(container);
  try {
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
  } catch { /* history clear is best-effort */ }

  let composing = false;
  let suppressChange = false;
  let compositionTimer = null;
  let destroyed = false;
  let savedSelection = null;
  let lastActiveBlockId = null;
  let rafId = 0;
  let lastReport = { blockId: null, rect: null };
  let blurTimer = null;

  const emitChange = (reason) => {
    if (destroyed) return;
    if (runtime && typeof runtime.onChange === 'function') runtime.onChange(reason);
  };
  const emitComposition = (active) => {
    if (destroyed) return;
    if (runtime && typeof runtime.onCompositionChange === 'function') runtime.onCompositionChange(active);
  };

  // --- Selection snapshot / restore (for snapshot jump and return) ---
  function rememberSelection() {
    savedSelection = null;
    editor.getEditorState().read(() => {
      const sel = $getSelection();
      if ($isRangeSelection(sel)) {
        savedSelection = {
          kind: 'range',
          anchor: { key: sel.anchor.key, offset: sel.anchor.offset, type: sel.anchor.type },
          focus: { key: sel.focus.key, offset: sel.focus.offset, type: sel.focus.type },
        };
      } else if ($isNodeSelection(sel)) {
        const node = sel.getNodes()[0];
        if (node) {
          savedSelection = { kind: 'node', key: node.getKey() };
        }
      }
    });
    if (lastActiveBlockId) savedSelection = { ...(savedSelection || {}), blockId: lastActiveBlockId };
  }

  function restoreSavedSelection() {
    if (!savedSelection) return false;
    let restored = false;
    const snap = savedSelection;
    editor.update(() => {
      if (snap.kind === 'range') {
        const anchorNode = $getNodeByKey(snap.anchor.key);
        const focusNode = $getNodeByKey(snap.focus.key);
        if (!anchorNode || !focusNode) return;
        try {
          const sel = $createRangeSelection();
          sel.anchor = $createPoint(snap.anchor.key, snap.anchor.offset, snap.anchor.type);
          sel.focus = $createPoint(snap.focus.key, snap.focus.offset, snap.focus.type);
          $setSelection(sel);
          restored = true;
        } catch {
          restored = false;
        }
      } else if (snap.kind === 'node') {
        const node = $getNodeByKey(snap.key);
        if (!node) return;
        const sel = $createNodeSelection();
        sel.add(snap.key);
        $setSelection(sel);
        restored = true;
      }
    }, { tag: HISTORIC_TAG, discrete: true });
    return restored;
  }

  function focusBlock(blockId, position = 'end') {
    if (destroyed) return;
    editor.focus();
    let focusDecoratorKey = null;
    editor.update(() => {
      const root = $getRoot();
      let node = $findBlockByPid(root, blockId);
      if (!node) {
        const children = root.getChildren();
        node = position === 'start' ? children[0] || null : children[children.length - 1] || null;
      }
      if (!node) return;
      if ($isParagraphNode(node)) {
        if (position === 'start') node.selectStart();
        else node.selectEnd();
      } else {
        focusDecoratorKey = node.getKey();
      }
    }, { tag: HISTORIC_TAG, discrete: true });
    if (focusDecoratorKey) {
      const wrapper = editor.getElementByKey(focusDecoratorKey);
      const btn = wrapper && wrapper.querySelector('button');
      if (btn) requestAnimationFrame(() => { if (btn.isConnected) btn.focus(); });
    }
    scheduleReportActive();
  }

  function refocus() {
    if (destroyed) return;
    editor.focus();
    if (!restoreSavedSelection()) {
      if (lastActiveBlockId) focusBlock(lastActiveBlockId, 'end');
      else focusBlock(null, 'end');
    }
    scheduleReportActive();
  }

  // Lexical 0.54 stores decorate() results in editor.getDecorators() for the
// framework binding to mount. Vanilla hosts must mount them into the node's
// wrapper DOM themselves after every reconcile.
  function syncDecorators() {
    if (destroyed) return;
    let decorators = null;
    try {
      decorators = editor.getDecorators ? editor.getDecorators() : null;
    } catch {
      decorators = null;
    }
    if (!decorators) return;
    const live = new Set();
    for (const [key, value] of Object.entries(decorators)) {
      if (!value || value.nodeType !== 1) continue;
      live.add(value);
      const host = editor.getElementByKey(key);
      if (!host) continue;
      if (value.parentNode !== host) host.replaceChildren(value);
    }
    const hosts = container.querySelectorAll('[data-lexical-decorator="true"]');
    for (const hostNode of hosts) {
      for (const child of [...hostNode.children]) {
        if (!live.has(child)) child.remove();
      }
    }
  }

  // --- Update listener: dirty marking (IME aware) ---
  const unregisterUpdate = editor.registerUpdateListener(({ tags, dirtyElements, dirtyLeaves }) => {
    if (destroyed) return;
    syncDecorators();
    if (suppressChange || composing) return;
    if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
      scheduleReportActive();
      return;
    }
    emitChange('body');
    scheduleReportActive();
  });

  // --- IME composition ---
  // Capture phase: this must run before Lexical's own bubble listener dispatches
  // COMPOSITION_START_COMMAND (which updates nodes and would otherwise mark the
  // half-composed text dirty before `composing` is set).
  const onCompositionStart = () => {
    composing = true;
    if (compositionTimer) {
      clearTimeout(compositionTimer);
      compositionTimer = null;
    }
    emitComposition(true);
  };
  const onCompositionEnd = () => {
    if (compositionTimer) clearTimeout(compositionTimer);
    compositionTimer = setTimeout(() => {
      compositionTimer = null;
      composing = false;
      if (destroyed) return;
      emitComposition(false);
      emitChange('body');
      scheduleReportActive();
    }, 0);
  };

  // --- Keyboard guards: no rich formatting; browser history not doubled ---
  const onRootKeyDown = (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = (event.key || '').toLowerCase();
      if (key === 'b' || key === 'i' || key === 'u') {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
    if (event.key === 'Escape' && activeNodeSelectionKeys().length) {
      event.preventDefault();
      event.stopPropagation();
      editor.update(() => {
        const sel = $getSelection();
        if ($isNodeSelection(sel)) $setSelection(null);
      }, { tag: HISTORIC_TAG, discrete: true });
      return;
    }
    // Keyboard deletion while a snapshot card is focused (Tab to card, then
    // Delete/Backspace). Enter/Space still opens the target project.
    if (event.key === 'Backspace' || event.key === 'Delete') {
      const card = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('.notes-ref-card')
        : null;
      if (card) {
        event.preventDefault();
        event.stopPropagation();
        const targetBlockId = card.dataset.blockId || '';
        if (targetBlockId) removeBlock(targetBlockId);
        else removeSnapshotByRefId(card.dataset.refId || '');
      }
    }
  };
  function removeSnapshotByRefId(refId) {
    if (!refId) return;
    let blockId = null;
    editor.getEditorState().read(() => {
      const want = refId.toLowerCase();
      const node = $nodesOfType(SnapshotNode).find((item) => (item.getRefId() || "").toLowerCase() === want);
      if (node) blockId = $pid(node) || null;
    });
    if (blockId) removeBlock(blockId);
  }
  const onBeforeInput = (event) => {
    if (event.inputType === 'historyUndo') {
      event.preventDefault();
      event.stopPropagation();
      undo();
    } else if (event.inputType === 'historyRedo') {
      event.preventDefault();
      event.stopPropagation();
      redo();
    }
  };
  container.addEventListener('compositionstart', onCompositionStart, true);
  container.addEventListener('compositionend', onCompositionEnd, true);
  container.addEventListener('keydown', onRootKeyDown, true);
  container.addEventListener('beforeinput', onBeforeInput, true);

  // --- Format/command interception ---
  const cleanups = [
    unregisterUpdate,
    ...unregisterTransforms,
    editor.registerCommand(FORMAT_TEXT_COMMAND, () => true, COMMAND_PRIORITY_HIGH),
    editor.registerCommand(PASTE_COMMAND, (event) => {
      let text = '';
      try {
        const data = event && event.clipboardData ? event.clipboardData : null;
        const lexicalData = data ? data.getData('application/x-lexical-editor') : '';
        if (typeof lexicalData === 'string' && lexicalData.includes(SNAPSHOT_MARKER)) {
          if (runtime && typeof runtime.toast === 'function') {
            runtime.toast('请用「＋」重新插入快照', { kind: 'info' });
          }
          if (event && event.preventDefault) event.preventDefault();
          return true;
        }
        text = data ? (data.getData('text/plain') || '') : '';
      } catch {
        text = '';
      }
      if (event && event.preventDefault) event.preventDefault();
      if (new TextEncoder().encode(text).length > PASTE_SOFT_LIMIT) {
        if (runtime && typeof runtime.onPasteTooLarge === 'function') runtime.onPasteTooLarge();
        return true;
      }
      if (!text) return true;
      const sel = $getSelection();
      if ($isRangeSelection(sel)) {
        sel.insertRawText(text);
      } else if ($isNodeSelection(sel)) {
        const nodes = sel.getNodes();
        const target = nodes[nodes.length - 1];
        if (target && target.getParent()) {
          const p = $createParagraphNode();
          $setPid(p, newId());
          if ($isTextNode(target)) p.append($createTextNode(text));
          else p.append($createTextNode(text));
          const parent = target.getParent();
          if (parent && parent.getType() === 'root') target.insertAfter(p);
          else target.insertAfter(p);
          p.selectStart();
        }
      }
      return true;
    }, COMMAND_PRIORITY_HIGH),
    editor.registerCommand(KEY_BACKSPACE_COMMAND, (event) => {
      const keys = activeNodeSelectionKeys();
      if (!keys.length) return false;
      if (event && event.preventDefault) event.preventDefault();
      deleteSelectedBlocks();
      return true;
    }, COMMAND_PRIORITY_HIGH),
    editor.registerCommand(KEY_DELETE_COMMAND, (event) => {
      const keys = activeNodeSelectionKeys();
      if (!keys.length) return false;
      if (event && event.preventDefault) event.preventDefault();
      deleteSelectedBlocks();
      return true;
    }, COMMAND_PRIORITY_HIGH),
  ];

  function activeNodeSelectionKeys() {
    let keys = [];
    editor.getEditorState().read(() => {
      const sel = $getSelection();
      if (!$isNodeSelection(sel)) return;
      for (const node of sel.getNodes()) {
        if (node instanceof SnapshotNode || node instanceof UnsupportedNode) keys.push(node.getKey());
      }
    });
    return keys;
  }

  function deleteSelectedBlocks() {
    const keys = activeNodeSelectionKeys();
    if (!keys.length) return;
    const removedPids = [];
    editor.update(() => {
      const root = $getRoot();
      for (const child of root.getChildren()) {
        if (keys.includes(child.getKey())) removedPids.push($pid(child));
      }
      for (const key of keys) {
        const node = $getNodeByKey(key);
        if (node && node.getParent() === root) node.remove();
      }
      if (root.getChildrenSize() === 0) {
        const p = $createParagraphNode();
        $setPid(p, newId());
        root.append(p);
        p.selectStart();
      } else {
        const first = root.getFirstChild();
        if ($isParagraphNode(first)) first.selectStart();
        else {
          const p = $createParagraphNode();
          $setPid(p, newId());
          root.append(p);
          p.selectStart();
        }
      }
    }, { discrete: true });
    for (const pid of removedPids) {
      if (pid) editor.getEditorState().read(() => { /* keep API symmetric */ });
    }
    scheduleReportActive();
  }

  // --- Active block tracking for the block tools handle ---
  function readActiveBlock() {
    let blockId = null;
    let rect = null;
    // A focused snapshot card is a real keyboard target (Enter to open,
    // Delete to remove, block menu to refresh): anchor the block tools to it
    // even though the Lexical selection still lives on the previous block.
    const activeEl = document.activeElement;
    const focusedCard = activeEl && container.contains(activeEl) && typeof activeEl.closest === 'function'
      ? activeEl.closest('.notes-ref-card') : null;
    if (focusedCard && (focusedCard.dataset.blockId || focusedCard.dataset.refId)) {
      editor.getEditorState().read(() => {
        let node = focusedCard.dataset.blockId
          ? $findBlockByPid($getRoot(), focusedCard.dataset.blockId)
          : null;
        if (!(node instanceof SnapshotNode)) {
          const want = (focusedCard.dataset.refId || "").toLowerCase();
          node = $nodesOfType(SnapshotNode).find((item) => (item.getRefId() || "").toLowerCase() === want) || null;
        }
        if (!node) return;
        blockId = $pid(node) || null;
        const dom = editor.getElementByKey(node.getKey());
        const r = (dom || focusedCard).getBoundingClientRect();
        rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      });
      if (blockId) return { blockId, rect };
    }
    editor.getEditorState().read(() => {
      const sel = $getSelection();
      let node = null;
      if ($isRangeSelection(sel)) node = sel.anchor.getNode ? sel.anchor.getNode() : $getNodeByKey(sel.anchor.key);
      else if ($isNodeSelection(sel)) node = sel.getNodes()[0] || null;
      if (!node) return;
      let current = node;
      while (current && current.getParent()) {
        if (current.getParent().getType() === 'root') break;
        current = current.getParent();
      }
      if (!current || !current.getParent() || current.getParent().getType() !== 'root') return;
      blockId = $pid(current) || null;
      const key = current.getKey();
      const dom = editor.getElementByKey(key);
      if (dom && typeof dom.getBoundingClientRect === 'function') {
        const r = dom.getBoundingClientRect();
        rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      }
    });
    return { blockId, rect };
  }

  function reportActiveBlock() {
    if (destroyed) return;
    const { blockId, rect } = readActiveBlock();
    if (blockId) lastActiveBlockId = blockId;
    const prevRect = lastReport.rect;
    const sameRect = rect && prevRect
      && Math.abs(rect.left - prevRect.left) < 1
      && Math.abs(rect.top - prevRect.top) < 1
      && Math.abs(rect.width - prevRect.width) < 1
      && Math.abs(rect.height - prevRect.height) < 1;
    if (blockId === lastReport.blockId && (rect === prevRect || sameRect)) return;
    lastReport = { blockId, rect };
    if (runtime && typeof runtime.onActiveBlockChange === 'function') {
      runtime.onActiveBlockChange(blockId, rect);
    }
  }

  function scheduleReportActive() {
    if (destroyed || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      reportActiveBlock();
    });
  }

  const onSelectionChange = () => {
    if (destroyed) return;
    if (document.activeElement === container || container.contains(document.activeElement)) {
      scheduleReportActive();
    }
  };
  const keepsActive = (node) => Boolean(
    node && typeof node.closest === 'function' && node.closest('[data-note-keep-active]')
  );
  const onContainerFocusOut = (event) => {
    if (destroyed) return;
    const next = event.relatedTarget;
    if (next && (container.contains(next) || keepsActive(next))) return;
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (destroyed) return;
      const active = document.activeElement;
      if (active && (container.contains(active) || keepsActive(active))) return;
      lastReport = { blockId: null, rect: null };
      if (runtime && typeof runtime.onActiveBlockChange === 'function') {
        runtime.onActiveBlockChange(null, null);
      }
    }, 0);
  };
  const onContainerFocusIn = () => {
    scheduleReportActive();
  };
  const onViewportChange = () => scheduleReportActive();

  document.addEventListener('selectionchange', onSelectionChange);
  container.addEventListener('focusout', onContainerFocusOut);
  container.addEventListener('focusin', onContainerFocusIn);
  container.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('scroll', onViewportChange, true);

  // --- Public adapter contract ---
  function getDoc() {
    let blocks = [];
    editor.getEditorState().read(() => {
      const root = $getRoot();
      const usedPids = new Set();
      for (const child of root.getChildren()) {
        let pid = $pid(child) || '';
        if (!pid || usedPids.has(pid)) pid = fallbackPidFor(child.getKey());
        usedPids.add(pid);
        if ($isParagraphNode(child)) {
          const parts = [];
          collectText(child, parts);
          const text = parts.join('');
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'text', runs: text ? [{ text }] : [] });
        } else if (child instanceof SnapshotNode) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'snapshot', ref: child.getRefId() });
        } else if (child instanceof UnsupportedNode) {
          const raw = child.getRaw();
          if (raw && typeof raw === 'object') {
            const copy = { ...raw };
            if (typeof raw.id === 'string' && raw.id) copy.id = pid;
            blocks.push(copy);
          } else {
            const text = raw == null ? '' : String(raw);
            blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'text', runs: text ? [{ text }] : [] });
          }
        } else {
          const text = child.getTextContent() || '';
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'text', runs: text ? [{ text }] : [] });
        }
      }
    });
    if (!blocks.length) blocks = [{ id: fallbackPidFor('root'), type: 'text', runs: [] }];
    const meta = runtime && typeof runtime.getMeta === 'function' ? runtime.getMeta() : {};
    return {
      format: 'pixweft-note',
      schemaVersion: 2,
      id: meta.id || '',
      title: meta.title || '',
      revision: meta.revision || 1,
      createdAt: meta.createdAt || 0,
      updatedAt: meta.updatedAt || 0,
      blocks,
      refs: runtime && typeof runtime.getRefs === 'function' ? runtime.getRefs() : [],
    };
  }

  function setDoc(nextDoc) {
    if (destroyed) return;
    savedSelection = null;
    editor.update(() => {
      $hydrateDoc($getRoot(), nextDoc, blockExtras);
    }, { tag: HISTORIC_TAG, skipTransforms: true, discrete: true });
    editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    focusDocStartOrEnd();
  }

  function focusDocStartOrEnd() {
    const doc = getDoc();
    const textBlocks = doc.blocks.filter((b) => b && b.type === 'text');
    const lastText = textBlocks.length ? textBlocks[textBlocks.length - 1] : null;
    if (!lastText) {
      focusBlock(null, 'end');
      return;
    }
    const plain = Array.isArray(lastText.runs)
      ? lastText.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('')
      : '';
    const onlySingleEmpty = doc.blocks.length === 1 && plain === '';
    focusBlock(lastText.id, onlySingleEmpty ? 'start' : 'end');
  }

  function insertSnapshotAfter(blockId, refId) {
    if (destroyed) return;
    let focusPid = null;
    editor.update(() => {
      const root = $getRoot();
      const snap = new SnapshotNode(refId);
      $setPid(snap, newId());
      let target = blockId ? $findBlockByPid(root, blockId) : null;
      if (!target) {
        const children = root.getChildren();
        target = children.length ? children[children.length - 1] : null;
      }
      if (!target) {
        root.append(snap);
      } else {
        target.insertAfter(snap);
      }
      let next = snap.getNextSibling();
      if (!next) {
        const p = $createParagraphNode();
        $setPid(p, newId());
        snap.insertAfter(p);
        next = p;
      }
      if ($isParagraphNode(next)) {
        focusPid = $pid(next);
      } else {
        const p = $createParagraphNode();
        $setPid(p, newId());
        snap.insertAfter(p);
        focusPid = $pid(p);
      }
    }, { discrete: true });
    if (focusPid) focusBlock(focusPid, 'start');
    scheduleReportActive();
  }

  function removeBlock(blockId) {
    if (destroyed || !blockId) return;
    let focusPid = null;
    editor.update(() => {
      const root = $getRoot();
      const node = $findBlockByPid(root, blockId);
      if (!node) return;
      const children = root.getChildren();
      if (children.length <= 1) {
        if ($isParagraphNode(node)) {
          for (const child of node.getChildren()) child.remove();
          node.selectStart();
          focusPid = $pid(node);
          return;
        }
        node.remove();
        const p = $createParagraphNode();
        $setPid(p, newId());
        root.append(p);
        p.selectStart();
        focusPid = $pid(p);
        return;
      }
      const next = node.getNextSibling();
      const prev = node.getPreviousSibling();
      node.remove();
      let target = next && $isParagraphNode(next) ? next : (prev && $isParagraphNode(prev) ? prev : null);
      if (!target) {
        target = $createParagraphNode();
        $setPid(target, newId());
        root.append(target);
      }
      target.selectStart();
      focusPid = $pid(target);
    }, { discrete: true });
    if (focusPid) focusBlock(focusPid, 'start');
    scheduleReportActive();
  }

  function getBlockInfo(blockId) {
    let info = null;
    editor.getEditorState().read(() => {
      const root = $getRoot();
      const node = $findBlockByPid(root, blockId);
      if (!node) return;
      if (node instanceof SnapshotNode) info = { type: 'snapshot', refId: node.getRefId() };
      else if (node instanceof UnsupportedNode) info = { type: 'unsupported' };
      else info = { type: 'text' };
    });
    return info;
  }

  function getLastBlockId() {
    let id = null;
    editor.getEditorState().read(() => {
      const root = $getRoot();
      const children = root.getChildren();
      const last = children[children.length - 1];
      if (last) id = $pid(last) || fallbackPidFor(last.getKey());
    });
    return id;
  }

  function refreshRefs() {
    if (destroyed) return;
    suppressChange = true;
    try {
      editor.update(() => {
        for (const node of $nodesOfType(SnapshotNode)) {
          node.markDirty();
        }
      }, { tag: HISTORIC_TAG, discrete: true });
    } finally {
      suppressChange = false;
    }
    scheduleReportActive();
  }

  function undo() {
    if (destroyed) return;
    editor.dispatchCommand(UNDO_COMMAND, undefined);
    scheduleReportActive();
  }

  function redo() {
    if (destroyed) return;
    editor.dispatchCommand(REDO_COMMAND, undefined);
    scheduleReportActive();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (compositionTimer) clearTimeout(compositionTimer);
    if (blurTimer) clearTimeout(blurTimer);
    compositionTimer = null;
    blurTimer = null;
    document.removeEventListener('selectionchange', onSelectionChange);
    container.removeEventListener('compositionstart', onCompositionStart, true);
    container.removeEventListener('compositionend', onCompositionEnd, true);
    container.removeEventListener('keydown', onRootKeyDown, true);
    container.removeEventListener('beforeinput', onBeforeInput, true);
    container.removeEventListener('focusout', onContainerFocusOut);
    container.removeEventListener('focusin', onContainerFocusIn);
    container.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    for (const cleanup of cleanups) {
      try { if (typeof cleanup === 'function') cleanup(); } catch { /* ignore */ }
    }
    try { editor.setRootElement(null); } catch { /* ignore */ }
    try { editor.dispose ? editor.dispose() : null; } catch { /* ignore */ }
    fallbackPids.clear();
    if (runtime === host) runtime = null;
  }

  // Mount initial decorator cards, then place the caret.
  syncDecorators();
  focusDocStartOrEnd();

  return {
    getDoc,
    setDoc,
    focusBlock,
    insertSnapshotAfter,
    removeBlock,
    getBlockInfo,
    getLastBlockId,
    undo,
    redo,
    refreshRefs,
    rememberSelection,
    refocus,
    reportActiveBlock,
    destroy,
  };
}