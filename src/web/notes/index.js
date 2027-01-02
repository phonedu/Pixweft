// Public facade of the notes module. The host imports ONLY this file.
// Lexical is never imported statically here — `./note-editor.js` is loaded on
// demand when a note page opens, keeping the vendor bundle out of first paint.

import { createNotePage } from './note-page.js';
import { createNotesHome } from './notes-home.js';
import { createNotePanel } from './note-panel.js';
import { assembleRef } from './snapshot.js';
import { inspectImageBytes, sha256Hex as sha256OfBytes } from './asset-store.js';
import {
  buildNewNoteDraft,
  countNotesReferencingProject,
  deriveExcerpt,
  deriveFallbackTitle,
  purgeExpiredTrash,
} from './note-store.js';

let deps = null;
let page = null;
let home = null;
let panel = null;
let initialized = false;

function toast(message, options) {
  if (deps && deps.host && typeof deps.host.toast === 'function') deps.host.toast(message, options);
}

/**
 * Wire the notes module once. `store`, `normalize` and `host` are injected by
 * the host shell (ports); notes never reaches into host modules.
 */
export function initNotes(nextDeps) {
  if (initialized) return;
  if (!nextDeps || !nextDeps.store || !nextDeps.normalize || !nextDeps.host) {
    throw new Error('initNotes requires { store, normalize, host }');
  }
  deps = nextDeps;
  initialized = true;

  // Headless seam (node tests): storage/sync write paths work without a DOM.
  if (typeof document === 'undefined') return;

  home = createNotesHome({
    store: deps.store,
    normalize: deps.normalize,
    host: deps.host,
    onOpenNote: (noteId) => { void openNote(noteId); },
    onOpenDraft: (draftId) => { void openNoteDraft(draftId); },
    onNewNote: () => { void createAndOpenNewNote(); },
  });
  page = createNotePage({
    store: deps.store,
    normalize: deps.normalize,
    host: deps.host,
    loadEditor: () => import('./note-editor.js'),
    onLibraryChanged: () => {
      if (home) void home.refresh();
      if (panel) void panel.refresh();
    },
    onClosed: () => {
      if (home) void home.openNotesSection();
      if (panel) void panel.refresh();
    },
  });
  home.init();
  panel = createNotePanel({
    store: deps.store,
    host: deps.host,
    onOpenNote: (noteId) => { void openNote(noteId); },
    onOpenAll: (projectId) => { void openNotesHome({ projectId }); },
    onNewNote: ({ title, snapshot }) => { void createAndOpenNewNote({ title, snapshot }); },
  });
  panel.mount();
}

/** Commands contributed to the host command palette. */
export function notesCommands() {
  return [
    {
      id: 'n:note',
      title: '笔记库',
      group: '笔记',
      run: () => openNotesHome(),
    },
    {
      id: 'n:snap',
      title: '插入当前画布快照',
      group: '笔记',
      run: () => insertCurrentSnapshot('frame'),
    },
  ];
}

export async function openNotesHome(options = {}) {
  if (!initialized || !home) return false;
  if (page && page.isOpen()) {
    const closed = await page.close();
    if (!closed) return false;
  }
  await home.openNotesSection({ projectId: options.projectId || null });
  return true;
}

export async function openNote(noteId) {
  if (!initialized || !noteId || !page) return false;
  const ok = await page.open(noteId);
  if (ok && home) void home.refresh();
  return ok;
}

export async function closeNotes() {
  if (!initialized || !page) return true;
  return page.close();
}

export async function openNoteDraft(draftId) {
  if (!initialized || !draftId || !page) return false;
  const ok = await page.openDraft(draftId);
  if (ok && home) void home.refresh();
  return ok;
}

/**
 * Every new-note entry starts a local draft: nothing is written to `notes`
 * until the page closes with effective content. `title` is only passed by
 * project/editor entries (current project name snapshot); other entries keep
 * it empty. `snapshot` ('frame' | 'layer') seeds the draft with a snapshot
 * reference block for the current project/frame/layer, reusing the existing
 * ref card and state machine; its captured project name is the default title.
 */
