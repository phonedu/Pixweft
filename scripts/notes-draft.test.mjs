// Pure tests for new-note draft rules (no DOM, no WASM).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCommittedNoteRecord,
  buildNewNoteDraft,
  createNoteStore,
  hasEffectiveContent,
} from '../src/web/notes/note-store.js';

const normalize = (text) => ({ json: text, readOnly: false });

function docWithBlocks(blocks, extra = {}) {
  return {
    format: 'pixweft-note',
    schemaVersion: 2,
    id: '00000000-0000-4000-8000-000000000101',
    title: '',
    revision: 1,
    createdAt: 50,
    updatedAt: 50,
    blocks,
    refs: [],
    ...extra,
  };
}

const textBlock = (text, type = 'text') => ({
  id: '00000000-0000-4000-8000-000000000102',
  type,
  runs: text ? [{ text }] : [],
});

test('hasEffectiveContent ignores title and empty/divider/meaningless text blocks', () => {
  assert.equal(hasEffectiveContent(docWithBlocks([])), false);
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('')])), false);
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('')], { title: '工程名标题' })), false);
  for (const type of ['text', 'heading', 'list', 'todo', 'quote']) {
    assert.equal(hasEffectiveContent(docWithBlocks([textBlock(' \n\t　，。！？……', type)])), false,
      `${type} punctuation/whitespace should not count`);
  }
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'code', text: '  // ;: \n' }])), false);
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'divider' }])), false);
  assert.equal(hasEffectiveContent(docWithBlocks([
    { id: 'b1', type: 'text', runs: [{ text: '\u200b\u200d\u2060' }] },
    { id: 'b2', type: 'divider' },
  ])), false, 'zero-width/format chars must not count as content');
});

test('hasEffectiveContent accepts letters, numbers, symbols/emoji and atomic blocks', () => {
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('a')])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('123', 'heading')])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('中文', 'list')])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('😀', 'quote')])), true, 'emoji is a symbol');
  assert.equal(hasEffectiveContent(docWithBlocks([textBlock('+')])), true, 'symbols count');
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'code', text: 'console.log(1)' }])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'snapshot', ref: 'ref-1' }])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'image', ref: 'ref-2' }])), true);
  assert.equal(hasEffectiveContent(docWithBlocks([{ id: 'b1', type: 'future-block' }])), true);
});

test('buildNewNoteDraft pre-fills only an explicitly passed title snapshot', () => {
  const blank = buildNewNoteDraft(normalize, { now: 1000 });
  assert.equal(blank.doc.title, '');
  assert.equal(blank.doc.revision, 1);
  assert.equal(blank.doc.createdAt, 1000);
  assert.equal(blank.doc.blocks.length, 1);
  assert.equal(blank.doc.blocks[0].type, 'text');

  const projectEntry = buildNewNoteDraft(normalize, { title: '我的工程', now: 2000 });
  assert.equal(projectEntry.doc.title, '我的工程');
  assert.equal(hasEffectiveContent(projectEntry.doc), false, 'pre-filled title is still not content');
});

test('buildCommittedNoteRecord resets revision and timestamps for a committed draft', () => {
  const draft = docWithBlocks([textBlock('正文')], {
    title: '工程名',
    revision: 7,
    createdAt: 10,
    updatedAt: 99,
  });
  const built = buildCommittedNoteRecord(draft, normalize, 5000);
  assert.equal(built.doc.revision, 1);
  assert.equal(built.doc.createdAt, 5000);
  assert.equal(built.doc.updatedAt, 5000);
  assert.equal(built.record.createdAt, 5000);
  assert.equal(built.record.updatedAt, 5000);
  assert.equal(built.record.excerpt, '正文');
  assert.equal(built.record.fallbackTitle, '正文');
  assert.equal(built.record.title, '工程名');
});

test('createNoteStore draft mode writes only to the draft slot and keeps revision 1', async () => {
  const doc = docWithBlocks([textBlock('')], { createdAt: 10, updatedAt: 10 });
  const savedNotes = [];
  const savedDrafts = [];
  const ns = createNoteStore({
    store: {
      saveNote: async (record) => { savedNotes.push(record); return record.updatedAt; },
      saveNoteDraft: async (draft) => { savedDrafts.push(draft); return draft; },
    },
    normalize,
    host: { toast() {} },
    buildDoc: () => ({
      ...doc,
      title: ns.getMeta().title,
      updatedAt: Math.max(Date.now(), ns.getMeta().updatedAt + 1),
    }),
    initialRecord: { updatedAt: 10, doc: JSON.stringify(doc) },
    initialDoc: doc,
    draft: true,
  });
  ns.setTitle('工程名');
  ns.markDirty();
  assert.equal(await ns.flush(), true);
  assert.equal(savedNotes.length, 0, 'draft edits must never write a notes row');
  assert.equal(savedDrafts.length, 1);
  assert.equal(savedDrafts[0].id, doc.id);
  const savedDoc = JSON.parse(savedDrafts[0].doc);
  assert.equal(savedDoc.title, '工程名');
  assert.equal(savedDoc.revision, 1);
  assert.equal(ns.getMeta().revision, 1);
  ns.dispose();
});
