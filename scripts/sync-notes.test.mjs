import test from 'node:test';
import assert from 'node:assert/strict';

import { makeBackend, backendIdFor, normalizeBackendConfig, notesDirFor } from '../src/web/sync/backends.js';
import { planNoteSync, planNotesBackendSync, conflictRemoteKey, isConflictRemoteKey } from '../src/web/sync/core.js';
import { classifyPlan, previewNoteItems, skipReason } from '../src/web/sync/library.js';
import {
  loadState,
  saveV2State,
  setNoteBaseline,
  upsertBackend,
} from '../src/web/sync/state.js';
import {
  fetchRemoteNote,
  hashBytes,
  markNotePulled,
  removeRemoteConflictCopy,
  saveCredentials,
  syncNotes,
  listRestorableTombstones,
  fetchTombstoneRestore,
} from '../src/web/sync/index.js';
import {
  createNotesSync,
  extractNoteAssetRefs,
  noteAssetFileName,
  parseNoteAssetFileName,
} from '../src/web/sync/notes.js';
import { createGiteeProvider } from '../src/web/sync/gitee.js';
import { createGithubProvider } from '../src/web/sync/github.js';
import { parseWebDavList } from '../src/web/sync/webdav.js';
import {
  createFakeGiteeServer,
  createMemoryProvider,
  createMemoryStorage,
  jsonResponse,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';

function device(server) {
  const storage = createMemoryStorage();
  saveCredentials({ repo: 'owner/repo', token: 'secret-token' }, storage);
  return storage;
}

function backendId(storage) {
  return loadState(storage).activeBackendId;
}

async function noteEntry(noteId, title, text, extra = {}) {
  const bytes = enc(text);
  return { noteId, title, bytes, hash: await hashBytes(bytes), ...extra };
}

test('backend config carries notesDir defaults and identity suffix only when custom', () => {
  assert.deepEqual(normalizeBackendConfig('gitee', { repo: 'Owner/Repo' }).notesDir, 'notes');
  assert.deepEqual(normalizeBackendConfig('github', { repo: 'Owner/Repo' }).notesDir, 'notes');
  assert.deepEqual(
    normalizeBackendConfig('webdav', { repo: 'https://dav.example.com/dav' }).notesDir,
    'projects/_notes'
  );
  assert.equal(backendIdFor('gitee', { repo: 'owner/repo' }), 'gitee:owner/repo');
  assert.equal(
    backendIdFor('gitee', { repo: 'owner/repo', notesDir: 'vault/notes' }),
    'gitee:owner/repo;notes=vault/notes'
  );
  const backend = makeBackend('webdav', { repo: 'https://dav.example.com/dav', remoteDir: 'apps' });
  assert.equal(backend.config.notesDir, 'apps/_notes');
  assert.equal(notesDirFor(backend), 'apps/_notes');
});

test('state v2 persists noteBaselines and keeps them when upserting the backend', () => {
  const storage = createMemoryStorage();
  saveCredentials({ repo: 'owner/repo', token: 't' }, storage);
  const state = loadState(storage);
  const id = state.activeBackendId;
  const next = setNoteBaseline(state, id, 'n1', {
    remoteKey: 'n1', remoteSha: 'sha-1', contentHash: 'a'.repeat(64), title: '笔记一',
  });
  assert.equal(saveV2State(next, storage), true);
  const loaded = loadState(storage);
  assert.equal(loaded.backends[id].noteBaselines.n1.remoteKey, 'n1');
  assert.equal(loaded.backends[id].noteBaselines.n1.title, '笔记一');

  const changed = upsertBackend(loaded, makeBackend('gitee', { repo: 'owner/repo' }));
  assert.equal(changed.backends[id].noteBaselines.n1.remoteSha, 'sha-1');
});

test('Gitee provider uses ext .json and ignores library.json and .pxproj', async () => {
  const server = createFakeGiteeServer({ dir: 'notes', ext: '.json' });
  const provider = createGiteeProvider({
    repo: 'owner/repo',
    token: 't',
    remoteDir: 'notes',
    ext: '.json',
    fetchImpl: server.fetchImpl,
  });
  const note = enc('{"id":"n1"}');
  const out = await provider.put('n1', note, null);
  server.putFile('owner/repo', 'library.json', enc('{}'));
  await provider.put('broken', enc('{}'), null);
  const listed = await provider.list();
  assert.deepEqual(listed.map((f) => f.key).sort(), ['broken', 'n1']);
  const got = await provider.get('n1');
  assert.equal(dec(got.bytes), '{"id":"n1"}');
  assert.equal(got.sha, out.sha);
  await provider.remove('broken', (await provider.get('broken')).sha);
  assert.deepEqual((await provider.list()).map((f) => f.key).sort(), ['n1']);
  assert.equal(provider.ext, '.json');
});

test('GitHub provider filters by custom ext and writes <key>.json', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method });
    if (method === 'GET' && url.endsWith('/contents/notes')) {
      return jsonResponse(200, [
        { type: 'file', name: 'n1.json', sha: 's1', size: 2 },
        { type: 'file', name: 'library.json', sha: 's2', size: 2 },
        { type: 'file', name: 'p.pxproj', sha: 's3', size: 2 },
      ]);
    }
    if (method === 'PUT' && url.endsWith('/.keep')) return jsonResponse(200, { content: { sha: 'keep' } });
    if (method === 'PUT' && url.endsWith('/n1.json')) return jsonResponse(200, { content: { sha: 's4' } });
    return jsonResponse(404, { message: 'not found' });
  };
  const provider = createGithubProvider({
    repo: 'owner/repo', token: 't', base: 'https://api.github.com',
    remoteDir: 'notes', ext: '.json', fetchImpl,
  });
  assert.deepEqual((await provider.list()).map((f) => f.key), ['n1']);
  const out = await provider.put('n1', enc('{}'), null);
  assert.equal(out.sha, 's4');
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/notes/n1.json')));
});

