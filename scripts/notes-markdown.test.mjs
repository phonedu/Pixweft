// Pure tests for the NoteDoc v2 <-> Markdown adapter (MDX-12, MDI-10, MDI-11,
// MDI-12) and the optional image package helpers. No DOM, no WASM.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MARKDOWN_IMPORT_MAX_BYTES,
  MARKDOWN_SYNTAX,
  matchMarkdownInputRule,
  exportNoteMarkdown,
  importMarkdown,
  markdownBaseName,
  markdownFileName,
  buildMarkdownFileNames,
  buildMarkdownPackage,
  parseMarkdownPackage,
  persistImportedAssets,
  summarizeMarkdownLosses,
  isMarkdownPackage,
} from '../src/web/notes/markdown.js';
import { storeZip, readStoredZip } from '../src/web/zip.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PNG_1X1 = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
  'base64',
));

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function doc(blocks, extra = {}) {
  return {
    format: 'pixweft-note',
    schemaVersion: 2,
    id: U(1),
    title: '',
    revision: 1,
    createdAt: 10,
    updatedAt: 10,
    blocks,
    refs: [],
    ...extra,
  };
}

function text(id, value, type = 'text', extra = {}) {
  return { id, type, runs: [{ text: value }], ...extra };
}

const identityNormalize = (text) => ({ json: text, readOnly: false });
const lossCodes = (losses) => losses.map((item) => item.code);

test('MDX-12 export/import: shared input prefix table matches editor rules', () => {
  assert.deepEqual(matchMarkdownInputRule('#'), { type: 'heading', attrs: { level: 1 } });
  assert.deepEqual(matchMarkdownInputRule('######'), { type: 'heading', attrs: { level: 6 } });
  assert.deepEqual(matchMarkdownInputRule('-' ), { type: 'list', attrs: { ordered: false } });
  assert.deepEqual(matchMarkdownInputRule('12.'), { type: 'list', attrs: { ordered: true } });
  assert.deepEqual(matchMarkdownInputRule('[ ]'), { type: 'todo', attrs: { checked: false } });
  assert.deepEqual(matchMarkdownInputRule('>'), { type: 'quote', attrs: {} });
  assert.deepEqual(matchMarkdownInputRule('```js'), { type: 'code', attrs: { language: 'js' } });
  assert.equal(matchMarkdownInputRule('not a rule'), null);
  assert.deepEqual(
    Object.keys(MARKDOWN_SYNTAX).sort(),
    ['bulletInput', 'codeInput', 'headingInput', 'orderedInput', 'quoteInput', 'todoInput'],
  );
});

test('MDX-12 export is deterministic, omits title/ids and records losses', () => {
  const input = doc([
    text(U(2), 'plain **text**'),
    { id: U(3), type: 'heading', level: 2, runs: [{ text: '小节' }] },
    { id: U(4), type: 'divider' },
  ], { title: '我的笔记' });
  const first = exportNoteMarkdown(input);
  const second = exportNoteMarkdown(input);
  assert.equal(first.markdown, second.markdown);
  assert.equal(first.markdown, 'plain \\*\\*text\\*\\*\n\n## 小节\n\n---\n');
  assert(lossCodes(first.losses).includes('title-dropped'), 'non-empty title must record title-dropped');
  assert(!first.markdown.includes(U(1)) && !first.markdown.includes(U(2)), 'no internal ids in markdown');
  assert(first.markdown.endsWith('\n') && !first.markdown.endsWith('\n\n'), 'exactly one trailing newline');

  // MDI-12: import never extracts title from an H1 and keeps the heading block.
  return importMarkdown(first.markdown, { normalize: identityNormalize }).then(({ doc: imported, losses }) => {
    assert.equal(imported.title, '');
    assert.equal(imported.blocks[0].type, 'text');
    assert.equal(imported.blocks[0].runs[0].text, 'plain **text**');
    assert.equal(imported.blocks[1].type, 'heading');
    assert.equal(imported.blocks[1].level, 2);
    assert.equal(imported.blocks[2].type, 'divider');
    assert.deepEqual(losses, []);
  });
});