export async function createAndOpenNewNote({ title = '', snapshot = null } = {}) {
  if (!initialized || !page) return null;
  let snapshotRef = null;
  let resolvedTitle = typeof title === 'string' ? title : '';
  if (snapshot === 'frame' || snapshot === 'layer') {
    let target = null;
    try {
      target = deps.host && typeof deps.host.captureSnapshot === 'function'
        ? deps.host.captureSnapshot(snapshot)
        : null;
    } catch {
      target = null;
    }
    if (!target) {
      toast(snapshot === 'layer' ? '无法捕获当前图层快照' : '无法捕获当前画布快照', { kind: 'error' });
      return null;
    }
    snapshotRef = assembleRef(target);
    if (!resolvedTitle) {
      resolvedTitle = typeof target.labelSnapshot === 'string' ? target.labelSnapshot : '';
    }
  }
  let built;
  try {
    built = buildNewNoteDraft(deps.normalize, { title: resolvedTitle, snapshotRef });
  } catch (error) {
    toast((error && error.message) || '新建笔记失败', { kind: 'error' });
    return null;
  }
  const ok = await page.openDraft({ id: built.doc.id, doc: built.doc, json: built.json });
  if (ok && home) void home.refresh();
  if (ok && panel) void panel.refresh();
  return ok ? built.doc.id : null;
}

/** Count active notes whose refs point at `projectId` (reverse lookup). */
export async function notesCountForProject(projectId) {
  if (!initialized || !projectId) return 0;
  try {
    const list = await deps.store.listNotes();
    return countNotesReferencingProject(list, projectId);
  } catch {
    return 0;
  }
}

/** Refresh the right-panel notes tab after project/library changes. */
export function notesRefreshPanel() {
  if (panel) void panel.refresh();
}

export async function insertCurrentSnapshot(kind = 'frame') {
  if (!initialized || !page || !page.isOpen()) {
    toast('请先打开一篇笔记，再插入快照');
    return false;
  }
  return page.insertCanvasSnapshot(kind === 'layer' ? 'layer' : 'frame');
}

// ---------- host integration for sync and full backup ----------
// The host owns the network and the backup ZIP; these helpers keep NoteDoc
// normalization and record construction on the notes side of the boundary.

const encoder = () => new TextEncoder();
const decoder = () => new TextDecoder();

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function normalizeBytes(bytes) {
  const text = decoder().decode(bytes);
  const normalized = deps.normalize(text);
  const doc = JSON.parse(normalized.json);
  const readOnly = Boolean(normalized.readOnly);
  // Future schema versions are read-only: keep the original JSON text verbatim
  // instead of the canonical rewrite (which may reorder keys or restamp).
  return { text, normalized, doc, readOnly, json: readOnly ? text : normalized.json };
}

function recordFromDoc(doc, docJson) {
  return {
    id: doc.id,
    title: typeof doc.title === 'string' ? doc.title : '',
    excerpt: deriveExcerpt(doc),
    fallbackTitle: deriveFallbackTitle(doc),
    createdAt: Number(doc.createdAt),
    updatedAt: Number(doc.updatedAt),
    refs: Array.isArray(doc.refs) ? doc.refs : [],
    doc: docJson,
  };
}

// ---------- notes segment visibility preference (local-only) ----------

/** Whether the home library hides the notes segment (local-only preference). */
export function notesSegmentHidden() {
  if (home && typeof home.getSegmentHidden === 'function') return home.getSegmentHidden();
  return false;
}

export function setNotesSegmentHidden(hidden) {
  const value = Boolean(hidden);
  if (home && typeof home.setSegmentHidden === 'function') home.setSegmentHidden(value);
  return value;
}

/** Notes that are currently open with unsaved/unlanded edits. */
export function notesSyncDirtyIds() {
  if (!initialized || !page || typeof page.syncDirtyIds !== 'function') return [];
  return page.syncDirtyIds();
}

