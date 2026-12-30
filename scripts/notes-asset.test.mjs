// Pure tests for note image assets (no DOM, no IndexedDB, no WASM).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NOTE_ASSET_MAX_BYTES,
  collectReferencedAssetShas,
  gcNoteAssets,
  inspectImageBytes,
  insertImageAsset,
  isQuotaError,
  parseImageInfo,
  sanitizeAssetName,
  sha256Hex,
} from '../src/web/notes/asset-store.js';

function png(width = 2, height = 3) {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  return bytes;
}

function jpeg(width = 8, height = 6) {
  return Uint8Array.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
}

function gif(width = 4, height = 5) {
  const bytes = new Uint8Array(10);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
  bytes[6] = width & 0xff;
  bytes[7] = width >> 8;
  bytes[8] = height & 0xff;
  bytes[9] = height >> 8;
  return bytes;
}

function webpLossless(width = 7, height = 9) {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12);
  bytes[20] = 0x2f;
  const bits = (width - 1) | ((height - 1) << 14);
  bytes[21] = bits & 0xff;
  bytes[22] = (bits >> 8) & 0xff;
  bytes[23] = (bits >> 16) & 0xff;
  bytes[24] = (bits >> 24) & 0xff;
  return bytes;
}

function makeStore() {
  const assets = new Map();
  const notes = new Map();
  const drafts = new Map();
  let failSave = null;
  return {
    assets, notes, drafts,
    setFailSave(error) { failSave = error; },
    async getNoteAsset(sha) { return assets.get(sha) || null; },
    async saveNoteAsset(asset) {
      if (failSave) throw failSave;
      assets.set(asset.sha256, { ...asset });
      return asset;
    },
    async removeNoteAsset(sha) { assets.delete(sha); },
    async listNoteAssetKeys() { return [...assets.keys()]; },
    async listNotes() { return [...notes.values()].map((rec) => ({ id: rec.id, refs: [] })); },
    async loadNote(id) { return notes.get(id) || null; },
    async listNoteDrafts() { return [...drafts.values()]; },
  };
}