test('inline marks, escaping, entities, links and hard breaks round-trip', async () => {
  const input = doc([
    {
      id: U(2),
      type: 'text',
      runs: [
        { text: 'bold', marks: ['bold'] },
        { text: ' ' },
        { text: 'italic', marks: ['italic'] },
        { text: ' ' },
        { text: 'both', marks: ['bold', 'italic'] },
        { text: ' ' },
        { text: 'gone', marks: ['strike'] },
        { text: ' ' },
        { text: 'code `x`', marks: ['code'] },
        { text: ' ', marks: [] },
        { text: '链接', marks: ['link'], href: 'https://example.com/a(b)' },
        { text: ' ' },
        { text: 'a*b_c~d`e[f]g<h>i#j-k+l.m!n|o&p=q^r$s\\t' },
      ],
    },
    { id: U(3), type: 'text', runs: [{ text: 'line1\nline2' }] },
    { id: U(4), type: 'text', runs: [{ text: '' }] },
    { id: U(5), type: 'text', runs: [{ text: 'after empty' }] },
  ]);
  const { markdown, losses } = exportNoteMarkdown(input);
  assert.deepEqual(losses, []);
  assert(markdown.includes('**bold**'), markdown);
  assert(markdown.includes('*italic*'), markdown);
  assert(markdown.includes('**_both_**'), markdown);
  assert(markdown.includes('~~gone~~'), markdown);
  assert(markdown.includes('`code \\`x\\``') || markdown.includes('`` code `x` ``'), markdown);
  assert(markdown.includes('[链接](https://example.com/a\\(b\\))'), markdown);
  assert(markdown.includes('line1  \nline2'), markdown);

  const { doc: imported, losses: importLosses } = await importMarkdown(markdown, { normalize: identityNormalize });
  assert.deepEqual(importLosses, []);
  const firstBlock = imported.blocks[0];
  const plain = (block) => block.runs.map((run) => run.text).join('');
  assert.equal(plain(firstBlock), 'bold italic both gone code `x` 链接 a*b_c~d`e[f]g<h>i#j-k+l.m!n|o&p=q^r$s\\t');
  const linkRun = firstBlock.runs.find((run) => (run.marks || []).includes('link'));
  assert.equal(linkRun.text, '链接');
  assert.equal(linkRun.href, 'https://example.com/a(b)');
  assert.equal(plain(imported.blocks[1]), 'line1\nline2');
  // Empty paragraph collapses; re-export stays identical.
  const reExport = exportNoteMarkdown(imported);
  assert.deepEqual(lossCodes(reExport.losses), []);
  assert.deepEqual(
    reExport.markdown,
    exportNoteMarkdown(doc([input.blocks[0], input.blocks[1], { ...input.blocks[3], type: 'text' }])).markdown,
  );
});

