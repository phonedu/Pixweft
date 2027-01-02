import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_FORMAT,
  BACKUP_KIND,
  BACKUP_VERSION,
  MAX_BACKUP_BYTES,
  MAX_BACKUP_ENTRIES,
  MAX_BACKUP_ASSETS,
  MAX_BACKUP_ASSET_BYTES,
  backupAssetFileName,
  backupNoteFileName,
  MAX_BACKUP_MANIFEST_BYTES,
  MAX_BACKUP_PROJECTS,
  assertBackupExportBounds,
  backupProjectFileName,
  isBackupArchive,
  isZipBytes,
  parseBackupArchive,
  uniqueBackupFileName,
} from '../src/web/backup.js';
import { readStoredZip, storeZip } from '../src/web/zip.js';

const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);
const NOTE_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function projectZip(name, bytes = name) {
  return storeZip([{ name: 'manifest.json', data: enc(JSON.stringify({ name })) }]);
}

function backupZip(manifest, entries) {
  return storeZip([
    { name: 'backup.json', data: enc(JSON.stringify(manifest)) },
    ...entries.map(([file, bytes]) => ({ name: file, data: bytes })),
  ]);
}

function locateZip(zip) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = zip.byteLength - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      return { view, eocd: at, cd: view.getUint32(at + 16, true) };
    }
  }
  throw new Error('EOCD not found');
}

function patchZip(zip, patch) {
  const out = zip.slice();
  const { view, eocd, cd } = locateZip(out);
  patch(view, { eocd, cd });
  return out;
}

test('stored ZIP reader round-trips names/bytes and rejects unsafe archives', () => {
  const zip = storeZip([
    { name: 'backup.json', data: enc('{"ok":true}') },
    { name: 'a.pxproj', data: enc('project-a') },
  ]);
  const entries = readStoredZip(zip);
  assert.deepEqual(entries.map((entry) => entry.name), ['backup.json', 'a.pxproj']);
  assert.equal(dec(entries[1].bytes), 'project-a');

  assert.throws(
    () => readStoredZip(storeZip([{ name: 'dup', data: enc('a') }, { name: 'dup', data: enc('b') }])),
    /重复条目/
  );
  for (const bad of ['../evil.pxproj', '/abs.pxproj', 'dir\\file.pxproj', 'a/../b.pxproj', '']) {
    assert.throws(() => readStoredZip(storeZip([{ name: bad, data: enc('x') }])), /名称不安全|路径不安全/);
  }
  const corrupted = zip.slice();
  const at = Buffer.from(corrupted).indexOf(Buffer.from('project-a'));
  assert.ok(at > 0);
  corrupted[at] ^= 0xff;
  assert.throws(() => readStoredZip(corrupted), /校验失败/);
  assert.throws(() => readStoredZip(enc('not a zip')), /ZIP/);
  assert.throws(() => readStoredZip(zip, { maxEntries: 1 }), /条目数量/);
  assert.throws(() => readStoredZip(zip, { maxEntryBytes: 3 }), /条目超过大小/);
});

test('stored ZIP reader rejects compressed, encrypted, split and ZIP64 archives', () => {
  const zip = storeZip([
    { name: 'backup.json', data: enc('{"version":1,"projects":[]}') },
    { name: 'a.pxproj', data: enc('project-a') },
  ]);
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { cd }) => view.setUint16(cd + 10, 8, true))),
    /仅支持未压缩存储/
  );
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { cd }) => {
      view.setUint16(cd + 8, view.getUint16(cd + 8, true) | 1, true);
    })),
    /加密 ZIP 条目/
  );
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { eocd }) => view.setUint16(eocd + 4, 1, true))),
    /分卷 ZIP/
  );
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { eocd }) => {
      view.setUint16(eocd + 8, 0xffff, true);
      view.setUint16(eocd + 10, 0xffff, true);
    })),
    /ZIP64/
  );
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { cd }) => view.setUint32(cd + 16, 0xdeadbeef, true))),
    /校验失败/
  );
  assert.throws(
    () => readStoredZip(patchZip(zip, (view, { eocd }) => {
      view.setUint16(eocd + 20, 100, true);
    })),
    /注释越界/
  );
});

