// Whole-library sync behaviour: preview, upload, pull, conflict, guards.
//
// Everything runs against the in-memory storage and the fake Gitee server;
// no real project, credential or network is touched.

import test from 'node:test';
import assert from 'node:assert/strict';

import { hashBytes, libraryStatus, loadSyncState, saveCredentials, syncLibrary, syncLibraryMeta } from '../src/web/sync/index.js';
import { conflictRemoteKey } from '../src/web/sync/core.js';
import { markDirtyProjects, markOpenProjects } from '../src/web/sync/library.js';
import {
  LIBRARY_META_KEY,
  mergeLibraryMeta,
  normalizeLibraryMeta,
  serializeLibraryMeta,
} from '../src/web/sync/library-meta.js';
import {
  createFakeGiteeServer,
  createMemoryStorage,
  withFetch,
} from './sync-test-support.mjs';

const enc = (text) => new TextEncoder().encode(text);
const repo = 'owner/repo';

function device() {
  const storage = createMemoryStorage();
  saveCredentials({ repo, token: 'secret-token' }, storage);
  return storage;
}

async function project(projectId, name, text) {
  const bytes = enc(text);
  return { projectId, name, bytes, hash: await hashBytes(bytes) };
}

async function run(storage, projects, confirm = true) {
  return withFetch(server.fetchImpl, () => syncLibrary({ projects, confirm }, { storage }));
}

async function runWithMeta(storage, projects, confirm, libraryMeta) {
  return withFetch(server.fetchImpl, () => syncLibrary({
    projects,
    confirm,
    libraryMeta,
  }, { storage }));
}

function remoteLibraryMeta() {
  const file = server.getFile(repo, LIBRARY_META_KEY);
  return file ? JSON.parse(Buffer.from(file.bytes).toString()) : null;
}

let server;

test.beforeEach(() => {
  server = createFakeGiteeServer();
});

test('first sync returns a preview and writes nothing to the remote', async () => {
  const storage = device();
  const projects = [await project('P-1', 'One', 'one'), await project('P-2', 'Two', 'two')];
  const out = await run(storage, projects, false);
  assert.equal(out.action, 'preview');
  assert.equal(out.preview.length, 2);
  assert.ok(out.preview.every((row) => row.kind === 'upload'));
  assert.deepEqual(server.keys(repo), []);
  assert.equal(server.calls.filter((call) => call.method === 'POST' || call.method === 'PUT').length, 0);
});

test('confirmed first sync uploads every local project and records baselines', async () => {
  const storage = device();
  const projects = [await project('P-1', 'One', 'one'), await project('P-2', 'Two', 'two')];
  const out = await run(storage, projects, true);
  assert.equal(out.action, 'synced');
  assert.equal(out.uploaded.length, 2);
  assert.deepEqual(server.keys(repo).sort(), ['P-1', 'P-2']);
  const status = libraryStatus(storage);
  assert.equal(status.synced, 2);
  assert.equal(status.summary.upload, 2);
});

test('a cloud-only project is handed back as an import, never as an overwrite', async () => {
  const storage = device();
  server.putFile(repo, 'R-1', enc('remote-one'));
  const out = await run(storage, [], true);
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].kind, 'import');
  assert.equal(out.applied[0].projectId, 'R-1');
  assert.equal(out.uploaded.length, 0);
});

test('a changed remote file is pulled instead of uploading the local copy', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  server.putFile(repo, 'P-1', enc('remote-two'));
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].kind, 'download');
  assert.equal(out.applied[0].projectId, 'P-1');
});

test('both sides changed: the local bytes become a conflict copy and stay local', async () => {
  const storage = device();
  const first = await project('P-1', 'One', 'one');
  await run(storage, [first], true);
  server.putFile(repo, 'P-1', enc('remote-two'));
  const changed = await project('P-1', 'One', 'one-local');
  const out = await run(storage, [changed], true);
  assert.equal(out.conflicts.length, 1);
  const conflict = out.conflicts[0];
  assert.equal(conflict.projectId, 'P-1');
  assert.equal(conflict.conflictKey, conflictRemoteKey('P-1', changed.hash));
  // The conflict copy carries the local bytes; the main remote file keeps the
  // remote ones.
  const copy = server.getFile(repo, conflict.conflictKey);
  assert.ok(copy, 'conflict copy was not uploaded');
  assert.equal(Buffer.from(copy.bytes).toString(), 'one-local');
  assert.equal(Buffer.from(server.getFile(repo, 'P-1').bytes).toString(), 'remote-two');
});