test('MDI-10/11: unsupported constructs are preserved as text with loss codes', async () => {
  const markdown = [
    '# 标题 {#custom}',
    '',
    '脚注引用[^1] 与数学 $x^2$ 与 ==高亮== 和 ~下标~ 及 ^上标^ 和 [TOC]',
    '',
    '[^1]: 脚注内容',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '<div>raw html</div>',
    '',
    '![远程](https://example.com/pic.png)',
    '',
    '[坏链接](javascript:alert(1))',
    '',
    '[^1]: 定义二',
  ].join('\n');
  const { doc: imported, losses } = await importMarkdown(markdown, { normalize: identityNormalize });
  const codes = new Set(lossCodes(losses));
  for (const expected of [
    'markdown-extension-as-text', 'footnote-as-text', 'math-as-text',
    'table-as-text', 'html-as-text', 'image-external-not-fetched', 'link-removed-unsafe-scheme',
  ]) {
    assert(codes.has(expected), `missing loss ${expected}: ${losses.map((l) => l.code).join(',')}`);
  }
  const allText = imported.blocks.map((block) => {
    if (block.type === 'text' || block.type === 'heading' || block.type === 'list' || block.type === 'todo' || block.type === 'quote') {
      return block.runs.map((run) => run.text).join('');
    }
    return block.text || '';
  }).join('\n');
  assert(allText.includes('脚注引用[^1]'), 'footnote reference stays as text');
  assert(allText.includes('$x^2$'), 'math source stays as text');
  assert(allText.includes('| a | b |'), 'table source stays as text');
  assert(allText.includes('<div>raw html</div>'), 'html stays as text');
  assert(allText.includes('远程'), 'external image alt kept as text link');
  assert(allText.includes('坏链接'), 'unsafe link text kept');
  // No image block and no href for the unsafe link.
  assert(!imported.blocks.some((block) => block.type === 'image'), 'remote image must not become an image block');
  assert(!imported.refs.some((ref) => ref.kind === 'asset'), 'remote image must not create an asset ref');
  const linkRuns = imported.blocks.flatMap((block) => block.runs || []);
  assert(!linkRuns.some((run) => run.href && run.href.startsWith('javascript:')), 'javascript: must be stripped');
});

test('MDI-10: Setext headings, indented/fenced code and link variants import', async () => {
  const markdown = [
    'Setext 标题',
    '==========',
    '',
    '二级',
    '---',
    '',
    '    indented code',
    '    line 2',
    '',
    '~~~ts',
    'const a = 1;',
    '~~~',
    '',
    '[引用][r1] 与 <https://example.com/x> 与裸链接 https://example.com/y 与 &amp; &lt;tag&gt;',
    '',
    '[r1]: https://example.com/ref "标题"',
  ].join('\n');
  const { doc: imported, losses } = await importMarkdown(markdown, { normalize: identityNormalize });
  assert.deepEqual(losses, []);
  assert.equal(imported.blocks[0].type, 'heading');
  assert.equal(imported.blocks[0].level, 1);
  assert.equal(imported.blocks[0].runs[0].text, 'Setext 标题');
  assert.equal(imported.blocks[1].type, 'heading');
  assert.equal(imported.blocks[1].level, 2);
  assert.equal(imported.blocks[2].type, 'code');
  assert.equal(imported.blocks[2].text, 'indented code\nline 2');
  assert.equal(imported.blocks[3].type, 'code');
  assert.equal(imported.blocks[3].language, 'ts');
  assert.equal(imported.blocks[3].text, 'const a = 1;');
  const textRuns = imported.blocks[4].runs;
  assert.equal(textRuns.map((run) => run.text).join(''), '引用 与 https://example.com/x 与裸链接 https://example.com/y 与 & <tag>');
  const hrefs = textRuns.filter((run) => run.href).map((run) => run.href);
  assert.deepEqual(hrefs, ['https://example.com/ref', 'https://example.com/x', 'https://example.com/y']);
});

