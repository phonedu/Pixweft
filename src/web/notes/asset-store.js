// Application service: content-addressed image assets for notes (M2).
// Pure validation/hash/dimension parsing plus store-backed insert and GC.
// No DOM, no Lexical, no host shell imports.

export const NOTE_ASSET_MAX_BYTES = 1024 * 1024;
export const NOTE_ASSET_MAX_NAME = 255;
export const NOTE_ASSET_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function assetError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function isQuotaError(error) {
  if (!error) return false;
  if (error.name === 'QuotaExceededError') return true;
  if (error.code === 22 || error.code === 1014) return true;
  return /quota|空间不足/i.test(String(error.message || ''));
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (Array.isArray(input)) return Uint8Array.from(input);
  throw assetError('invalid_image', '图片数据无法解析');
}

export async function sha256Hex(input) {
  const bytes = toBytes(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

function ascii(b, start, len) {
  let text = '';
  for (let i = 0; i < len; i += 1) text += String.fromCharCode(b[start + i]);
  return text;
}

function pngInfo(b) {
  if (b.length < 24) return null;
  if (b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47
    || b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a) return null;
  if (ascii(b, 12, 4) !== 'IHDR') return null;
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  if (!width || !height) return null;
  return { mime: 'image/png', width, height };
}

function gifInfo(b) {
  if (b.length < 10) return null;
  const sig = ascii(b, 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = u16le(b, 6);
  const height = u16le(b, 8);
  if (!width || !height) return null;
  return { mime: 'image/gif', width, height };
}

function jpegInfo(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) { i += 1; continue; }
    let marker = b[i + 1];
    while (marker === 0xff && i + 2 < b.length) { i += 1; marker = b[i + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (i + 4 > b.length) return null;
    const segLen = u16be(b, i + 2);
    if (segLen < 2) return null;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (i + 9 > b.length) return null;
      const height = u16be(b, i + 5);
      const width = u16be(b, i + 7);
      if (!width || !height) return null;
      return { mime: 'image/jpeg', width, height };
    }
    i += 2 + segLen;
  }
  return null;
}

function webpInfo(b) {
  if (b.length < 30) return null;
  if (ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    const width = u16le(b, 26) & 0x3fff;
    const height = u16le(b, 28) & 0x3fff;
    if (!width || !height) return null;
    return { mime: 'image/webp', width, height };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    if (!width || !height) return null;
    return { mime: 'image/webp', width, height };
  }
  if (chunk === 'VP8X') {
    if (b.length < 30) return null;
    const width = u24le(b, 24) + 1;
    const height = u24le(b, 27) + 1;
    if (!width || !height) return null;
    return { mime: 'image/webp', width, height };
  }
  return null;
}

/** Sniff mime + pixel dimensions from image bytes; null when unrecognized. */
export function parseImageInfo(input) {
  const bytes = toBytes(input);
  return pngInfo(bytes) || gifInfo(bytes) || jpegInfo(bytes) || webpInfo(bytes);
}

/** Mirror Rust `sanitize_asset_name`: basename, no separators/controls, ≤255 chars. */
export function sanitizeAssetName(raw) {
  const source = typeof raw === 'string' ? raw : '';
  const base = source.split(/[\\/]/).pop() || '';
  const cleaned = [...base].filter((ch) => {
    const code = ch.codePointAt(0);
    return !(code <= 0x1f || (code >= 0x7f && code <= 0x9f)) && ch !== '/' && ch !== '\\';
  }).join('');
  return [...cleaned].slice(0, NOTE_ASSET_MAX_NAME).join('');
}

/**
 * Validate pasted/picked image bytes and return the canonical asset metadata.
 * Throws an Error with `.code` on rejection (never auto-compresses).
 */
export function inspectImageBytes(input, { name = '' } = {}) {
  const bytes = toBytes(input);
  if (bytes.length === 0) throw assetError('empty', '图片为空');
  if (bytes.length > NOTE_ASSET_MAX_BYTES) {
    throw assetError('too_large', '图片超过 1 MiB，请缩小或压缩后重试');
  }
  const info = parseImageInfo(bytes);
  if (!info) {
    throw assetError('unsupported_type', '不支持的图片格式（仅支持 PNG / JPEG / WebP / GIF）');
  }
  return {
    mime: info.mime,
    bytes: bytes.length,
    width: info.width,
    height: info.height,
    name: sanitizeAssetName(name),
  };
}

/** Build a NoteDoc v2 `asset` ref from asset metadata plus its bytes. */
export function assembleAssetRef(input, metadata, { id = crypto.randomUUID() } = {}) {
  const bytes = toBytes(input);
  return {
    id,
    kind: 'asset',
    sha256: metadata.sha256,
    mime: metadata.mime,
    bytes: metadata.bytes,
    width: metadata.width,
    height: metadata.height,
    name: typeof metadata.name === 'string' ? metadata.name : '',
  };
}

/**
 * Validate + content-address + persist one image asset.
 * Deduplicates by sha256 (existing bytes are reused, never rewritten).
 * Quota/storage errors propagate so callers can degrade without inserting a
 * broken block; nothing is written to `noteAssets` on validation failure.
 */
export async function insertImageAsset(store, input, { name = '', now = Date.now() } = {}) {
  const bytes = toBytes(input);
  const meta = inspectImageBytes(bytes, { name });
  const sha256 = await sha256Hex(bytes);
  let existing = null;
  try {
    existing = await store.getNoteAsset(sha256);
  } catch {
    existing = null;
  }
  const keepExisting = Boolean(existing && existing.data && (existing.data.byteLength ?? existing.data.length) === bytes.length);
  if (!keepExisting) {
    const copy = bytes.slice().buffer;
    await store.saveNoteAsset({
      sha256,
      mime: meta.mime,
      bytes: meta.bytes,
      width: meta.width,
      height: meta.height,
      name: meta.name,
      data: copy,
      createdAt: now,
    });
  }
  const full = { sha256, ...meta };
  return {
    ref: assembleAssetRef(bytes, full),
    asset: full,
    deduped: keepExisting,
  };
}

/** Asset sha256s referenced by any NoteDoc in the list (conservative: all asset refs). */
export function collectReferencedAssetShas(docs) {
  const out = new Set();
  for (const doc of Array.isArray(docs) ? docs : []) {
    const refs = doc && Array.isArray(doc.refs) ? doc.refs : [];
    for (const ref of refs) {
      if (!ref || ref.kind !== 'asset') continue;
      const sha = typeof ref.sha256 === 'string' ? ref.sha256.toLowerCase() : '';
      if (/^[0-9a-f]{64}$/.test(sha)) out.add(sha);
    }
  }
  return out;
}

/**
 * Delete assets not referenced by any stored note, conflict copy, draft or
 * live document (`extraDocs`). If any stored document cannot be read/parsed
 * the sweep aborts without deleting anything (data safety over cleanup).
 */
export async function gcNoteAssets(store, { extraDocs = [] } = {}) {
  if (!store || typeof store.listNoteAssetKeys !== 'function' || typeof store.removeNoteAsset !== 'function') {
    return { removed: [], kept: 0, aborted: true };
  }
  const docs = [];
  for (const doc of Array.isArray(extraDocs) ? extraDocs : []) {
    if (doc && typeof doc === 'object') docs.push(doc);
  }
  try {
    const metas = await store.listNotes();
    for (const meta of Array.isArray(metas) ? metas : []) {
      if (!meta || !meta.id) return { removed: [], kept: 0, aborted: true };
      const rec = await store.loadNote(meta.id);
      if (!rec || typeof rec.doc !== 'string') return { removed: [], kept: 0, aborted: true };
      docs.push(JSON.parse(rec.doc));
    }
    if (typeof store.listNoteDrafts === 'function') {
      const drafts = await store.listNoteDrafts();
      for (const draft of Array.isArray(drafts) ? drafts : []) {
        if (!draft || typeof draft.doc !== 'string') continue;
        try {
          docs.push(JSON.parse(draft.doc));
        } catch {
          // A corrupt draft must not cause assets it might need to be swept.
          return { removed: [], kept: 0, aborted: true };
        }
      }
    }
    const keys = await store.listNoteAssetKeys();
    const used = collectReferencedAssetShas(docs);
    const removed = [];
    for (const key of Array.isArray(keys) ? keys : []) {
      const sha = typeof key === 'string' ? key.toLowerCase() : '';
      if (!sha || used.has(sha)) continue;
      try {
        await store.removeNoteAsset(sha);
        removed.push(sha);
      } catch {
        // Best-effort: a failed delete is retried on the next sweep.
      }
    }
    return { removed, kept: used.size, aborted: false };
  } catch {
    return { removed: [], kept: 0, aborted: true };
  }
}
