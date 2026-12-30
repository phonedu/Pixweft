// Edit layer: the ONLY module allowed to import the Lexical vendor bundle.
// It owns the DOM editor, block ids (NodeState `pid`) and plain-text export.
// Host capabilities arrive via the injected runtime (no host shell imports).

import {
  createEditor,
  registerRichText,
  registerHistory,
  registerList,
  registerCheckList,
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
  HeadingNode,
  $createHeadingNode,
  $isHeadingNode,
  QuoteNode,
  $createQuoteNode,
  $isQuoteNode,
  HorizontalRuleNode,
  $createHorizontalRuleNode,
  $isHorizontalRuleNode,
  ListNode,
  ListItemNode,
  $createListNode,
  $createListItemNode,
  $isListNode,
  $isListItemNode,
  LinkNode,
  $createLinkNode,
  $isLinkNode,
  $toggleLink,
  CodeNode,
  $createCodeNode,
  $isCodeNode,
} from '../vendor/lexical.mjs';

const pidState = createState('pid', {
  parse: (value) => (typeof value === 'string' ? value : ''),
});
const listIndentState = createState('listIndent', {
  parse: (value) => (Number.isInteger(value) && value >= 0 && value <= 5 ? value : 0),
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

function $listIndent(node) {
  if (!node) return 0;
  const value = $getState(node, listIndentState);
  return Number.isInteger(value) ? value : 0;
}

function $setListIndent(node, indent) {
  const value = Number.isInteger(indent) ? Math.max(0, Math.min(5, indent)) : 0;
  $setState(node, listIndentState, value);
  return node;
}

function $runsToInline(parent, runs) {
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.text !== 'string' || !run.text) continue;
    const marks = Array.isArray(run.marks) ? run.marks : [];
    const link = marks.includes('link') && typeof run.href === 'string' && run.href;
    const segments = run.text.split('\n');
    const makeText = (text) => {
      const node = $createTextNode(text);
      if (marks.includes('bold')) node.toggleFormat('bold');
      if (marks.includes('italic')) node.toggleFormat('italic');
      if (marks.includes('strike')) node.toggleFormat('strikethrough');
      if (marks.includes('code')) node.toggleFormat('code');
      return node;
    };
    const appendOne = (target, text) => {
      if (text) target.append(makeText(text));
    };
    for (let i = 0; i < segments.length; i += 1) {
      if (link) {
        const anchor = $createLinkNode(run.href);
        appendOne(anchor, segments[i]);
        if (anchor.getChildrenSize()) parent.append(anchor);
      } else {
        appendOne(parent, segments[i]);
      }
      if (i < segments.length - 1) parent.append($createLineBreakNode());
    }
  }
}

function $marksOfText(node) {
  const marks = [];
  if (node.hasFormat('bold')) marks.push('bold');
  if (node.hasFormat('italic')) marks.push('italic');
  if (node.hasFormat('strikethrough')) marks.push('strike');
  if (node.hasFormat('code')) marks.push('code');
  return marks;
}

function $runsFromInline(parent) {
  const runs = [];
  const push = (text, marks, href) => {
    if (!text) return;
    const last = runs[runs.length - 1];
    const lastMarks = last && Array.isArray(last.marks) ? last.marks : [];
    const sameMarks = last && lastMarks.length === marks.length
      && lastMarks.every((mark, index) => mark === marks[index]);
    if (last && sameMarks && (last.href || null) === (href || null)) {
      last.text += text;
      return;
    }
    const run = { text };
    if (marks.length) run.marks = marks.slice();
    if (href) run.href = href;
    runs.push(run);
  };
  const walk = (node, href) => {
    if ($isTextNode(node)) {
      const marks = $marksOfText(node);
      if (href) marks.push('link');
      push(node.getTextContent(), marks, href);
    } else if ($isLineBreakNode(node)) {
      push('\n', [], null);
    } else if ($isLinkNode(node)) {
      for (const child of node.getChildren()) walk(child, node.getURL());
    } else if ($isElementNode(node)) {
      for (const child of node.getChildren()) walk(child, href);
    }
  };
  for (const child of parent.getChildren()) walk(child, null);
  return runs;
}