/** Collect canonical local note entries + tombstones for the sync controller. */
function collectAssetRefsFromDocString(docString, out) {
  if (!out || typeof docString !== 'string') return;
  let doc;
  try { doc = JSON.parse(docString); } catch { return; }
  for (const ref of Array.isArray(doc?.refs) ? doc.refs : []) {
    if (!ref || ref.kind !== 'asset') continue;
    const sha = typeof ref.sha256 === 'string' ? ref.sha256.toLowerCase() : '';
    const mime = typeof ref.mime === 'string' ? ref.mime.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(sha) || !mime) continue;
    if (!out.has(sha)) out.set(sha, mime);
  }
}

export async function notesCollectForSync({ dirtyIds = [] } = {}) {
  if (!initialized) return { notes: [], tombstones: [], assets: [], existingAssets: [] };
  const dirty = new Set(Array.isArray(dirtyIds) ? dirtyIds : []);
  await purgeExpiredTrash(deps.store);
  const metas = await deps.store.listNotes();
  const notes = [];
  const refAssets = new Map();
  for (const meta of metas) {
    // Trashed notes are local-only until purged; they never enter sync.
    if (!meta || meta.conflict || !meta.id || meta.trashedAt) continue;
    const rec = await deps.store.loadNote(meta.id);
    if (!rec || typeof rec.doc !== 'string') continue;
    collectAssetRefsFromDocString(rec.doc, refAssets);
    const bytes = encoder().encode(rec.doc);
    notes.push({
      noteId: rec.id,
      title: typeof rec.title === 'string' ? rec.title : '',
      bytes,
      hash: await sha256Hex(bytes),
      dirty: dirty.has(rec.id),
    });
  }
  // Conflict copies are local read-only rows; their image refs still need
  // assets on the remote so another device can render the copy.
  for (const meta of metas) {
    if (!meta || !meta.conflict || !meta.id || meta.trashedAt) continue;
    const rec = await deps.store.loadNote(meta.id);
    if (rec && typeof rec.doc === 'string') collectAssetRefsFromDocString(rec.doc, refAssets);
  }
  const assets = [];
  for (const [sha256, mimeHint] of refAssets) {
    let row = null;
    try { row = await deps.store.getNoteAsset(sha256); } catch { row = null; }
    if (!row || !row.data) continue;
    let bytes;
    try {
      const data = row.data;
      bytes = data instanceof Uint8Array
        ? data
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
    } catch { continue; }
    assets.push({
      sha256,
      mime: typeof row.mime === 'string' && row.mime ? row.mime : mimeHint,
      bytes,
    });
  }
  let existingAssets = [];
  try {
    existingAssets = typeof deps.store.listNoteAssetKeys === 'function'
      ? await deps.store.listNoteAssetKeys()
      : [];
  } catch { existingAssets = []; }
  const tombstones = await deps.store.listNoteTombstones();
  return { notes, tombstones, assets, existingAssets };
}

/** Store image assets pulled from the remote (content-addressed, sha checked). */
export async function notesApplyRemoteAssets(entries = []) {
  if (!initialized) return { saved: 0, skipped: 0, failed: 0 };
  let saved = 0;
  let skipped = 0;
  let failed = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    try {
      const sha = String(entry?.sha256 || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha) || !entry.bytes) { failed += 1; continue; }
      const bytes = entry.bytes instanceof Uint8Array
        ? entry.bytes
        : ArrayBuffer.isView(entry.bytes)
          ? new Uint8Array(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength)
          : new Uint8Array(entry.bytes);
      if (!bytes.byteLength || bytes.byteLength > 1024 * 1024) { failed += 1; continue; }
      const info = inspectImageBytes(bytes, { name: entry.name || '' });
      if (info.mime !== String(entry.mime || '').toLowerCase()) { failed += 1; continue; }
      if (await sha256OfBytes(bytes) !== sha) { failed += 1; continue; }
      let existing = null;
      try { existing = await deps.store.getNoteAsset(sha); } catch { existing = null; }
      if (existing) { skipped += 1; continue; }
      await deps.store.saveNoteAsset({
        sha256: sha,
        mime: info.mime,
        bytes: info.bytes,
        width: info.width,
        height: info.height,
        name: typeof entry.name === 'string' ? entry.name : info.name,
        data: bytes.slice().buffer,
        createdAt: Date.now(),
      });
      saved += 1;
    } catch {
      failed += 1;
    }
  }
  if (saved) {
    if (home) void home.refresh();
    if (panel) void panel.refresh();
  }
  return { saved, skipped, failed };
}

