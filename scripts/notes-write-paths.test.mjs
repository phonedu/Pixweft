// Headless write-path tests for notes sync/backup (no DOM, no WASM).
// Focus: future schemaVersion documents are read-only and every write path
// must keep their original bytes verbatim (T-314 N3).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createNoteStore } from '../src/web/notes/note-store.js';
import { createSnapshotManager } from '../src/web/notes/snapshot.js';

import {
  initNotes,
  notesApplyRemoteNote,
  notesImportBackup,
  notesKeepConflictCopy,
  notesSaveConflictCopy,
} from '../src/web/notes/index.js';

const enc = (text) => new TextEncoder().encode(text);

let rows = new Map();
let conflicts = new Map();
let tombstones = new Map();

const store = {
  async listNotes() { return [...rows.values(), ...conflicts.values()]; },
  async loadNote(id) { return rows.get(id) || conflicts.get(id) || null; },
  async saveNote(record, expectedUpdatedAt = null) {
    const existing = rows.get(record.id);
    const conflict = expectedUpdatedAt === 'absent'
      ? Boolean(existing)
      : expectedUpdatedAt !== null && (!existing || existing.updatedAt !== expectedUpdatedAt);
    if (conflict) {
      const error = new Error('笔记已在其他标签页修改');
      error.conflict = true;
      throw error;
    }
    const updatedAt = Math.max(Number(record.updatedAt) || 0, (existing?.updatedAt || 0) + 1);
    rows.set(record.id, { ...record, updatedAt });
    return updatedAt;
  },
  async saveConflictCopy(record) { conflicts.set(record.id, { ...record }); return record.id; },
  async removeNote(id) { rows.delete(id); conflicts.delete(id); },
  async removeNoteTombstone(id) { tombstones.delete(id); },
  async listNoteTombstones() { return [...tombstones.values()]; },
};

const host = { toast() {}, registerOverlay() { return null; }, refresh() {} };

// Mimics note_normalize_meta_json: a future schemaVersion is read-only and its
// canonical json reorders keys, so any write that used normalized.json would
// rewrite the document.
function normalize(text) {
  const doc = JSON.parse(text);
  if ((Number(doc.schemaVersion) || 1) > 1) {
    const reordered = { schemaVersion: doc.schemaVersion, format: doc.format, ...doc };
    return { json: JSON.stringify(reordered), readOnly: true };
  }
  return { json: text, readOnly: false };
}

initNotes({ store, normalize, host });

function futureRaw(id, updatedAt = 100) {
  return `{"zebra":1,"schemaVersion":2,"format":"pixweft-note","id":"${id}","title":"未来","revision":1,"createdAt":50,"updatedAt":${updatedAt},"blocks":[],"refs":[]}`;
}

const ID = '00000000-0000-4000-8000-0000000000aa';
const KEY = 'future-conflict-key';

test('read-only future bytes stay verbatim through conflict copy, remote apply, backup and keep', async () => {
  tombstones = new Map();
  const raw = futureRaw(ID, 100);

  assert.equal(await notesSaveConflictCopy({ conflictKey: KEY, noteId: ID, bytes: enc(raw) }), KEY);
  assert.equal(conflicts.get(KEY).doc, raw, 'conflict copy must keep raw future bytes');

  // Existing main note is newer: applying a read-only future version must not
  // rewrite the document or bump updatedAt inside it.
  rows = new Map([[ID, { id: ID, doc: raw, updatedAt: 500, createdAt: 50, refs: [] }]]);
  const applied = await notesApplyRemoteNote({ noteId: ID, bytes: enc(futureRaw(ID, 100)) });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(rows.get(ID).doc, raw, 'remote apply must keep raw future bytes');

  rows = new Map();
  const backupId = '00000000-0000-4000-8000-0000000000ab';
  const backupRaw = futureRaw(backupId, 120);
  const imported = await notesImportBackup([{ id: backupId, bytes: enc(backupRaw) }]);
  assert.deepEqual(imported, { imported: 1, skipped: 0, failed: 0 });
  assert.equal(rows.get(backupId).doc, backupRaw, 'backup restore must keep raw future bytes');

  rows = new Map([[ID, { id: ID, doc: futureRaw(ID, 100), updatedAt: 100, createdAt: 50, refs: [] }]]);
  conflicts = new Map([[KEY, {
    id: KEY, conflict: true, conflictOf: ID, doc: raw, updatedAt: 100, createdAt: 50, refs: [],
  }]]);
  const kept = await notesKeepConflictCopy(KEY);
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(rows.get(ID).doc, raw, 'keep conflict copy must keep raw future bytes');
  assert.equal(conflicts.has(KEY), false);
});