test('WebDAV list parser honours ext and ignores library.json', () => {
  const xml = `<multistatus>
    <response><href>/dav/notes/n1.json</href><getetag>"e1"</getetag><getcontentlength>12</getcontentlength></response>
    <response><href>/dav/notes/library.json</href><getetag>"e2"</getetag></response>
    <response><href>/dav/notes/p.pxproj</href><getetag>"e3"</getetag></response>
    <response><href>/dav/notes/</href><resourcetype><collection/></resourcetype></response>
  </multistatus>`;
  const rows = parseWebDavList(xml, 'https://dav.example.com', '.json');
  assert.deepEqual(rows.map((r) => r.key), ['n1']);
  assert.equal(rows[0].name, 'n1.json');
});

test('note core planner adds tombstone guard and splits conflict files', () => {
  const base = {
    noteId: ID1, remoteKey: ID1, remoteSha: 'sha-old', contentHash: 'a'.repeat(64),
  };
  const tomb = planNoteSync({
    noteId: ID1, local: null, remote: { sha: 'sha-old', hash: base.contentHash },
    base, tombstone: { noteId: ID1, deletedAt: 1 },
  });
  assert.equal(tomb.action, 'skip');
  assert.equal(tomb.reason, 'tombstone');
  assert.equal(skipReason(tomb), '本机已删除，不自动复活');
  assert.equal(classifyPlan(tomb).kind, 'skip');

  const deferred = planNoteSync({
    noteId: ID1, local: { hash: 'b'.repeat(64), dirty: true },
    remote: { sha: 'sha-old', hash: base.contentHash }, base,
  });
  assert.equal(deferred.action, 'deferred');

  const remoteOnly = planNoteSync({
    noteId: ID1, local: null, remote: { sha: 's', hash: 'c'.repeat(64) }, base: null,
  });
  assert.equal(remoteOnly.action, 'download');
  assert.equal(remoteOnly.firstSync, true);

  const localOnly = planNoteSync({
    noteId: ID1, local: { hash: 'd'.repeat(64) }, remote: null, base: null,
  });
  assert.equal(localOnly.action, 'create');

  const localDeleted = planNoteSync({
    noteId: ID1, local: null, remote: { sha: 's', hash: 'c'.repeat(64) }, base,
  });
  assert.equal(localDeleted.action, 'local-deleted');

  const remoteMissing = planNoteSync({
    noteId: ID1, local: { hash: 'd'.repeat(64) }, remote: null, base,
  });
  assert.equal(remoteMissing.action, 'remote-missing');

  const conflict = planNoteSync({
    noteId: ID1,
    local: { hash: 'b'.repeat(64) },
    remote: { sha: 'sha-new', hash: 'c'.repeat(64) },
    base,
  });
  assert.equal(conflict.action, 'conflict');
  assert.equal(conflict.conflictKey, conflictRemoteKey(ID1, 'b'.repeat(64)));
  assert.ok(isConflictRemoteKey(conflict.conflictKey));

  const conflictKey = `${ID1}-conflict-deadbeef`;
  const plan = planNotesBackendSync({
    localNotes: [{ noteId: ID1, hash: 'b'.repeat(64) }],
    remoteFiles: [
      { key: ID1, sha: 'sha-new', hash: 'c'.repeat(64) },
      { key: conflictKey, sha: 'sc', hash: 'e'.repeat(64) },
      { key: ID2, sha: 's2', hash: 'f'.repeat(64) },
    ],
    baselines: { [ID1]: base },
    tombstones: [{ noteId: ID3, deletedAt: 1 }],
  });
  assert.equal(plan.conflictFiles.length, 1);
  assert.equal(plan.invalidFiles.length, 0);
  assert.equal(plan.plans.find((p) => p.noteId === ID1).action, 'conflict');
  assert.equal(plan.plans.find((p) => p.noteId === ID2).action, 'download');
  const preview = previewNoteItems(plan.plans, { [ID1]: '笔记一', [ID2]: '笔记二' });
  assert.ok(preview.some((item) => item.text === '从云端导入为新笔记'));
  assert.ok(preview.some((item) => item.text === '双方都改过：保留冲突副本'));
});