test('MDX/MDI lists: nested bullet/ordered/task items keep indent and ordered flags', async () => {
  const input = doc([
    { id: U(10), type: 'list', ordered: false, indent: 0, runs: [{ text: 'a' }] },
    { id: U(11), type: 'list', ordered: false, indent: 1, runs: [{ text: 'a1' }] },
    { id: U(12), type: 'list', ordered: true, indent: 2, runs: [{ text: 'a1i' }] },
    { id: U(13), type: 'list', ordered: true, indent: 2, runs: [{ text: 'a1ii' }] },
    { id: U(14), type: 'todo', checked: false, indent: 1, runs: [{ text: 'a2' }] },
    { id: U(15), type: 'todo', checked: true, indent: 2, runs: [{ text: 'a2x' }] },
    { id: U(16), type: 'list', ordered: true, indent: 0, runs: [{ text: 'one' }] },
    { id: U(17), type: 'list', ordered: true, indent: 0, runs: [{ text: 'two' }] },
    { id: U(18), type: 'list', ordered: true, indent: 1, runs: [{ text: 'nested' }] },
  ]);
  const { markdown, losses } = exportNoteMarkdown(input);
  assert.deepEqual(losses, []);
  assert.equal(markdown, [
    '- a',
    '  - a1',
    '    1. a1i',
    '    2. a1ii',
    '  - [ ] a2',
    '    - [x] a2x',
    '1. one',
    '2. two',
    '   1. nested',
    '',
  ].join('\n'));
  const { doc: imported, losses: importLosses } = await importMarkdown(markdown, { normalize: identityNormalize });
  assert.deepEqual(importLosses, []);
  const summary = imported.blocks.map((block) => [
    block.type, block.ordered === true, block.checked === true, block.indent, block.runs.map((r) => r.text).join(''),
  ]);
  assert.deepEqual(summary, [
    ['list', false, false, 0, 'a'],
    ['list', false, false, 1, 'a1'],
    ['list', true, false, 2, 'a1i'],
    ['list', true, false, 2, 'a1ii'],
    ['todo', false, false, 1, 'a2'],
    ['todo', false, true, 2, 'a2x'],
    ['list', true, false, 0, 'one'],
    ['list', true, false, 0, 'two'],
    ['list', true, false, 1, 'nested'],
  ]);
  // Re-export is stable.
  assert.equal(exportNoteMarkdown(imported).markdown, markdown);
});

test('MDI-10: deep list indentation clamps to 5 with loss', async () => {
  const deep = Array.from({ length: 7 }, (_, k) => `${' '.repeat(k * 2)}- ${k}`).join('\n');
  const { doc: imported, losses } = await importMarkdown(deep, { normalize: identityNormalize });
  const listBlocks = imported.blocks.filter((block) => block.type === 'list');
  assert.equal(listBlocks.length, 7);
  assert(listBlocks.every((block) => block.indent >= 0 && block.indent <= 5), 'indent must clamp to 0..5');
  assert(lossCodes(losses).includes('indent-clamped'), 'indent clamp must produce a loss');
  assert(lossCodes(losses).includes('empty-block-dropped') === false, 'no phantom empty loss');
});

test('code blocks: fence adjustment loss, language truncation and round-trip', async () => {
  const longLang = 'x'.repeat(40);
  const input = doc([
    { id: U(20), type: 'code', language: longLang, text: '```\ninside\n```' },
  ]);
  // Export does not truncate the document language; fence grows to four backticks.
  const { markdown, losses } = exportNoteMarkdown(input);
  assert(lossCodes(losses).includes('code-fence-adjusted'), 'longer fence must be recorded');
  assert(markdown.startsWith('````'), markdown);
  const { doc: imported, losses: importLosses } = await importMarkdown(markdown, { normalize: identityNormalize });
  assert(lossCodes(importLosses).includes('language-truncated'), 'import truncates language > 32');
  assert.equal(imported.blocks[0].language.length, 32);
  assert.equal(imported.blocks[0].text, '```\ninside\n```');
});

