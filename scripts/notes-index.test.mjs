// Pure tests for the derived full-text index, local record metadata (pin/trash)
// and trashed-note exclusion from sync/backup (no DOM, no WASM).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractNoteText,
  buildNoteIndexEntry,
  planIndexChanges,
  ensureNoteIndex,
  findMatchRanges,
  highlightParts,
  buildSnippet,
  noteMatchesQuery,
} from '../src/web/notes/note-index.js';
import {
  NOTE_TRASH_RETENTION_DAYS,
  NOTE_TRASH_RETENTION_MS,
  isPinnedRecord,
  isTrashedRecord,
  trashWindow,
  trashRemainingDays,
  splitNotesByTrash,
  setNotePinned,
  moveNoteToTrash,
  restoreNoteFromTrash,
  purgeExpiredTrash,
  emptyTrash,
} from '../src/web/notes/note-store.js';
import {
  initNotes,
  notesCollectForSync,
  notesExportForBackup,
  notesLocalCounts,
} from '../src/web/notes/index.js';

const UUID = '00000000-0000-4000-8000-000000001001';

function makeDoc(blocks, extra = {}) {
  return {
    format: 'pixweft-note',
    schemaVersion: 2,
    id: UUID,
    title: '标题',
    revision: 1,
    createdAt: 10,
    updatedAt: 10,
    blocks,
    refs: [],
    ...extra,
  };
}

function textBlock(text, type = 'text') {
  return { id: '00000000-0000-4000-8000-000000001002', type, runs: [{ text }] };
}

test('extractNoteText covers text blocks, image alt and snapshot labels', () => {
  const snapshotRef = { id: 'r1', kind: 'snapshot', projectId: 'p1', labelSnapshot: '星点工程' };
  const doc = makeDoc([
    textBlock('第一段'),
    textBlock('标题一', 'heading'),
    textBlock('列表项', 'list'),
    textBlock('待办', 'todo'),
    textBlock('引用', 'quote'),
    { id: 'b6', type: 'code', text: 'console.log(1)' },
    { id: 'b7', type: 'image', ref: 'a1', alt: '像素草图' },
    { id: 'b8', type: 'snapshot', ref: 'r1' },
    { id: 'b9', type: 'divider' },
    { id: 'b10', type: 'future', text: '未知块文本' },
  ], { refs: [snapshotRef] });
  const text = extractNoteText(doc);
  assert.equal(
    text,
    '第一段\n标题一\n列表项\n待办\n引用\nconsole.log(1)\n像素草图\n星点工程\n未知块文本',
  );
  assert.equal(extractNoteText({ blocks: [] }), '');
  assert.equal(extractNoteText(null), '');
});

test('buildNoteIndexEntry derives title, fallback title, full text and stamps', () => {
  const doc = makeDoc([textBlock('正文'), { id: 'b2', type: 'text', runs: [{ text: '深层关键词' }] }]);
  const record = {
    id: UUID,
    title: '',
    fallbackTitle: '',
    updatedAt: 1234,
    doc: JSON.stringify(doc),
  };
  const entry = buildNoteIndexEntry(record, null, 5000);
  assert.equal(entry.noteId, UUID);
  assert.equal(entry.title, '');
  assert.equal(entry.fallbackTitle, '正文');
  assert.equal(entry.text, '正文\n深层关键词');
  assert.equal(entry.updatedAt, 1234);
  assert.equal(entry.indexedAt, 5000);
  assert.equal(typeof entry.version, 'number');
  // Corrupt doc degrades to title-only instead of throwing.
  const broken = buildNoteIndexEntry({ id: UUID, title: '损坏', updatedAt: 1, doc: '{bad' }, null, 2);
  assert.equal(broken.text, '');
  assert.equal(broken.title, '损坏');
});

test('planIndexChanges rebuilds missing/stale rows and deletes orphans', () => {
  const rows = [
    { id: 'a', title: 'A', fallbackTitle: 'A', updatedAt: 10, doc: '{}' },
    { id: 'b', title: 'B', fallbackTitle: 'B', updatedAt: 20, doc: '{}' },
    { id: 'c', title: 'C', fallbackTitle: 'C', updatedAt: 30, doc: '{}' },
  ];
  const existing = {
    a: { noteId: 'a', title: 'A', fallbackTitle: 'A', text: 'A', updatedAt: 10 },
    b: { noteId: 'b', title: 'B', fallbackTitle: 'B', text: 'old', updatedAt: 5 },
    orphan: { noteId: 'orphan', text: 'x', updatedAt: 1 },
  };
  const { upserts, deletes } = planIndexChanges(rows, existing, 99);
  assert.deepEqual(upserts.map((entry) => entry.noteId).sort(), ['b', 'c']);
  assert.deepEqual(deletes, ['orphan']);
  assert.equal(upserts.find((entry) => entry.noteId === 'b').indexedAt, 99);
});