/** Full-backup notes bundle: canonical note bytes plus referenced assets. */
export async function notesBackupBundle() {
  if (!initialized) return { notes: [], assets: [] };
  await purgeExpiredTrash(deps.store);
  const metas = await deps.store.listNotes();
  const notes = [];
  const refAssets = new Map();
  for (const meta of metas) {
    // Trashed notes stay out of backups; permanent deletes still carry a tombstone.
    if (!meta || meta.conflict || !meta.id || meta.trashedAt) continue;
    const rec = await deps.store.loadNote(meta.id);
    if (!rec || typeof rec.doc !== 'string') {
      throw new Error('笔记 ' + meta.id + ' 读取失败，已取消备份');
    }
    collectAssetRefsFromDocString(rec.doc, refAssets);
    notes.push({
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : '',
      updatedAt: Number(rec.updatedAt) || 0,
      bytes: encoder().encode(rec.doc),
    });
  }
  const assets = [];
  for (const [sha256, mimeHint] of refAssets) {
    let row = null;
    try { row = await deps.store.getNoteAsset(sha256); } catch { row = null; }
    // A missing local asset stays a runtime placeholder; the note still backs up.
    if (!row || !row.data) continue;
    let data;
    try {
      const raw = row.data;
      data = raw instanceof Uint8Array
        ? raw
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array(raw);
    } catch { continue; }
    let info;
    try { info = inspectImageBytes(data, { name: row.name || '' }); } catch { continue; }
    if (info.mime !== String(row.mime || mimeHint || '').toLowerCase()) continue;
    assets.push({
      sha256,
      mime: info.mime,
      bytes: info.bytes,
      width: info.width,
      height: info.height,
      name: typeof row.name === 'string' ? row.name : info.name,
      data,
    });
  }
  return { notes, assets };
}

/** Store image assets restored from a full backup (content-addressed). */
export async function notesImportBackupAssets(entries = []) {
  if (!initialized) return { imported: 0, skipped: 0, failed: 0 };
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    try {
      const sha = String(entry?.sha256 || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha) || !entry.data) { failed += 1; continue; }
      const data = entry.data instanceof Uint8Array
        ? entry.data
        : ArrayBuffer.isView(entry.data)
          ? new Uint8Array(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength)
          : new Uint8Array(entry.data);
      const info = inspectImageBytes(data, { name: entry.name || '' });
      if (info.mime !== String(entry.mime || '').toLowerCase()) { failed += 1; continue; }
      if (info.bytes !== Number(entry.bytes)) { failed += 1; continue; }
      if (await sha256OfBytes(data) !== sha) { failed += 1; continue; }
      let existing = null;
      try { existing = await deps.store.getNoteAsset(sha); } catch { existing = null; }
      if (existing) { skipped += 1; continue; }
      await deps.store.saveNoteAsset({
        sha256: sha,
        mime: info.mime,
        bytes: info.bytes,
        width: info.width,
        height: info.height,
        name: typeof entry.name === 'string' ? entry.name : info.name,
        data: data.slice().buffer,
        createdAt: Date.now(),
      });
      imported += 1;
    } catch {
      failed += 1;
    }
  }
  if (imported) {
    if (home) void home.refresh();
    if (panel) void panel.refresh();
  }
  return { imported, skipped, failed };
}