test('images: local asset binds only from package bytes; external/missing degrade with loss', async () => {
  const built = await import('../src/web/notes/asset-store.js');
  const sha = await built.sha256Hex(PNG_1X1);
  const assetRef = {
    id: U(30), kind: 'asset', sha256: sha, mime: 'image/png',
    bytes: PNG_1X1.length, width: 1, height: 1, name: 'dot.png',
  };
  const input = doc([
    { id: U(31), type: 'image', ref: U(30), alt: '像素点' },
    text(U(32), '正文'),
  ], { refs: [assetRef] });
  const { markdown, assets, losses } = exportNoteMarkdown(input);
  assert.deepEqual(losses, []);
  assert.equal(markdown, `![像素点](assets/${sha}.png)\n\n正文\n`);
  assert.deepEqual(assets, [sha]);

  // Missing package assets: degrade to text + loss; external path likewise.
  const missing = await importMarkdown(markdown, { normalize: identityNormalize });
  assert(lossCodes(missing.losses).includes('image-asset-missing'));
  assert.equal(missing.doc.blocks[0].type, 'text');
  assert.equal(missing.doc.blocks[0].runs[0].text, `![像素点](assets/${sha}.png)`);

  // Package round-trip with bytes.
  const store = {
    assets: new Map(),
    async getNoteAsset(key) {
      const data = this.assets.get(key);
      return data ? { sha256: key, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) } : null;
    },
    async saveNoteAsset(rec) { this.assets.set(rec.sha256, new Uint8Array(rec.data)); },
  };
  store.assets.set(sha, PNG_1X1);
  const pkg = await buildMarkdownPackage([input], { store, storeZip });
  assert.equal(isMarkdownPackage(pkg.bytes), true);
  const parsed = parseMarkdownPackage(pkg.bytes, { readStoredZip });
  assert.equal(parsed.files.length, 1);
  assert(parsed.assets.has(`assets/${sha}.png`));
  const imported = await importMarkdown(parsed.files[0].text, { assets: parsed.assets, normalize: identityNormalize });
  assert.deepEqual(imported.losses, []);
  assert.equal(imported.doc.blocks[0].type, 'image');
  assert.equal(imported.doc.blocks[0].alt, '像素点');
  assert.equal(imported.doc.refs.length, 1);
  assert.equal(imported.doc.refs[0].kind, 'asset');
  assert.equal(imported.doc.refs[0].sha256, sha);
  assert.equal(imported.doc.refs[0].width, 1);
  assert.equal(imported.assets.length, 1);
  assert.equal(imported.assets[0].sha256, sha);
  const saved = await persistImportedAssets(store, imported.assets, { now: 50 });
  assert.equal(saved.length, 1);
  assert(store.assets.has(sha), 'imported asset persisted by sha');
  // Re-export yields the same Markdown.
  assert.equal(exportNoteMarkdown(imported.doc).markdown, markdown);

  // Package builder records missing asset bytes instead of writing a broken entry.
  const emptyStore = { async getNoteAsset() { return null; } };
  const pkg2 = await buildMarkdownPackage([input], { store: emptyStore, storeZip });
  assert(lossCodes(pkg2.losses).includes('image-asset-missing'));
  const names = readStoredZip(pkg2.bytes).map((entry) => entry.name);
  assert(!names.some((name) => name.startsWith('assets/')), 'missing asset bytes must not create an entry');
});

test('snapshot/unknown blocks export placeholders; import degrades snapshots to text', async () => {
  const snapshotRef = {
    id: U(40), kind: 'snapshot', projectId: U(41), frameId: 'f1', layerId: null,
    frameIndex: 2, canvasW: 64, canvasH: 32, labelSnapshot: '星点工程',
  };
  const input = doc([
    { id: U(42), type: 'snapshot', ref: U(40) },
    { id: U(43), type: 'future-block', ref: U(44) },
    { id: U(45), type: 'text', runs: [{ text: '尾' }] },
  ], { refs: [snapshotRef, { id: U(44), kind: 'future', note: 'kept' }] });
  const { markdown, losses } = exportNoteMarkdown(input);
  assert.deepEqual(lossCodes(losses).sort(), ['snapshot-as-text', 'unknown-block-placeholder']);
  assert.equal(markdown, '[快照：星点工程 · 帧 3 · 64×32]\n\n[不支持的块：future-block]\n\n尾\n');
  const { doc: imported, losses: importLosses } = await importMarkdown(markdown, { normalize: identityNormalize });
  assert(lossCodes(importLosses).includes('snapshot-as-text'));
  assert.equal(imported.blocks[0].type, 'text');
  assert.equal(imported.blocks[0].runs[0].text, '[快照：星点工程 · 帧 3 · 64×32]');
  assert(!imported.refs.some((ref) => ref.kind === 'snapshot'), 'snapshots do not round-trip');
});