test('ensureNoteIndex persists upserts/deletes and degrades on storage errors', async () => {
  const saved = [];
  const deleted = [];
  const store = {
    async listNoteIndex() {
      return [{ noteId: 'old', text: 'orphan', updatedAt: 1 }, { noteId: 'a', text: 'A', updatedAt: 10 }];
    },
    async saveNoteIndexEntries(entries) { saved.push(...entries); return entries.length; },
    async removeNoteIndexEntries(ids) { deleted.push(...ids); return ids.length; },
  };
  const rows = [
    { id: 'a', title: 'A', updatedAt: 10, doc: JSON.stringify(makeDoc([textBlock('正文A')])) },
    { id: 'b', title: 'B', updatedAt: 20, doc: JSON.stringify(makeDoc([textBlock('正文B')])) },
  ];
  const entries = await ensureNoteIndex(store, rows, { now: 77 });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].noteId, 'b');
  assert.equal(saved[0].indexedAt, 77);
  assert.deepEqual(deleted, ['old']);
  assert.equal(entries.a.text, 'A');
  assert.equal(entries.b.text, '正文B');
  assert.equal(entries.old, undefined);

  const failing = {
    async listNoteIndex() { return []; },
    async saveNoteIndexEntries() { throw new Error('quota'); },
    async removeNoteIndexEntries() { throw new Error('quota'); },
  };
  const fallback = await ensureNoteIndex(failing, rows, { now: 88 });
  assert.equal(fallback.a.noteId, 'a');
  assert.equal(fallback.b.text, '正文B');
});

test('findMatchRanges / highlightParts / buildSnippet / noteMatchesQuery handle full text', () => {
  assert.deepEqual(findMatchRanges('Hello World', 'world'), [[6, 11]]);
  // Whitespace-insensitive compact match maps back to original offsets.
  assert.deepEqual(findMatchRanges('深 层 关 键 词', '深层关键词'), [[0, 9]]);
  assert.deepEqual(findMatchRanges('abc', ''), []);
  assert.deepEqual(findMatchRanges('abc', 'zzz'), []);

  const parts = highlightParts('正文里的深层关键词', '深层关键词');
  assert.deepEqual(parts, [
    { text: '正文里的', hit: false },
    { text: '深层关键词', hit: true },
  ]);
  assert.deepEqual(highlightParts('没有命中', 'zzz'), [{ text: '没有命中', hit: false }]);

  const body = `${'前文'.repeat(80)}深层关键词${'后文'.repeat(80)}`;
  const snippet = buildSnippet(body, '深层关键词', { max: 60, before: 10 });
  assert(snippet.includes('深层关键词'));
  assert(snippet.startsWith('…') && snippet.endsWith('…'));
  assert(findMatchRanges(snippet, '深层关键词').length === 1);

  const entry = { title: '标题', fallbackTitle: '', text: '正文\n深层关键词' };
  const record = { title: '标题', fallbackTitle: '', excerpt: '正文' };
  assert.equal(noteMatchesQuery(entry, record, ''), true);
  assert.equal(noteMatchesQuery(entry, record, '深层'), true, 'matches beyond the 200-char excerpt');
  assert.equal(noteMatchesQuery(entry, record, '标题'), true);
  assert.equal(noteMatchesQuery(entry, record, '不存在'), false);
  // Record-only fallback when the index row is missing.
  assert.equal(noteMatchesQuery(null, { title: '', excerpt: '摘录命中' }, '摘录'), true);
});

function makeMetaStore(initial = []) {
  const rows = new Map(initial.map((rec) => [rec.id, { ...rec }]));
  const removed = [];
  return {
    rows,
    removed,
    async listNotes() { return [...rows.values()].map((rec) => ({ ...rec })); },
    async loadNote(id) { return rows.get(id) ? { ...rows.get(id) } : null; },
    async removeNote(id) { rows.delete(id); removed.push(id); },
    async listNoteTombstones() { return []; },
    async updateNoteMeta(id, patch) {
      const existing = rows.get(id);
      if (!existing) return null;
      const next = { ...existing };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined) delete next[key];
        else next[key] = Number(value) || 0;
      }
      rows.set(id, next);
      return { ...next };
    },
  };
}

