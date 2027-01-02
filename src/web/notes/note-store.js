// Application service: note save queue, conflict guard and derived metadata.
// No DOM, no Lexical, no host shell imports. The only writer of `notes` rows.

export const NOTE_SAVE_DEBOUNCE_MS = 200;
export const NOTE_EXCERPT_LIMIT = 200;
export const NOTE_FALLBACK_TITLE_LIMIT = 30;
export const NOTE_TRASH_RETENTION_DAYS = 30;
export const NOTE_TRASH_RETENTION_MS = NOTE_TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Pinned / trashed flags are local record metadata (never in NoteDoc). */
export function isPinnedRecord(rec) {
  return Boolean(rec && Number(rec.pinnedAt) > 0);
}

export function isTrashedRecord(rec) {
  return Boolean(rec && Number(rec.trashedAt) > 0);
}

export function trashWindow(now = Date.now()) {
  const trashedAt = Number(now) || Date.now();
  return { trashedAt, trashExpiresAt: trashedAt + NOTE_TRASH_RETENTION_MS };
}

/** Whole days left until automatic purge (0 once expired). */
export function trashRemainingDays(rec, now = Date.now()) {
  const expires = Number(rec && rec.trashExpiresAt) || 0;
  if (!expires) return 0;
  const day = 24 * 60 * 60 * 1000;
  return Math.max(0, Math.ceil((expires - (Number(now) || Date.now())) / day));
}

export function splitNotesByTrash(records) {
  const active = [];
  const trashed = [];
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec) continue;
    if (isTrashedRecord(rec)) trashed.push(rec);
    else active.push(rec);
  }
  return { active, trashed };
}

export async function setNotePinned(store, noteId, pinned, now = Date.now()) {
  if (!store || typeof store.updateNoteMeta !== 'function') throw new Error('存储不支持更新笔记元数据');
  return store.updateNoteMeta(noteId, { pinnedAt: pinned ? (Number(now) || Date.now()) : null });
}

export async function moveNoteToTrash(store, noteId, now = Date.now()) {
  if (!store || typeof store.updateNoteMeta !== 'function') throw new Error('存储不支持更新笔记元数据');
  return store.updateNoteMeta(noteId, trashWindow(now));
}

export async function restoreNoteFromTrash(store, noteId) {
  if (!store || typeof store.updateNoteMeta !== 'function') throw new Error('存储不支持更新笔记元数据');
  return store.updateNoteMeta(noteId, { trashedAt: null, trashExpiresAt: null });
}

/** Permanently remove trashed notes whose retention window has passed. */
export async function purgeExpiredTrash(store, now = Date.now()) {
  if (!store || typeof store.listNotes !== 'function' || typeof store.removeNote !== 'function') return [];
  let list = [];
  try { list = await store.listNotes(); } catch { return []; }
  const cutoff = Number(now) || Date.now();
  const removed = [];
  for (const rec of Array.isArray(list) ? list : []) {
    if (!rec || !rec.id || !isTrashedRecord(rec)) continue;
    const expires = Number(rec.trashExpiresAt) || 0;
    if (!expires || expires > cutoff) continue;
    try {
      await store.removeNote(rec.id);
      removed.push(rec.id);
    } catch { /* retry on the next lazy sweep */ }
  }
  return removed;
}

/** Permanently empty the trash (caller confirms with the user first). */
export async function emptyTrash(store) {
  if (!store || typeof store.listNotes !== 'function' || typeof store.removeNote !== 'function') return [];
  let list = [];
  try { list = await store.listNotes(); } catch { return []; }
  const removed = [];
  for (const rec of Array.isArray(list) ? list : []) {
    if (!rec || !rec.id || !isTrashedRecord(rec)) continue;
    try {
      await store.removeNote(rec.id);
      removed.push(rec.id);
    } catch { /* keep the row; caller can retry */ }
  }
  return removed;
}

const MESSAGE_TOO_LARGE = '笔记过大，请拆分或删除部分内容';
const NOTE_TOP_KEYS = new Set([
  'format', 'schemaVersion', 'id', 'title', 'revision', 'createdAt', 'updatedAt', 'blocks', 'refs',
]);

/** Unknown top-level NoteDoc fields are preserved across editor saves. */
function topLevelExtras(doc) {
  const out = {};
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return out;
  for (const [key, value] of Object.entries(doc)) {
    if (!NOTE_TOP_KEYS.has(key)) out[key] = value;
  }
  return out;
}