test('note core planner skips invalid IDs instead of aborting the whole round', () => {
  assert.throws(() => planNoteSync({
    noteId: 'n1', local: null, remote: null, base: null,
  }), /笔记 id/);
  const plan = planNotesBackendSync({
    localNotes: [
      { noteId: 'n1', hash: 'a'.repeat(64) },
      { noteId: ID1, hash: 'b'.repeat(64) },
    ],
    remoteFiles: [
      { key: 'legacy-note', sha: 's0', hash: 'c'.repeat(64) },
      { key: ID2, sha: 's2', hash: 'd'.repeat(64) },
    ],
    baselines: { n1: { remoteKey: 'n1', contentHash: 'a'.repeat(64) } },
    tombstones: [{ noteId: 'legacy-tomb', deletedAt: 1 }],
  });
  assert.deepEqual(plan.invalidFiles.map((item) => `${item.side}:${item.key}`), [
    'local:n1', 'remote:legacy-note',
  ]);
  assert.deepEqual(plan.plans.map((p) => p.noteId).sort(), [ID1, ID2].sort());
});

test('syncNotes previews first contact, uploads on confirm and skips dirty notes', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry(ID1, '笔记一', `{"id":"${ID1}","v":1}`);
  const n2 = await noteEntry(ID2, '笔记二', `{"id":"${ID2}","v":1}`);

  const preview = await syncNotes({ notes: [n1, n2] }, { storage, provider });
  assert.equal(preview.action, 'preview');
  assert.equal(preview.preview.length, 2);
  assert.deepEqual(provider.keys(), []);
  assert.deepEqual(loadState(storage).backends[backendId(storage)].noteBaselines, {});

  const synced = await syncNotes({ notes: [n1, n2], confirm: true }, { storage, provider });
  assert.equal(synced.action, 'synced');
  assert.equal(synced.uploaded.length, 2);
  assert.deepEqual(provider.keys(), [ID1, ID2]);
  const baselines = loadState(storage).backends[backendId(storage)].noteBaselines;
  assert.equal(baselines[ID1].contentHash, n1.hash);

  const again = await syncNotes({ notes: [n1, n2] }, { storage, provider });
  assert.equal(again.action, 'synced');
  assert.equal(again.uploaded.length, 0);
  assert.equal(provider.calls.filter((c) => c.method === 'put').length, 2);

  const dirty = await noteEntry(ID1, '笔记一', `{"id":"${ID1}","v":2}`, { dirty: true });
  const deferred = await syncNotes({ notes: [dirty, n2] }, { storage, provider });
  assert.equal(deferred.uploaded.length, 0);
  const skip = deferred.skipped.find((s) => s.noteId === ID1);
  assert.equal(skip.code, 'deferred');
  assert.equal(skip.reason, '有未保存改动，本次跳过');
});