test('pin / trash metadata helpers keep NoteDoc-free local record state', async () => {
  const store = makeMetaStore([
    { id: 'n1', title: '一', updatedAt: 10, doc: '{}' },
    { id: 'n2', title: '二', updatedAt: 20, doc: '{}' },
  ]);
  const pinned = await setNotePinned(store, 'n1', true, 1000);
  assert.equal(pinned.pinnedAt, 1000);
  assert.equal(isPinnedRecord(pinned), true);
  const unpinned = await setNotePinned(store, 'n1', false);
  assert.equal(unpinned.pinnedAt, undefined);
  assert.equal(isPinnedRecord(unpinned), false);

  assert.equal(NOTE_TRASH_RETENTION_DAYS, 30);
  const window = trashWindow(5000);
  assert.equal(window.trashedAt, 5000);
  assert.equal(window.trashExpiresAt, 5000 + NOTE_TRASH_RETENTION_MS);
  const trashed = await moveNoteToTrash(store, 'n2', 5000);
  assert.equal(trashed.trashedAt, 5000);
  assert.equal(isTrashedRecord(trashed), true);
  assert.equal(trashRemainingDays(trashed, 5000), 30);
  assert.equal(trashRemainingDays(trashed, 5000 + NOTE_TRASH_RETENTION_MS), 0);

  const split = splitNotesByTrash(await store.listNotes());
  assert.deepEqual(split.active.map((rec) => rec.id), ['n1']);
  assert.deepEqual(split.trashed.map((rec) => rec.id), ['n2']);

  const restored = await restoreNoteFromTrash(store, 'n2');
  assert.equal(restored.trashedAt, undefined);
  assert.equal(restored.trashExpiresAt, undefined);
  assert.equal(isTrashedRecord(restored), false);
});

test('purgeExpiredTrash only removes expired rows; emptyTrash removes all trashed rows', async () => {
  const now = 3_000_000_000;
  const expired = { trashedAt: now - NOTE_TRASH_RETENTION_MS - 1, trashExpiresAt: now - 1 };
  const fresh = { trashedAt: now - 1000, trashExpiresAt: now + NOTE_TRASH_RETENTION_MS };
  const store = makeMetaStore([
    { id: 'active', updatedAt: 1, doc: '{}' },
    { id: 'old', updatedAt: 1, doc: '{}', ...expired },
    { id: 'new', updatedAt: 1, doc: '{}', ...fresh },
  ]);
  const removed = await purgeExpiredTrash(store, now);
  assert.deepEqual(removed, ['old']);
  assert.deepEqual(store.removed, ['old']);
  assert.equal(store.rows.has('active'), true);
  assert.equal(store.rows.has('new'), true);

  const cleared = await emptyTrash(store);
  assert.deepEqual(cleared, ['new']);
  assert.deepEqual([...store.rows.keys()], ['active']);
});

test('trashed notes are excluded from sync, backup export and library counts', async () => {
  const activeDoc = makeDoc([textBlock('活跃正文')]);
  const trashedDoc = makeDoc([textBlock('回收站正文')], { id: '00000000-0000-4000-8000-000000001009' });
  const now = Date.now();
  const store = {
    async listNotes() {
      return [
        { id: UUID, title: '活跃', excerpt: '活跃正文', updatedAt: now, refs: [], conflict: false },
        {
          id: trashedDoc.id, title: '回收站', excerpt: '回收站正文', updatedAt: now, refs: [], conflict: false,
          trashedAt: now, trashExpiresAt: now + NOTE_TRASH_RETENTION_MS,
        },
      ];
    },
    async loadNote(id) {
      if (id === UUID) return { id: UUID, title: '活跃', updatedAt: now, doc: JSON.stringify(activeDoc) };
      if (id === trashedDoc.id) return { id: trashedDoc.id, title: '回收站', updatedAt: now, doc: JSON.stringify(trashedDoc) };
      return null;
    },
    async listNoteTombstones() { return []; },
  };
  initNotes({
    store,
    normalize: (text) => ({ json: text, readOnly: false }),
    host: { toast() {}, registerOverlay() { return null; } },
  });
  const collected = await notesCollectForSync({ dirtyIds: [] });
  assert.deepEqual(collected.notes.map((item) => item.noteId), [UUID]);
  const backup = await notesExportForBackup();
  assert.deepEqual(backup.map((item) => item.id), [UUID]);
  const counts = await notesLocalCounts();
  assert.deepEqual(counts, { notes: 1, conflicts: 0 });
});