test('sha256Hex hashes bytes deterministically', async () => {
  const bytes = new TextEncoder().encode('abc');
  assert.equal(await sha256Hex(bytes), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256Hex(bytes.buffer), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('parseImageInfo reads PNG/JPEG/GIF/WebP dimensions and rejects junk', () => {
  assert.deepEqual(parseImageInfo(png(12, 34)), { mime: 'image/png', width: 12, height: 34 });
  assert.deepEqual(parseImageInfo(jpeg(8, 6)), { mime: 'image/jpeg', width: 8, height: 6 });
  assert.deepEqual(parseImageInfo(gif(4, 5)), { mime: 'image/gif', width: 4, height: 5 });
  assert.deepEqual(parseImageInfo(webpLossless(7, 9)), { mime: 'image/webp', width: 7, height: 9 });
  assert.equal(parseImageInfo(new Uint8Array([1, 2, 3])), null);
  assert.equal(parseImageInfo(new Uint8Array(0)), null);
  const broken = png(2, 2);
  broken[12] = 0;
  assert.equal(parseImageInfo(broken), null);
});

test('inspectImageBytes enforces the 1 MiB limit, mime sniffing and name cleaning', () => {
  const meta = inspectImageBytes(png(2, 3), { name: 'dir\\草图.png' });
  assert.deepEqual(meta, { mime: 'image/png', bytes: 24, width: 2, height: 3, name: '草图.png' });
  assert.equal(sanitizeAssetName('a/b/c\u0007.jpg'), 'c.jpg');
  assert.equal(sanitizeAssetName('x'.repeat(300)).length, 255);

  assert.throws(() => inspectImageBytes(new Uint8Array(0)), (error) => error.code === 'empty');
  assert.throws(() => inspectImageBytes(new Uint8Array(NOTE_ASSET_MAX_BYTES + 1)), (error) => error.code === 'too_large');
  assert.throws(() => inspectImageBytes(new TextEncoder().encode('not an image')), (error) => error.code === 'unsupported_type');
  const tooWide = png(0, 2);
  assert.throws(() => inspectImageBytes(tooWide), (error) => error.code === 'unsupported_type');
});

test('insertImageAsset deduplicates by sha256 and keeps one row per unique bytes', async () => {
  const store = makeStore();
  const first = await insertImageAsset(store, png(2, 3), { name: 'a.png', now: 10 });
  assert.equal(first.deduped, false);
  assert.equal(first.ref.kind, 'asset');
  assert.equal(first.ref.sha256, await sha256Hex(png(2, 3)));
  assert.equal(first.ref.bytes, 24);
  assert.equal(first.ref.width, 2);
  assert.equal(first.ref.height, 3);
  assert.equal(store.assets.size, 1);
  assert.equal(store.assets.get(first.ref.sha256).data.byteLength, 24);

  const second = await insertImageAsset(store, png(2, 3), { name: 'b.png', now: 20 });
  assert.equal(second.deduped, true);
  assert.notEqual(second.ref.id, first.ref.id, 'each block gets its own ref id');
  assert.equal(second.ref.sha256, first.ref.sha256);
  assert.equal(store.assets.size, 1, 'same bytes must be stored once');

  const other = await insertImageAsset(store, png(9, 9), { name: 'c.png' });
  assert.equal(store.assets.size, 2);
  assert.notEqual(other.ref.sha256, first.ref.sha256);
});

test('insertImageAsset propagates quota/storage errors without leaving a row', async () => {
  const store = makeStore();
  const quota = new DOMException('quota', 'QuotaExceededError');
  assert.equal(isQuotaError(quota), true);
  assert.equal(isQuotaError(new Error('disk full')), false);
  store.setFailSave(quota);
  await assert.rejects(() => insertImageAsset(store, png(2, 3), { name: 'a.png' }), (error) => isQuotaError(error));
  assert.equal(store.assets.size, 0);
  await assert.rejects(() => insertImageAsset(store, new Uint8Array(NOTE_ASSET_MAX_BYTES + 2)), (error) => error.code === 'too_large');
  assert.equal(store.assets.size, 0);
});

test('gcNoteAssets removes only unreferenced assets and aborts on scan failures', async () => {
  const store = makeStore();
  const keep = await insertImageAsset(store, png(2, 3), { name: 'keep.png' });
  const drop = await insertImageAsset(store, jpeg(8, 6), { name: 'drop.png' });
  const draft = await insertImageAsset(store, gif(4, 5), { name: 'draft.gif' });
  const live = await insertImageAsset(store, webpLossless(7, 9), { name: 'live.webp' });

  store.notes.set('note-1', {
    id: 'note-1',
    doc: JSON.stringify({
      format: 'pixweft-note', schemaVersion: 2, id: 'note-1', blocks: [], refs: [keep.ref],
    }),
  });
  store.drafts.set('draft-1', {
    id: 'draft-1',
    doc: JSON.stringify({ format: 'pixweft-note', schemaVersion: 2, id: 'draft-1', blocks: [], refs: [draft.ref] }),
  });

  const liveDoc = { format: 'pixweft-note', schemaVersion: 2, id: 'live', blocks: [], refs: [live.ref] };
  const result = await gcNoteAssets(store, { extraDocs: [liveDoc] });
  assert.equal(result.aborted, false);
  assert.deepEqual(result.removed, [drop.ref.sha256]);
  assert.deepEqual([...store.assets.keys()].sort(), [keep.ref.sha256, draft.ref.sha256, live.ref.sha256].sort());
  assert.equal(collectReferencedAssetShas([liveDoc]).has(live.ref.sha256), true);

  // A corrupt stored note aborts the sweep: no asset may be deleted blindly.
  store.notes.set('note-2', { id: 'note-2', doc: '{not json' });
  const aborted = await gcNoteAssets(store, { extraDocs: [] });
  assert.equal(aborted.aborted, true);
  assert.deepEqual(aborted.removed, []);
  assert.equal(store.assets.size, 3);
});