test('invalid note file names are skipped and reported without aborting sync', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  await provider.put('legacy-note', enc('{"id":"legacy-note"}'), null);
  const bad = await noteEntry('legacy-local', '旧笔记', '{}');
  const good = await noteEntry(ID1, '笔记一', `{"id":"${ID1}"}`);

  const preview = await syncNotes({ notes: [bad, good] }, { storage, provider });
  assert.equal(preview.action, 'preview');
  const invalidPreview = preview.preview.filter((item) => item.kind === 'skip' && item.code === 'invalid-note-id');
  assert.equal(invalidPreview.length, 2);

  const synced = await syncNotes({ notes: [bad, good], confirm: true }, { storage, provider });
  assert.equal(synced.action, 'synced');
  assert.equal(synced.uploaded.length, 1);
  assert.deepEqual(provider.keys().sort(), [ID1, 'legacy-note']);
  const invalidSkipped = synced.skipped.filter((item) => item.code === 'invalid-note-id');
  assert.deepEqual(invalidSkipped.map((item) => `${item.side}:${item.noteId}`).sort(), [
    `local:legacy-local`, `remote:legacy-note`,
  ]);
});

test('empty notes first sync still records first-contact confirmation', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const preview = await syncNotes({ notes: [] }, { storage, provider });
  assert.equal(preview.action, 'preview');
  const synced = await syncNotes({ notes: [], confirm: true }, { storage, provider });
  assert.equal(synced.action, 'synced');
  const state = loadState(storage);
  assert.equal(state.backends[backendId(storage)].notesInitialized, true);
  assert.deepEqual(state.backends[backendId(storage)].noteBaselines, {});
  const again = await syncNotes({ notes: [] }, { storage, provider });
  assert.equal(again.action, 'synced');
});

test('second device imports remote notes and markNotePulled stores its baseline', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const a = device();
  const n1 = await noteEntry(ID1, '笔记一', `{"id":"${ID1}","v":1}`);
  await syncNotes({ notes: [n1], confirm: true }, { storage: a, provider });

  const b = device();
  const preview = await syncNotes({ notes: [] }, { storage: b, provider });
  assert.equal(preview.action, 'preview');
  assert.equal(preview.preview[0].text, '从云端导入为新笔记');

  const incoming = await syncNotes({ notes: [], confirm: true }, { storage: b, provider });
  assert.equal(incoming.applied.length, 1);
  assert.equal(incoming.applied[0].kind, 'import');
  assert.equal(dec(incoming.applied[0].bytes), `{"id":"${ID1}","v":1}`);
  assert.equal(loadState(b).backends[backendId(b)].noteBaselines[ID1], undefined);

  assert.equal(
    markNotePulled(ID1, '笔记一', ID1, incoming.applied[0].sha, incoming.applied[0].hash, b, 'synced', incoming.backendId),
    true
  );
  const b2 = loadState(b).backends[backendId(b)].noteBaselines[ID1];
  assert.equal(b2.contentHash, n1.hash);
  const after = await syncNotes({ notes: [n1] }, { storage: b, provider });
  assert.equal(after.uploaded.length, 0);
  assert.equal(after.applied.length, 0);
});

test('local tombstone never resurrects and never deletes the remote file', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry(ID1, '笔记一', `{"id":"${ID1}","v":1}`);
  const n2 = await noteEntry(ID2, '笔记二', `{"id":"${ID2}","v":1}`);
  await syncNotes({ notes: [n1, n2], confirm: true }, { storage, provider });

  const synced = await syncNotes({
    notes: [n2],
    tombstones: [{ noteId: ID1, deletedAt: 10 }],
    confirm: true,
  }, { storage, provider });
  assert.equal(synced.applied.length, 0);
  const skipped = synced.skipped.find((s) => s.noteId === ID1);
  assert.equal(skipped.code, 'tombstone');
  assert.deepEqual(provider.keys(), [ID1, ID2]);
  assert.equal(provider.calls.filter((c) => c.method === 'remove').length, 0);
});