test('backup archive parser accepts legacy and new project manifests', () => {
  const bytesA = projectZip('A');
  const bytesB = projectZip('B');
  const legacy = backupZip({
    version: 1,
    exportedAt: 123,
    projects: [
      { id: 'p1', name: '工程 A', file: 'A.pxproj', updatedAt: 1 },
      { id: 'p2', name: '', file: 'B.pxproj', updatedAt: 2 },
    ],
  }, [['A.pxproj', bytesA], ['B.pxproj', bytesB]]);
  assert.equal(isZipBytes(legacy), true);
  assert.equal(isBackupArchive(legacy), true);
  const parsed = parseBackupArchive(legacy);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.exportedAt, 123);
  assert.deepEqual(parsed.projects.map((project) => project.name), ['工程 A', 'B']);
  assert.equal(dec(parsed.projects[0].bytes), dec(bytesA));

  const modern = backupZip({
    format: BACKUP_FORMAT,
    kind: 'projects',
    version: 1,
    projects: [{ name: 'A', file: 'A.pxproj' }],
  }, [['A.pxproj', bytesA]]);
  const parsedModern = parseBackupArchive(modern);
  assert.equal(parsedModern.projects[0].name, 'A');
  assert.deepEqual(parsedModern.notes, []);

  const noteId = '11111111-1111-4111-8111-111111111111';
  const full = backupZip({
    format: BACKUP_FORMAT,
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    exportedAt: 456,
    projects: [{ id: 'p1', name: 'A', file: 'A.pxproj', updatedAt: 1 }],
    notes: [{ id: noteId, title: '笔记一', file: `notes/${noteId}.json`, updatedAt: 9 }],
  }, [['A.pxproj', bytesA], [`notes/${noteId}.json`, enc(`{"id":"${noteId}"}`)]]);
  const parsedFull = parseBackupArchive(full);
  assert.equal(parsedFull.version, 2);
  assert.equal(parsedFull.kind, 'full');
  assert.equal(parsedFull.exportedAt, 456);
  assert.equal(parsedFull.projects.length, 1);
  assert.equal(parsedFull.notes.length, 1);
  assert.equal(parsedFull.notes[0].id, noteId);
  assert.equal(parsedFull.notes[0].title, '笔记一');
  assert.equal(dec(parsedFull.notes[0].bytes), `{"id":"${noteId}"}`);

  const singleProject = projectZip('single');
  assert.equal(isBackupArchive(singleProject), false);
  assert.equal(parseBackupArchive(singleProject), null);
});

