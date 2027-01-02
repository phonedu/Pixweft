// Application service: Markdown export/import for NoteDoc v2.
// Contract: NoteDoc v2 Markdown mapping (MDX-12 / MDI-10 / MDI-11 / MDI-12).
// DOM-free, host-free, deterministic: no remote fetch, no timestamp/id leaks in
// exported Markdown beyond the asset content paths.

import { inspectImageBytes, sha256Hex } from './asset-store.js';

export const MARKDOWN_IMPORT_MAX_BYTES = 256 * 1024;
export const MARKDOWN_EXPORT_NAME_LIMIT = 80;
export const MARKDOWN_EXPORT_LINE_LIMIT = 10;
export const MARKDOWN_PACKAGE_MAX_ENTRIES = 128;
export const MARKDOWN_PACKAGE_MAX_BYTES = 16 * 1024 * 1024;

export const MARKDOWN_LOSS_MESSAGES = {
  'snapshot-as-text': '快照已转为占位文字',
  'unknown-block-placeholder': '未知块已转为占位文字',
  'empty-block-dropped': '空内容块未导入',
  'indent-clamped': '列表缩进超过上限，已截到 5 级',
  'link-removed-unsafe-scheme': '不安全的链接已移除，仅保留文字',
  'image-external-not-fetched': '外部图片未下载，已降级为文字链接',
  'image-asset-missing': '压缩包中缺少对应图片资源，已降级为文字',
  'language-truncated': '代码块语言超过 32 字符，已截断',
  'title-dropped': '笔记标题未写入 Markdown 正文',
  'code-fence-adjusted': '代码块围栏已加长以容纳内容',
  'footnote-as-text': '脚注语法按普通文本保留',
  'math-as-text': '数学语法按普通文本保留',
  'table-as-text': '表格源码按普通文本保留',
  'html-as-text': 'HTML 源码按普通文本保留',
  'markdown-extension-as-text': '扩展 Markdown 语法按普通文本保留',
};

