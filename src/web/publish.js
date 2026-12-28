// Social publishing preprocessor: platform container presets, integer-only
// nearest-neighbour layout, background compositing, PNG text chunks and a
// Markdown publish report. Pure helpers stay DOM-free so Node tests and the
// browser share the exact same rules; encoding/decoding helpers use canvas.

export const PUBLISH_FORMATS = ['auto', 'png', 'jpeg'];
export const PUBLISH_BACKGROUNDS = ['auto', 'white', 'black', 'transparent'];

/**
 * Platform container baselines. Values are intentionally configurable and are
 * not a promise of current platform rules; verify with official docs/testing
 * before relying on them for a new platform or after a platform update.
 */
export const PUBLISH_PRESETS = {
  xiaohongshu: {
    id: 'xiaohongshu',
    label: '小红书封面 3:4',
    short: '小红书 3:4',
    fileTag: 'xiaohongshu_3x4',
    width: 1242,
    height: 1660,
    aspect: '3:4',
    allowTransparent: true,
    softMaxBytes: 600 * 1024,
    maxBytes: 2 * 1024 * 1024,
    note: '封面首选 3:4（1242×1660，1080×1440 可用）；建议 ≤2MB，PNG 超过约 600KB 自动转高质量 JPEG。',
  },
  'wechat-cover': {
    id: 'wechat-cover',
    label: '微信公众号头图 2.35:1',
    short: '公众号头图',
    fileTag: 'wechat_cover_safe',
    width: 900,
    height: 383,
    aspect: '2.35:1',
    allowTransparent: false,
    maxBytes: null,
    safeArea: { width: 383, height: 383, label: '中央 1:1 分享安全区（383×383）' },
    note: '头图 2.35:1（900×383）；分享到朋友圈可能裁为中央 1:1 安全区，重要主体保持在中央。',
  },
  'wechat-secondary': {
    id: 'wechat-secondary',
    label: '微信公众号次条 1:1',
    short: '公众号次条',
    fileTag: 'wechat_secondary_1x1',
    width: 500,
    height: 500,
    aspect: '1:1',
    allowTransparent: false,
    maxBytes: null,
    note: '次条封面 1:1（500×500 更清晰）；强制不透明底。',
  },
  moments: {
    id: 'moments',
    label: '朋友圈单图 1:1',
    short: '朋友圈 1:1',
    fileTag: 'moments_1x1',
    width: 1080,
    height: 1080,
    aspect: '1:1',
    allowTransparent: true,
    softMaxBytes: 900 * 1024,
    maxBytes: null,
    note: '朋友圈缩略图按 1:1 显示；建议先缩到 1080–1440 宽，可保留透明底（默认主色填充避免白块）。',
  },
  'moments-grid': {
    id: 'moments-grid',
    label: '朋友圈九宫格 3×3',
    short: '朋友圈九宫格',
    fileTag: 'moments_9grid',
    width: 1080,
    height: 1080,
    aspect: '1:1',
    grid: 3,
    allowTransparent: true,
    softMaxBytes: 300 * 1024,
    maxBytes: null,
    note: '生成 1080×1080 预览 + 9 张 360×360 切图（行优先顺序编号 01–09，无额外边距）。',
  },
  bilibili: {
    id: 'bilibili',
    label: 'B 站图片动态（宽高 >420）',
    short: 'B 站动态',
    fileTag: 'bilibili_ge420',
    minOnly: true,
    minSide: 421,
    aspect: '原比例',
    allowTransparent: true,
    maxBytes: null,
    note: 'B 站图片动态要求宽高均 >420px；按整数倍放大到最小边 ≥421px，保持原比例。',
  },
  heybox: {
    id: 'heybox',
    label: '小黑盒封面 1:1',
    short: '小黑盒封面',
    fileTag: 'heybox_cover_1x1',
    width: 1080,
    height: 1080,
    aspect: '1:1',
    allowTransparent: false,
    maxBytes: 4 * 1024 * 1024,
    note: '小黑盒封面 1:1，强制不透明，单张约 ≤4MB；部分场景规格需接入时以官方说明/实测校准。',
  },
};

export function publishPreset(id) {
  return Object.hasOwn(PUBLISH_PRESETS, id) ? PUBLISH_PRESETS[id] : null;
}

