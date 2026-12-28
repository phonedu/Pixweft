import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUBLISH_PRESETS,
  buildPublishPixels,
  buildPublishReport,
  blendOverlay,
  dominantColor,
  formatBytes,
  insertPngText,
  publishExpectedFiles,
  publishFileName,
  publishLayout,
  publishMetadataPairs,
  publishPackageName,
  publishPreset,
  publishWarnings,
  readPngTextPairs,
  resolvePublishBackground,
  sliceGrid,
} from '../src/web/publish.js';

const preset = (id) => publishPreset(id);

test('publish presets are complete, unique and cover the PRD baseline', () => {
  const ids = Object.keys(PUBLISH_PRESETS);
  for (const required of [
    'xiaohongshu', 'wechat-cover', 'wechat-secondary', 'moments',
    'moments-grid', 'bilibili', 'heybox',
  ]) {
    assert.ok(ids.includes(required), `missing preset ${required}`);
  }
  const tags = new Set();
  for (const item of Object.values(PUBLISH_PRESETS)) {
    assert.equal(typeof item.label, 'string');
    assert.equal(typeof item.fileTag, 'string');
    assert.equal(typeof item.allowTransparent, 'boolean');
    assert.ok(!tags.has(item.fileTag), `duplicate fileTag ${item.fileTag}`);
    tags.add(item.fileTag);
    if (!item.minOnly) {
      assert.ok(Number.isInteger(item.width) && item.width > 0);
      assert.ok(Number.isInteger(item.height) && item.height > 0);
    }
  }
  assert.equal(preset('xiaohongshu').width, 1242);
  assert.equal(preset('xiaohongshu').height, 1660);
  assert.equal(preset('wechat-cover').safeArea.width, 383);
  assert.equal(preset('bilibili').minSide, 421);
  assert.equal(preset('heybox').allowTransparent, false);
  assert.equal(preset('no-such'), null);
});

test('publishLayout keeps integer nearest-neighbour scale and centres fill', () => {
  const xhs = preset('xiaohongshu');
  const small = publishLayout(xhs, 240, 320);
  assert.equal(small.scale, 5);
  assert.equal(small.width, 1242);
  assert.equal(small.height, 1660);
  assert.equal(small.scaledWidth, 1200);
  assert.equal(small.scaledHeight, 1600);
  assert.equal(small.ox, 21);
  assert.equal(small.oy, 30);
  assert.equal(small.padded, true);
  assert.equal(small.cropped, false);

  const square = publishLayout(xhs, 1080, 1080);
  assert.equal(square.scale, 1);
  assert.equal(square.ox, 81);
  assert.equal(square.oy, 290);
  assert.equal(square.padded, true);

  const large = publishLayout(xhs, 1500, 1500);
  assert.equal(large.scale, 1);
  assert.equal(large.cropped, true);
  assert.equal(large.padded, true);
  assert.equal(large.ox, -129);
  assert.equal(large.oy, 80);
});

test('wechat cover exposes the central 1:1 safe area', () => {
  const cover = preset('wechat-cover');
  const layout = publishLayout(cover, 400, 200);
  assert.equal(layout.scale, 1);
  assert.deepEqual(layout.safeArea, {
    x: 259,
    y: 0,
    width: 383,
    height: 383,
    label: cover.safeArea.label,
  });
  assert.equal(layout.ox, 250);
  assert.equal(layout.oy, 92);
});

test('bilibili preset only enforces minimum side with integer scale', () => {
  const bili = preset('bilibili');
  const small = publishLayout(bili, 200, 150);
  assert.equal(small.scale, 3);
  assert.equal(small.width, 600);
  assert.equal(small.height, 450);
  assert.equal(small.ox, 0);
  assert.equal(small.oy, 0);
  assert.equal(small.padded, false);

  const exact = publishLayout(bili, 421, 421);
  assert.equal(exact.scale, 1);
  assert.equal(exact.width, 421);
  assert.equal(exact.height, 421);

  const wide = publishLayout(bili, 600, 300);
  assert.equal(wide.scale, 2);
  assert.equal(wide.width, 1200);
  assert.equal(wide.height, 600);
});