const MARK_ORDER = ['bold', 'italic', 'strike', 'code', 'link'];
const TEXT_BLOCK_TYPES = new Set(['text', 'heading', 'list', 'todo', 'quote']);
const ALL_TEXT_TYPES = new Set([...TEXT_BLOCK_TYPES, 'code']);
const ASSET_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const ASSET_PATH_RE = /^(?:\.\/)?assets\/([0-9a-fA-F]{64})\.(png|jpg|jpeg|webp|gif)$/;
const ASCII_PUNCT_RE = /^[!-/:-@[-`{-~]$/;

// ---------- shared Markdown input syntax (editor + importer) ----------

export const MARKDOWN_SYNTAX = {
  headingInput: /^(#{1,6})$/,
  bulletInput: /^[-*+]$/,
  orderedInput: /^\d+\.$/,
  todoInput: /^\[\s?\]$/,
  quoteInput: /^>$/,
  codeInput: /^```([a-zA-Z0-9_+-]*)$/,
};

/** Editor input-rule table; the importer below shares these same patterns. */
export function matchMarkdownInputRule(text) {
  if (typeof text !== 'string' || !text) return null;
  let match;
  if ((match = MARKDOWN_SYNTAX.headingInput.exec(text))) {
    return { type: 'heading', attrs: { level: match[1].length } };
  }
  if (MARKDOWN_SYNTAX.bulletInput.test(text)) return { type: 'list', attrs: { ordered: false } };
  if (MARKDOWN_SYNTAX.orderedInput.test(text)) return { type: 'list', attrs: { ordered: true } };
  if (MARKDOWN_SYNTAX.todoInput.test(text)) return { type: 'todo', attrs: { checked: false } };
  if (MARKDOWN_SYNTAX.quoteInput.test(text)) return { type: 'quote', attrs: {} };
  if ((match = MARKDOWN_SYNTAX.codeInput.exec(text))) {
    return { type: 'code', attrs: { language: match[1] } };
  }
  return null;
}

// ---------- small helpers ----------

const cpLength = (text) => [...text].length;
const cpSlice = (text, limit) => [...text].slice(0, limit).join('');

function normalizeMarks(marks) {
  const set = new Set(Array.isArray(marks) ? marks : []);
  return MARK_ORDER.filter((mark) => set.has(mark));
}

function sortMarks(marks) {
  const set = new Set(marks);
  return MARK_ORDER.filter((mark) => set.has(mark));
}

function runsPlainText(runs) {
  return (Array.isArray(runs) ? runs : [])
    .map((run) => (run && typeof run.text === 'string' ? run.text : ''))
    .join('');
}

function blockPlainText(block) {
  if (!block || typeof block !== 'object') return '';
  if (Array.isArray(block.runs)) return runsPlainText(block.runs);
  return typeof block.text === 'string' ? block.text : '';
}

function lossEntry(code, blockId, message) {
  const entry = { code, message: message || MARKDOWN_LOSS_MESSAGES[code] || code };
  if (blockId) entry.blockId = blockId;
  return entry;
}

function addLoss(losses, seen, code, blockId) {
  const key = `${code}:${blockId || ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  losses.push(lossEntry(code, blockId));
}

// ---------- export (MDX) ----------

function escapeInlineText(text, { lineStart = false, inLink = false } = {}) {
  let out = '';
  for (const ch of String(text)) {
    if ('\\*_~`<>&=^$|!'.includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  if (inLink) {
    out = out.replace(/[\[\]]/g, (ch) => `\\${ch}`);
  } else {
    // Only escape `[` when it could begin a link/image; placeholders such as
    // `[快照：…]` stay readable and round-trip byte-identically.
    out = out.replace(/\[(?=[^\n]*?\][(\[])/g, '\\[');
  }
  if (lineStart) {
    out = out
      .replace(/^(\s*)(#{1,6})(?=\s|$)/, '$1\\$2')
      .replace(/^(\s*)([-+])(?=\s|[-+])/, '$1\\$2')
      .replace(/^(\s*)(\d+)\.(?=\s)/, '$1$2\\.')
      .replace(/^(\s*)>(?=\s|$)/, '$1\\>');
  }
  return out;
}

function renderCodeSpan(text) {
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  const ticks = '`'.repeat(longest + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`')
    || text.startsWith(' ') || text.endsWith(' ') || text.startsWith('\n') || text.endsWith('\n');
  return `${ticks}${needsPad ? ` ${text} ` : text}${ticks}`;
}

function renderMarkedPiece(text, marks, href, lineStart = false) {
  const set = new Set(marks);
  let out;
  if (set.has('code')) {
    out = renderCodeSpan(text);
  } else {
    out = escapeInlineText(text, { lineStart, inLink: set.has('link') });
  }
  if (set.has('italic')) out = set.has('bold') ? `_${out}_` : `*${out}*`;
  if (set.has('bold')) out = `**${out}**`;
  if (set.has('strike')) out = `~~${out}~~`;
  if (set.has('link') && typeof href === 'string' && href) {
    out = `[${out}](${escapeHref(href)})`;
  }
  return out;
}

function escapeHref(href) {
  return String(href).replace(/[()\\]/g, (ch) => `\\${ch}`);
}

function renderRuns(runs) {
  const parts = [];
  let lineStart = true;
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.text !== 'string' || !run.text) continue;
    const marks = normalizeMarks(run.marks);
    const href = marks.includes('link') && typeof run.href === 'string' ? run.href : '';
    const activeMarks = href ? marks : marks.filter((mark) => mark !== 'link');
    const segments = run.text.split('\n');
    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i]) {
        parts.push(renderMarkedPiece(segments[i], activeMarks, href, lineStart));
        lineStart = false;
      }
      if (i < segments.length - 1) {
        parts.push('  \n');
        lineStart = true;
      }
    }
  }
  return parts.join('');
}

function refKey(id) {
  return typeof id === 'string' ? id.toLowerCase() : '';
}

function refsById(doc) {
  const map = new Map();
  for (const ref of Array.isArray(doc?.refs) ? doc.refs : []) {
    if (!ref || typeof ref.id !== 'string') continue;
    const key = refKey(ref.id);
    if (key && !map.has(key)) map.set(key, ref);
  }
  return map;
}

function assetPathForRef(ref) {
  const sha = typeof ref?.sha256 === 'string' ? ref.sha256.toLowerCase() : '';
  const ext = ASSET_EXT_BY_MIME[ref?.mime] || '';
  if (!/^[0-9a-f]{64}$/.test(sha) || !ext) return '';
  return `assets/${sha}.${ext}`;
}

function snapshotPlaceholder(ref) {
  if (!ref) return '[快照引用缺失]';
  const label = typeof ref.labelSnapshot === 'string' && ref.labelSnapshot ? ref.labelSnapshot : '未命名工程';
  const frame = Number.isInteger(ref.frameIndex) && ref.frameIndex >= 0 ? ref.frameIndex + 1 : 1;
  const w = Number.isInteger(ref.canvasW) ? ref.canvasW : 0;
  const h = Number.isInteger(ref.canvasH) ? ref.canvasH : 0;
  return `[快照：${label} · 帧 ${frame} · ${w}×${h}]`;
}

function renderCodeBlock(block, losses, seen) {
  const language = typeof block.language === 'string' ? block.language : '';
  const text = typeof block.text === 'string' ? block.text : '';
  const fenceChar = language.includes('`') ? '~' : '`';
  let longest = 0;
  let run = 0;
  for (const ch of text) {
    if (ch === fenceChar) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  const fenceLen = Math.max(3, longest + 1);
  if (fenceLen > 3) addLoss(losses, seen, 'code-fence-adjusted', block.id);
  const fence = fenceChar.repeat(fenceLen);
  return `${fence}${language}\n${text ? `${text}\n` : ''}${fence}`;
}

function renderList(blocks, docRefs, losses, seen) {
  const state = { widths: [], counters: [], lastKind: [] };
  const out = [];
  for (const block of blocks) {
    const indent = Math.max(0, Math.min(5, Number.isInteger(block.indent) ? block.indent : 0));
    while (state.widths.length <= indent) state.widths.push(2);
    let marker = '';
    if (block.type === 'todo') {
      marker = block.checked ? '- [x] ' : '- [ ] ';
    } else if (block.ordered) {
      const prev = state.lastKind[indent];
      state.counters[indent] = prev === 'ordered' ? (state.counters[indent] || 0) + 1 : 1;
      marker = `${state.counters[indent]}. `;
    } else {
      marker = '- ';
    }
    state.lastKind[indent] = block.type === 'list' && block.ordered ? 'ordered' : (block.type === 'todo' ? 'todo' : 'bullet');
    if (block.type !== 'list' || !block.ordered) state.counters[indent] = 0;
    state.widths[indent] = block.type === 'list' && block.ordered ? marker.length : 2;
    state.widths.length = indent + 1;
    state.counters.length = indent + 1;
    state.lastKind.length = indent + 1;
    const prefix = ' '.repeat(state.widths.slice(0, indent).reduce((sum, w) => sum + w, 0));
    const rendered = renderRuns(block.runs);
    // Inline breaks inside a list item become lazy continuations.
    out.push(`${prefix}${marker}${rendered.replace(/  \n/g, '\n')}`);
  }
  return out;
}

function renderQuoteBlock(block) {
  const rendered = renderRuns(block.runs);
  if (!rendered) return '>';
  return rendered.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
}

/**
 * Export one normalized NoteDoc to deterministic Markdown (MDX-12).
 * @returns {{ markdown: string, losses: Array<{code:string,blockId?:string,message:string}>, assets: string[] }}
 */
export function exportNoteMarkdown(doc) {
  const losses = [];
  const seen = new Set();
  const refs = refsById(doc);
  const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
  const assets = new Set();
  const parts = [];

  if (typeof doc?.title === 'string' && doc.title.length > 0) {
    addLoss(losses, seen, 'title-dropped', null);
  }

  let index = 0;
  while (index < blocks.length) {
    const block = blocks[index];
    if (!block || typeof block !== 'object') {
      index += 1;
      continue;
    }
    if (block.type === 'list' || block.type === 'todo') {
      const group = [];
      let cursor = index;
      while (cursor < blocks.length) {
        const item = blocks[cursor];
        if (!item || (item.type !== 'list' && item.type !== 'todo')) break;
        group.push(item);
        cursor += 1;
      }
      parts.push(renderList(group, refs, losses, seen).join('\n'));
      index = cursor;
      continue;
    }
    switch (block.type) {
      case 'text':
        parts.push(renderRuns(block.runs));
        break;
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number.isInteger(block.level) ? block.level : 1));
        const rendered = renderRuns(block.runs).replace(/  \n|\n/g, ' ');
        parts.push(`${'#'.repeat(level)}${rendered ? ` ${rendered}` : ''}`);
        break;
      }
      case 'quote':
        parts.push(renderQuoteBlock(block));
        break;
      case 'code':
        parts.push(renderCodeBlock(block, losses, seen));
        break;
      case 'divider':
        parts.push('---');
        break;
      case 'image': {
        const ref = refs.get(refKey(block.ref));
        const path = assetPathForRef(ref);
        if (!path) {
          addLoss(losses, seen, 'image-asset-missing', block.id);
          parts.push('[图片引用缺失]');
          break;
        }
        const alt = typeof block.alt === 'string' ? block.alt.replace(/\s+/g, ' ').trim() : '';
        const safeAlt = alt.replace(/[\\[\]]/g, (ch) => `\\${ch}`);
        assets.add(ref.sha256.toLowerCase());
        parts.push(`![${safeAlt}](${path})`);
        break;
      }
      case 'snapshot': {
        const ref = refs.get(refKey(block.ref));
        addLoss(losses, seen, 'snapshot-as-text', block.id);
        parts.push(snapshotPlaceholder(ref));
        break;
      }
      default:
        addLoss(losses, seen, 'unknown-block-placeholder', block.id);
        parts.push(`[不支持的块：${block.type || '未知'}]`);
        break;
    }
    index += 1;
  }

  const body = parts.join('\n\n').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const markdown = `${body}\n`;
  return { markdown, losses, assets: [...assets] };
}

// ---------- export filenames (MDX-12) ----------

export function markdownBaseName(doc) {
  let raw = '';
  const title = typeof doc?.title === 'string' ? doc.title : '';
  if (title.trim()) {
    raw = title;
  } else {
    const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
    const h1 = blocks.find((block) => block && block.type === 'heading' && block.level === 1 && blockPlainText(block).trim());
    if (h1) {
      raw = blockPlainText(h1).split(/\r?\n/)[0];
    } else {
      for (const block of blocks) {
        if (!block || !ALL_TEXT_TYPES.has(block.type)) continue;
        const text = blockPlainText(block);
        if (!text.trim()) continue;
        const firstLine = text.split(/\r?\n/)[0].trim();
        if (firstLine) {
          raw = cpSlice(firstLine, MARKDOWN_EXPORT_LINE_LIMIT);
          break;
        }
      }
    }
  }
  if (!raw) raw = '未命名笔记';
  let cleaned = String(raw)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  cleaned = cpSlice(cleaned, MARKDOWN_EXPORT_NAME_LIMIT).replace(/^[\s.]+|[\s.]+$/g, '');
  return cleaned || '未命名笔记';
}

export function markdownFileName(doc) {
  return `${markdownBaseName(doc)}.md`;
}

/** Batch filenames with `-<noteId8>` disambiguation for duplicate names. */
export function buildMarkdownFileNames(docs) {
  const bases = (Array.isArray(docs) ? docs : []).map((doc) => markdownBaseName(doc));
  const counts = new Map();
  for (const base of bases) {
    const key = base.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return (Array.isArray(docs) ? docs : []).map((doc, index) => {
    const base = bases[index];
    const id = typeof doc?.id === 'string' ? doc.id.toLowerCase() : '';
    const suffix = (counts.get(base.toLowerCase()) || 0) > 1 && id.length >= 8 ? `-${id.slice(0, 8)}` : '';
    return `${base}${suffix}.md`;
  });
}

// ---------- package helpers (optional image zip) ----------

function isZipBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 4
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07);
}

/**
 * Build a stored ZIP with Markdown file(s) + referenced `assets/<sha>.<ext>`.
 * `storeZip(entries)` is injected from the host zip port.
 */
export async function buildMarkdownPackage(docs, { store, storeZip, exportedAt = '' } = {}) {
  const list = Array.isArray(docs) ? docs : [docs];
  if (typeof storeZip !== 'function') throw new Error('缺少 ZIP 写入能力');
  const names = buildMarkdownFileNames(list);
  const files = [];
  const losses = [];
  const needed = new Map(); // sha -> ext
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const doc = list[i];
    const result = exportNoteMarkdown(doc);
    files.push({ noteId: doc?.id || '', fileName: names[i], markdown: result.markdown, losses: result.losses });
    for (const loss of result.losses) {
      losses.push({ ...loss, noteId: doc?.id || '' });
    }
    const refs = refsById(doc);
    for (const sha of result.assets) {
      if (needed.has(sha)) continue;
      const ref = [...refs.values()].find((item) => item?.kind === 'asset'
        && typeof item.sha256 === 'string' && item.sha256.toLowerCase() === sha);
      const ext = ASSET_EXT_BY_MIME[ref?.mime] || '';
      if (ext) needed.set(sha, ext);
    }
  }
  const entries = files.map((file) => ({
    name: file.fileName,
    data: new TextEncoder().encode(file.markdown),
  }));
  for (const [sha, ext] of needed.entries()) {
    let rec = null;
    try {
      rec = store && typeof store.getNoteAsset === 'function' ? await store.getNoteAsset(sha) : null;
    } catch {
      rec = null;
    }
    if (!rec || !rec.data) {
      for (const file of files) {
        const key = `${'image-asset-missing'}:${file.noteId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        losses.push(lossEntry('image-asset-missing', null, `缺少图片资源 ${sha.slice(0, 8)}…，包内未包含该图片`));
      }
      continue;
    }
    const bytes = rec.data instanceof Uint8Array ? rec.data : new Uint8Array(rec.data);
    entries.push({ name: `assets/${sha}.${ext}`, data: bytes });
  }
  const bytes = storeZip(entries);
  return { bytes, files, losses, exportedAt };
}

/** Parse a Markdown package ZIP (stored entries only) into md texts + assets. */
export function parseMarkdownPackage(bytes, { readStoredZip } = {}) {
  if (!isZipBytes(bytes)) throw new Error('不是有效的 ZIP 压缩包');
  if (typeof readStoredZip !== 'function') throw new Error('缺少 ZIP 读取能力');
  const entries = readStoredZip(bytes, {
    maxEntries: MARKDOWN_PACKAGE_MAX_ENTRIES,
    maxEntryBytes: 1024 * 1024,
    maxTotalBytes: MARKDOWN_PACKAGE_MAX_BYTES,
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files = [];
  const assets = new Map();
  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('assets/')) {
      assets.set(name, entry.bytes);
      continue;
    }
    if (/\.(?:md|markdown)$/i.test(name)) {
      if (entry.bytes.byteLength > MARKDOWN_IMPORT_MAX_BYTES) {
        const error = new Error('Markdown 文件超过 256 KiB，无法导入');
        error.code = 'too_large';
        throw error;
      }
      let text;
      try {
        text = decoder.decode(entry.bytes);
      } catch {
        throw new Error(`Markdown 文件不是有效 UTF-8：${name}`);
      }
      files.push({ name, text });
      continue;
    }
    // Unrelated entries are ignored (no silent content loss for notes).
  }
  if (!files.length) throw new Error('压缩包中没有 Markdown 文件');
  return { files, assets };
}

// ---------- import (MDI) ----------

function isAsciiPunct(ch) {
  return typeof ch === 'string' && ch.length === 1 && ASCII_PUNCT_RE.test(ch);
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

function decodeEntity(match, body) {
  if (!body) return match;
  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X';
    const codeText = hex ? body.slice(2) : body.slice(1);
    if (!/^\d+$/.test(codeText) && !(hex && /^[0-9a-fA-F]+$/.test(codeText))) return match;
    const cp = Number.parseInt(codeText, hex ? 16 : 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return match;
    try { return String.fromCodePoint(cp); } catch { return match; }
  }
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match;
}

function decodeInlineText(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && isAsciiPunct(text[i + 1])) {
      out += text[i + 1];
      i += 1;
      continue;
    }
    if (ch === '&') {
      const semi = text.indexOf(';', i + 1);
      if (semi > i + 1 && semi - i <= 12) {
        const body = text.slice(i + 1, semi);
        const decoded = decodeEntity(text.slice(i, semi + 1), body);
        if (decoded !== text.slice(i, semi + 1)) {
          out += decoded;
          i = semi;
          continue;
        }
      }
    }
    out += ch;
  }
  return out;
}

function decodeDestination(raw) {
  let value = String(raw || '').trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  // Drop an optional title: `href "title"` / `href 'title'`
  const titleMatch = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(value);
  if (titleMatch) value = titleMatch[1];
  value = decodeInlineText(value);
  return value;
}

function isSafeHref(href) {
  if (typeof href !== 'string') return false;
  const value = href.trim();
  if (!value) return false;
  if (new TextEncoder().encode(value).byteLength > 2048) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false;
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(value);
  if (!match) return false;
  return ['http', 'https', 'mailto'].includes(match[1].toLowerCase());
}

function pushRun(runs, text, marks = [], href = '') {
  if (!text) return;
  const cleanMarks = sortMarks(marks);
  if (href && !cleanMarks.includes('link')) cleanMarks.push('link');
  const outMarks = href ? cleanMarks : cleanMarks.filter((mark) => mark !== 'link');
  const last = runs[runs.length - 1];
  if (last) {
    const lastMarks = Array.isArray(last.marks) ? last.marks : [];
    const sameMarks = lastMarks.length === outMarks.length
      && lastMarks.every((mark, index) => mark === outMarks[index]);
    if (sameMarks && (last.href || '') === (href || '')) {
      last.text += text;
      return;
    }
  }
  const run = { text };
  if (outMarks.length) run.marks = outMarks;
  if (href && outMarks.includes('link')) run.href = href;
  runs.push(run);
}

function withMark(marks, mark) {
  return marks.includes(mark) ? marks : [...marks, mark];
}

function findClosingDelimiter(src, from, marker, markerChar = '') {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') {
      let n = 0;
      while (src[i + n] === '`') n += 1;
      const close = findClosingBackticks(src, i + n, n);
      if (close >= 0) { i = close + n; continue; }
      i += n;
      continue;
    }
    if (src.startsWith(marker, i)) {
      if (markerChar === '_' && /[A-Za-z0-9]/.test(src[i + marker.length] || '')) {
        i += marker.length;
        continue;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

function findClosingBackticks(src, from, count) {
  let i = from;
  while (i < src.length) {
    if (src[i] === '`') {
      let n = 0;
      while (src[i + n] === '`') n += 1;
      if (n === count) return i;
      i += n;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findMatchingBracket(src, open, openChar, closeChar) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '`') {
      let n = 0;
      while (src[i + n] === '`') n += 1;
      const close = findClosingBackticks(src, i + n, n);
      if (close >= 0) { i = close + n - 1; continue; }
      i += n - 1;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findLinkEnd(src, openParen) {
  let depth = 0;
  let inAngle = false;
  for (let i = openParen; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '<' && i === openParen + 1) { inAngle = true; continue; }
    if (inAngle) {
      if (ch === '>') inAngle = false;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseInline(src, ctx, marks = [], href = '', inLink = false) {
  const runs = [];
  let buffer = '';
  let i = 0;
  const flush = () => {
    if (!buffer) return;
    pushRun(runs, buffer, marks, href);
    buffer = '';
  };
  const addLiteral = (text) => { buffer += text; };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '\\' && i + 1 < src.length && isAsciiPunct(src[i + 1])) {
      addLiteral(src[i + 1]);
      i += 2;
      continue;
    }

    if (ch === '`') {
      let n = 0;
      while (src[i + n] === '`') n += 1;
      const close = findClosingBackticks(src, i + n, n);
      if (close >= 0) {
        let content = src.slice(i + n, close);
        if (content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content)) {
          content = content.slice(1, -1);
        }
        flush();
        pushRun(runs, content, withMark(marks, 'code'), href);
        i = close + n;
        continue;
      }
      addLiteral('`'.repeat(n));
      i += n;
      continue;
    }

    if (ch === '!' && src[i + 1] === '[') {
      const closeBracket = findMatchingBracket(src, i + 1, '[', ']');
      if (closeBracket > 0 && src[closeBracket + 1] === '(') {
        const closeParen = findLinkEnd(src, closeBracket + 1);
        if (closeParen > 0) {
          const altRaw = src.slice(i + 2, closeBracket);
          const urlRaw = src.slice(closeBracket + 2, closeParen);
          flush();
          const altRuns = parseInline(altRaw, ctx, [], '', true);
          const alt = altRuns.map((run) => run.text).join('');
          addImageLoss(ctx, 'image-external-not-fetched');
          const hrefValue = decodeDestination(urlRaw);
          if (isSafeHref(hrefValue)) {
            pushRun(runs, alt || hrefValue, withMark(marks, 'link'), hrefValue);
          } else {
            pushRun(runs, `![${alt}](${urlRaw.trim()})`, marks, href);
          }
          i = closeParen + 1;
          continue;
        }
      }
      addLiteral('!');
      i += 1;
      continue;
    }

    if (ch === '[' && !inLink && !src.startsWith('[^', i)) {
      const closeBracket = findMatchingBracket(src, i, '[', ']');
      if (closeBracket > 0) {
        let hrefValue = '';
        let end = -1;
        if (src[closeBracket + 1] === '(') {
          const closeParen = findLinkEnd(src, closeBracket + 1);
          if (closeParen > 0) {
            hrefValue = decodeDestination(src.slice(closeBracket + 2, closeParen));
            end = closeParen + 1;
          }
        } else if (src[closeBracket + 1] === '[') {
          const closeRef = findMatchingBracket(src, closeBracket + 1, '[', ']');
          if (closeRef > 0) {
            const labelRaw = src.slice(closeBracket + 2, closeRef).trim()
              || src.slice(i + 1, closeBracket).trim();
            const key = decodeInlineText(labelRaw).replace(/\s+/g, ' ').toLowerCase();
            const resolved = ctx.references.get(key);
            if (resolved !== undefined) {
              hrefValue = resolved;
              end = closeRef + 1;
            }
          }
        }
        if (end > 0) {
          const inner = src.slice(i + 1, closeBracket);
          flush();
          if (isSafeHref(hrefValue)) {
            const innerRuns = parseInline(inner, ctx, marks, hrefValue, true);
            for (const run of innerRuns) runs.push(run);
            if (!innerRuns.length) pushRun(runs, hrefValue, marks, hrefValue);
          } else {
            addBlockLoss(ctx, 'link-removed-unsafe-scheme');
            const innerRuns = parseInline(inner, ctx, marks, href, inLink);
            for (const run of innerRuns) runs.push(run);
          }
          i = end;
          continue;
        }
      }
      addLiteral('[');
      i += 1;
      continue;
    }

    if (ch === '<') {
      const auto = /^<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+)>/.exec(src.slice(i));
      if (auto) {
        const hrefValue = auto[1];
        flush();
        if (isSafeHref(hrefValue) && !inLink) pushRun(runs, hrefValue, withMark(marks, 'link'), hrefValue);
        else if (isSafeHref(hrefValue)) pushRun(runs, hrefValue, marks, href);
        else {
          addBlockLoss(ctx, 'link-removed-unsafe-scheme');
          pushRun(runs, auto[0], marks, href);
        }
        i += auto[0].length;
        continue;
      }
      if (/^<\/?[A-Za-z][^>]*>|^<!--/.test(src.slice(i))) {
        addBlockLoss(ctx, 'html-as-text');
      }
      addLiteral('<');
      i += 1;
      continue;
    }

    if (ch === '*' || ch === '_' || ch === '~') {
      let marker = '';
      let markAdd = [];
      if (ch === '~') {
        if (src[i + 1] === '~') { marker = '~~'; markAdd = ['strike']; }
      } else if (src.startsWith(ch + ch, i)) {
        marker = ch + ch;
        markAdd = ['bold'];
        // `***x***` → bold + italic (exporter emits `**_x_**`, both parse).
        if (src.startsWith(ch + ch + ch, i)) {
          const tripleClose = findClosingDelimiter(src, i + 3, ch + ch + ch, ch);
          if (tripleClose > i + 3) {
            flush();
            const innerRuns = parseInline(src.slice(i + 3, tripleClose), ctx, withMark(withMark(marks, 'bold'), 'italic'), href, inLink);
            for (const run of innerRuns) runs.push(run);
            i = tripleClose + 3;
            continue;
          }
        }
      } else {
        marker = ch;
        markAdd = ['italic'];
      }
      if (marker) {
        const openerOk = !/\s/.test(src[i + marker.length] || '')
          && !(ch === '_' && /[A-Za-z0-9]/.test(src[i - 1] || ''));
        if (openerOk) {
          const close = findClosingDelimiter(src, i + marker.length, marker, ch);
          if (close > i + marker.length && !/\s/.test(src[close - 1] || '')) {
            flush();
            const innerMarks = markAdd.reduce((acc, mark) => withMark(acc, mark), marks);
            const innerRuns = parseInline(src.slice(i + marker.length, close), ctx, innerMarks, href, inLink);
            for (const run of innerRuns) runs.push(run);
            i = close + marker.length;
            continue;
          }
        }
      }
      addLiteral(ch);
      i += 1;
      continue;
    }

    if (ch === 'h' && /^https?:\/\//.test(src.slice(i))) {
      const match = /^(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]|https?:\/\/[^\s<>()]+)/.exec(src.slice(i));
      const url = match ? match[0] : '';
      if (url) {
        flush();
        if (!inLink) pushRun(runs, url, withMark(marks, 'link'), url);
        else pushRun(runs, url, marks, href);
        i += url.length;
        continue;
      }
    }

    if (ch === '&') {
      const semi = src.indexOf(';', i + 1);
      if (semi > i + 1 && semi - i <= 12) {
        const token = src.slice(i, semi + 1);
        const decoded = decodeEntity(token, src.slice(i + 1, semi));
        if (decoded !== token) {
          addLiteral(decoded);
          i = semi + 1;
          continue;
        }
      }
    }

    addLiteral(ch);
    i += 1;
  }
  flush();
  return runs;
}

function addBlockLoss(ctx, code) {
  if (!ctx.losses || !ctx.seen) return;
  addLoss(ctx.losses, ctx.seen, code, ctx.blockId);
}

function addImageLoss(ctx, code) {
  addBlockLoss(ctx, code);
}

function stripInlineCodeForScan(raw) {
  return raw.replace(/`+[^`]*`+/g, '');
}

function detectInlineConstructs(raw, ctx) {
  if (!ctx.losses || !ctx.seen) return;
  const scan = stripInlineCodeForScan(raw).replace(/\\./g, ' ');
  const withoutAutolinks = scan.replace(/<[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+>/g, '');
  if (/<[A-Za-z][^>]*>|<\/[A-Za-z][^>]*>|<!--/.test(withoutAutolinks)) addBlockLoss(ctx, 'html-as-text');
  if (/\[\^[^\]]+\]/.test(scan) || /^ {0,3}\[\^[^\]]+\]:/m.test(scan)) addBlockLoss(ctx, 'footnote-as-text');
  if (/\[快照：[^\]]*\]/.test(scan)) addBlockLoss(ctx, 'snapshot-as-text');
  if (/\$\$[^$]+\$\$|\$[^$\n]+\$/.test(scan)) addBlockLoss(ctx, 'math-as-text');
  if (/==[^=\n]+==/.test(scan)
    || /(^|[^~])~[^~\n]+~(?=[^~]|$)/.test(scan)
    || /\^[^\^\n]+\^/.test(scan)
    || /\[![A-Za-z]+\]/.test(scan)
    || /\[TOC\]/i.test(scan)
    || /\{#[^}]+\}/.test(scan)) {
    addBlockLoss(ctx, 'markdown-extension-as-text');
  }
}

function textBlockFromRuns(id, runs) {
  return { id, type: 'text', runs: Array.isArray(runs) ? runs : [] };
}

function normalizeLines(markdown) {
  let text = typeof markdown === 'string' ? markdown : '';
  if (text.startsWith('\ufeff')) text = text.slice(1);
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function thematicBreak(line) {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function headingMatch(line) {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  let content = match[2] || '';
  content = content.replace(/[ \t]+#+[ \t]*$/, '').replace(/[ \t]+$/, '');
  return { level: match[1].length, content };
}

function listItemMatch(line) {
  const match = /^( *)([-+*]|\d+[.)])[ \t]+(.*)$/.exec(line);
  if (!match) return null;
  const spaces = match[1].replace(/\t/g, '    ');
  const marker = match[2];
  const ordered = /\d/.test(marker[0]);
  const task = !ordered ? /^\[([ xX])\](?:[ \t]+(.*))?$/.exec(match[3]) : null;
  return {
    indentCols: spaces.length,
    ordered,
    marker,
    task: task ? { checked: task[1].toLowerCase() === 'x', content: task[2] || '' } : null,
    content: task ? (task[2] || '') : match[3],
    contentCol: spaces.length + marker.length + 1,
  };
}

function fenceMatch(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const info = match[2] || '';
  if (fence[0] === '`' && info.includes('`')) return null;
  return { char: fence[0], length: fence.length, info: info.trim() };
}

function tableDelimiter(line) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?$/.test(trimmed)
    || /^\|\s*:?-{1,}:?\s*\|$/.test(trimmed);
}

function htmlBlockStart(line) {
  return /^ {0,3}(?:<!--|<\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/?>|$)|<!DOCTYPE|<\?|<!\[CDATA\[)/.test(line);
}

function stripLineEnd(line) {
  let text = line.replace(/[ \t]+$/, '');
  if (text.endsWith('\\') && !text.endsWith('\\\\')) {
    // CommonMark hard break via trailing backslash.
    text = text.slice(0, -1).replace(/[ \t]+$/, '');
  }
  return text;
}

function joinLines(lines) {
  return lines.map(stripLineEnd).join('\n');
}

function collectReferences(lines) {
  const references = new Map();
  const skip = new Set();
  let inFence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = fenceMatch(line);
    if (fence) {
      if (!inFence) inFence = fence;
      else if (fence.char === inFence.char && fence.length >= inFence.length && !fence.info) inFence = null;
      continue;
    }
    if (inFence) continue;
    const match = /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*(\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/.exec(line);
    if (!match) continue;
    const label = decodeInlineText(match[1]).replace(/\s+/g, ' ').trim().toLowerCase();
    if (!label || references.has(label)) continue;
    let href = match[2];
    if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1);
    references.set(label, decodeInlineText(href));
    skip.add(i);
  }
  return { references, skip };
}

function makeId() {
  return crypto.randomUUID();
}

function imageSyntaxMatch(text) {
  const match = /^!\[((?:\\.|[^\]\\])*)\]\(((?:\\.|[^)])*)\)$/.exec(text.trim());
  if (!match) return null;
  return { alt: decodeInlineText(match[1]), url: decodeDestination(match[2]), rawUrl: match[2].trim() };
}

/**
 * Import Markdown text into a fresh NoteDoc v2 doc (MDI-10/11/12).
 * The raw input size is checked against the 256 KiB NoteDoc cap BEFORE parsing.
 * @returns {Promise<{doc: object, losses: Array, assets: Array}>}
 */
export async function importMarkdown(markdown, {
  assets = new Map(),
  normalize = null,
  now = Date.now(),
  title = '',
} = {}) {
  if (typeof markdown !== 'string') {
    const error = new Error('Markdown 内容无效');
    error.code = 'invalid_schema';
    throw error;
  }
  // Reject oversized input before any parsing work.
  const rawBytes = new TextEncoder().encode(markdown).byteLength;
  if (rawBytes > MARKDOWN_IMPORT_MAX_BYTES) {
    const error = new Error('Markdown 文件超过 256 KiB，无法导入');
    error.code = 'too_large';
    throw error;
  }

  const assetMap = assets instanceof Map ? assets : new Map(Object.entries(assets || {}));
  const losses = [];
  const seen = new Set();
  const blocks = [];
  const refs = [];
  const assetRefs = new Map();
  const importedAssets = new Map();
  const lines = normalizeLines(markdown);
  const { references, skip } = collectReferences(lines);
  const docId = makeId();

  function pushBlock(block) {
    blocks.push(block);
    return block;
  }

  function makeContext(blockId) {
    return { losses, seen, blockId, references };
  }

  async function resolveLocalAsset(url) {
    const clean = String(url || '').trim();
    const match = ASSET_PATH_RE.exec(clean);
    if (!match) return null;
    const sha = match[1].toLowerCase();
    let bytes = assetMap.get(clean);
    if (!bytes && clean.startsWith('./')) bytes = assetMap.get(clean.slice(2));
    if (!bytes) bytes = assetMap.get(`assets/${sha}.${match[2].toLowerCase()}`);
    if (!bytes) return { missing: true, sha };
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let info;
    try {
      info = inspectImageBytes(data, { name: `assets/${sha}.${match[2]}` });
    } catch {
      return { invalid: true, sha };
    }
    const actual = await sha256Hex(data);
    if (actual !== sha) return { invalid: true, sha };
    if (ASSET_EXT_BY_MIME[info.mime] !== match[2].toLowerCase().replace('jpeg', 'jpg')) {
      return { invalid: true, sha };
    }
    if (!assetRefs.has(sha)) {
      const ref = {
        id: makeId(),
        kind: 'asset',
        sha256: sha,
        mime: info.mime,
        bytes: info.bytes,
        width: info.width,
        height: info.height,
        name: `assets/${sha}.${match[2].toLowerCase()}`.split('/').pop(),
      };
      assetRefs.set(sha, ref);
      refs.push(ref);
      importedAssets.set(sha, {
        sha256: sha,
        mime: info.mime,
        bytes: info.bytes,
        width: info.width,
        height: info.height,
        name: ref.name,
        data,
      });
    }
    return { ref: assetRefs.get(sha) };
  }

  async function makeImageOrDegradedBlock(alt, url, rawUrl, blockId) {
    const ctx = makeContext(blockId);
    if (ASSET_PATH_RE.test(url.trim()) || ASSET_PATH_RE.test(`./${url.trim().replace(/^\.\//, '')}`)) {
      const resolved = await resolveLocalAsset(url);
      if (resolved && resolved.ref) {
        return { id: blockId, type: 'image', ref: resolved.ref.id, alt };
      }
      addBlockLoss(ctx, 'image-asset-missing');
      return textBlockFromRuns(blockId, [{ text: `![${alt}](${rawUrl})` }]);
    }
    addBlockLoss(ctx, 'image-external-not-fetched');
    if (isSafeHref(url)) {
      return textBlockFromRuns(blockId, [{ text: alt || url, marks: ['link'], href: url }]);
    }
    return textBlockFromRuns(blockId, [{ text: `![${alt}](${rawUrl})` }]);
  }

  function pushRunsBlock(blockId, type, runs, extra = {}) {
    const block = { id: blockId, type, ...extra, runs };
    blocks.push(block);
    return block;
  }

  let i = 0;
  // YAML front matter stays verbatim as plain text (not interpreted).
  if (lines.length && /^---[ \t]*$/.test(lines[0])) {
    let end = -1;
    for (let j = 1; j < lines.length; j += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j])) { end = j; break; }
    }
    if (end > 0) {
      const raw = lines.slice(0, end + 1).join('\n');
      pushBlock(textBlockFromRuns(makeId(), [{ text: raw }]));
      i = end + 1;
    }
  }

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || skip.has(i)) { i += 1; continue; }

    // Fenced code block.
    const fence = fenceMatch(line);
    if (fence) {
      const content = [];
      i += 1;
      while (i < lines.length) {
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) {
          i += 1;
          break;
        }
        content.push(lines[i]);
        i += 1;
      }
      let language = fence.info;
      if (language.length > 32) {
        language = cpSlice(language, 32);
        addLoss(losses, seen, 'language-truncated', null);
      }
      pushBlock({ id: makeId(), type: 'code', language, text: content.join('\n') });
      continue;
    }

    // ATX heading.
    const heading = headingMatch(line);
    if (heading) {
      const blockId = makeId();
      const ctx = makeContext(blockId);
      const content = heading.content;
      detectInlineConstructs(content, ctx);
      const runs = parseInline(content, ctx);
      pushRunsBlock(blockId, 'heading', runs, { level: heading.level });
      i += 1;
      continue;
    }

    // HTML block.
    if (htmlBlockStart(line)) {
      const rawLines = [];
      while (i < lines.length && lines[i].trim()) {
        rawLines.push(lines[i]);
        i += 1;
      }
      const blockId = makeId();
      addLoss(losses, seen, 'html-as-text', blockId);
      pushBlock(textBlockFromRuns(blockId, [{ text: rawLines.join('\n') }]));
      continue;
    }

    // Math block.
    if (/^ {0,3}\$\$/.test(line)) {
      const rawLines = [line];
      i += 1;
      let closed = /\$\$[ \t]*$/.test(line.trim()) && line.trim().length > 2;
      while (!closed && i < lines.length) {
        rawLines.push(lines[i]);
        if (/\$\$[ \t]*$/.test(lines[i].trim())) closed = true;
        i += 1;
      }
      const blockId = makeId();
      addLoss(losses, seen, 'math-as-text', blockId);
      pushBlock(textBlockFromRuns(blockId, [{ text: rawLines.join('\n') }]));
      continue;
    }

    // GFM table (kept as raw text, not structured).
    if (line.includes('|') && i + 1 < lines.length && tableDelimiter(lines[i + 1])) {
      const rawLines = [];
      while (i < lines.length && lines[i].trim()) {
        rawLines.push(lines[i]);
        i += 1;
      }
      const blockId = makeId();
      addLoss(losses, seen, 'table-as-text', blockId);
      pushBlock(textBlockFromRuns(blockId, [{ text: rawLines.join('\n') }]));
      continue;
    }

    // Footnote definition line.
    if (/^ {0,3}\[\^[^\]]+\]:/.test(line)) {
      const rawLines = [];
      while (i < lines.length && lines[i].trim()) {
        rawLines.push(lines[i]);
        i += 1;
      }
      const blockId = makeId();
      addLoss(losses, seen, 'footnote-as-text', blockId);
      pushBlock(textBlockFromRuns(blockId, [{ text: rawLines.join('\n') }]));
      continue;
    }

    // Blockquote (consecutive `>` lines; an empty `>` line separates quotes).
    if (/^ {0,3}>/.test(line)) {
      const group = [];
      const flushQuote = () => {
        if (!group.length) return;
        const raw = group.join('\n');
        const blockId = makeId();
        const ctx = makeContext(blockId);
        detectInlineConstructs(raw, ctx);
        const runs = parseInline(raw, ctx);
        if (runs.length || runsPlainText(runs)) pushRunsBlock(blockId, 'quote', runs);
        else addLoss(losses, seen, 'empty-block-dropped', blockId);
        group.length = 0;
      };
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        const raw = lines[i].replace(/^ {0,3}> ?/, '');
        if (!raw.trim()) {
          flushQuote();
          i += 1;
          continue;
        }
        group.push(stripLineEnd(raw));
        i += 1;
      }
      flushQuote();
      continue;
    }

    // List / todo items (consecutive lines, lazy continuation included).
    if (listItemMatch(line)) {
      const stack = []; // { contentCol }
      let pending = null;
      const flushItem = () => {
        if (!pending) return;
        const item = pending;
        pending = null;
        const blockId = makeId();
        const ctx = makeContext(blockId);
        let linesForItem = item.lines.slice();
        if (item.task) linesForItem = linesForItem.length
          ? linesForItem
          : [''];
        const raw = joinLines(linesForItem);
        if (!raw.trim() && !item.task) {
          addLoss(losses, seen, 'empty-block-dropped', blockId);
          return;
        }
        detectInlineConstructs(raw, ctx);
        const runs = parseInline(raw, ctx);
        let indent = item.level;
        if (indent > 5) {
          indent = 5;
          addLoss(losses, seen, 'indent-clamped', blockId);
        }
        if (item.task) {
          pushRunsBlock(blockId, 'todo', runs, { checked: item.task.checked, indent });
        } else {
          pushRunsBlock(blockId, 'list', runs, { ordered: item.ordered, indent });
        }
      };

      while (i < lines.length) {
        const current = lines[i];
        const item = listItemMatch(current);
        if (item) {
          flushItem();
          while (stack.length && item.indentCols < stack[stack.length - 1].contentCol) stack.pop();
          const level = stack.length ? stack.length : 0;
          const markerWidth = item.task ? 2 : item.contentCol - item.indentCols;
          stack.push({ contentCol: item.indentCols + markerWidth });
          pending = {
            ordered: item.ordered,
            task: item.task,
            level,
            lines: [stripLineEnd(item.content)],
          };
          i += 1;
          continue;
        }
        if (!current.trim()) break;
        // Lazy continuation belongs to the current list item paragraph.
        if (pending && (current.startsWith(' ') || current.startsWith('\t') || pending.lines.length === 1
          || /^ {0,3}\S/.test(current))) {
          if (fenceMatch(current) || headingMatch(current) || thematicBreak(current)) break;
          pending.lines.push(stripLineEnd(current.trimStart()));
          i += 1;
          continue;
        }
        break;
      }
      flushItem();
      continue;
    }

    // Indented code block (4 spaces / tab).
    if (/^(?: {4}|\t)/.test(line)) {
      const rawLines = [];
      while (i < lines.length) {
        if (!lines[i].trim()) {
          rawLines.push('');
          i += 1;
          continue;
        }
        if (!/^(?: {4}|\t)/.test(lines[i])) break;
        rawLines.push(lines[i].replace(/^(?: {4}|\t)/, ''));
        i += 1;
      }
      while (rawLines.length && !rawLines[rawLines.length - 1].trim()) rawLines.pop();
      pushBlock({ id: makeId(), type: 'code', language: '', text: rawLines.join('\n') });
      continue;
    }

    // Thematic break.
    if (thematicBreak(line)) {
      pushBlock({ id: makeId(), type: 'divider' });
      i += 1;
      continue;
    }

    // Paragraph (with setext heading detection).
    const paragraph = [];
    let setextLevel = 0;
    while (i < lines.length) {
      const current = lines[i];
      if (!current.trim() || skip.has(i)) break;
      const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(current);
      if (setext && paragraph.length) {
        setextLevel = setext[1][0] === '=' ? 1 : 2;
        i += 1;
        break;
      }
      if (paragraph.length) {
        if (fenceMatch(current) || headingMatch(current) || thematicBreak(current)
          || /^ {0,3}>/.test(current) || htmlBlockStart(current) || listItemMatch(current)
          || (/^ {0,3}\$\$/.test(current)) || /^ {0,3}\[\^[^\]]+\]:/.test(current)) {
          break;
        }
        if (paragraph[paragraph.length - 1].includes('|') && tableDelimiter(current)) break;
      }
      if (paragraph.length === 0 && /^(?: {4}|\t)/.test(current)) break;
      paragraph.push(stripLineEnd(current));
      i += 1;
    }
    if (!paragraph.length) continue;
    const raw = joinLines(paragraph);
    const blockId = makeId();
    if (setextLevel) {
      const ctx = makeContext(blockId);
      detectInlineConstructs(raw, ctx);
      const runs = parseInline(raw, ctx);
      pushRunsBlock(blockId, 'heading', runs, { level: setextLevel });
      continue;
    }
    const singleImage = !raw.includes('\n') ? imageSyntaxMatch(raw) : null;
    if (singleImage) {
      const block = await makeImageOrDegradedBlock(singleImage.alt, singleImage.url, singleImage.rawUrl, blockId);
      blocks.push(block);
      continue;
    }
    const ctx = makeContext(blockId);
    detectInlineConstructs(raw, ctx);
    const runs = parseInline(raw, ctx);
    if (!runs.length) {
      // Empty paragraph markers collapse; NoteDoc needs blocks for a new note.
      addLoss(losses, seen, 'empty-block-dropped', blockId);
      continue;
    }
    pushRunsBlock(blockId, 'text', runs);
  }

  if (!blocks.length) {
    blocks.push({ id: makeId(), type: 'text', runs: [] });
  }

  const rawDoc = {
    format: 'pixweft-note',
    schemaVersion: 2,
    id: docId,
    title: typeof title === 'string' ? title : '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    blocks,
    refs,
  };

  let doc = rawDoc;
  let json = JSON.stringify(rawDoc);
  if (typeof normalize === 'function') {
    const normalized = normalize(json);
    json = normalized.json;
    doc = JSON.parse(normalized.json);
  }
  return { doc, json, losses, assets: [...importedAssets.values()] };
}