function positiveInt(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`${label} 必须是正整数`);
  }
  return number;
}

/**
 * Integer-only nearest-neighbour placement into a preset container.
 * Source pixels are never resampled to a non-integer scale; overflow is
 * centre-cropped and spare space is centred padding.
 */
export const MAX_PUBLISH_SIDE = 8192;
export const MAX_PUBLISH_PIXELS = 4096 * 4096;

export function publishLayout(preset, srcWidth, srcHeight) {
  const width = positiveInt(srcWidth, '源图宽');
  const height = positiveInt(srcHeight, '源图高');
  if (preset.minOnly) {
    const minSide = Math.min(width, height);
    const scale = Math.max(1, Math.ceil(Number(preset.minSide) / minSide));
    const outWidth = width * scale;
    const outHeight = height * scale;
    // Extreme aspect ratios can multiply the short side far past any canvas
    // budget; refuse before allocating the target RGBA buffer.
    if (
      outWidth > MAX_PUBLISH_SIDE
      || outHeight > MAX_PUBLISH_SIDE
      || outWidth * outHeight > MAX_PUBLISH_PIXELS
    ) {
      throw new Error(
        `输出尺寸 ${outWidth}×${outHeight} 超过发布预处理上限（单边 ≤${MAX_PUBLISH_SIDE}、总像素 ≤${MAX_PUBLISH_PIXELS}）`
      );
    }
    return {
      width: outWidth,
      height: outHeight,
      scale,
      ox: 0,
      oy: 0,
      scaledWidth: outWidth,
      scaledHeight: outHeight,
      cropped: false,
      padded: false,
      safeArea: null,
    };
  }
  const targetWidth = positiveInt(preset.width, '目标宽');
  const targetHeight = positiveInt(preset.height, '目标高');
  const scale = Math.max(
    1,
    Math.min(Math.floor(targetWidth / width), Math.floor(targetHeight / height))
  );
  const scaledWidth = width * scale;
  const scaledHeight = height * scale;
  const ox = Math.round((targetWidth - scaledWidth) / 2);
  const oy = Math.round((targetHeight - scaledHeight) / 2);
  return {
    width: targetWidth,
    height: targetHeight,
    scale,
    ox,
    oy,
    scaledWidth,
    scaledHeight,
    cropped: scaledWidth > targetWidth || scaledHeight > targetHeight,
    padded: scaledWidth < targetWidth || scaledHeight < targetHeight,
    safeArea: preset.safeArea
      ? {
          x: Math.round((targetWidth - preset.safeArea.width) / 2),
          y: Math.round((targetHeight - preset.safeArea.height) / 2),
          width: preset.safeArea.width,
          height: preset.safeArea.height,
          label: preset.safeArea.label,
        }
      : null,
  };
}

/** Dominant opaque colour, quantised to 5 bits per channel and averaged. */
export function dominantColor(rgba) {
  if (!(rgba instanceof Uint8ClampedArray) || rgba.length < 4) return [255, 255, 255];
  const bins = new Map();
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] < 128) continue;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let bin = bins.get(key);
    if (!bin) {
      bin = { count: 0, r: 0, g: 0, b: 0 };
      bins.set(key, bin);
    }
    bin.count += 1;
    bin.r += r;
    bin.g += g;
    bin.b += b;
  }
  let best = null;
  for (const bin of bins.values()) {
    if (!best || bin.count > best.count) best = bin;
  }
  if (!best) return [255, 255, 255];
  return [
    Math.round(best.r / best.count),
    Math.round(best.g / best.count),
    Math.round(best.b / best.count),
  ];
}

function cloneColor(color) {
  return [color[0], color[1], color[2]];
}

/**
 * Resolve the requested background against the preset's transparency rule.
 * Returns `{mode, color, forced, warning}`; `forced` records an explicit
 * fallback such as transparent→dominant fill on opaque-only platforms.
 */