test('a project deleted locally never deletes the remote file', async () => {
  const storage = device();
  const one = await project('P-1', 'One', 'one');
  const two = await project('P-2', 'Two', 'two');
  await run(storage, [one, two], true);
  const out = await run(storage, [two], true);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.ok(server.keys(repo).includes('P-1'), 'remote file was deleted');
  assert.equal(server.calls.filter((call) => call.method === 'DELETE').length, 0);
});

test('a missing remote file is not re-created behind the user\'s back', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  server.files.delete(`${repo}:P-1`);
  const out = await run(storage, [local], true);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.equal(out.uploaded.length, 0);
  assert.equal(server.keys(repo).includes('P-1'), false);
});

test('an unsaved project is skipped instead of being uploaded', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  local.dirty = true;
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
});

test('a project whose background tab still has unsaved edits is skipped', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  // The tab that owns P-1 is in the background and still holds unsaved edits:
  // its stored bytes are older than the canvas.
  markDirtyProjects([local], [{ projectId: 'P-1', dirty: true }]);
  const out = await run(storage, [local], true);
  assert.equal(out.uploaded.length, 0);
  assert.ok(out.skipped.some((row) => row.projectId === 'P-1'));
  assert.deepEqual(server.keys(repo), []);
});

test('the dirty flag follows the tab that owns the project', () => {
  const projects = [{ projectId: 'P-1' }, { projectId: 'P-2' }];
  markDirtyProjects(projects, [
    { projectId: 'P-1', dirty: false },
    { projectId: 'P-2', dirty: true },
  ]);
  assert.equal(projects[0].dirty, false);
  assert.equal(projects[1].dirty, true);
});

test('a project open in two tabs is dirty when any tab is dirty', () => {
  const projects = [{ projectId: 'P-1' }];
  markDirtyProjects(projects, [
    { projectId: 'P-1', dirty: false },
    { projectId: 'P-1', dirty: true },
  ]);
  assert.equal(projects[0].dirty, true);
});

test('a clean open tab does not mark its project dirty', () => {
  const projects = [{ projectId: 'P-1' }];
  markDirtyProjects(projects, [{ projectId: 'P-1', dirty: false }]);
  assert.equal(projects[0].dirty, false);
});

test('a project open in a background tab is not pulled over until that tab closes', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  const before = loadSyncState(storage)['P-1'];
  server.putFile(repo, 'P-1', enc('remote-two'));
  // The same project must not have its local record replaced while a
  // background tab still holds the previous canvas: that tab would later
  // save and push the old bytes back over the cloud copy.
  const open = { ...local, openInBackground: true };
  const out = await run(storage, [open], true);
  assert.equal(out.uploaded.length, 0);
  assert.equal(out.applied.length, 0);
  const skipped = out.skipped.find((row) => row.projectId === 'P-1');
  assert.ok(skipped, 'the background-open project was not reported as skipped');
  assert.equal(skipped.code, 'open-in-background');
  assert.equal(skipped.reason, '在后台标签打开，未覆盖；关闭该标签后再同步');
  assert.equal(skipped.action, 'deferred');
  assert.deepEqual(loadSyncState(storage)['P-1'], before, 'baseline moved while nothing was applied');
  const closed = await run(storage, [local], true);
  assert.equal(closed.skipped.length, 0);
  assert.equal(closed.applied.length, 1);
  assert.equal(closed.applied[0].kind, 'download');
  assert.equal(Buffer.from(closed.applied[0].bytes).toString(), 'remote-two');
});