test('both sides changed: deterministic conflict copy, remote main applied, no remote delete', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const a = device();
  const b = device();
  const old = await noteEntry(ID1, '旧', `{"id":"${ID1}","v":1}`);
  await syncNotes({ notes: [old], confirm: true }, { storage: a, provider });
  await syncNotes({ notes: [old], confirm: true }, { storage: b, provider });

  const aNew = await noteEntry(ID1, 'A 新版', `{"id":"${ID1}","v":"A"}`);
  const uploadA = await syncNotes({ notes: [aNew] }, { storage: a, provider });
  assert.equal(uploadA.uploaded.length, 1);

  const bNew = await noteEntry(ID1, 'B 新版', `{"id":"${ID1}","v":"B"}`);
  const conflict = await syncNotes({ notes: [bNew] }, { storage: b, provider });
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.applied.length, 1);
  const conflictKey = conflictRemoteKey(ID1, bNew.hash);
  assert.equal(conflict.conflicts[0].conflictKey, conflictKey);
  assert.equal(dec(conflict.conflicts[0].localBytes), `{"id":"${ID1}","v":"B"}`);
  assert.equal(dec(conflict.applied[0].bytes), `{"id":"${ID1}","v":"A"}`);
  assert.equal(dec(provider.raw(ID1).bytes), `{"id":"${ID1}","v":"A"}`);
  assert.equal(dec(provider.raw(conflictKey).bytes), `{"id":"${ID1}","v":"B"}`);
  assert.equal(provider.calls.filter((c) => c.method === 'remove').length, 0);

  markNotePulled(ID1, 'A 新版', ID1, conflict.applied[0].sha, conflict.applied[0].hash, b, 'synced', conflict.backendId);
  const pulled = await fetchRemoteNote(conflictKey, { storage: b, provider });
  assert.equal(pulled.ok, true);
  assert.equal(dec(pulled.bytes), `{"id":"${ID1}","v":"B"}`);

  const next = await syncNotes({ notes: [aNew] }, { storage: b, provider });
  assert.deepEqual(next.remoteConflicts.map((f) => f.key), [conflictKey]);
  assert.equal(next.uploaded.length, 0);
  assert.equal(next.applied.length, 0);
});

test('remote conflict copies are surfaced separately and can be removed only by conflict key', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry(ID1, '笔记一', `{"id":"${ID1}","v":1}`);
  await syncNotes({ notes: [n1], confirm: true }, { storage, provider });
  const conflictKey = conflictRemoteKey(ID1, 'a'.repeat(64));
  await provider.put(conflictKey, enc(`{"id":"${ID1}","v":"old"}`), null);

  const out = await syncNotes({ notes: [n1] }, { storage, provider });
  assert.deepEqual(out.remoteConflicts.map((f) => f.key), [conflictKey]);
  assert.equal(out.uploaded.length, 0);
  assert.equal(out.applied.length, 0);

  const rejected = await removeRemoteConflictCopy(ID1, { storage, provider });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'invalid');
  assert.ok(provider.raw(ID1));

  const removed = await removeRemoteConflictCopy(conflictKey, { storage, provider });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(provider.raw(conflictKey), null);
  assert.ok(provider.raw(ID1));
});

function assetNote(noteId, title, text, ref) {
  return {
    document: {
      format: 'pixweft-note',
      schemaVersion: 2,
      id: noteId,
      title,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      blocks: [{ id: '00000000-0000-4000-8000-000000000001', type: 'image', ref: '00000000-0000-4000-8000-000000000002' }],
      refs: ref ? [ref] : [],
    },
  };
}