/** List local note tombstones (used by the tombstone restore entry). */
export async function notesListTombstones() {
  if (!initialized) return [];
  try { return await deps.store.listNoteTombstones(); } catch { return []; }
}

/** Restore a tombstoned note from remote bytes; clears the tombstone. */
export async function notesRestoreTombstoneNote({ noteId, bytes } = {}) {
  if (!initialized || !noteId || !bytes) return { ok: false, reason: 'invalid' };
  try {
    const parsed = normalizeBytes(bytes);
    if (parsed.doc.id !== noteId) return { ok: false, reason: 'id-mismatch' };
    const existing = await deps.store.loadNote(noteId);
    if (existing) return { ok: false, reason: 'exists' };
    const record = recordFromDoc(parsed.doc, parsed.json);
    await deps.store.saveNote(record, 'absent');
    await deps.store.removeNoteTombstone(noteId);
    const hash = await sha256Hex(encoder().encode(record.doc));
    if (home) void home.refresh();
    if (panel) void panel.refresh();
    return { ok: true, hash };
  } catch (error) {
    if (error && error.conflict) return { ok: false, reason: 'exists' };
    return { ok: false, reason: 'storage' };
  }
}

/** Save a read-only conflict copy from sync bytes (local or downloaded). */
export async function notesSaveConflictCopy({ conflictKey, noteId, bytes } = {}) {
  if (!initialized || !conflictKey || !noteId) return null;
  let parsed;
  try {
    parsed = normalizeBytes(bytes);
  } catch {
    return null;
  }
  const { doc } = parsed;
  if (doc.id && doc.id !== noteId) return null;
  let docJson = parsed.json;
  let storedDoc = doc;
  if (!parsed.readOnly) {
    // Contract: conflict copies compute max(now, existing + 1) then normalize.
    let existingConflict;
    try {
      existingConflict = await deps.store.loadNote(conflictKey);
    } catch {
      // Do not guess the existing stamp: a row we failed to read could be
      // ahead of Date.now() and the stored row stamp would drift from doc.
      return null;
    }
    const stamp = Math.max(Date.now(), (Number(existingConflict?.updatedAt) || 0) + 1);
    try {
      const normalized = deps.normalize(JSON.stringify({ ...doc, updatedAt: stamp }));
      docJson = normalized.json;
      storedDoc = JSON.parse(normalized.json);
    } catch {
      return null;
    }
  }
  const record = {
    ...recordFromDoc({ ...storedDoc, id: noteId }, docJson),
    id: conflictKey,
    conflict: true,
    conflictOf: noteId,
  };
  try {
    await deps.store.saveConflictCopy(record);
  } catch {
    return null;
  }
  return conflictKey;
}

/**
 * Apply a pulled remote note to local storage. Returns `{ ok, reason? }`;
 * a concurrent local edit is never overwritten (expectedUpdatedAt guard).
 */