test('future conflict copy without id can be kept and keeps its bytes', async () => {
  const linkId = '00000000-0000-4000-8000-0000000000ac';
  const raw = '{"schemaVersion":2,"format":"pixweft-note","title":"无标识未来","revision":1,"createdAt":50,"updatedAt":100,"blocks":[],"refs":[]}';
  conflicts = new Map();
  const key = 'future-no-id-conflict';
  assert.equal(await notesSaveConflictCopy({ conflictKey: key, noteId: linkId, bytes: enc(raw) }), key);
  rows = new Map();
  const kept = await notesKeepConflictCopy(key);
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(rows.get(linkId).doc, raw);
});

import { createHash } from 'node:crypto';

test('normal write paths stamp monotonic updatedAt and report the stored hash', async () => {
  const id = '00000000-0000-4000-8000-0000000000ad';
  const conflictKey = 'normal-conflict-key';
  const oldDoc = `{"format":"pixweft-note","schemaVersion":1,"id":"${id}","title":"t","revision":1,"createdAt":50,"updatedAt":100,"blocks":[],"refs":[]}`;
  conflicts = new Map([[conflictKey, { id: conflictKey, conflict: true, conflictOf: id, doc: oldDoc, updatedAt: 4_000_000_000_000, createdAt: 50, refs: [] }]]);
  const before = Date.now();
  assert.equal(await notesSaveConflictCopy({ conflictKey, noteId: id, bytes: enc(oldDoc) }), conflictKey);
  const conflictDoc = JSON.parse(conflicts.get(conflictKey).doc);
  assert.ok(conflictDoc.updatedAt >= 4_000_000_000_001 && conflictDoc.updatedAt >= before,
    `conflict stamp: ${conflictDoc.updatedAt}`);

  rows = new Map([[id, { id, doc: oldDoc, updatedAt: 4_000_000_000_000, createdAt: 50, refs: [] }]]);
  const applied = await notesApplyRemoteNote({ noteId: id, bytes: enc(oldDoc) });
  assert.equal(applied.ok, true);
  const stored = rows.get(id);
  const digest = createHash('sha256').update(stored.doc).digest('hex');
  assert.equal(applied.hash, digest, 'apply must report the stored bytes hash');
  assert.ok(JSON.parse(stored.doc).updatedAt >= 4_000_000_000_001, 'apply stamp not monotonic');

  rows = new Map();
  const restoreId = '00000000-0000-4000-8000-0000000000ae';
  const restoreRaw = `{"format":"pixweft-note","schemaVersion":1,"id":"${restoreId}","title":"r","revision":1,"createdAt":50,"updatedAt":100,"blocks":[],"refs":[]}`;
  const result = await notesImportBackup([{ id: restoreId, bytes: enc(restoreRaw) }]);
  assert.deepEqual(result, { imported: 1, skipped: 0, failed: 0 });
  assert.ok(JSON.parse(rows.get(restoreId).doc).updatedAt >= before, 'restore stamp should advance to now');
});