test('a clean project open in a background tab still uploads its saved change', async () => {
  const storage = device();
  const first = await project('P-1', 'One', 'one');
  await run(storage, [first], true);
  const changed = await project('P-1', 'One', 'one-local');
  const out = await run(storage, [{ ...changed, openInBackground: true }], true);
  assert.equal(out.uploaded.length, 1);
  assert.equal(out.applied.length, 0);
  assert.equal(Buffer.from(server.getFile(repo, 'P-1').bytes).toString(), 'one-local');
});

test('markOpenProjects flags only projects held by a background tab', () => {
  const projects = [{ projectId: 'P-1' }, { projectId: 'P-2' }, { projectId: 'P-3' }];
  markOpenProjects(
    projects,
    [
      { id: 'doc-1', projectId: 'P-1' },
      { id: 'doc-2', projectId: 'P-2' },
      { id: 'doc-3', projectId: null },
    ],
    'doc-1'
  );
  assert.equal(projects[0].openInBackground, undefined);
  assert.equal(projects[1].openInBackground, true);
  assert.equal(projects[2].openInBackground, undefined);
});

test('markOpenProjects flags a project that is open in a background tab even when active', () => {
  const projects = [{ projectId: 'P-1' }];
  markOpenProjects(
    projects,
    [
      { id: 'doc-1', projectId: 'P-1' },
      { id: 'doc-2', projectId: 'P-1' },
    ],
    'doc-1'
  );
  assert.equal(projects[0].openInBackground, true);
});

test('the library status reports the synced count and the last run', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  await run(storage, [local], true);
  const status = libraryStatus(storage);
  assert.equal(status.configured, true);
  assert.equal(status.synced, 1);
  assert.ok(status.lastRun.at > 0);
  assert.equal(status.summary.total, 1);
});

test('library metadata merge preserves categories and resolves project marks per updated time', () => {
  const local = normalizeLibraryMeta({
    categories: [
      { id: 'inbox', name: '未分类' },
      { id: 'cat-a', name: '角色', updatedAt: 10 },
    ],
    projects: {
      'P-1': { category: 'cat-a', archived: false, updatedAt: 20 },
    },
  });
  const remote = normalizeLibraryMeta({
    categories: [
      { id: 'inbox', name: '未分类' },
      { id: 'cat-b', name: '场景', updatedAt: 15 },
    ],
    projects: {
      'P-1': { category: 'inbox', archived: true, updatedAt: 30 },
      'P-2': { category: 'cat-b', archived: false, updatedAt: 5 },
    },
  });
  const out = mergeLibraryMeta(local, remote);
  assert.deepEqual(
    out.merged.categories.map((item) => item.id).sort(),
    ['cat-a', 'cat-b', 'inbox']
  );
  assert.equal(out.merged.projects['P-1'].category, 'inbox');
  assert.equal(out.merged.projects['P-1'].archived, true);
  assert.equal(out.merged.projects['P-2'].category, 'cat-b');
  assert.equal(out.localChanged, true);
  assert.equal(out.remoteChanged, true);
  const serialized = JSON.parse(serializeLibraryMeta(out.merged));
  assert.equal(serialized.version, 1);
  assert.equal('view' in serialized, false);
  assert.equal('sort' in serialized, false);
});

test('first sync preview writes no organization metadata until confirmed', async () => {
  const storage = device();
  const local = await project('P-1', 'One', 'one');
  const libraryMeta = normalizeLibraryMeta({
    categories: [{ id: 'cat-a', name: '角色', updatedAt: 10 }],
    projects: { 'P-1': { category: 'cat-a', archived: false, updatedAt: 10 } },
  });
  const preview = await runWithMeta(storage, [local], false, libraryMeta);
  assert.equal(preview.action, 'preview');
  assert.equal(remoteLibraryMeta(), null);
  const out = await runWithMeta(storage, [local], true, libraryMeta);
  assert.equal(out.action, 'synced');
  assert.equal(out.libraryMeta.uploaded, true);
  assert.deepEqual(remoteLibraryMeta().projects['P-1'].category, 'cat-a');
});