test('backup archive parser rejects malformed manifests and unsafe members', () => {
  const bytes = projectZip('A');
  const cases = [
    [{ version: 3, projects: [{ file: 'A.pxproj', name: 'A' }] }, /备份版本/],
    [{ format: 'other', version: 1, projects: [{ file: 'A.pxproj', name: 'A' }] }, /不是 Pixweft/],
    [{ kind: 'full', version: 1, projects: [] }, /全量应用备份/],
    [{ kind: 'projects', version: 2, projects: [] }, /不支持的备份类型/],
    [{ version: 2, kind: 'full', projects: [] }, /缺少笔记清单/],
    [{ version: 2, kind: 'full', projects: [], notes: [{ id: NOTE_UUID, file: `notes/../${NOTE_UUID}.json` }] }, /笔记文件名无效/],
    [{ version: 2, kind: 'full', projects: [], notes: [{ id: NOTE_UUID, file: 'notes/22222222-2222-4222-8222-222222222222.json' }] }, /笔记文件名无效/],
    [{ version: 2, kind: 'full', projects: [], notes: [{ id: 'bad id', file: 'notes/bad id.json' }] }, /笔记 id 无效/],
    [{ version: 2, kind: 'full', projects: [], notes: [{ id: 'note-1', file: 'notes/note-1.json' }] }, /笔记 id 无效/],
    [{ version: 1 }, /缺少工程清单/],
    [{ version: 1, projects: [{ file: '../A.pxproj', name: 'A' }] }, /文件名无效/],
    [{ version: 1, projects: [{ file: 'Missing.pxproj', name: 'A' }] }, /缺少工程文件/],
    [{ version: 1, projects: [{ file: 'A.pxproj', name: 'A' }, { file: 'a.pxproj', name: 'B' }] }, /文件名重复/],
  ];
  for (const [manifest, pattern] of cases) {
    const entries = manifest.projects?.some((item) => item.file === 'A.pxproj')
      ? [['A.pxproj', bytes]]
      : [];
    assert.throws(() => parseBackupArchive(backupZip(manifest, entries)), pattern);
  }
  assert.throws(() => parseBackupArchive(backupZip({
    version: 2,
    kind: 'full',
    projects: [],
    notes: [{ id: NOTE_UUID, file: `notes/${NOTE_UUID}.json` }],
  }, [])), /缺少笔记文件/);
  assert.throws(() => parseBackupArchive(storeZip([
    { name: 'backup.json', data: enc(JSON.stringify({
      format: BACKUP_FORMAT,
      kind: 'full',
      version: 2,
      projects: [],
      notes: [
        { id: NOTE_UUID, file: `notes/${NOTE_UUID}.json` },
        { id: NOTE_UUID.toUpperCase(), file: `notes/${NOTE_UUID.toUpperCase()}.json` },
      ],
    })) },
    { name: `notes/${NOTE_UUID}.json`, data: enc('{}') },
    { name: `notes/${NOTE_UUID.toUpperCase()}.json`, data: enc('{}') },
  ])), /笔记文件名重复/);
  assert.throws(() => parseBackupArchive(backupZip({
    format: BACKUP_FORMAT,
    kind: 'full',
    version: 2,
    projects: [],
    notes: [],
  }, [['notes/extra.json', enc('{}')]])), /未列出的文件/);
  const withExtra = storeZip([
    { name: 'backup.json', data: enc(JSON.stringify({ version: 1, projects: [{ file: 'A.pxproj', name: 'A' }] })) },
    { name: 'A.pxproj', data: bytes },
    { name: 'extra.txt', data: enc('extra') },
  ]);
  assert.throws(() => parseBackupArchive(withExtra), /未列出的文件/);
  const caseVariant = storeZip([
    { name: 'backup.json', data: enc(JSON.stringify({ version: 1, projects: [{ file: 'A.pxproj', name: 'A' }] })) },
    { name: 'A.pxproj', data: bytes },
    { name: 'a.pxproj', data: bytes },
  ]);
  assert.throws(() => parseBackupArchive(caseVariant), /未列出的文件/);
  const badJson = storeZip([{ name: 'backup.json', data: enc('{broken') }]);
  assert.throws(() => parseBackupArchive(badJson), /不是有效的 JSON/);
  assert.throws(() => parseBackupArchive(enc('not a zip')), /ZIP 无法读取/);
});

test('backup archive parser enforces manifest size, project count and kind boundaries', () => {
  const tooMany = Array.from({ length: 513 }, (_, index) => ({
    file: `p${index}.pxproj`,
    name: `P${index}`,
  }));
  assert.throws(
    () => parseBackupArchive(storeZip([{
      name: 'backup.json',
      data: enc(JSON.stringify({ version: 1, projects: tooMany })),
    }])),
    /工程数量超过上限/
  );
  const bigManifest = `{"version":1,"projects":[],"pad":"${'x'.repeat(1024 * 1024)}"}`;
  assert.throws(
    () => parseBackupArchive(storeZip([{ name: 'backup.json', data: enc(bigManifest) }])),
    /backup\.json 超过大小上限/
  );
  assert.throws(
    () => parseBackupArchive(backupZip({ version: 1, kind: 'other', projects: [] }, [])),
    /不支持的备份类型/
  );
  assert.throws(
    () => parseBackupArchive(backupZip({
      version: 1,
      projects: [{ file: 'dir/A.pxproj', name: 'A' }],
    }, [['dir/A.pxproj', projectZip('A')]])),
    /文件名无效/
  );
  assert.throws(
    () => parseBackupArchive(backupZip({ version: 1, projects: [{ file: 'A.zip', name: 'A' }] }, [])),
    /文件名无效/
  );
  assert.throws(
    () => parseBackupArchive(storeZip([{ name: 'backup.json', data: enc('[]') }])),
    /格式无效/
  );
  const empty = parseBackupArchive(backupZip({ version: 1, projects: [] }, []));
  assert.deepEqual(empty.projects, []);
});