export async function notesApplyRemoteNote({ noteId, bytes, doc } = {}) {
  if (!initialized || !noteId || !bytes) return { ok: false, reason: 'invalid' };
  let parsed;
  try {
    parsed = normalizeBytes(bytes);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.doc.id !== noteId) return { ok: false, reason: 'id-mismatch' };
  const existing = await deps.store.loadNote(noteId);
  if (parsed.readOnly) {
    // Read-only future version: store the remote bytes exactly as pulled and
    // never restamp updatedAt (which would rewrite the document).
    const record = recordFromDoc(parsed.doc, parsed.json);
    try {
      const updatedAt = await deps.store.saveNote(record, existing ? existing.updatedAt : null);
      // Report the hash of the bytes actually stored so the sync baseline
      // never disagrees with what is on disk.
      const hash = await sha256Hex(encoder().encode(record.doc));
      if (home) void home.refresh();
      return { ok: true, updatedAt, hash };
    } catch (error) {
      if (error && error.conflict) return { ok: false, reason: 'conflict' };
      return { ok: false, reason: 'storage' };
    }
  }
  let effective = parsed;
  if (existing && parsed.doc.updatedAt <= (Number(existing.updatedAt) || 0)) {
    // Contract: max(now, existing + 1) keeps the row stamp and the canonical
    // JSON aligned even when a remote clock is behind.
    const bumped = {
      ...parsed.doc,
      updatedAt: Math.max(Date.now(), (Number(existing.updatedAt) || 0) + 1),
    };
    try {
      const normalized = deps.normalize(JSON.stringify(bumped));
      effective = { doc: JSON.parse(normalized.json), normalized };
    } catch {
      return { ok: false, reason: 'invalid' };
    }
  }
  const record = recordFromDoc(effective.doc, effective.normalized.json);
  try {
    const updatedAt = await deps.store.saveNote(record, existing ? existing.updatedAt : null);
    const hash = await sha256Hex(encoder().encode(record.doc));
    if (home) void home.refresh();
    return { ok: true, updatedAt, hash };
  } catch (error) {
    if (error && error.conflict) return { ok: false, reason: 'conflict' };
    return { ok: false, reason: 'storage' };
  }
}

/** Export non-conflict notes as canonical JSON bytes for a full backup. */
export async function notesExportForBackup() {
  if (!initialized) return [];
  // Read failures throw so a backup can never look complete while notes are
  // silently missing from it.
  await purgeExpiredTrash(deps.store);
  const metas = await deps.store.listNotes();
  const out = [];
  for (const meta of metas) {
    // Trashed notes stay out of backups; permanent deletes still carry a tombstone.
    if (!meta || meta.conflict || !meta.id || meta.trashedAt) continue;
    const rec = await deps.store.loadNote(meta.id);
    if (!rec || typeof rec.doc !== 'string') {
      throw new Error(`笔记 ${meta.id} 读取失败，已取消备份`);
    }
    out.push({
      id: rec.id,
      title: typeof rec.title === 'string' ? rec.title : '',
      updatedAt: Number(rec.updatedAt) || 0,
      bytes: encoder().encode(rec.doc),
    });
  }
  return out;
}

/** Restore notes from a full backup archive; existing ids are never overwritten. */
export async function notesImportBackup(entries = []) {
  if (!initialized) return { imported: 0, skipped: 0, failed: 0 };
  let imported = 0;
  let skipped = 0;
  let failed = 0;
  for (const entry of entries || []) {
    if (!entry || !entry.id || !entry.bytes) { failed += 1; continue; }
    try {
      const existing = await deps.store.loadNote(entry.id);
      if (existing) { skipped += 1; continue; }
      const parsed = normalizeBytes(entry.bytes);
      if (parsed.doc.id !== entry.id) { failed += 1; continue; }
      let docJson = parsed.json;
      let storedDoc = parsed.doc;
      if (!parsed.readOnly) {
        // Restored notes follow the same monotonic stamp contract.
        const stamp = Math.max(Date.now(), (Number(parsed.doc.updatedAt) || 0) + 1);
        const normalized = deps.normalize(JSON.stringify({ ...parsed.doc, updatedAt: stamp }));
        docJson = normalized.json;
        storedDoc = JSON.parse(normalized.json);
      }
      // Restoring only fills new ids: the absent guard rejects a row created by
      // another tab between the load above and this write.
      await deps.store.saveNote(recordFromDoc(storedDoc, docJson), "absent");
      await deps.store.removeNoteTombstone(entry.id);
      imported += 1;
    } catch (error) {
      if (error && error.conflict) skipped += 1;
      else failed += 1;
    }
  }
  if (home) void home.refresh();
  return { imported, skipped, failed };
}