export function resolvePublishBackground(preset, choice, dominant, { jpegOnly = false } = {}) {
  const wanted = PUBLISH_BACKGROUNDS.includes(choice) ? choice : 'auto';
  const base = Array.isArray(dominant) && dominant.length >= 3
    ? [dominant[0], dominant[1], dominant[2]]
    : [255, 255, 255];
  if (wanted === 'transparent') {
    if (preset.allowTransparent && !jpegOnly) {
      return { mode: 'transparent', color: null, forced: false, warning: '' };
    }
    if (jpegOnly && preset.allowTransparent) {
      return {
        mode: 'white',
        color: [255, 255, 255],
        forced: true,
        warning: 'JPEG 不支持透明通道，已用白色填充',
      };
    }
    return {
      mode: 'auto',
      color: base,
      forced: true,
      warning: '该平台不接受透明底，已用画面主色填充',
    };
  }
  if (wanted === 'white') {
    return { mode: 'white', color: [255, 255, 255], forced: false, warning: '' };
  }
  if (wanted === 'black') {
    return { mode: 'black', color: [0, 0, 0], forced: false, warning: '' };
  }
  return { mode: 'auto', color: base, forced: false, warning: '' };
}

function compositeOver(pixel, bg) {
  const alpha = pixel[3] / 255;
  if (alpha >= 1) return [pixel[0], pixel[1], pixel[2], 255];
  if (alpha <= 0) return [bg[0], bg[1], bg[2], 255];
  const inverse = 1 - alpha;
  return [
    Math.round(pixel[0] * alpha + bg[0] * inverse),
    Math.round(pixel[1] * alpha + bg[1] * inverse),
    Math.round(pixel[2] * alpha + bg[2] * inverse),
    255,
  ];
}

/**
 * Build target RGBA pixels: integer nearest-neighbour copy, centre crop/pad,
 * and source-over compositing when the resolved background is opaque.
 */
export function buildPublishPixels(src, srcWidth, srcHeight, layout, background) {
  const outWidth = layout.width;
  const outHeight = layout.height;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const transparent = background.mode === 'transparent';
  if (!transparent) {
    const [r, g, b] = background.color;
    for (let i = 0; i < out.length; i += 4) {
      out[i] = r;
      out[i + 1] = g;
      out[i + 2] = b;
      out[i + 3] = 255;
    }
  }
  const k = layout.scale;
  for (let sy = 0; sy < srcHeight; sy += 1) {
    for (let sx = 0; sx < srcWidth; sx += 1) {
      const srcAt = (sy * srcWidth + sx) * 4;
      const pixel = [src[srcAt], src[srcAt + 1], src[srcAt + 2], src[srcAt + 3]];
      const resolved = transparent ? pixel : compositeOver(pixel, background.color);
      if (transparent && resolved[3] === 0) continue;
      const baseX = layout.ox + sx * k;
      const baseY = layout.oy + sy * k;
      for (let dy = 0; dy < k; dy += 1) {
        const y = baseY + dy;
        if (y < 0 || y >= outHeight) continue;
        for (let dx = 0; dx < k; dx += 1) {
          const x = baseX + dx;
          if (x < 0 || x >= outWidth) continue;
          const dstAt = (y * outWidth + x) * 4;
          out[dstAt] = resolved[0];
          out[dstAt + 1] = resolved[1];
          out[dstAt + 2] = resolved[2];
          out[dstAt + 3] = resolved[3];
        }
      }
    }
  }
  return out;
}

/** Composite a full-size RGBA overlay (visible signature) over opaque pixels. */
export function blendOverlay(pixels, width, height, overlay, overlayWidth = width, overlayHeight = height) {
  if (!overlay || overlayWidth !== width || overlayHeight !== height) return pixels;
  for (let i = 0; i < pixels.length; i += 4) {
    const sa = overlay[i + 3] / 255;
    if (sa <= 0) continue;
    if (sa >= 1) {
      pixels[i] = overlay[i];
      pixels[i + 1] = overlay[i + 1];
      pixels[i + 2] = overlay[i + 2];
      pixels[i + 3] = 255;
      continue;
    }
    const da = pixels[i + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0) continue;
    const inverse = 1 - sa;
    for (let c = 0; c < 3; c += 1) {
      pixels[i + c] = Math.round(
        (overlay[i + c] * sa + pixels[i + c] * da * inverse) / outA
      );
    }
    pixels[i + 3] = Math.round(outA * 255);
  }
  return pixels;
}