test('backup export names stay importable and export bounds match the importer', () => {
  assert.equal(backupProjectFileName('v1..v2'), 'v1.v2.pxproj');
  assert.equal(backupProjectFileName('a/b\\c:d'), 'a_b_c_d.pxproj');
  assert.equal(backupProjectFileName('...'), 'project.pxproj');
  assert.equal(backupProjectFileName(''), 'project.pxproj');
  const used = new Set();
  assert.equal(uniqueBackupFileName('hero', 'project', used), 'hero.pxproj');
  assert.equal(uniqueBackupFileName('hero', 'project', used), 'hero-2.pxproj');
  assert.equal(uniqueBackupFileName('HERO', 'project', used), 'HERO-3.pxproj');
  for (const name of ['v1..v2', 'a..b', 'x/../y']) {
    assert.ok(!backupProjectFileName(name).includes('..'), name);
  }
  const file = backupProjectFileName('v1..v2');
  const archive = backupZip(
    { format: BACKUP_FORMAT, kind: BACKUP_KIND, version: BACKUP_VERSION, projects: [{ id: 'p1', name: 'v1..v2', file, updatedAt: 1 }], notes: [] },
    [[file, enc('project-bytes')]],
  );
  const parsed = parseBackupArchive(archive);
  assert.equal(parsed.projects[0].file, 'v1.v2.pxproj');

  assert.throws(() => assertBackupExportBounds({ projectCount: MAX_BACKUP_PROJECTS + 1 }), /工程数量超过上限/);
  assert.throws(() => assertBackupExportBounds({ entryCount: MAX_BACKUP_ENTRIES + 1 }), /条目超过上限/);
  assert.throws(() => assertBackupExportBounds({ manifestBytes: MAX_BACKUP_MANIFEST_BYTES + 1 }), /backup\.json 超过大小上限/);
  assert.throws(() => assertBackupExportBounds({ totalBytes: MAX_BACKUP_BYTES + 1 }), /288 MiB/);
  assert.doesNotThrow(() => assertBackupExportBounds({ projectCount: 1, entryCount: 2, manifestBytes: 100, totalBytes: 100 }));

  // Trailing spaces/dots, control characters, and long names stay importable.
  assert.equal(backupProjectFileName('v1. '), 'v1.pxproj');
  assert.equal(backupProjectFileName(' . '), 'project.pxproj');
  assert.equal(backupProjectFileName('a\u0000b'), 'ab.pxproj');
  const longName = 'n'.repeat(400);
  const longFile = backupProjectFileName(longName);
  assert.ok(longFile.endsWith('.pxproj') && longFile.length <= 255, `long name: ${longFile.length}`);
  const longUsed = new Set();
  const second = uniqueBackupFileName(longName, 'project', longUsed);
  const third = uniqueBackupFileName(longName, 'project', longUsed);
  assert.equal(second, longFile);
  assert.ok(third.endsWith('-2.pxproj') && third.length <= 255, `suffixed: ${third.length}`);
  for (const bad of ['v1. ', ' . ', 'a\u0000b', '...', longName]) {
    const file = backupProjectFileName(bad);
    assert.ok(!file.includes('..') && !file.includes('\u0000') && file.length <= 255, `unsafe name: ${bad}`);
    const zip = backupZip(
      { format: BACKUP_FORMAT, kind: BACKUP_KIND, version: BACKUP_VERSION, projects: [{ id: 'p1', name: bad, file, updatedAt: 1 }], notes: [] },
      [[file, enc('x')]],
    );
    assert.doesNotThrow(() => parseBackupArchive(zip), `importer rejected export name for ${JSON.stringify(bad)}`);
  }
});