const TEXT_BLOCK_TYPES = new Set(['text', 'heading', 'list', 'todo', 'quote', 'code']);
// Effective-content rule: letters, numbers and symbols (including emoji) count;
// whitespace, controls, zero-width/format chars and punctuation do not.
const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}\p{S}]/u;

function blockPlainText(block) {
  if (!block || typeof block !== 'object') return '';
  if (Array.isArray(block.runs)) {
    return block.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('');
  }
  return typeof block.text === 'string' ? block.text : '';
}

/** Plain-text excerpt derived from normalized blocks (single source of truth). */
export function deriveExcerpt(doc) {
  const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
  const text = blocks
    .filter((block) => block && TEXT_BLOCK_TYPES.has(block.type))
    .map(blockPlainText)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, NOTE_EXCERPT_LIMIT);
}

/** First non-empty text block, used as the library title fallback. */
export function deriveFallbackTitle(doc) {
  const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
  for (const block of blocks) {
    if (!block || !TEXT_BLOCK_TYPES.has(block.type)) continue;
    const text = blockPlainText(block).trim();
    if (text) return text.slice(0, NOTE_FALLBACK_TITLE_LIMIT);
  }
  return '';
}

/**
 * Whether a NoteDoc has effective content for a new-note draft. The title is
 * deliberately ignored. Text blocks need at least one letter/number/symbol;
 * snapshot/image/unknown blocks count on their own; divider and empty text
 * blocks do not.
 */
export function hasEffectiveContent(doc) {
  const blocks = Array.isArray(doc?.blocks) ? doc.blocks : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (TEXT_BLOCK_TYPES.has(block.type)) {
      if (MEANINGFUL_CHAR_RE.test(blockPlainText(block))) return true;
      continue;
    }
    if (block.type === 'divider') continue;
    return true;
  }
  return false;
}

/**
 * Active (non-trashed) notes whose `refs[]` point at `projectId`. Reverse
 * lookup over `listNotes()` rows: derived on demand, never a stored ledger.
 */
export function notesReferencingProject(records, projectId) {
  const id = typeof projectId === 'string' ? projectId : '';
  if (!id) return [];
  return (Array.isArray(records) ? records : []).filter((rec) => rec
    && !isTrashedRecord(rec)
    && Array.isArray(rec.refs)
    && rec.refs.some((ref) => ref && ref.projectId === id));
}

export function countNotesReferencingProject(records, projectId) {
  return notesReferencingProject(records, projectId).length;
}

/** Fresh NoteDoc v2 before normalization. Caller passes the host normalize port. */
export function createEmptyNoteDoc(now = Date.now(), title = '', snapshotRef = null) {
  const hasSnapshot = Boolean(snapshotRef && snapshotRef.id && snapshotRef.kind === 'snapshot');
  return {
    format: 'pixweft-note',
    schemaVersion: 2,
    id: crypto.randomUUID(),
    title: typeof title === 'string' ? title : '',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    blocks: hasSnapshot
      ? [
        { id: crypto.randomUUID(), type: 'snapshot', ref: snapshotRef.id },
        { id: crypto.randomUUID(), type: 'text', runs: [] },
      ]
      : [{ id: crypto.randomUUID(), type: 'text', runs: [] }],
    refs: hasSnapshot ? [snapshotRef] : [],
  };
}

/**
 * Build and normalize a brand-new draft document without touching IndexedDB.
 * `title` is only pre-filled by project/editor entry points; other entries
 * leave it empty. `snapshotRef` (project/frame/layer entries) seeds a
 * snapshot reference block as the first block, reusing the existing ref card
 * and state machine. Returns `{ doc, json }`.
 */
export function buildNewNoteDraft(normalize, { title = '', snapshotRef = null, now = Date.now() } = {}) {
  const base = createEmptyNoteDoc(now, title, snapshotRef);
  const normalized = normalize(JSON.stringify(base));
  const doc = JSON.parse(normalized.json);
  return { doc, json: normalized.json };
}

