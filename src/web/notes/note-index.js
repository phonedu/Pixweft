// Application service: derived full-text index for the notes library.
// Rows live in IndexedDB `noteIndex` (keyPath noteId), are rebuildable from
// `notes` rows and stay local-only: never in NoteDoc, sync or backup.

export const NOTE_INDEX_VERSION = 1;
const TEXT_BLOCK_TYPES = new Set(['text', 'heading', 'list', 'todo', 'quote', 'code']);
const FALLBACK_TITLE_LIMIT = 30;

function blockPlain(block) {
  if (!block || typeof block !== 'object') return '';
  if (Array.isArray(block.runs)) {
    return block.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('');
  }
  return typeof block.text === 'string' ? block.text : '';
}

function fallbackTitleFromDoc(doc) {
  const blocks = Array.isArray(doc && doc.blocks) ? doc.blocks : [];
  for (const block of blocks) {
    if (!block || !TEXT_BLOCK_TYPES.has(block.type)) continue;
    const text = blockPlain(block).trim();
    if (text) return text.slice(0, FALLBACK_TITLE_LIMIT);
  }
  return '';
}

/** Full searchable plain text of a NoteDoc (all text blocks, image alt, snapshot labels). */
export function extractNoteText(doc) {
  const blocks = Array.isArray(doc && doc.blocks) ? doc.blocks : [];
  const refsById = new Map();
  for (const ref of Array.isArray(doc && doc.refs) ? doc.refs : []) {
    if (ref && typeof ref.id === 'string') refsById.set(ref.id, ref);
  }
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (TEXT_BLOCK_TYPES.has(block.type)) {
      const text = blockPlain(block).trim();
      if (text) parts.push(text);
      continue;
    }
    if (block.type === 'image') {
      const alt = typeof block.alt === 'string' ? block.alt.trim() : '';
      if (alt) parts.push(alt);
      continue;
    }
    if (block.type === 'snapshot') {
      const ref = refsById.get(block.ref);
      const label = ref && typeof ref.labelSnapshot === 'string' ? ref.labelSnapshot.trim() : '';
      if (label) parts.push(label);
      continue;
    }
    if (typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim());
  }
  return parts.join('\n');
}

function parseDocSource(record, doc) {
  if (doc && typeof doc === 'object') return doc;
  if (record && typeof record.doc === 'string') {
    try {
      const parsed = JSON.parse(record.doc);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* corrupt doc: index title only */ }
  }
  return null;
}

/** Build one derived index row from a note record (and optional parsed doc). */
export function buildNoteIndexEntry(record, doc = null, now = Date.now()) {
  const rec = record && typeof record === 'object' ? record : {};
  const source = parseDocSource(rec, doc);
  const title = typeof rec.title === 'string' ? rec.title : '';
  const fallbackTitle = typeof rec.fallbackTitle === 'string' && rec.fallbackTitle
    ? rec.fallbackTitle
    : fallbackTitleFromDoc(source);
  return {
    noteId: rec.id,
    version: NOTE_INDEX_VERSION,
    title,
    fallbackTitle,
    text: source ? extractNoteText(source) : '',
    updatedAt: Number(rec.updatedAt) || 0,
    indexedAt: now,
  };
}

/** Compare note rows with stored index rows; list upserts and orphan deletes. */
export function planIndexChanges(records, entriesById, now = Date.now()) {
  const upserts = [];
  const deletes = [];
  const seen = new Set();
  const existing = entriesById && typeof entriesById === 'object' ? entriesById : {};
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || !rec.id) continue;
    seen.add(rec.id);
    const row = existing[rec.id];
    if (row && Number(row.updatedAt) === Number(rec.updatedAt) && typeof row.text === 'string') continue;
    upserts.push(buildNoteIndexEntry(rec, null, now));
  }
  for (const id of Object.keys(existing)) {
    if (!seen.has(id)) deletes.push(id);
  }
  return { upserts, deletes };
}

/**
 * Ensure the derived index matches the current note rows. Persistence errors
 * degrade to the in-memory map so search still works; the next pass retries.
 */
