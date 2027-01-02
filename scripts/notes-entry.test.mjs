// Pure tests for project-note reverse lookup and referencing-note drafts.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildNewNoteDraft,
  countNotesReferencingProject,
  hasEffectiveContent,
  notesReferencingProject,
} from '../src/web/notes/note-store.js';

const normalize = (text) => ({ json: text, readOnly: false });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const projectId = '00000000-0000-4000-8000-000000000201';
const otherProjectId = '00000000-0000-4000-8000-000000000202';

function record(id, refs, extra = {}) {
  return {
    id,
    title: `笔记 ${id}`,
    excerpt: '',
    fallbackTitle: '',
    createdAt: 1,
    updatedAt: 2,
    refs,
    doc: '{}',
    ...extra,
  };
}

test('notesReferencingProject scans refs.projectId and skips trashed rows', () => {
  const snapshot = (id, pid, frameId) => ({
    id,
    kind: 'snapshot',
    projectId: pid,
    frameId,
    layerId: null,
    frameIndex: 0,
    canvasW: 32,
    canvasH: 32,
    labelSnapshot: '星点工程',
  });
  const list = [
    record('a', [snapshot('r1', projectId, 'f1')]),
    record('b', [snapshot('r2', otherProjectId, 'f2')]),
    record('c', [snapshot('r3', projectId, 'f3'), snapshot('r4', otherProjectId, 'f4')]),
    record('d', [snapshot('r5', projectId, 'f5')], { trashedAt: 100, trashExpiresAt: 200 }),
    record('e', []),
    record('f', [snapshot('r6', projectId, 'f6')], { trashedAt: 100 }),
    record('g', [{ id: 'r7', kind: 'snapshot', projectId }]),
  ];
  const hits = notesReferencingProject(list, projectId);
  assert.deepEqual(hits.map((rec) => rec.id), ['a', 'c', 'g']);
  assert.equal(countNotesReferencingProject(list, projectId), 3);
  assert.equal(countNotesReferencingProject(list, otherProjectId), 2);
  assert.equal(countNotesReferencingProject(list, ''), 0);
  assert.equal(countNotesReferencingProject(list, null), 0);
  assert.deepEqual(notesReferencingProject(null, projectId), []);
});

test('buildNewNoteDraft with a snapshot ref seeds a snapshot block and counts as effective content', () => {
  const snapshotRef = {
    id: '00000000-0000-4000-8000-000000000301',
    kind: 'snapshot',
    projectId,
    frameId: 'f1',
    layerId: null,
    frameIndex: 0,
    canvasW: 32,
    canvasH: 32,
    labelSnapshot: '星点工程',
  };
  const built = buildNewNoteDraft(normalize, {
    title: '星点工程',
    snapshotRef,
    now: 4000,
  });
  assert.equal(built.doc.title, '星点工程');
  assert.equal(built.doc.schemaVersion, 2);
  assert.equal(built.doc.revision, 1);
  assert.equal(built.doc.createdAt, 4000);
  assert.match(built.doc.id, UUID_RE);
  assert.equal(built.doc.blocks.length, 2);
  assert.equal(built.doc.blocks[0].type, 'snapshot');
  assert.equal(built.doc.blocks[0].ref, snapshotRef.id);
  assert.match(built.doc.blocks[0].id, UUID_RE);
  assert.equal(built.doc.blocks[1].type, 'text');
  assert.deepEqual(built.doc.refs, [snapshotRef]);
  assert.equal(hasEffectiveContent(built.doc), true, 'snapshot block is atomic content');
});

test('buildNewNoteDraft without a snapshot ref stays a plain empty text draft', () => {
  const built = buildNewNoteDraft(normalize, { title: '星点工程', now: 5000 });
  assert.deepEqual(built.doc.blocks.map((block) => block.type), ['text']);
  assert.deepEqual(built.doc.refs, []);
  assert.equal(hasEffectiveContent(built.doc), false, 'title alone is not effective content');
});

test('buildNewNoteDraft ignores non-snapshot refs so only snapshot references seed blocks', () => {
  const asset = {
    id: '00000000-0000-4000-8000-000000000401',
    kind: 'asset',
    sha256: 'a'.repeat(64),
    mime: 'image/png',
    bytes: 10,
    width: 1,
    height: 1,
    name: 'a.png',
  };
  const built = buildNewNoteDraft(normalize, { snapshotRef: asset, now: 6000 });
  assert.deepEqual(built.doc.blocks.map((block) => block.type), ['text']);
  assert.deepEqual(built.doc.refs, []);
});