test('buildPublishPixels copies integer blocks, pads and clips without resampling', () => {
  const src = new Uint8ClampedArray([
    255, 0, 0, 255,
    0, 0, 255, 255,
  ]);
  const layout = { width: 6, height: 4, scale: 2, ox: 1, oy: 0 };
  const bg = { mode: 'white', color: [0, 255, 0] };
  const out = buildPublishPixels(src, 2, 1, layout, bg);
  const pixel = (x, y) => Array.from(out.slice((y * 6 + x) * 4, (y * 6 + x) * 4 + 4));
  assert.deepEqual(pixel(0, 0), [0, 255, 0, 255], 'left padding is background');
  assert.deepEqual(pixel(1, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(2, 1), [255, 0, 0, 255], '2×2 block stays solid');
  assert.deepEqual(pixel(3, 0), [0, 0, 255, 255]);
  assert.deepEqual(pixel(4, 1), [0, 0, 255, 255]);
  assert.deepEqual(pixel(5, 0), [0, 255, 0, 255], 'right padding is background');
  assert.deepEqual(pixel(1, 2), [0, 255, 0, 255], 'vertical padding is background');
  assert.equal(out.length, 6 * 4 * 4);
});

test('buildPublishPixels centre-crops overflow and composites alpha over background', () => {
  const src = new Uint8ClampedArray([
    10, 20, 30, 255,
    40, 50, 60, 255,
    70, 80, 90, 255,
  ]);
  const crop = { width: 2, height: 1, scale: 1, ox: 0, oy: 0 };
  const cropped = buildPublishPixels(src, 3, 1, crop, { mode: 'white', color: [255, 255, 255] });
  assert.deepEqual(Array.from(cropped.slice(0, 4)), [10, 20, 30, 255]);
  assert.deepEqual(Array.from(cropped.slice(4, 8)), [40, 50, 60, 255]);

  const alphaSrc = new Uint8ClampedArray([
    255, 255, 255, 128,
    200, 100, 50, 0,
  ]);
  const opaque = buildPublishPixels(
    alphaSrc, 2, 1, { width: 2, height: 1, scale: 1, ox: 0, oy: 0 },
    { mode: 'black', color: [0, 0, 0] }
  );
  assert.deepEqual(Array.from(opaque.slice(0, 4)), [128, 128, 128, 255]);
  assert.deepEqual(Array.from(opaque.slice(4, 8)), [0, 0, 0, 255]);

  const transparent = buildPublishPixels(
    alphaSrc, 2, 1, { width: 2, height: 1, scale: 1, ox: 0, oy: 0 },
    { mode: 'transparent', color: null }
  );
  assert.deepEqual(Array.from(transparent.slice(0, 4)), [255, 255, 255, 128]);
  assert.equal(transparent[7], 0);
});

test('dominantColor ignores transparent pixels and returns the most frequent colour', () => {
  const rgba = new Uint8ClampedArray([
    255, 0, 0, 0,
    12, 120, 240, 255,
    12, 120, 240, 255,
    250, 250, 250, 255,
  ]);
  const color = dominantColor(rgba);
  assert.equal(color[0], 12);
  assert.equal(color[1], 120);
  assert.equal(color[2], 240);
  assert.deepEqual(dominantColor(new Uint8ClampedArray([0, 0, 0, 0])), [255, 255, 255]);
});

test('resolvePublishBackground honours per-platform transparency rules', () => {
  const main = [12, 120, 240];
  assert.equal(
    resolvePublishBackground(preset('xiaohongshu'), 'transparent', main).mode,
    'transparent'
  );
  const forced = resolvePublishBackground(preset('wechat-cover'), 'transparent', main);
  assert.equal(forced.mode, 'auto');
  assert.deepEqual(forced.color, main);
  assert.equal(forced.forced, true);
  assert.match(forced.warning, /不.*透明/);
  const white = resolvePublishBackground(preset('xiaohongshu'), 'white', main);
  assert.deepEqual(white.color, [255, 255, 255]);
  assert.equal(white.mode, 'white');
  const jpeg = resolvePublishBackground(preset('xiaohongshu'), 'transparent', main, { jpegOnly: true });
  assert.equal(jpeg.mode, 'white');
  assert.equal(jpeg.forced, true);
  assert.match(jpeg.warning, /JPEG/);
});

test('sliceGrid returns row-major 3×3 tiles with exact pixels', () => {
  const width = 6;
  const height = 6;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      rgba[at] = x * 10;
      rgba[at + 1] = y * 10;
      rgba[at + 2] = 0;
      rgba[at + 3] = 255;
    }
  }
  const tiles = sliceGrid(rgba, width, height, 3);
  assert.equal(tiles.length, 9);
  assert.equal(tiles[0].index, 1);
  assert.equal(tiles[0].row, 0);
  assert.equal(tiles[0].col, 0);
  assert.equal(tiles[0].width, 2);
  assert.equal(tiles[0].height, 2);
  assert.deepEqual(Array.from(tiles[0].rgba.slice(0, 4)), [0, 0, 0, 255]);
  assert.deepEqual(Array.from(tiles[8].rgba.slice(0, 4)), [40, 40, 0, 255]);
  assert.equal(tiles[4].row, 1);
  assert.equal(tiles[4].col, 1);
  assert.equal(tiles[8].index, 9);
});

test('blendOverlay composites alpha over base pixels', () => {
  const base = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255]);
  const overlay = new Uint8ClampedArray([255, 255, 255, 128, 0, 0, 0, 0]);
  blendOverlay(base, 2, 1, overlay);
  assert.deepEqual(Array.from(base.slice(0, 4)), [128, 128, 128, 255]);
  assert.deepEqual(Array.from(base.slice(4, 8)), [0, 0, 0, 255]);
});