/** Promote a conflict copy to the main note, replacing the current main copy. */
export async function notesKeepConflictCopy(conflictId) {
  if (!initialized || !conflictId) return { ok: false, reason: 'invalid' };
  const rec = await deps.store.loadNote(conflictId);
  if (!rec || !rec.conflict) return { ok: false, reason: 'not-conflict' };
  let parsed;
  try {
    parsed = normalizeBytes(encoder().encode(rec.doc));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const originalId = rec.conflictOf || parsed.doc.id;
  if (!originalId) return { ok: false, reason: 'invalid' };
  const existingMain = await deps.store.loadNote(originalId);
  if (parsed.readOnly) {
    // Read-only future version: keep the conflict copy bytes verbatim as the
    // main note; never bump revision/updatedAt or re-canonicalize. A future
    // document may omit `id`; the conflict record's conflictOf owns the key.
    if (parsed.doc.id && parsed.doc.id !== originalId) return { ok: false, reason: 'invalid' };
    const record = recordFromDoc({ ...parsed.doc, id: originalId }, parsed.json);
    try {
      await deps.store.saveNote(record, existingMain ? existingMain.updatedAt : null);
    } catch (error) {
      return { ok: false, reason: error && error.conflict ? 'conflict' : 'storage' };
    }
    await deps.store.removeNote(conflictId);
    await deps.store.removeNoteTombstone(originalId);
    if (home) void home.refresh();
    return { ok: true, noteId: originalId, removedConflictKey: conflictId };
  }
  let mainRevision = 0;
  let mainCreatedAt = parsed.doc.createdAt;
  if (existingMain && existingMain.doc) {
    try {
      const mainDoc = JSON.parse(existingMain.doc);
      mainRevision = Number(mainDoc.revision) || 0;
      mainCreatedAt = Number(mainDoc.createdAt) || mainCreatedAt;
    } catch { /* use conflict copy values */ }
  }
  const now = Date.now();
  const existingStamp = existingMain ? (Number(existingMain.updatedAt) || 0) : 0;
  const nextDoc = {
    ...parsed.doc,
    id: originalId,
    revision: Math.max(mainRevision, Number(parsed.doc.revision) || 1) + 1,
    createdAt: mainCreatedAt || parsed.doc.createdAt,
    updatedAt: Math.max(now, existingStamp + 1),
  };
  let normalized;
  try {
    normalized = deps.normalize(JSON.stringify(nextDoc));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const doc = JSON.parse(normalized.json);
  const record = recordFromDoc(doc, normalized.json);
  try {
    await deps.store.saveNote(record, existingMain ? existingMain.updatedAt : null);
  } catch (error) {
    return { ok: false, reason: error && error.conflict ? 'conflict' : 'storage' };
  }
  await deps.store.removeNote(conflictId);
  await deps.store.removeNoteTombstone(originalId);
  if (home) void home.refresh();
  return { ok: true, noteId: originalId, removedConflictKey: conflictId };
}

/** Discard a conflict copy locally and keep a tombstone so it is not re-pulled. */
export async function notesDiscardConflictCopy(conflictId) {
  if (!initialized || !conflictId) return { ok: false, reason: 'invalid' };
  const rec = await deps.store.loadNote(conflictId);
  if (!rec || !rec.conflict) return { ok: false, reason: 'not-conflict' };
  await deps.store.removeNote(conflictId);
  if (home) void home.refresh();
  return { ok: true, removedConflictKey: conflictId };
}

/** Local note / conflict copy counts for settings status. */
export async function notesLocalCounts() {
  if (!initialized) return { notes: 0, conflicts: 0 };
  try {
    const list = (await deps.store.listNotes()).filter((rec) => rec && !rec.trashedAt);
    const conflicts = list.filter((rec) => rec.conflict).length;
    return { notes: list.length - conflicts, conflicts };
  } catch {
    return { notes: 0, conflicts: 0 };
  }
}

/** Whether a local row (note or conflict copy) already exists for this id. */
export async function notesHasLocal(id) {
  if (!initialized || !id) return false;
  try {
    return Boolean(await deps.store.loadNote(id));
  } catch {
    return false;
  }
}

export function notesRefreshHome() {
  if (home) void home.refresh();
}