test('flush waits for IME composition before persisting', async () => {
  const id = '00000000-0000-4000-8000-0000000000af';
  let doc = { format: 'pixweft-note', schemaVersion: 1, id, title: '', revision: 1, createdAt: 50, updatedAt: 10, blocks: [], refs: [] };
  const saved = [];
  const ns = createNoteStore({
    store: {
      saveNote: async (record) => { saved.push(record); return record.updatedAt; },
      removeNoteSnapshot: async () => {},
    },
    normalize: (text) => ({ json: text, readOnly: false }),
    host: { toast() {} },
    buildDoc: () => doc,
    initialRecord: { updatedAt: 10, doc: JSON.stringify(doc) },
    initialDoc: doc,
    readOnly: false,
    onSaved() {},
    onStatus() {},
  });
  ns.setComposing(true);
  ns.setTitle('半成品');
  ns.markDirty();
  let flushed = false;
  const pending = ns.flush().then((ok) => { flushed = true; return ok; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(saved.length, 0, 'flush must not persist during IME composition');
  assert.equal(flushed, false);
  ns.setTitle('完成');
  ns.setComposing(false);
  const ok = await pending;
  assert.equal(ok, true);
  assert.equal(saved.length, 1);
  assert.match(saved[0].doc, /完成/);
  ns.dispose();
});

test('snapshot manager matches mixed-case ref ids and keys its cache lowercase', async () => {
  const savedCache = [];
  const manager = createSnapshotManager({
    store: {
      async getNoteSnapshot(id) { return null; },
      async saveNoteSnapshot(record) { savedCache.push(record); return record; },
      async removeNoteSnapshot() {},
    },
    host: {
      async resolveRef() { return { status: 'ok', currentName: 'Layer', canvasW: 8, canvasH: 8, frameIndex: 0, updatedAt: 5 }; },
      toast() {},
    },
    noteId: ID,
    renderThumbnail: async () => 'data:image/png;base64,AA==',
  });
  const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
  const ref = { id: upper, kind: 'snapshot', projectId: 'p1', frameId: 'f1', layerId: 'l1', frameIndex: 0, canvasW: 8, canvasH: 8, labelSnapshot: 'Layer' };
  manager.addRef(ref);
  await manager.resolveOne(ref);
  assert.equal(manager.getView(upper.toLowerCase()).status, 'ok');
  assert.equal((await manager.refreshOne(upper.toLowerCase())).status, 'ok');
  assert.equal(await manager.refreshOne('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), null, 'unknown id returns null');
  let thumb = 'not-called';
  manager.ensureThumbnail(upper.toLowerCase(), (value) => { thumb = value; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(thumb, 'data:image/png;base64,AA==');
  assert.equal(savedCache.length, 1);
  assert.equal(savedCache[0].refId, upper.toLowerCase());
  manager.removeRef(upper.toLowerCase());
  assert.equal(manager.getRefs().length, 0);
});

test('a second flush waits for the in-flight save instead of racing it', async () => {
  const id = '00000000-0000-4000-8000-0000000000ba';
  const doc = { format: 'pixweft-note', schemaVersion: 1, id, title: '', revision: 1, createdAt: 50, updatedAt: 10, blocks: [], refs: [] };
  const saves = [];
  let release = null;
  const ns = createNoteStore({
    store: {
      saveNote: (record) => {
        saves.push(record);
        return new Promise((resolve) => { release = () => resolve(record.updatedAt); });
      },
      removeNoteSnapshot: async () => {},
    },
    normalize: (text) => ({ json: text, readOnly: false }),
    host: { toast() {} },
    buildDoc: () => doc,
    initialRecord: { updatedAt: 10, doc: JSON.stringify(doc) },
    initialDoc: doc,
    readOnly: false,
    onSaved() {},
    onStatus() {},
  });
  ns.setTitle('one');
  ns.markDirty();
  const first = ns.flush();
  const second = ns.flush();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(saves.length, 1, 'only one save may be in flight');
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(saves.length, 1);
  ns.dispose();
});