function $runsPlainText(runs) {
  return (Array.isArray(runs) ? runs : []).map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('');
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

function buildImageBlock(refId, blockId = '', alt = '') {
  const host = runtime;
  const view = host && typeof host.getAssetView === 'function' ? host.getAssetView(refId) : null;
  const status = view && view.status ? view.status : 'missing';
  const name = view && typeof view.name === 'string' ? view.name : '';
  const label = alt || name || '未命名图片';

  const box = document.createElement('div');
  box.className = 'notes-image-block';
  box.setAttribute('contenteditable', 'false');
  box.setAttribute('role', 'group');
  box.tabIndex = 0;
  box.dataset.refId = refId || '';
  box.dataset.blockId = blockId || '';
  box.dataset.status = status;
  const statusLabel = status === 'ok' ? '可用' : status === 'pending' ? '加载中' : '资源缺失';
  const aria = `图片：${label} · ${statusLabel}`;
  box.setAttribute('aria-label', aria);
  box.setAttribute('title', aria);

  if (status === 'ok' && view && view.url) {
    const img = document.createElement('img');
    img.className = 'notes-image-img';
    img.src = view.url;
    img.alt = label;
    img.decoding = 'async';
    img.addEventListener('error', () => {
      box.dataset.status = 'missing';
      box.replaceChildren(buildImagePlaceholder('图片资源缺失', label));
    });
    box.appendChild(img);
  } else if (status === 'pending') {
    box.appendChild(buildImagePlaceholder('图片加载中…', label));
    if (host && typeof host.loadAsset === 'function') host.loadAsset(refId);
  } else {
    box.appendChild(buildImagePlaceholder('图片资源缺失', label));
  }
  return box;
}

function buildImagePlaceholder(text, label) {
  const ph = document.createElement('div');
  ph.className = 'notes-image-placeholder';
  const title = document.createElement('span');
  title.className = 'notes-image-placeholder-title';
  title.textContent = text;
  ph.appendChild(title);
  if (label) {
    const sub = document.createElement('span');
    sub.className = 'notes-image-placeholder-sub';
    sub.textContent = label;
    ph.appendChild(sub);
  }
  return ph;
}

class ImageNode extends DecoratorNode {
  $config() {
    return this.config('pixweft-image', {
      extends: DecoratorNode,
      inline: false,
    });
  }

  static getType() {
    return 'pixweft-image';
  }

  static clone(node) {
    return new ImageNode(node.__refId, node.__alt, node.__key);
  }

  static importJSON(serialized) {
    return new ImageNode(
      typeof serialized.refId === 'string' ? serialized.refId : '',
      typeof serialized.alt === 'string' ? serialized.alt : '',
    );
  }

  constructor(refId, alt = '', key) {
    super(key);
    this.__refId = typeof refId === 'string' ? refId : '';
    this.__alt = typeof alt === 'string' ? alt : '';
  }

  exportJSON() {
    return {
      type: 'pixweft-image',
      version: 1,
      refId: this.__refId,
      alt: this.__alt,
    };
  }

  createDOM() {
    const dom = document.createElement('div');
    dom.className = 'notes-image-host';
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
    return '[图片]';
  }

  decorate() {
    const node = this.getLatest ? this.getLatest() : this;
    return buildImageBlock(this.__refId, $pid(node), this.__alt);
  }

  getRefId() {
    return this.getLatest().__refId;
  }

  getAlt() {
    return this.getLatest().__alt;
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
    if (typeof text === 'string' && text && text !== '[快照]' && text !== '[图片]' && text !== '[不支持的块]') out.push(text);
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
    const saveExtras = (known) => {
      if (!(extras instanceof Map)) return;
      const extra = {};
      for (const key of Object.keys(block)) {
        if (!known.includes(key)) extra[key] = block[key];
      }
      if (Object.keys(extra).length) extras.set(pid, extra);
    };
    if (block.type === 'text' || (block.type === 'text' && block.text)) {
      const known = Array.isArray(block.runs) ? ['id', 'type', 'runs'] : ['id', 'type', 'text'];
      saveExtras(known);
      const p = $createParagraphNode();
      $setPid(p, pid);
      const runs = Array.isArray(block.runs)
        ? block.runs
        : (typeof block.text === 'string' && block.text ? [{ text: block.text }] : []);
      $runsToInline(p, runs);
      root.append(p);
    } else if (block.type === 'heading') {
      saveExtras(['id', 'type', 'level', 'runs']);
      const level = Number.isInteger(block.level) && block.level >= 1 && block.level <= 6 ? block.level : 1;
      const node = $createHeadingNode(`h${level}`);
      $setPid(node, pid);
      $runsToInline(node, block.runs);
      root.append(node);
    } else if (block.type === 'list' || block.type === 'todo') {
      saveExtras(block.type === 'todo' ? ['id', 'type', 'checked', 'indent', 'runs'] : ['id', 'type', 'ordered', 'indent', 'runs']);
      const listType = block.type === 'todo' ? 'check' : (block.ordered ? 'number' : 'bullet');
      const list = $createListNode(listType);
      $setPid(list, pid);
      $setListIndent(list, Number.isInteger(block.indent) ? block.indent : 0);
      const item = $createListItemNode(undefined, block.type === 'todo' ? Boolean(block.checked) : undefined);
      $setPid(item, pid);
      $runsToInline(item, block.runs);
      list.append(item);
      root.append(list);
    } else if (block.type === 'quote') {
      saveExtras(['id', 'type', 'runs']);
      const node = $createQuoteNode();
      $setPid(node, pid);
      $runsToInline(node, block.runs);
      root.append(node);
    } else if (block.type === 'code') {
      saveExtras(['id', 'type', 'language', 'text']);
      const code = $createCodeNode(typeof block.language === 'string' && block.language ? block.language : undefined);
      $setPid(code, pid);
      if (typeof block.text === 'string' && block.text) code.append($createTextNode(block.text));
      root.append(code);
    } else if (block.type === 'divider') {
      saveExtras(['id', 'type']);
      const rule = $createHorizontalRuleNode();
      $setPid(rule, pid);
      root.append(rule);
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
    } else if (block.type === 'image') {
      saveExtras(['id', 'type', 'ref', 'alt']);
      const node = new ImageNode(
        typeof block.ref === 'string' ? block.ref : '',
        typeof block.alt === 'string' ? block.alt : '',
      );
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
    nodes: [
      SnapshotNode,
      ImageNode,
      UnsupportedNode,
      HeadingNode,
      QuoteNode,
      HorizontalRuleNode,
      ListNode,
      ListItemNode,
      CodeNode,
      LinkNode,
    ],
    onError: (error) => {
      // Lexical errors should never silently corrupt the page; surface in console.
      if (typeof console !== 'undefined' && console.error) console.error('[notes]', error);
    },
  });

  registerRichText(editor);
  registerHistory(editor, createEmptyHistoryState(), 500);
  const unregisterList = registerList(editor);
  const unregisterCheckList = registerCheckList(editor);

  // Every block keeps a stable notes block id.
  const ensurePidTransform = (node) => {
    if (!$pid(node)) $setPid(node, newId());
  };
  const unregisterTransforms = [
    editor.registerNodeTransform(ParagraphNode, ensurePidTransform),
    editor.registerNodeTransform(HeadingNode, ensurePidTransform),
    editor.registerNodeTransform(QuoteNode, ensurePidTransform),
    editor.registerNodeTransform(HorizontalRuleNode, ensurePidTransform),
    editor.registerNodeTransform(ListNode, ensurePidTransform),
    editor.registerNodeTransform(ListItemNode, ensurePidTransform),
    editor.registerNodeTransform(CodeNode, ensurePidTransform),
    editor.registerNodeTransform(SnapshotNode, ensurePidTransform),
    editor.registerNodeTransform(ImageNode, ensurePidTransform),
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
  let formatRaf = 0;
  let lastFormatJson = '';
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
      const target = wrapper && (wrapper.querySelector('button') || wrapper.querySelector('.notes-image-block'));
      if (target) requestAnimationFrame(() => { if (target.isConnected) target.focus(); });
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
    scheduleFormatState();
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

  function matchInputRule(text) {
    let match;
    if ((match = /^(#{1,6})$/.exec(text))) return { type: 'heading', attrs: { level: match[1].length } };
    if (/^[-*+]$/.test(text)) return { type: 'list', attrs: { ordered: false } };
    if (/^\d+\.$/.test(text)) return { type: 'list', attrs: { ordered: true } };
    if (/^\[\s?\]$/.test(text)) return { type: 'todo', attrs: { checked: false } };
    if (text === '>') return { type: 'quote', attrs: {} };
    if ((match = /^```([a-zA-Z0-9_+-]*)$/.exec(text))) return { type: 'code', attrs: { language: match[1] } };
    return null;
  }

  function tryMarkdownInputRule() {
    if (destroyed || composing) return false;
    let matched = null;
    let targetPid = '';
    editor.getEditorState().read(() => {
      const sel = $getSelection();
      if (!$isRangeSelection(sel) || !sel.isCollapsed()) return;
      const anchor = sel.anchor.getNode();
      if (!$isTextNode(anchor)) return;
      let top = anchor;
      while (top && top.getParent() && top.getParent().getType() !== 'root') top = top.getParent();
      if (!$isParagraphNode(top)) return;
      if (top.getChildrenSize() !== 1 || top.getFirstChild() !== anchor) return;
      const text = anchor.getTextContent();
      if (sel.anchor.offset !== text.length) return;
      matched = matchInputRule(text);
      if (!matched) return;
      targetPid = $pid(top);
    });
    if (!matched) return false;
    editor.update(() => {
      const top = targetPid ? $findBlockByPid($getRoot(), targetPid) : null;
      if (!$isParagraphNode(top)) return;
      const pidValue = targetPid || newId();
      let replacement;
      let focusItem = null;
      if (matched.type === 'heading') {
        replacement = $createHeadingNode(`h${matched.attrs.level || 1}`);
      } else if (matched.type === 'list' || matched.type === 'todo') {
        const listType = matched.type === 'todo' ? 'check' : (matched.attrs.ordered ? 'number' : 'bullet');
        replacement = $createListNode(listType);
        focusItem = $createListItemNode(undefined, matched.type === 'todo' ? Boolean(matched.attrs.checked) : undefined);
        $setPid(focusItem, pidValue);
        replacement.append(focusItem);
      } else if (matched.type === 'quote') {
        replacement = $createQuoteNode();
      } else if (matched.type === 'code') {
        replacement = $createCodeNode(matched.attrs.language || undefined);
      } else {
        return;
      }
      $setPid(replacement, pidValue);
      top.replace(replacement);
      if (focusItem) focusItem.selectStart();
      else if (replacement.selectStart) replacement.selectStart();
      lastActiveBlockId = pidValue;
    }, { discrete: true });
    scheduleReportActive();
    scheduleFormatState();
    return true;
  }

  // --- Keyboard guards: no rich formatting; browser history not doubled ---
  const onRootKeyDown = (event) => {
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = (event.key || '').toLowerCase();
      let mark = null;
      if (key === 'b') mark = 'bold';
      else if (key === 'i') mark = 'italic';
      else if (key === 'e') mark = 'code';
      else if (key === 's' && event.shiftKey) mark = 'strike';
      if (mark) {
        event.preventDefault();
        event.stopImmediatePropagation();
        formatText(mark);
        return;
      }
      if (key === 'u') {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
    if (event.key === ' ' && !mod && !event.altKey && !event.isComposing && !composing) {
      if (tryMarkdownInputRule()) {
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
        return;
      }
      const imageBlock = event.target && typeof event.target.closest === 'function'
        ? event.target.closest('.notes-image-block')
        : null;
      if (imageBlock && imageBlock.dataset.blockId) {
        event.preventDefault();
        event.stopPropagation();
        removeBlock(imageBlock.dataset.blockId);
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
    unregisterList,
    unregisterCheckList,
    editor.registerCommand(PASTE_COMMAND, (event) => {
      let text = '';
      try {
        const data = event && event.clipboardData ? event.clipboardData : null;
        // Image paste wins over the plain-text fallback: hand the first image
        // file to the page layer, which validates and stores it as an asset.
        let imageFile = null;
        if (data) {
          const items = data.items ? Array.from(data.items) : [];
          for (const item of items) {
            if (item && item.kind === 'file' && typeof item.type === 'string' && item.type.startsWith('image/')) {
              imageFile = item.getAsFile ? item.getAsFile() : null;
              if (imageFile) break;
            }
          }
          if (!imageFile && data.files && data.files.length) {
            for (const file of Array.from(data.files)) {
              if (file && typeof file.type === 'string' && file.type.startsWith('image/')) { imageFile = file; break; }
            }
          }
        }
        if (imageFile) {
          if (event && event.preventDefault) event.preventDefault();
          if (runtime && typeof runtime.onPasteImage === 'function') runtime.onPasteImage(imageFile);
          return true;
        }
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
      text = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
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
        if (node instanceof SnapshotNode || node instanceof ImageNode || node instanceof UnsupportedNode) keys.push(node.getKey());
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
    const focusScope = activeEl && container.contains(activeEl) && typeof activeEl.closest === 'function'
      ? activeEl.closest('.notes-ref-card, .notes-image-block') : null;
    if (focusScope && (focusScope.dataset.blockId || focusScope.dataset.refId)) {
      const focusedCard = focusScope;
      editor.getEditorState().read(() => {
        let node = focusedCard.dataset.blockId
          ? $findBlockByPid($getRoot(), focusedCard.dataset.blockId)
          : null;
        if (node && !(node instanceof SnapshotNode) && !(node instanceof ImageNode)) node = null;
        if (!node && focusedCard.dataset.refId) {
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
      scheduleFormatState();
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
      scheduleFormatState();
    }, 0);
  };
  const onContainerFocusIn = () => {
    scheduleReportActive();
    scheduleFormatState();
  };
  const onViewportChange = () => {
    scheduleReportActive();
    scheduleFormatState();
  };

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
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'text', runs: $runsFromInline(child) });
        } else if ($isHeadingNode(child)) {
          const match = /^h([1-6])$/.exec(child.getTag());
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'heading', level: match ? Number(match[1]) : 1, runs: $runsFromInline(child) });
        } else if ($isQuoteNode(child)) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'quote', runs: $runsFromInline(child) });
        } else if ($isListNode(child)) {
          const listType = child.getListType();
          const indent = $listIndent(child);
          const items = child.getChildren().filter($isListItemNode);
          const listId = pid;
          items.forEach((item, index) => {
            const itemId = index === 0 ? listId : ($pid(item) || fallbackPidFor(item.getKey()));
            const runs = $runsFromInline(item);
            if (listType === 'check') {
              blocks.push({ ...(blockExtras.get(listId) || {}), id: itemId, type: 'todo', checked: Boolean(item.getChecked()), indent, runs });
            } else {
              blocks.push({ ...(blockExtras.get(listId) || {}), id: itemId, type: 'list', ordered: listType === 'number', indent, runs });
            }
          });
          if (!items.length) {
            blocks.push({ ...(blockExtras.get(listId) || {}), id: listId, type: 'list', ordered: listType === 'number', indent, runs: [] });
          }
        } else if ($isCodeNode(child)) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'code', language: child.getLanguage() || '', text: child.getTextContent() || '' });
        } else if ($isHorizontalRuleNode(child)) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'divider' });
        } else if (child instanceof SnapshotNode) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'snapshot', ref: child.getRefId() });
        } else if (child instanceof ImageNode) {
          blocks.push({ ...(blockExtras.get(pid) || {}), id: pid, type: 'image', ref: child.getRefId(), alt: child.getAlt() });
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

  function insertDecoratorAfter(blockId, makeNode) {
    let focusPid = null;
    editor.update(() => {
      const root = $getRoot();
      const targetBlock = makeNode();
      let target = blockId ? $findBlockByPid(root, blockId) : null;
      if (!target) {
        const children = root.getChildren();
        target = children.length ? children[children.length - 1] : null;
      }
      if (!target) {
        root.append(targetBlock);
      } else {
        target.insertAfter(targetBlock);
      }
      let next = targetBlock.getNextSibling();
      if (!$isParagraphNode(next)) {
        const p = $createParagraphNode();
        $setPid(p, newId());
        targetBlock.insertAfter(p);
        next = p;
      }
      focusPid = $pid(next);
    }, { discrete: true });
    if (focusPid) focusBlock(focusPid, 'start');
    scheduleReportActive();
  }

  function insertImageAfter(blockId, refId, alt = '') {
    if (destroyed) return;
    insertDecoratorAfter(blockId, () => {
      const node = new ImageNode(refId, typeof alt === 'string' ? alt : '');
      $setPid(node, newId());
      return node;
    });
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
      else if (node instanceof ImageNode) info = { type: 'image', refId: node.getRefId() };
      else if (node instanceof UnsupportedNode) info = { type: 'unsupported' };
      else if ($isHeadingNode(node)) {
        const match = /^h([1-6])$/.exec(node.getTag());
        info = { type: 'heading', level: match ? Number(match[1]) : 1 };
      } else if ($isListNode(node)) {
        const listType = node.getListType();
        const item = node.getChildren().find($isListItemNode);
        info = listType === 'check'
          ? { type: 'todo', checked: item ? Boolean(item.getChecked()) : false, indent: $listIndent(node) }
          : { type: 'list', ordered: listType === 'number', indent: $listIndent(node) };
      } else if ($isQuoteNode(node)) info = { type: 'quote' };
      else if ($isCodeNode(node)) info = { type: 'code', language: node.getLanguage() || '' };
      else if ($isHorizontalRuleNode(node)) info = { type: 'divider' };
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
        for (const node of $nodesOfType(ImageNode)) {
          node.markDirty();
        }
      }, { tag: HISTORIC_TAG, discrete: true });
    } finally {
      suppressChange = false;
    }
    scheduleReportActive();
  }

  function focusEditor() {
    if (destroyed) return;
    editor.focus();
    scheduleReportActive();
    scheduleFormatState();
  }

  function blurEditor() {
    if (destroyed) return;
    try { container.blur(); } catch { /* ignore */ }
    scheduleReportActive();
    scheduleFormatState();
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

  function formatText(mark) {
    if (destroyed) return;
    const lexicalFormat = { bold: 'bold', italic: 'italic', strike: 'strikethrough', code: 'code' }[mark];
    if (!lexicalFormat) return;
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, lexicalFormat);
    scheduleReportActive();
    scheduleFormatState();
  }

  function setLink(href) {
    if (destroyed) return;
    editor.update(() => {
      const sel = $getSelection();
      if (!$isRangeSelection(sel)) return;
      $toggleLink(href ? String(href) : null);
    }, { discrete: true });
    scheduleReportActive();
    scheduleFormatState();
  }

  function setBlockType(type, attrs = {}) {
    if (destroyed) return;
    let focusPid = null;
    editor.update(() => {
      const sel = $getSelection();
      if (!$isRangeSelection(sel)) return;
      const anchorNode = sel.anchor.getNode ? sel.anchor.getNode() : $getNodeByKey(sel.anchor.key);
      let top = anchorNode;
      while (top && top.getParent() && top.getParent().getType() !== 'root') top = top.getParent();
      if (!top || !top.getParent() || top.getParent().getType() !== 'root') return;
      const pidValue = $pid(top) || newId();
      let runs = [];
      let codeText = '';
      if ($isListNode(top)) {
        const item = top.getChildren().find($isListItemNode);
        runs = item ? $runsFromInline(item) : [];
      } else if ($isCodeNode(top)) {
        codeText = top.getTextContent() || '';
        runs = codeText ? [{ text: codeText }] : [];
      } else if ($isParagraphNode(top) || $isHeadingNode(top) || $isQuoteNode(top)) {
        runs = $runsFromInline(top);
        codeText = $runsPlainText(runs);
      } else {
        return;
      }
      if (type === 'divider') {
        // Never discard text while turning a block into a divider: keep the
        // current block when it has content and place the divider after it.
        const plain = codeText || $runsPlainText(runs);
        if (plain) {
          const rule = $createHorizontalRuleNode();
          $setPid(rule, newId());
          const next = $createParagraphNode();
          $setPid(next, newId());
          top.insertAfter(rule);
          rule.insertAfter(next);
          next.selectStart();
          focusPid = $pid(next);
          return;
        }
        const rule = $createHorizontalRuleNode();
        $setPid(rule, pidValue);
        top.replace(rule);
        const next = $createParagraphNode();
        $setPid(next, newId());
        rule.insertAfter(next);
        next.selectStart();
        focusPid = $pid(next);
        return;
      }
      let replacement = null;
      if (type === 'text') {
        replacement = $createParagraphNode();
        $runsToInline(replacement, runs);
      } else if (type === 'heading') {
        const level = Number.isInteger(attrs.level) && attrs.level >= 1 && attrs.level <= 6 ? attrs.level : 1;
        replacement = $createHeadingNode(`h${level}`);
        $runsToInline(replacement, runs);
      } else if (type === 'list' || type === 'todo') {
        const listType = type === 'todo' ? 'check' : (attrs.ordered ? 'number' : 'bullet');
        replacement = $createListNode(listType);
        $setListIndent(replacement, Number.isInteger(attrs.indent) ? attrs.indent : 0);
        const item = $createListItemNode(undefined, type === 'todo' ? Boolean(attrs.checked) : undefined);
        $setPid(item, pidValue);
        $runsToInline(item, runs);
        replacement.append(item);
      } else if (type === 'quote') {
        replacement = $createQuoteNode();
        $runsToInline(replacement, runs);
      } else if (type === 'code') {
        replacement = $createCodeNode(typeof attrs.language === 'string' && attrs.language ? attrs.language : undefined);
        if (codeText || runs.length) replacement.append($createTextNode(codeText || $runsPlainText(runs)));
      } else {
        return;
      }
      $setPid(replacement, pidValue);
      top.replace(replacement);
      if (replacement.selectStart) replacement.selectStart();
      focusPid = pidValue;
    }, { discrete: true });
    if (focusPid) lastActiveBlockId = focusPid;
    scheduleReportActive();
    scheduleFormatState();
  }

  function computeFormatState() {
    const state = {
      marks: [],
      mixed: [],
      blockType: 'text',
      blockAttrs: {},
      linkHref: null,
      canFormat: false,
      hasSelection: false,
      focused: document.activeElement === container || container.contains(document.activeElement),
      selectionRect: null,
    };
    try {
      editor.getEditorState().read(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel)) return;
        state.canFormat = true;
        state.hasSelection = !sel.isCollapsed();
        const formatPairs = [['bold', 'bold'], ['italic', 'italic'], ['strike', 'strikethrough'], ['code', 'code']];
        for (const [contract, lexical] of formatPairs) {
          if (sel.hasFormat(lexical)) state.marks.push(contract);
        }
        const anchor = sel.anchor.getNode ? sel.anchor.getNode() : $getNodeByKey(sel.anchor.key);
        let cur = anchor;
        let linkHref = null;
        while (cur) {
          if ($isLinkNode(cur)) {
            linkHref = cur.getURL() || null;
            break;
          }
          cur = cur.getParent();
        }
        if (linkHref) {
          state.marks.push('link');
          state.linkHref = linkHref;
        }
        if (state.hasSelection) {
          const nodes = sel.getNodes();
          const textNodes = nodes.filter((node) => $isTextNode(node));
          for (const [contract, lexical] of formatPairs) {
            const some = textNodes.some((node) => node.hasFormat(lexical));
            const all = textNodes.length > 0 && textNodes.every((node) => node.hasFormat(lexical));
            if (some && !all && !state.mixed.includes(contract)) state.mixed.push(contract);
          }
          const linked = nodes.filter((node) => {
            let item = node;
            while (item) {
              if ($isLinkNode(item)) return true;
              item = item.getParent();
            }
            return false;
          });
          if (linked.length && linked.length < nodes.length && linkHref === null) {
            if (!state.mixed.includes('link')) state.mixed.push('link');
          }
        }
        let top = anchor;
        while (top && top.getParent() && top.getParent().getType() !== 'root') top = top.getParent();
        if (!top) return;
        if ($isParagraphNode(top)) state.blockType = 'text';
        else if ($isHeadingNode(top)) {
          state.blockType = 'heading';
          const match = /^h([1-6])$/.exec(top.getTag());
          state.blockAttrs = { level: match ? Number(match[1]) : 1 };
        } else if ($isListNode(top)) {
          const listType = top.getListType();
          const item = top.getChildren().find($isListItemNode);
          state.blockType = listType === 'check' ? 'todo' : 'list';
          state.blockAttrs = {
            ordered: listType === 'number',
            indent: $listIndent(top),
            checked: item ? Boolean(item.getChecked()) : false,
          };
        } else if ($isQuoteNode(top)) state.blockType = 'quote';
        else if ($isCodeNode(top)) state.blockType = 'code';
        else if ($isHorizontalRuleNode(top)) state.blockType = 'divider';
        else if (top instanceof SnapshotNode) state.blockType = 'snapshot';
        else if (top instanceof ImageNode) state.blockType = 'image';
        else if (top instanceof UnsupportedNode) state.blockType = 'unsupported';
      });
    } catch {
      return state;
    }
    try {
      const selection = document.getSelection();
      if (selection && selection.rangeCount && !selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        if (container.contains(range.startContainer) || container.contains(range.endContainer)) {
          const rect = range.getBoundingClientRect();
          if (rect && (rect.width || rect.height)) {
            state.selectionRect = {
              left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
              width: rect.width, height: rect.height,
            };
          }
        }
      }
    } catch { /* selection rect is best-effort */ }
    return state;
  }

  function getFormatState() {
    return computeFormatState();
  }

  function emitFormatState() {
    if (destroyed || !runtime || typeof runtime.onFormatStateChange !== 'function') return;
    const state = computeFormatState();
    const json = JSON.stringify(state);
    if (json === lastFormatJson) return;
    lastFormatJson = json;
    runtime.onFormatStateChange(state);
  }

  function scheduleFormatState() {
    if (destroyed || formatRaf) return;
    formatRaf = requestAnimationFrame(() => {
      formatRaf = 0;
      emitFormatState();
    });
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (formatRaf) cancelAnimationFrame(formatRaf);
    formatRaf = 0;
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
    insertImageAfter,
    removeBlock,
    getBlockInfo,
    getLastBlockId,
    undo,
    redo,
    formatText,
    setLink,
    setBlockType,
    getFormatState,
    focusEditor,
    blurEditor,
    refreshRefs,
    rememberSelection,
    refocus,
    reportActiveBlock,
    destroy,
  };
}