test('backup v2 parses referenced assets and enforces shared naming/limit rules', () => {
  const sha = 'a'.repeat(64);
  const data = new Uint8Array([1, 2, 3, 4]);
  const file = backupAssetFileName(sha, 'image/png');
  assert.equal(file, `assets/${sha}.png`);
  assert.equal(backupNoteFileName(NOTE_UUID), `notes/${NOTE_UUID}.json`);
  assert.equal(backupNoteFileName('bad'), null);

  const manifest = {
    format: BACKUP_FORMAT,
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    exportedAt: 5,
    projects: [],
    notes: [{ id: NOTE_UUID, title: '图', file: `notes/${NOTE_UUID}.json`, updatedAt: 1 }],
    assets: [{ sha256: sha, mime: 'image/png', bytes: data.length, width: 1, height: 1, name: 'pixel.png', file }],
  };
  const zip = backupZip(manifest, [
    [`notes/${NOTE_UUID}.json`, enc('{}')],
    [file, data],
  ]);
  const parsed = parseBackupArchive(zip);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.assets.length, 1);
  assert.equal(parsed.assets[0].sha256, sha);
  assert.deepEqual(Array.from(parsed.assets[0].data), [1, 2, 3, 4]);

  // Missing manifest assets key stays backward compatible (empty list).
  const legacyV2 = backupZip(
    { ...manifest, assets: undefined },
    [[`notes/${NOTE_UUID}.json`, enc('{}')]]
  );
  assert.deepEqual(parseBackupArchive(legacyV2).assets, []);

  const badCases = [
    [{ ...manifest.assets[0], file: `assets/${sha}.jpg` }, `assets/${sha}.png`, /资产文件名无效/],
    [{ ...manifest.assets[0], mime: 'image/svg+xml' }, file, /资产标识无效/],
    [{ ...manifest.assets[0], sha256: 'short' }, `assets/${sha}.png`, /资产标识无效/],
    [{ ...manifest.assets[0], name: 'a/b.png' }, file, /资产名称无效/],
    [{ ...manifest.assets[0], width: 0 }, file, /资产尺寸无效/],
    [{ ...manifest.assets[0], bytes: MAX_BACKUP_ASSET_BYTES + 1 }, file, /资产大小无效/],
    [{ ...manifest.assets[0], bytes: data.length + 1 }, file, /资产大小与清单不一致/],
  ];
  for (const [item, entryFile, pattern] of badCases) {
    const bad = backupZip({ ...manifest, assets: [item] }, [
      [`notes/${NOTE_UUID}.json`, enc('{}')],
      [entryFile, data],
    ]);
    assert.throws(() => parseBackupArchive(bad), pattern);
  }
  // Missing asset entry and unlisted asset member are both rejected.
  assert.throws(
    () => parseBackupArchive(backupZip(manifest, [[`notes/${NOTE_UUID}.json`, enc('{}')]])),
    /缺少资产文件/
  );
  assert.throws(
    () => parseBackupArchive(backupZip(manifest, [
      [`notes/${NOTE_UUID}.json`, enc('{}')],
      [file, data],
      [`assets/${'b'.repeat(64)}.png`, data],
    ])),
    /未列出的文件/
  );
  assert.throws(() => assertBackupExportBounds({ assetCount: MAX_BACKUP_ASSETS + 1 }), /资产数量超过上限/);
  assert.equal(parseBackupArchive(backupZip(
    { format: BACKUP_FORMAT, version: 1, projects: [] },
    []
  )).assets.length, 0);
});
