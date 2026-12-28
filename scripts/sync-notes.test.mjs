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
} from '../src/web/sync/index.js';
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
    noteId: 'n1', remoteKey: 'n1', remoteSha: 'sha-old', contentHash: 'a'.repeat(64),
  };
  const tomb = planNoteSync({
    noteId: 'n1', local: null, remote: { sha: 'sha-old', hash: base.contentHash },
    base, tombstone: { noteId: 'n1', deletedAt: 1 },
  });
  assert.equal(tomb.action, 'skip');
  assert.equal(tomb.reason, 'tombstone');
  assert.equal(skipReason(tomb), '本机已删除，不自动复活');
  assert.equal(classifyPlan(tomb).kind, 'skip');

  const deferred = planNoteSync({
    noteId: 'n1', local: { hash: 'b'.repeat(64), dirty: true },
    remote: { sha: 'sha-old', hash: base.contentHash }, base,
  });
  assert.equal(deferred.action, 'deferred');

  const remoteOnly = planNoteSync({
    noteId: 'n1', local: null, remote: { sha: 's', hash: 'c'.repeat(64) }, base: null,
  });
  assert.equal(remoteOnly.action, 'download');
  assert.equal(remoteOnly.firstSync, true);

  const localOnly = planNoteSync({
    noteId: 'n1', local: { hash: 'd'.repeat(64) }, remote: null, base: null,
  });
  assert.equal(localOnly.action, 'create');

  const localDeleted = planNoteSync({
    noteId: 'n1', local: null, remote: { sha: 's', hash: 'c'.repeat(64) }, base,
  });
  assert.equal(localDeleted.action, 'local-deleted');

  const remoteMissing = planNoteSync({
    noteId: 'n1', local: { hash: 'd'.repeat(64) }, remote: null, base,
  });
  assert.equal(remoteMissing.action, 'remote-missing');

  const conflict = planNoteSync({
    noteId: 'n1',
    local: { hash: 'b'.repeat(64) },
    remote: { sha: 'sha-new', hash: 'c'.repeat(64) },
    base,
  });
  assert.equal(conflict.action, 'conflict');
  assert.equal(conflict.conflictKey, conflictRemoteKey('n1', 'b'.repeat(64)));
  assert.ok(isConflictRemoteKey(conflict.conflictKey));

  const plan = planNotesBackendSync({
    localNotes: [{ noteId: 'n1', hash: 'b'.repeat(64) }],
    remoteFiles: [
      { key: 'n1', sha: 'sha-new', hash: 'c'.repeat(64) },
      { key: 'n1-conflict-deadbeef', sha: 'sc', hash: 'e'.repeat(64) },
      { key: 'n2', sha: 's2', hash: 'f'.repeat(64) },
    ],
    baselines: { n1: base },
    tombstones: [{ noteId: 'n3', deletedAt: 1 }],
  });
  assert.equal(plan.conflictFiles.length, 1);
  assert.equal(plan.plans.find((p) => p.noteId === 'n1').action, 'conflict');
  assert.equal(plan.plans.find((p) => p.noteId === 'n2').action, 'download');
  const preview = previewNoteItems(plan.plans, { n1: '笔记一', n2: '笔记二' });
  assert.ok(preview.some((item) => item.text === '从云端导入为新笔记'));
  assert.ok(preview.some((item) => item.text === '双方都改过：保留冲突副本'));
});

test('syncNotes previews first contact, uploads on confirm and skips dirty notes', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry('n1', '笔记一', '{"id":"n1","v":1}');
  const n2 = await noteEntry('n2', '笔记二', '{"id":"n2","v":1}');

  const preview = await syncNotes({ notes: [n1, n2] }, { storage, provider });
  assert.equal(preview.action, 'preview');
  assert.equal(preview.preview.length, 2);
  assert.deepEqual(provider.keys(), []);
  assert.deepEqual(loadState(storage).backends[backendId(storage)].noteBaselines, {});

  const synced = await syncNotes({ notes: [n1, n2], confirm: true }, { storage, provider });
  assert.equal(synced.action, 'synced');
  assert.equal(synced.uploaded.length, 2);
  assert.deepEqual(provider.keys(), ['n1', 'n2']);
  const baselines = loadState(storage).backends[backendId(storage)].noteBaselines;
  assert.equal(baselines.n1.contentHash, n1.hash);

  const again = await syncNotes({ notes: [n1, n2] }, { storage, provider });
  assert.equal(again.action, 'synced');
  assert.equal(again.uploaded.length, 0);
  assert.equal(provider.calls.filter((c) => c.method === 'put').length, 2);

  const dirty = await noteEntry('n1', '笔记一', '{"id":"n1","v":2}', { dirty: true });
  const deferred = await syncNotes({ notes: [dirty, n2] }, { storage, provider });
  assert.equal(deferred.uploaded.length, 0);
  const skip = deferred.skipped.find((s) => s.noteId === 'n1');
  assert.equal(skip.code, 'deferred');
  assert.equal(skip.reason, '有未保存改动，本次跳过');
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
  const n1 = await noteEntry('n1', '笔记一', '{"id":"n1","v":1}');
  await syncNotes({ notes: [n1], confirm: true }, { storage: a, provider });

  const b = device();
  const preview = await syncNotes({ notes: [] }, { storage: b, provider });
  assert.equal(preview.action, 'preview');
  assert.equal(preview.preview[0].text, '从云端导入为新笔记');

  const incoming = await syncNotes({ notes: [], confirm: true }, { storage: b, provider });
  assert.equal(incoming.applied.length, 1);
  assert.equal(incoming.applied[0].kind, 'import');
  assert.equal(dec(incoming.applied[0].bytes), '{"id":"n1","v":1}');
  assert.equal(loadState(b).backends[backendId(b)].noteBaselines.n1, undefined);

  assert.equal(
    markNotePulled('n1', '笔记一', 'n1', incoming.applied[0].sha, incoming.applied[0].hash, b, 'synced', incoming.backendId),
    true
  );
  const b2 = loadState(b).backends[backendId(b)].noteBaselines.n1;
  assert.equal(b2.contentHash, n1.hash);
  const after = await syncNotes({ notes: [n1] }, { storage: b, provider });
  assert.equal(after.uploaded.length, 0);
  assert.equal(after.applied.length, 0);
});