test('another device pulls categories and archive marks while keeping view preferences local', async () => {
  const first = device();
  const local = await project('P-1', 'One', 'one');
  const initialMeta = normalizeLibraryMeta({
    categories: [
      { id: 'inbox', name: '未分类' },
      { id: 'cat-a', name: '角色', updatedAt: 10 },
    ],
    projects: { 'P-1': { category: 'cat-a', archived: false, updatedAt: 20 } },
  });
  await runWithMeta(first, [local], true, initialMeta);

  const second = device();
  const emptyMeta = normalizeLibraryMeta({
    categories: [{ id: 'inbox', name: '未分类' }],
    projects: {},
  });
  const pulled = await runWithMeta(second, [local], true, emptyMeta);
  assert.equal(pulled.libraryMeta.localChanged, true);
  assert.equal(pulled.libraryMeta.uploaded, false);
  const merged = pulled.libraryMeta.merged;
  assert.ok(merged.categories.some((item) => item.id === 'cat-a' && item.name === '角色'));
  assert.equal(merged.projects['P-1'].category, 'cat-a');
  assert.equal(merged.projects['P-1'].archived, false);

  // Edit on the second device, then let the first device merge the newer mark.
  const archivedMeta = normalizeLibraryMeta({
    ...merged,
    projects: {
      ...merged.projects,
      'P-1': { category: 'cat-a', archived: true, updatedAt: 50 },
    },
  });
  const pushed = await runWithMeta(second, [local], true, archivedMeta);
  assert.equal(pushed.libraryMeta.uploaded, true);
  assert.equal(remoteLibraryMeta().projects['P-1'].archived, true);

  const staleFirst = await runWithMeta(first, [local], true, initialMeta);
  assert.equal(staleFirst.libraryMeta.localChanged, true);
  assert.equal(staleFirst.libraryMeta.merged.projects['P-1'].archived, true);
  assert.equal(staleFirst.libraryMeta.uploaded, false);
});

test('syncLibraryMeta can sync categories without touching project files', async () => {
  const storage = device();
  const meta = normalizeLibraryMeta({
    categories: [{ id: 'cat-a', name: '角色', updatedAt: 1 }],
    projects: { 'P-1': { category: 'cat-a', archived: true, updatedAt: 2 } },
  });
  const out = await withFetch(server.fetchImpl, () => syncLibraryMeta(meta, { storage }));
  assert.equal(out.action, 'synced');
  assert.equal(out.uploaded, true);
  assert.deepEqual(server.keys(repo), [LIBRARY_META_KEY]);
  assert.equal(remoteLibraryMeta().projects['P-1'].archived, true);
});

test('remote files with invalid project ids are skipped and left untouched, not fatal', async () => {
  const storage = device();
  const projects = [await project('P-1', 'One', 'one')];
  const longKey = 'x'.repeat(70);
  const oddKey = 'bad key!';
  const hugeKey = 'y'.repeat(100);
  server.putFile(repo, longKey, enc('legacy'));
  server.putFile(repo, oddKey, enc('odd'));
  server.putFile(repo, hugeKey, enc('huge'));

  const preview = await run(storage, projects, false);
  assert.equal(preview.action, 'preview');
  assert.equal(preview.skipped.length, 3, 'preview must list invalid remote files');
  assert.equal(preview.summary.skip, 3);
  assert.equal(preview.remoteCount, 3);
  assert.ok(preview.preview.some((row) => row.kind === 'skip' && row.projectId === longKey));

  const out = await run(storage, projects, true);
  assert.equal(out.action, 'synced');
  assert.deepEqual(out.uploaded.map((item) => item.projectId), ['P-1']);
  const skippedKeys = out.skipped
    .filter((row) => row.code === 'invalid-remote-key')
    .map((row) => row.projectId)
    .sort();
  assert.deepEqual(skippedKeys, [hugeKey, longKey, oddKey].sort());
  for (const key of [longKey, oddKey, hugeKey]) {
    assert.ok(server.keys(repo).includes(key), `invalid remote file must be left untouched: ${key}`);
  }
});