/** Slice an image into an n×n grid in row-major order. */
export function sliceGrid(rgba, width, height, n = 3) {
  if (!Number.isInteger(n) || n < 2 || width < n || height < n) {
    throw new Error('九宫格切图参数无效');
  }
  const tiles = [];
  for (let row = 0; row < n; row += 1) {
    const y0 = Math.floor((row * height) / n);
    const y1 = Math.floor(((row + 1) * height) / n);
    for (let col = 0; col < n; col += 1) {
      const x0 = Math.floor((col * width) / n);
      const x1 = Math.floor(((col + 1) * width) / n);
      const tw = x1 - x0;
      const th = y1 - y0;
      const tile = new Uint8ClampedArray(tw * th * 4);
      for (let y = 0; y < th; y += 1) {
        const srcAt = ((y0 + y) * width + x0) * 4;
        tile.set(rgba.subarray(srcAt, srcAt + tw * 4), y * tw * 4);
      }
      tiles.push({ index: tiles.length + 1, row, col, width: tw, height: th, rgba: tile });
    }
  }
  return tiles;
}

// --- PNG text chunks (mirrors pixel-io::insert_png_text) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Insert uncompressed UTF-8 iTXt chunks after IHDR. */
export function insertPngText(data, pairs) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const valid = (pairs || []).filter(([, text]) => typeof text === 'string' && text.length > 0);
  if (!valid.length) return bytes;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || signature.some((byte, i) => bytes[i] !== byte)) {
    throw new Error('不是有效的 PNG 数据');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let insertAt = -1;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at, false);
    const end = at + 12 + len;
    if (end > bytes.length) throw new Error('PNG 数据块损坏');
    const kind = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (kind === 'IHDR') {
      insertAt = end;
      break;
    }
    at = end;
  }
  if (insertAt < 0) throw new Error('PNG 缺少 IHDR');
  const encoder = new TextEncoder();
  const extra = [];
  for (const [keyword, text] of valid) {
    if (!keyword || keyword.length > 79 || !/^[\x20-\x7e]+$/.test(keyword)) {
      throw new Error('PNG 文本关键字无效');
    }
    const body = concatBytes([
      encoder.encode(keyword),
      new Uint8Array([0, 0, 0, 0, 0]),
      encoder.encode(text),
    ]);
    const type = encoder.encode('iTXt');
    const crcInput = concatBytes([type, body]);
    const chunk = new Uint8Array(12 + body.length);
    const chunkView = new DataView(chunk.buffer);
    chunkView.setUint32(0, body.length, false);
    chunk.set(type, 4);
    chunk.set(body, 8);
    chunkView.setUint32(8 + body.length, crc32(crcInput), false);
    extra.push(chunk);
  }
  return concatBytes([bytes.subarray(0, insertAt), ...extra, bytes.subarray(insertAt)]);
}

/** Read uncompressed iTXt chunks; used by tests and verification. */
export function readPngTextPairs(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || signature.some((byte, i) => bytes[i] !== byte)) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const pairs = [];
  let at = 8;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at, false);
    const end = at + 12 + len;
    if (end > bytes.length) break;
    const kind = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (kind === 'iTXt') {
      const body = bytes.subarray(at + 8, at + 8 + len);
      const zero = body.indexOf(0);
      if (zero > 0 && zero + 6 <= body.length) {
        const keyword = decoder.decode(body.subarray(0, zero));
        const compressionFlag = body[zero + 1];
        let pos = zero + 3;
        const skipZeros = () => {
          while (pos < body.length && body[pos] !== 0) pos += 1;
          pos += 1;
        };
        skipZeros();
        skipZeros();
        if (compressionFlag === 0) pairs.push([keyword, decoder.decode(body.subarray(pos))]);
      }
    }
    at = end;
  }
  return pairs;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function publishFileName(preset, extension, index = null, { full = false } = {}) {
  if (preset.grid && index !== null) {
    return `${preset.fileTag}_${String(index).padStart(2, '0')}.${extension}`;
  }
  if (preset.grid && full) return `${preset.fileTag}_full.${extension}`;
  return `${preset.fileTag}.${extension}`;
}

export function publishPackageName(base) {
  return `${base}_publish.zip`;
}

