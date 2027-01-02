import test from 'node:test';
import assert from 'node:assert/strict';

import { summarizeNoteDiff } from '../src/web/notes/note-diff.js';

function doc(title, blocks) {
  return {
    title,
    blocks: blocks.map((text, index) => ({
      id: `b-${index}`,
      type: 'text',
      runs: [{ text }],
    })),
  };
}

test('identical documents report no differences', () => {
  const a = doc('标题', ['第一段', '第二段']);
  const summary = summarizeNoteDiff(a, structuredClone(a));
  assert.equal(summary.identical, true);
  assert.equal(summary.titleChanged, false);
  assert.equal(summary.summaryText, '与当前版内容相同');
  assert.deepEqual(summary.lines, []);
});

test('title, added, removed and changed blocks are counted and summarized', () => {
  const main = doc('旧标题', ['相同段', '被删段', '被改前']);
  const copy = doc('新标题', ['相同段', '被改后', '新增段']);
  const summary = summarizeNoteDiff(main, copy);
  assert.equal(summary.identical, false);
  assert.equal(summary.titleChanged, true);
  assert.equal(summary.changed, 1);
  assert.equal(summary.added, 1);
  assert.equal(summary.removed, 1);
  assert.ok(summary.summaryText.includes('标题不同'));
  assert.ok(summary.summaryText.includes('修改 1 段'));
  assert.ok(summary.summaryText.includes('新增 1 段'));
  assert.ok(summary.summaryText.includes('删除 1 段'));
  assert.ok(summary.lines.length >= 1, 'preview lines should exist');
  assert.ok(summary.lines.some((line) => line.kind === 'changed' && line.text.includes('被改前')));
});

test('non-text blocks keep readable placeholders in the diff preview', () => {
  const main = { title: 't', blocks: [{ id: 'i', type: 'image', ref: 'r' }] };
  const copy = { title: 't', blocks: [{ id: 'i', type: 'divider' }] };
  const summary = summarizeNoteDiff(main, copy);
  assert.equal(summary.changed, 1);
  assert.ok(summary.lines[0].text.includes('[图片]'));
  assert.ok(summary.lines[0].text.includes('[分割线]'));
});