test('notes sync uploads referenced content-addressed assets before notes and dedupes', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const assetProvider = createMemoryProvider({ maxBytes: 1024 * 1024 });
  const storage = device();
  const bytes = enc('fake-png-bytes-1');
  const sha = await hashBytes(bytes);
  const ref = {
    id: '00000000-0000-4000-8000-000000000002',
    kind: 'asset',
    sha256: sha,
    mime: 'image/png',
    bytes: bytes.length,
    width: 1,
    height: 1,
    name: 'pixel.png',
  };
  const noteText = JSON.stringify(assetNote(ID1, '带图笔记', '', ref).document);
  const note = await noteEntry(ID1, '带图笔记', noteText);
  const assets = [{ sha256: sha, mime: 'image/png', bytes }];

  const preview = await syncNotes({ notes: [note], assets }, { storage, provider, assetProvider });
  assert.equal(preview.action, 'preview');
  assert.ok(preview.preview.some((row) => row.name === '图片资产' && row.text.includes('1 张')));
  assert.deepEqual(provider.keys(), []);
  assert.deepEqual(assetProvider.keys(), []);

  const synced = await syncNotes({ notes: [note], assets, confirm: true }, { storage, provider, assetProvider });
  assert.equal(synced.action, 'synced');
  assert.deepEqual(synced.assetsUploaded.map((a) => a.key), [`${sha}.png`]);
  assert.equal(assetProvider.calls.filter((c) => c.method === 'put').length, 1);
  assert.deepEqual(provider.keys(), [ID1]);
  assert.equal(dec(assetProvider.raw(`${sha}.png`).bytes), 'fake-png-bytes-1');

  const again = await syncNotes({ notes: [note], assets }, { storage, provider, assetProvider });
  assert.equal(again.assetsUploaded.length, 0);
  assert.equal(assetProvider.calls.filter((c) => c.method === 'put').length, 1);

  // A second device pulls both the note and its image asset.
  const b = device();
  const incoming = await syncNotes({ notes: [], assets: [], existingAssets: [] }, { storage: b, provider, assetProvider });
  assert.equal(incoming.action, 'preview');
  const incoming2 = await syncNotes(
    { notes: [], assets: [], existingAssets: [], confirm: true },
    { storage: b, provider, assetProvider }
  );
  assert.equal(incoming2.applied.length, 1);
  assert.deepEqual(incoming2.assetsApplied.map((a) => a.sha256), [sha]);
  assert.equal(dec(incoming2.assetsApplied[0].bytes), 'fake-png-bytes-1');
  assert.deepEqual(incoming2.missingAssets, []);

  // If the asset already exists locally it is not downloaded again.
  const incoming3 = await syncNotes(
    { notes: [note], assets: [], existingAssets: [sha], confirm: true },
    { storage: b, provider, assetProvider }
  );
  assert.equal(incoming3.assetsApplied.length, 0);
});

test('notes sync skips a note whose asset upload failed and reports missing remote assets', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const failingAssetProvider = {
    list: async () => [],
    put: async () => { throw new Error('asset write failed'); },
    get: async () => { throw new Error('unused'); },
  };
  const storage = device();
  const bytes = enc('fake-png-bytes-2');
  const sha = await hashBytes(bytes);
  const ref = {
    id: '00000000-0000-4000-8000-000000000002',
    kind: 'asset', sha256: sha, mime: 'image/png', bytes: bytes.length, width: 1, height: 1, name: 'x.png',
  };
  const note = await noteEntry(ID1, '带图笔记', JSON.stringify(assetNote(ID1, '带图笔记', '', ref).document));
  const synced = await syncNotes(
    { notes: [note], assets: [{ sha256: sha, mime: 'image/png', bytes }], confirm: true },
    { storage, provider, assetProvider: failingAssetProvider }
  );
  assert.equal(synced.uploaded.length, 0);
  assert.equal(synced.skipped.find((row) => row.code === 'missing-asset').noteId, ID1);
  assert.deepEqual(provider.keys(), []);

  // Remote note references an asset the remote assets directory does not have.
  const remoteOnly = await noteEntry(ID1, '带图笔记', JSON.stringify(assetNote(ID1, '带图笔记', '', ref).document));
  const seeded = createMemoryProvider({ files: { [ID1]: remoteOnly.bytes } });
  const b = device();
  const out = await syncNotes(
    { notes: [], assets: [], existingAssets: [], confirm: true },
    { storage: b, provider: seeded, assetProvider: createMemoryProvider() }
  );
  assert.equal(out.applied.length, 1);
  assert.equal(out.assetsApplied.length, 0);
  assert.ok(out.missingAssets.some((row) => row.noteId === ID1 && row.sha256 === sha));
});