/** Author metadata pairs for PNG iTXt; JPEG cannot carry these chunks. */
export function publishMetadataPairs(metadata, altText = '') {
  const pairs = [];
  const labels = [
    ['author', 'Author'],
    ['copyright', 'Copyright'],
    ['license', 'License'],
    ['software', 'Software'],
    ['source', 'Source'],
    ['comment', 'Comment'],
  ];
  if (metadata && typeof metadata === 'object') {
    for (const [key, keyword] of labels) {
      const value = typeof metadata[key] === 'string' ? metadata[key].trim() : '';
      if (value) pairs.push([keyword, value]);
    }
  }
  const alt = String(altText || '').trim().slice(0, 300);
  if (alt) pairs.push(['Description', alt]);
  return pairs;
}

export function publishWarnings({ preset, layout, background, record }) {
  const warnings = [];
  if (layout.cropped) {
    warnings.push('源图大于目标容器，已居中裁切（未做非整数倍缩放）');
  }
  if (layout.padded) {
    warnings.push(`已按整数倍 ${layout.scale}× 放大并居中填充，多余空间用背景填充、不拉伸画面`);
  }
  if (background.forced && background.warning) warnings.push(background.warning);
  if (preset.maxBytes && record.bytes > preset.maxBytes) {
    warnings.push(`文件 ${formatBytes(record.bytes)} 超过预设上限 ${formatBytes(preset.maxBytes)}，请改用 JPEG 或降低配色/尺寸`);
  }
  if (preset.safeArea) {
    warnings.push(`安全区：${preset.safeArea.label}，位于画面中央；请确认主体未落在安全区外`);
  }
  if (record.format === 'jpeg' && record.altText) {
    warnings.push('JPEG 未内嵌 alt text，请在平台发布页手动填写');
  }
  if (record.note) warnings.push(record.note);
  return warnings;
}

/** Build the Markdown publish report bundled in the ZIP package. */
export function buildPublishReport({
  projectName = 'Pixweft',
  generatedAt = Date.now(),
  sourceWidth,
  sourceHeight,
  altText = '',
  metadataOn = false,
  entries = [],
}) {
  const when = new Date(generatedAt).toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    '# Pixweft 发布预处理报告',
    '',
    `- 工程：${projectName}`,
    `- 生成时间：${when} UTC`,
    `- 源画布：${sourceWidth}×${sourceHeight}px`,
    `- 色彩：sRGB（按 sRGB 像素导出，不嵌入 ICC 配置文件）`,
    `- 作者元数据：${metadataOn ? '已写入 PNG iTXt（Author/Copyright/License/Software/Source/Comment）；JPEG 不嵌入' : '未写入'}`,
    `- Alt text：${altText ? altText : '（未填写）'}`,
    '',
    '| 文件 | 平台/预设 | 实际尺寸 | 整数倍 | 背景 | 格式/质量 | 体积 | 预设上限 | 校验 |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const entry of entries) {
    const status = entry.warnings.length ? entry.warnings.join('；') : '通过';
    lines.push(
      `| ${entry.file} | ${entry.platform} | ${entry.width}×${entry.height} | ${entry.scale}× | ${entry.backgroundLabel} | ${entry.formatLabel} | ${formatBytes(entry.bytes)} | ${entry.maxBytes ? formatBytes(entry.maxBytes) : '—'} | ${status} |`
    );
  }
  if (entries.some((entry) => entry.extraFiles?.length)) {
    lines.push('', '### 附加文件（九宫格切图）', '');
    for (const entry of entries) {
      for (const extra of entry.extraFiles || []) {
        lines.push(`- ${extra.file}：${extra.width}×${extra.height}px，${formatBytes(extra.bytes)}，${extra.format.toUpperCase()}`);
      }
    }
  }
  if (entries.some((entry) => entry.format === 'jpeg' && altText)) {
    lines.push('', '### Alt text 手动填写提醒', '', 'JPEG 输出未内嵌 alt text，请在对应平台发布页手动粘贴上面的 Alt text。');
  }
  lines.push(
    '',
    '## 发布后检查清单',
    '',
    '- [ ] 透明底在平台上显示为预期背景（无白块/黑块）',
    '- [ ] 九宫格主体完整、顺序正确（01–09 行优先）',
    '- [ ] 公众号分享卡片中央 1:1 安全区内是主体',
    '- [ ] B 站图片宽高均 >420px',
    '- [ ] 各平台实际体积未超限',
    '- [ ] 颜色未发灰（当前按 sRGB 导出，不做色彩管理转换）',
    '- [ ] alt text / 图片描述已在平台保留或手动填写',
    '',
    '> 平台规格为配置化基线，可能随平台更新变化；正式批量发布前请以官方最新说明或实测校准。',
    ''
  );
  return lines.join('\n');
}