test('local tombstone never resurrects and never deletes the remote file', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry('n1', '笔记一', '{"id":"n1","v":1}');
  const n2 = await noteEntry('n2', '笔记二', '{"id":"n2","v":1}');
  await syncNotes({ notes: [n1, n2], confirm: true }, { storage, provider });

  const synced = await syncNotes({
    notes: [n2],
    tombstones: [{ noteId: 'n1', deletedAt: 10 }],
    confirm: true,
  }, { storage, provider });
  assert.equal(synced.applied.length, 0);
  const skipped = synced.skipped.find((s) => s.noteId === 'n1');
  assert.equal(skipped.code, 'tombstone');
  assert.deepEqual(provider.keys(), ['n1', 'n2']);
  assert.equal(provider.calls.filter((c) => c.method === 'remove').length, 0);
});

test('both sides changed: deterministic conflict copy, remote main applied, no remote delete', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const a = device();
  const b = device();
  const old = await noteEntry('n1', '旧', '{"id":"n1","v":1}');
  await syncNotes({ notes: [old], confirm: true }, { storage: a, provider });
  await syncNotes({ notes: [old], confirm: true }, { storage: b, provider });

  const aNew = await noteEntry('n1', 'A 新版', '{"id":"n1","v":"A"}');
  const uploadA = await syncNotes({ notes: [aNew] }, { storage: a, provider });
  assert.equal(uploadA.uploaded.length, 1);

  const bNew = await noteEntry('n1', 'B 新版', '{"id":"n1","v":"B"}');
  const conflict = await syncNotes({ notes: [bNew] }, { storage: b, provider });
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(conflict.applied.length, 1);
  const conflictKey = conflictRemoteKey('n1', bNew.hash);
  assert.equal(conflict.conflicts[0].conflictKey, conflictKey);
  assert.equal(dec(conflict.conflicts[0].localBytes), '{"id":"n1","v":"B"}');
  assert.equal(dec(conflict.applied[0].bytes), '{"id":"n1","v":"A"}');
  assert.equal(dec(provider.raw('n1').bytes), '{"id":"n1","v":"A"}');
  assert.equal(dec(provider.raw(conflictKey).bytes), '{"id":"n1","v":"B"}');
  assert.equal(provider.calls.filter((c) => c.method === 'remove').length, 0);

  markNotePulled('n1', 'A 新版', 'n1', conflict.applied[0].sha, conflict.applied[0].hash, b, 'synced', conflict.backendId);
  const pulled = await fetchRemoteNote(conflictKey, { storage: b, provider });
  assert.equal(pulled.ok, true);
  assert.equal(dec(pulled.bytes), '{"id":"n1","v":"B"}');

  const next = await syncNotes({ notes: [aNew] }, { storage: b, provider });
  assert.deepEqual(next.remoteConflicts.map((f) => f.key), [conflictKey]);
  assert.equal(next.uploaded.length, 0);
  assert.equal(next.applied.length, 0);
});

test('remote conflict copies are surfaced separately and can be removed only by conflict key', async () => {
  const provider = createMemoryProvider({ maxBytes: 256 * 1024 });
  const storage = device();
  const n1 = await noteEntry('n1', '笔记一', '{"id":"n1","v":1}');
  await syncNotes({ notes: [n1], confirm: true }, { storage, provider });
  const conflictKey = conflictRemoteKey('n1', 'a'.repeat(64));
  await provider.put(conflictKey, enc('{"id":"n1","v":"old"}'), null);

  const out = await syncNotes({ notes: [n1] }, { storage, provider });
  assert.deepEqual(out.remoteConflicts.map((f) => f.key), [conflictKey]);
  assert.equal(out.uploaded.length, 0);
  assert.equal(out.applied.length, 0);

  const rejected = await removeRemoteConflictCopy('n1', { storage, provider });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'invalid');
  assert.ok(provider.raw('n1'));

  const removed = await removeRemoteConflictCopy(conflictKey, { storage, provider });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(provider.raw(conflictKey), null);
  assert.ok(provider.raw('n1'));
});