test('MDX-12 export file names: title → H1 → first line 10 chars → untitled, cleaned', () => {
  assert.equal(markdownBaseName(doc([text(U(2), '正文')], { title: '  A/B:C*D?E"F<G>H|I  ' })), 'ABCDEFGHI');
  assert.equal(markdownBaseName(doc([text(U(2), '标题行', 'heading', { level: 1 }), text(U(3), '正文')])), '标题行');
  assert.equal(markdownBaseName(doc([text(U(2), '正文'), text(U(3), '一级', 'heading', { level: 1 })])), '一级');
  assert.equal(markdownBaseName(doc([text(U(2), '一二三四五六七八九十十一十二')])), '一二三四五六七八九十');
  assert.equal(markdownBaseName(doc([text(U(2), ''), { id: U(3), type: 'divider' }])), '未命名笔记');
  assert.equal(markdownBaseName(doc([])), '未命名笔记');
  assert.equal(markdownBaseName(doc([text(U(2), '...  multiple   spaces ...')])), 'multi');
  assert.equal(markdownBaseName(doc([text(U(2), '正文')], { title: '  A    B ...  ' })), 'A B');
  assert.equal(markdownBaseName(doc([text(U(2), 'x'.repeat(200))])), 'xxxxxxxxxx');
  assert.equal(markdownBaseName(doc([text(U(2), '正文')], { title: 'x'.repeat(200) })), 'x'.repeat(80));
  assert.equal(markdownFileName(doc([text(U(2), '名字')], { title: '标题' })), '标题.md');

  const docs = [
    doc([text(U(2), '同名')], { id: U(100), title: '同名' }),
    doc([text(U(2), '同名')], { id: U(101), title: '同名' }),
    doc([text(U(2), '单独')], { id: U(102), title: '单独' }),
  ];
  assert.deepEqual(buildMarkdownFileNames(docs), [
    '同名-00000000.md',
    '同名-00000000.md'.replace('00000000', U(101).slice(0, 8)),
    '单独.md',
  ]);
});

test('import rejects input over the 256 KiB NoteDoc cap before parsing', async () => {
  const atLimit = 'a'.repeat(MARKDOWN_IMPORT_MAX_BYTES);
  const ok = await importMarkdown(atLimit, { normalize: identityNormalize });
  assert.equal(ok.doc.blocks.length, 1);
  assert.equal(ok.doc.blocks[0].runs[0].text.length, MARKDOWN_IMPORT_MAX_BYTES);

  const over = 'a'.repeat(MARKDOWN_IMPORT_MAX_BYTES + 1);
  await assert.rejects(
    () => importMarkdown(over, { normalize: identityNormalize }),
    (error) => error && error.code === 'too_large',
  );
});

test('loss summary dedupes messages and counts all entries', () => {
  const summary = summarizeMarkdownLosses([
    { code: 'title-dropped', message: '笔记标题未写入 Markdown 正文' },
    { code: 'title-dropped', message: '笔记标题未写入 Markdown 正文' },
    { code: 'snapshot-as-text', message: '快照已转为占位文字' },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.messages.length, 2);
});

test('markdown golden fixture: export matches and import→export round-trips', async () => {
  const fixture = JSON.parse(readFileSync(
    path.join(ROOT, 'src/crates/pixel-notes/tests/fixtures/v2/markdown/full.json'),
    'utf8',
  ));
  const exported = exportNoteMarkdown(fixture.note);
  assert.equal(exported.markdown, fixture.markdown);
  assert.deepEqual(lossCodes(exported.losses).sort(), fixture.exportLosses.slice().sort());
  const imported = await importMarkdown(fixture.markdown, {
    assets: new Map(),
    normalize: identityNormalize,
  });
  // Snapshot becomes placeholder text; re-export equals the fixture minus the
  // snapshot export loss (it is already text now).
  const reExport = exportNoteMarkdown(imported.doc);
  assert.equal(reExport.markdown, fixture.markdown);
  assert(lossCodes(imported.losses).includes('snapshot-as-text'));
  assert(!lossCodes(reExport.losses).includes('snapshot-as-text'));
});