/** Build a final notes row for a committed draft (revision 1, fresh stamps). */
export function buildCommittedNoteRecord(doc, normalize, now = Date.now()) {
  const base = {
    ...doc,
    format: 'pixweft-note',
    schemaVersion: 2,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const normalized = normalize(JSON.stringify(base));
  const outDoc = JSON.parse(normalized.json);
  return {
    doc: outDoc,
    record: {
      id: outDoc.id,
      title: outDoc.title,
      excerpt: deriveExcerpt(outDoc),
      fallbackTitle: deriveFallbackTitle(outDoc),
      createdAt: outDoc.createdAt,
      updatedAt: outDoc.updatedAt,
      refs: outDoc.refs,
      doc: normalized.json,
    },
  };
}

/**
 * Build and normalize a brand-new note record without touching IndexedDB.
 * Returns `{ record, doc }`.
 */
export function buildNewNoteRecord(normalize, now = Date.now(), title = '') {
  const built = buildNewNoteDraft(normalize, { title, now });
  const doc = built.doc;
  return {
    doc,
    record: {
      id: doc.id,
      title: doc.title,
      excerpt: deriveExcerpt(doc),
      fallbackTitle: deriveFallbackTitle(doc),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      refs: doc.refs,
      doc: built.json,
    },
  };
}

function errorText(error, fallback) {
  const message = error && error.message ? String(error.message) : '';
  return message || fallback;
}

/**
 * @param {object} opts
 * @param {object} opts.store       NoteStore port (storage.js note APIs)
 * @param {(text: string) => { json: string, readOnly?: boolean }} opts.normalize
 * @param {{ toast?: Function }} opts.host
 * @param {() => object} opts.buildDoc  complete NoteDoc snapshot from the page/editor
 * @param {object} opts.initialRecord   full notes row (`updatedAt` is the lock token)
 * @param {object} opts.initialDoc      parsed NoteDoc after normalization
 */
export function createNoteStore({
  store,
  normalize,
  host,
  buildDoc,
  initialRecord,
  initialDoc,
  readOnly = false,
  draft = false,
  onSaved = null,
  onStatus = null,
}) {
  const meta = {
    id: initialDoc.id,
    title: typeof initialDoc.title === 'string' ? initialDoc.title : '',
    revision: Number(initialDoc.revision) || 1,
    createdAt: Number(initialDoc.createdAt) || Date.now(),
    updatedAt: Number(initialRecord.updatedAt ?? initialDoc.updatedAt) || Date.now(),
    readOnly: Boolean(readOnly),
    extra: topLevelExtras(initialDoc),
  };

  let dirty = false;
  let composing = false;
  const composeWaiters = [];
  let timer = null;
  let saving = null;
  let disposed = false;
  let status = 'saved';
  let lastError = null;
  let lastOk = true;
  const COMPOSITION_WAIT_MS = 1500;

  const emit = () => {
    if (typeof onStatus === 'function') onStatus({ status, error: lastError, meta: { ...meta } });
  };

  const setStatus = (next, error = null) => {
    status = next;
    lastError = error;
    emit();
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, NOTE_SAVE_DEBOUNCE_MS);
  };

  const performOne = async () => {
    setStatus('saving');
    const base = buildDoc();
    const raw = draft
      ? {
        ...meta.extra,
        ...base,
        title: meta.title,
        revision: 1,
        createdAt: meta.createdAt,
        updatedAt: Math.max(Date.now(), meta.updatedAt + 1),
      }
      : {
        ...meta.extra,
        ...base,
        title: meta.title,
        revision: meta.revision + 1,
        updatedAt: Math.max(Date.now(), meta.updatedAt + 1),
      };
    let normalized;
    try {
      normalized = normalize(JSON.stringify(raw));
    } catch (error) {
      const code = error && error.code ? error.code : 'invalid_schema';
      const message = code === 'too_large' || code === 'too_many_blocks'
        ? MESSAGE_TOO_LARGE
        : errorText(error, '笔记校验失败');
      const info = { kind: 'validation_failed', code, message };
      setStatus('error', info);
      if (typeof host.toast === 'function') host.toast(message, { kind: 'error' });
      return false;
    }

    let doc;
    try {
      doc = JSON.parse(normalized.json);
    } catch (error) {
      const info = { kind: 'validation_failed', code: 'invalid_json', message: '笔记校验失败' };
      setStatus('error', info);
      if (typeof host.toast === 'function') host.toast(info.message, { kind: 'error' });
      return false;
    }

    const record = {
      id: doc.id,
      title: doc.title,
      excerpt: deriveExcerpt(doc),
      fallbackTitle: deriveFallbackTitle(doc),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      refs: Array.isArray(doc.refs) ? doc.refs : [],
      doc: normalized.json,
    };
    meta.extra = topLevelExtras(doc);

    try {
      if (draft) {
        await store.saveNoteDraft({
          id: doc.id,
          doc: normalized.json,
          createdAt: meta.createdAt,
          updatedAt: doc.updatedAt,
          savedAt: Date.now(),
        });
        meta.updatedAt = doc.updatedAt;
      } else {
        const saved = await store.saveNote(record, meta.updatedAt);
        if (typeof saved === 'number' && Number.isFinite(saved)) {
          doc.updatedAt = saved;
          meta.updatedAt = saved;
        } else {
          meta.updatedAt = doc.updatedAt;
        }
      }
      meta.revision = draft ? 1 : doc.revision;
      meta.title = doc.title;
      if (typeof onSaved === 'function') onSaved(doc);
      return true;
    } catch (error) {
      if (error && error.conflict) {
        const message = errorText(error, '笔记已在其他标签页修改');
        setStatus('error', { kind: 'conflict', message });
        if (typeof host.toast === 'function') host.toast(message, { kind: 'error' });
      } else {
        const message = `保存失败：${errorText(error, '无法写入本机存储')}`;
        setStatus('error', { kind: 'storage', message });
        if (typeof host.toast === 'function') host.toast(message, { kind: 'error' });
      }
      return false;
    }
  };

  // A close/switch mid-IME must not hang forever waiting for compositionend:
  // return false (unsaved) instead of blocking or persisting half-typed text.
  function waitForComposition() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), COMPOSITION_WAIT_MS);
      composeWaiters.push(() => finish(true));
    });
  }

  /** Drain pending changes serially. Returns true when the stored copy is clean. */
  async function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (meta.readOnly || disposed) {
      lastOk = !dirty || meta.readOnly;
      return lastOk;
    }
    let waitedComposition = false;
    for (;;) {
      if (saving) {
        // Another caller owns the in-flight drain; wait, then re-evaluate so a
        // flush queued behind it never starts a second concurrent saving loop.
        let result = false;
        try { result = await saving; } catch { result = false; }
        if (!result) return lastOk;
        continue;
      }
      if (composing && dirty) {
        // Never persist half-composed IME text: wait for compositionend, then
        // continue draining the dirty queue.
        if (waitedComposition) {
          lastOk = false;
          return false;
        }
        waitedComposition = true;
        const finished = await waitForComposition();
        if (disposed) return lastOk;
        if (!finished) {
          lastOk = false;
          return false;
        }
        continue;
      }
      if (!dirty) return lastOk;
      const mine = (async () => {
        let ok = true;
        while (dirty && ok) {
          if (composing) break;
          dirty = false;
          ok = await performOne();
          if (!ok) dirty = true;
        }
        if (composing && dirty) ok = false;
        lastOk = ok;
        if (ok) setStatus('saved');
        return ok;
      })();
      saving = mine;
      try {
        return await mine;
      } finally {
        if (saving === mine) saving = null;
      }
    }
  }

  function markDirty() {
    if (meta.readOnly || disposed) return;
    dirty = true;
    if (status !== 'saving') setStatus('dirty');
    // IME composition owns the text until it commits; never flush half-typed
    // pinyin. compositionend re-enters markDirty and restarts the debounce.
    if (composing) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return;
    }
    schedule();
  }

  function setComposing(active) {
    composing = Boolean(active);
    if (composing) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      return;
    }
    const waiters = composeWaiters.splice(0);
    for (const resolve of waiters) resolve();
    if (dirty && !timer && !saving) schedule();
  }

  function setTitle(title) {
    if (meta.readOnly || disposed) return;
    const next = typeof title === 'string' ? title : '';
    if (next === meta.title) return;
    meta.title = next;
    markDirty();
  }

  function dispose() {
    disposed = true;
    const waiters = composeWaiters.splice(0);
    for (const resolve of waiters) resolve();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    getMeta: () => ({ ...meta }),
    setTitle,
    markDirty,
    setComposing,
    flush,
    dispose,
    isDraft: () => Boolean(draft),
    isDirty: () => dirty,
    isSaving: () => Boolean(saving),
    getStatus: () => ({ status, error: lastError, meta: { ...meta } }),
  };
}