// --- DOM / canvas helpers (browser only; not called by pure Node tests) ---

function makeCanvas(width, height, rgba) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器无法创建 Canvas 2D 上下文');
  ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas;
}

function canvasBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('浏览器无法编码图片'));
        return;
      }
      resolve(blob);
    }, type, quality);
  });
}

async function blobBytes(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

/** Decode PNG bytes into raw unpremultiplied RGBA via canvas. */
export async function decodePngRgba(bytes) {
  let width = 0;
  let height = 0;
  let source = null;
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      source = await globalThis.createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      width = source.width;
      height = source.height;
    } catch {
      source = null;
    }
  }
  if (!source) {
    source = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('无法解码当前帧 PNG'));
      };
      image.src = url;
    });
    width = source.naturalWidth || source.width;
    height = source.naturalHeight || source.height;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器无法创建 Canvas 2D 上下文');
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(source, 0, 0);
  if (typeof source.close === 'function') source.close();
  const data = ctx.getImageData(0, 0, width, height).data;
  return { width, height, rgba: new Uint8ClampedArray(data) };
}

/**
 * Encode one image according to format preference and size policy.
 * PNG gets optional iTXt metadata; JPEG quality steps down only when a preset
 * hard cap is exceeded. A PNG whose size passes the soft target is converted
 * to JPEG in `auto` mode when transparency is not requested.
 */
export async function encodePublishImage({
  width,
  height,
  rgba,
  preset,
  formatPreference = 'auto',
  transparent = false,
  metadataPairs = [],
  altText = '',
}) {
  const canvas = makeCanvas(width, height, rgba);
  const pref = PUBLISH_FORMATS.includes(formatPreference) ? formatPreference : 'auto';
  let pngBytes = null;
  if (pref !== 'jpeg') {
    pngBytes = await blobBytes(await canvasBlob(canvas, 'image/png'));
    const pngLimit = preset.softMaxBytes ?? preset.maxBytes ?? null;
    const pngToJpeg = !transparent
      && pref === 'auto'
      && pngLimit !== null
      && pngBytes.length > pngLimit;
    if (!pngToJpeg) {
      const finalBytes = metadataPairs.length ? insertPngText(pngBytes, metadataPairs) : pngBytes;
      return {
        format: 'png',
        extension: 'png',
        mime: 'image/png',
        bytes: finalBytes,
        quality: null,
        note: transparent ? '保留透明通道' : '',
        embeddedMetadata: metadataPairs.length > 0,
        embeddedAltText: Boolean(altText && metadataPairs.some(([key]) => key === 'Description')),
      };
    }
  }
  const qualities = [0.85, 0.8, 0.75, 0.7, 0.65];
  let best = null;
  let chosenQuality = qualities[0];
  for (const quality of qualities) {
    const bytes = await blobBytes(await canvasBlob(canvas, 'image/jpeg', quality));
    chosenQuality = quality;
    best = bytes;
    if (!preset.maxBytes || bytes.length <= preset.maxBytes) break;
  }
  let note = pref === 'jpeg'
    ? `JPEG 质量 ${Math.round(chosenQuality * 100)}`
    : `PNG 超过建议体积，已转 JPEG 质量 ${Math.round(chosenQuality * 100)}`;
  if (preset.maxBytes && best.length > preset.maxBytes) {
    note += `（仍超过预设上限 ${formatBytes(preset.maxBytes)}）`;
  }
  return {
    format: 'jpeg',
    extension: 'jpg',
    mime: 'image/jpeg',
    bytes: best,
    quality: chosenQuality,
    note,
    embeddedMetadata: false,
    embeddedAltText: false,
  };
}