test('tombstoned notes list remote recovery candidates and can be fetched back', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const assetProvider = createMemoryProvider({ maxBytes: 1024 * 1024 });
  const a = device();
  const bytes = enc('fake-png-bytes-3');
  const sha = await hashBytes(bytes);
  const ref = {
    id: '00000000-0000-4000-8000-000000000002',
    kind: 'asset', sha256: sha, mime: 'image/png', bytes: bytes.length, width: 1, height: 1, name: 'y.png',
  };
  const note = await noteEntry(ID1, '墓碑笔记', JSON.stringify(assetNote(ID1, '墓碑笔记', '', ref).document));
  await syncNotes({ notes: [note], assets: [{ sha256: sha, mime: 'image/png', bytes }], confirm: true }, { storage: a, provider, assetProvider });

  const b = device();
  await syncNotes({ notes: [], assets: [], confirm: true }, { storage: b, provider, assetProvider });
  const listed = await listRestorableTombstones([{ noteId: ID1, deletedAt: 1 }], { storage: b, provider, assetProvider });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.items.map((item) => item.noteId), [ID1]);
  assert.equal(listed.items[0].key, ID1);

  // Another device updates the remote note: the candidate flag reports it.
  const updated = await noteEntry(ID1, '墓碑笔记新版', JSON.stringify(assetNote(ID1, '墓碑笔记新版', '', ref).document));
  await syncNotes({ notes: [updated], assets: [], confirm: true }, { storage: a, provider, assetProvider });
  const listedAgain = await listRestorableTombstones([{ noteId: ID1, deletedAt: 1 }], { storage: b, provider, assetProvider });
  assert.equal(listedAgain.items[0].changedSinceBaseline, true);

  const restored = await fetchTombstoneRestore(ID1, { storage: b, provider, assetProvider });
  assert.equal(restored.ok, true);
  assert.equal(JSON.parse(dec(restored.bytes)).title, '墓碑笔记新版');
  assert.equal(restored.assetsApplied.length, 1);
  assert.equal(restored.assetsApplied[0].sha256, sha);
  assert.deepEqual(restored.missingAssets, []);
});

test('asset helpers parse and validate content-addressed paths', () => {
  assert.equal(noteAssetFileName('a'.repeat(64), 'image/jpeg'), `${'a'.repeat(64)}.jpg`);
  assert.equal(noteAssetFileName('a'.repeat(64), 'text/plain'), null);
  assert.equal(noteAssetFileName('not-a-sha', 'image/png'), null);
  assert.deepEqual(parseNoteAssetFileName(`${'a'.repeat(64)}.webp`), {
    sha256: 'a'.repeat(64), mime: 'image/webp', ext: 'webp',
  });
  assert.equal(parseNoteAssetFileName('a.png'), null);
  const refs = extractNoteAssetRefs(enc(JSON.stringify({
    refs: [
      { kind: 'asset', sha256: 'A'.repeat(64), mime: 'image/png' },
      { kind: 'asset', sha256: 'b'.repeat(64), mime: 'image/png' },
      { kind: 'asset', sha256: 'b'.repeat(64), mime: 'image/png' },
      { kind: 'snapshot', projectId: 'p' },
    ],
  })));
  assert.deepEqual(refs, [
    { sha256: 'a'.repeat(64), mime: 'image/png' },
    { sha256: 'b'.repeat(64), mime: 'image/png' },
  ]);
});

test('sync/notes.js is a no-DOM module (controller can be constructed in node)', () => {
  const controller = createNotesSync({
    configured: () => false,
    contextForNotes: () => { throw new Error('unused'); },
    hashBytes,
    setStatus: () => {},
    describe: (e) => String(e && e.message || e),
    diagError: () => {},
    diagnosticsProvider: () => 'none',
  });
  assert.equal(typeof controller.syncNotes, 'function');
  assert.equal(typeof controller.listRestorableTombstones, 'function');
});