test('PNG iTXt injection inserts Description and author metadata after IHDR', () => {
  // Minimal 1×1 transparent PNG (stored bytes, valid CRC).
  const png = new Uint8Array(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64'
  ));
  const pairs = publishMetadataPairs({
    author: 'Ada',
    copyright: '© Ada',
    license: 'CC0',
    software: 'Pixweft',
    source: 'https://example.invalid',
    comment: 'pixel',
  }, '蓝色像素小图');
  assert.deepEqual(pairs.map(([key]) => key), [
    'Author', 'Copyright', 'License', 'Software', 'Source', 'Comment', 'Description',
  ]);
  const out = insertPngText(png, pairs);
  assert.ok(out.length > png.length);
  assert.deepEqual(Array.from(out.slice(0, 8)), Array.from(png.slice(0, 8)));
  const kindAtIhdrEnd = String.fromCharCode(...out.slice(37, 41));
  assert.equal(kindAtIhdrEnd, 'iTXt');
  const parsed = readPngTextPairs(out);
  assert.deepEqual(parsed, pairs);
  assert.equal(parsed.find(([key]) => key === 'Description')[1], '蓝色像素小图');
  assert.deepEqual(insertPngText(png, []), png);
  assert.throws(() => insertPngText(new Uint8Array([1, 2, 3]), [['Author', 'x']]));
});

test('publishWarnings and report surface all unresolved checks', () => {
  const xhs = preset('xiaohongshu');
  const layout = publishLayout(xhs, 240, 320);
  const background = resolvePublishBackground(xhs, 'transparent', [12, 120, 240]);
  const warnings = publishWarnings({
    preset: xhs,
    layout,
    background,
    record: {
      format: 'jpeg',
      bytes: 3 * 1024 * 1024,
      altText: 'test',
      note: 'PNG 超过建议体积，已转 JPEG 质量 85',
    },
  });
  assert.ok(warnings.some((item) => item.includes('整数倍')));
  assert.ok(warnings.some((item) => item.includes('上限')));
  assert.ok(warnings.some((item) => item.includes('alt text')));
  const wechat = publishWarnings({
    preset: preset('wechat-cover'),
    layout: publishLayout(preset('wechat-cover'), 900, 383),
    background: { mode: 'auto', color: [1, 2, 3], forced: true, warning: '该平台不接受透明底，已用画面主色填充' },
    record: { format: 'png', bytes: 1024, altText: '', note: '' },
  });
  assert.ok(wechat.some((item) => item.includes('安全区')));
  assert.ok(wechat.some((item) => item.includes('不接受透明底')));

  const report = buildPublishReport({
    projectName: 'Demo',
    generatedAt: Date.UTC(2026, 11, 27, 8, 0, 0),
    sourceWidth: 240,
    sourceHeight: 320,
    altText: '蓝色小图',
    metadataOn: true,
    entries: [{
      file: 'xiaohongshu_3x4.png',
      platform: '小红书 3:4',
      width: 1242,
      height: 1660,
      scale: 5,
      backgroundLabel: '主色 #0c78f0',
      format: 'png',
      formatLabel: 'PNG',
      bytes: 2048,
      maxBytes: 2 * 1024 * 1024,
      altText: '蓝色小图',
      warnings: [],
      extraFiles: [],
    }],
  });
  assert.match(report, /# Pixweft 发布预处理报告/);
  assert.match(report, /工程：Demo/);
  assert.match(report, /240×320px/);
  assert.match(report, /小红书 3:4/);
  assert.match(report, /1242×1660/);
  assert.match(report, /5×/);
  assert.match(report, /蓝色小图/);
  assert.match(report, /alt text/i);
  assert.match(report, /发布后检查清单/);
  assert.match(report, /官方最新说明或实测校准/);
});

test('publish naming helpers cover grid, single files and package name', () => {
  assert.equal(publishPackageName('art'), 'art_publish.zip');
  assert.equal(publishFileName(preset('xiaohongshu'), 'png'), 'xiaohongshu_3x4.png');
  assert.equal(publishFileName(preset('moments'), 'jpg'), 'moments_1x1.jpg');
  assert.deepEqual(publishExpectedFiles(preset('moments-grid'), 'png'), [
    'moments_9grid_full.png',
    ...Array.from({ length: 9 }, (_, index) => `moments_9grid_${String(index + 1).padStart(2, '0')}.png`),
  ]);
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(2 * 1024 * 1024), '2.00 MB');
});
test('publish min-only preset rejects output beyond the publish size caps', () => {
  const layout = publishLayout(preset('bilibili'), 16, 16);
  assert.equal(layout.width, 432);
  assert.equal(layout.height, 432);
  assert.throws(() => publishLayout(preset('bilibili'), 1, 1024), /超过发布预处理上限/);
  assert.throws(() => publishLayout(preset('bilibili'), 16, 1024), /超过发布预处理上限/);
});