/** Produce the ZIP + report data for selected presets from decoded source RGBA. */
export async function generatePublishOutputs({
  sourceWidth,
  sourceHeight,
  sourceRgba,
  presetIds,
  backgroundChoice = 'auto',
  formatPreference = 'auto',
  altText = '',
  metadata = null,
  metadataOn = false,
  buildWatermark = null,
  projectName = 'Pixweft',
  generatedAt = Date.now(),
}) {
  const ids = [...new Set(presetIds)].filter((id) => publishPreset(id));
  if (!ids.length) throw new Error('请至少勾选一个发布平台');
  const dominant = dominantColor(sourceRgba);
  const metadataPairs = publishMetadataPairs(metadataOn ? metadata : null, altText);
  const overlayCache = new Map();
  const outputs = [];
  const entries = [];
  let count = 0;

  const getOverlay = async (width, height) => {
    if (!buildWatermark) return null;
    const key = `${width}x${height}`;
    if (!overlayCache.has(key)) {
      overlayCache.set(key, await buildWatermark(width, height));
    }
    return overlayCache.get(key);
  };

  for (const id of ids) {
    const preset = publishPreset(id);
    const layout = publishLayout(preset, sourceWidth, sourceHeight);
    const background = resolvePublishBackground(preset, backgroundChoice, dominant, {
      jpegOnly: formatPreference === 'jpeg',
    });
    const transparent = background.mode === 'transparent';
    let pixels = buildPublishPixels(sourceRgba, sourceWidth, sourceHeight, layout, background);
    const overlay = await getOverlay(layout.width, layout.height);
    if (overlay) pixels = blendOverlay(pixels, layout.width, layout.height, overlay.data, overlay.width, overlay.height);
    const encoded = await encodePublishImage({
      width: layout.width,
      height: layout.height,
      rgba: pixels,
      preset,
      formatPreference,
      transparent,
      metadataPairs,
      altText,
    });
    const fileName = publishFileName(preset, encoded.extension, null, { full: Boolean(preset.grid) });
    const record = {
      file: fileName,
      platform: preset.short,
      presetId: preset.id,
      width: layout.width,
      height: layout.height,
      scale: layout.scale,
      backgroundLabel: background.mode === 'transparent'
        ? '透明'
        : `${background.mode === 'auto' ? '主色' : background.mode === 'white' ? '白色' : '黑色'} #${background.color
            .map((v) => v.toString(16).padStart(2, '0'))
            .join('')}`,
      format: encoded.format,
      formatLabel: encoded.format === 'jpeg'
        ? `JPEG${encoded.quality ? ` q${Math.round(encoded.quality * 100)}` : ''}`
        : 'PNG',
      bytes: encoded.bytes.length,
      maxBytes: preset.maxBytes,
      altText,
      note: encoded.note,
      extraFiles: [],
    };
    record.warnings = publishWarnings({ preset, layout, background, record });
    entries.push(record);
    outputs.push({ name: fileName, data: encoded.bytes, mime: encoded.mime, record });
    count += 1;

    if (preset.grid) {
      const tiles = sliceGrid(pixels, layout.width, layout.height, preset.grid);
      for (const tile of tiles) {
        const tileEncoded = await encodePublishImage({
          width: tile.width,
          height: tile.height,
          rgba: tile.rgba,
          preset,
          formatPreference,
          transparent,
          metadataPairs,
          altText,
        });
        const tileName = publishFileName(preset, tileEncoded.extension, tile.index);
        const extra = {
          file: tileName,
          width: tile.width,
          height: tile.height,
          format: tileEncoded.format,
          bytes: tileEncoded.bytes.length,
        };
        record.extraFiles.push(extra);
        outputs.push({ name: tileName, data: tileEncoded.bytes, mime: tileEncoded.mime, record });
        count += 1;
      }
    }
  }
  const report = buildPublishReport({
    projectName,
    generatedAt,
    sourceWidth,
    sourceHeight,
    altText,
    metadataOn,
    entries,
  });
  return { outputs, entries, report, imageCount: count, dominant };
}

/** Canvas-free helper for naming/verification tests. */
export function publishExpectedFiles(preset, extension = 'png') {
  if (!preset.grid) return [publishFileName(preset, extension)];
  const names = [publishFileName(preset, extension, null, { full: true })];
  for (let index = 1; index <= preset.grid * preset.grid; index += 1) {
    names.push(publishFileName(preset, extension, index));
  }
  return names;
}

export { cloneColor };