export async function ensureNoteIndex(store, records, { now = Date.now() } = {}) {
  const list = Array.isArray(records) ? records : [];
  let persisted = {};
  if (store && typeof store.listNoteIndex === 'function') {
    try {
      const rows = await store.listNoteIndex();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row && typeof row.noteId === 'string') persisted[row.noteId] = row;
      }
    } catch {
      persisted = {};
    }
  }
  // listNotes() returns metadata only; stale/missing rows are hydrated with
  // the full doc before deriving their index text (load failure skips the row
  // so the next refresh retries it).
  const upserts = [];
  const deletes = [];
  const seen = new Set();
  for (const meta of list) {
    if (!meta || !meta.id) continue;
    seen.add(meta.id);
    const row = persisted[meta.id];
    if (row && Number(row.updatedAt) === Number(meta.updatedAt) && typeof row.text === 'string') continue;
    let rec = meta;
    if (typeof rec.doc !== 'string' && store && typeof store.loadNote === 'function') {
      let full = null;
      try {
        full = await store.loadNote(meta.id);
      } catch {
        full = null;
      }
      if (!full || typeof full.doc !== 'string') continue;
      rec = {
        ...meta,
        title: typeof full.title === 'string' ? full.title : meta.title,
        fallbackTitle: (typeof meta.fallbackTitle === 'string' && meta.fallbackTitle)
          || (typeof full.fallbackTitle === 'string' ? full.fallbackTitle : ''),
        updatedAt: Number(meta.updatedAt) || Number(full.updatedAt) || 0,
        doc: full.doc,
      };
    }
    upserts.push(buildNoteIndexEntry(rec, null, now));
  }
  for (const id of Object.keys(persisted)) {
    if (!seen.has(id)) deletes.push(id);
  }
  const entries = { ...persisted };
  for (const entry of upserts) entries[entry.noteId] = entry;
  for (const id of deletes) delete entries[id];
  if (upserts.length && store && typeof store.saveNoteIndexEntries === 'function') {
    try { await store.saveNoteIndexEntries(upserts); } catch { /* in-memory only */ }
  }
  if (deletes.length && store && typeof store.removeNoteIndexEntries === 'function') {
    try { await store.removeNoteIndexEntries(deletes); } catch { /* best-effort */ }
  }
  return entries;
}

function lowerSame(text) {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : text;
}

function compactWithMap(text) {
  const lower = lowerSame(text);
  let compact = '';
  const map = [];
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i];
    if (/\s/.test(ch)) continue;
    compact += ch;
    map.push(i);
  }
  return { compact, map };
}

/**
 * Match ranges [start, end) for a query in `text`: case-insensitive substring
 * first, then whitespace-insensitive compact matching (same semantics as the
 * original library search, now with original-text offsets for highlighting).
 */
export function findMatchRanges(text, query) {
  if (typeof text !== 'string' || !text) return [];
  const raw = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!raw) return [];
  const lower = lowerSame(text);
  const ranges = [];
  let at = 0;
  while (at <= lower.length - raw.length) {
    const hit = lower.indexOf(raw, at);
    if (hit < 0) break;
    ranges.push([hit, hit + raw.length]);
    at = hit + Math.max(1, raw.length);
  }
  if (ranges.length) return ranges;
  const qCompact = raw.replace(/\s+/g, '');
  if (!qCompact) return [];
  const { compact, map } = compactWithMap(text);
  let cat = 0;
  while (cat <= compact.length - qCompact.length) {
    const hit = compact.indexOf(qCompact, cat);
    if (hit < 0) break;
    const start = map[hit];
    const end = map[hit + qCompact.length - 1] + 1;
    ranges.push([start, end]);
    cat = hit + Math.max(1, qCompact.length);
  }
  return ranges;
}

/** Split text into plain / highlighted segments (no HTML; caller renders textContent). */
export function highlightParts(text, query) {
  const source = typeof text === 'string' ? text : '';
  if (!source) return [];
  const ranges = findMatchRanges(source, query);
  if (!ranges.length) return [{ text: source, hit: false }];
  const parts = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push({ text: source.slice(cursor, start), hit: false });
    parts.push({ text: source.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < source.length) parts.push({ text: source.slice(cursor), hit: false });
  return parts;
}

/** Short single-line snippet around the first match in indexed body text. */
export function buildSnippet(text, query, { max = 120, before = 36 } = {}) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const ranges = findMatchRanges(flat, query);
  if (!ranges.length) return flat.slice(0, max);
  const [start, end] = ranges[0];
  let from = Math.max(0, start - before);
  let to = Math.min(flat.length, Math.max(end, from + max));
  if (to - from < max) from = Math.max(0, to - max);
  let out = flat.slice(from, to);
  if (from > 0) out = `…${out}`;
  if (to < flat.length) out = `${out}…`;
  return out;
}

/** Full-text match test across index fields and record metadata. */
export function noteMatchesQuery(entry, record, query) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return true;
  const e = entry || {};
  const rec = record || {};
  const fields = [
    e.title, e.fallbackTitle, rec.title, rec.fallbackTitle, rec.excerpt, e.text,
  ];
  for (const field of fields) {
    if (typeof field === 'string' && field && findMatchRanges(field, q).length) return true;
  }
  return false;
}