/** Persist imported package assets (content-addressed, deduped, never overwrite). */
export async function persistImportedAssets(store, assets, { now = Date.now() } = {}) {
  const saved = [];
  if (!store || typeof store.saveNoteAsset !== 'function') return saved;
  for (const asset of Array.isArray(assets) ? assets : []) {
    if (!asset || typeof asset.sha256 !== 'string' || !asset.data) continue;
    let existing = null;
    try {
      existing = typeof store.getNoteAsset === 'function' ? await store.getNoteAsset(asset.sha256) : null;
    } catch {
      existing = null;
    }
    if (existing && existing.data) {
      saved.push({ sha256: asset.sha256, deduped: true });
      continue;
    }
    await store.saveNoteAsset({
      sha256: asset.sha256,
      mime: asset.mime,
      bytes: asset.bytes,
      width: asset.width,
      height: asset.height,
      name: asset.name,
      data: asset.data.slice().buffer,
      createdAt: now,
    });
    saved.push({ sha256: asset.sha256, deduped: false });
  }
  return saved;
}

export function summarizeMarkdownLosses(losses) {
  const list = Array.isArray(losses) ? losses : [];
  if (!list.length) return { total: 0, messages: [] };
  const messages = [];
  const seen = new Set();
  for (const loss of list) {
    const message = loss && loss.message ? String(loss.message) : '';
    if (!message || seen.has(loss.code)) continue;
    seen.add(loss.code);
    messages.push(message);
  }
  return { total: list.length, messages };
}

export function isMarkdownPackage(bytes) {
  return isZipBytes(bytes);
}
