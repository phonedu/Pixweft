// Pixweft backup archive format (headless parser).
//
// Backups are regular .zip archives with stored entries:
//   backup.json
//   <project files>.pxproj
//   notes/<noteId>.json            (full backups only)
//
// `backup.json` keeps the legacy `{ version: 1, projects }` shape (accepted
// read-only) and the current full backup shape:
//   { format: "pixweft-backup", kind: "full", version: 2, exportedAt,
//     projects: [...], notes: [{ id, title, file, updatedAt }] }
// Version 1 + kind "full" is invalid and refused; unknown versions/kinds and
// unlisted entries are always rejected.

import { readStoredZip, zipEntryNames } from './zip.js';

export const BACKUP_FORMAT = 'pixweft-backup';
export const BACKUP_KIND_PROJECTS = 'projects';
export const BACKUP_KIND_FULL = 'full';
/** Kind used by newly written backups. */
export const BACKUP_KIND = BACKUP_KIND_FULL;
/** Version used by newly written backups. */
export const BACKUP_VERSION = 2;
export const MAX_BACKUP_BYTES = 288 * 1024 * 1024;
export const MAX_BACKUP_ENTRIES = 1024;
export const MAX_BACKUP_PROJECTS = 512;
export const MAX_BACKUP_NOTES = 512;
export const MAX_BACKUP_NOTE_BYTES = 1024 * 1024;
export const MAX_BACKUP_MANIFEST_BYTES = 1024 * 1024;

const NOTE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Note record id rule shared by the backup writer and the parser. */
export function isBackupNoteId(value) {
  return NOTE_ID_RE.test(String(value || ''));
}

export function isZipBytes(bytes) {
  return (
    bytes instanceof Uint8Array &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

export function isBackupArchive(bytes) {
  if (!isZipBytes(bytes)) return false;
  try {
    return zipEntryNames(bytes, MAX_BACKUP_ENTRIES).includes('backup.json');
  } catch {
    return false;
  }
}

function parseProjects(manifest, byName) {
  if (!Array.isArray(manifest.projects)) throw new Error('backup.json 缺少工程清单');
  if (manifest.projects.length > MAX_BACKUP_PROJECTS) {
    throw new Error(`备份中的工程数量超过上限（${MAX_BACKUP_PROJECTS}）`);
  }
  const listed = new Set();
  const listedExact = new Set();
  const projects = [];
  for (const [index, item] of manifest.projects.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`工程清单第 ${index + 1} 项无效`);
    }
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (!file || file !== file.replace(/^.*[/\\]/, '') || !/\.pxproj$/i.test(file) || file.includes('..')) {
      throw new Error(`工程文件名无效：${file || '（空）'}`);
    }
    const key = file.toLowerCase();
    if (listed.has(key)) throw new Error(`工程文件名重复：${file}`);
    listed.add(key);
    listedExact.add(file);
    const data = byName.get(file);
    if (!data) throw new Error(`备份缺少工程文件：${file}`);
    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    const name = rawName || file.replace(/\.pxproj$/i, '') || 'Untitled';
    projects.push({ file, name, bytes: data });
  }
  return { projects, listedExact };
}

function parseNotes(manifest, byName) {
  if (!Array.isArray(manifest.notes)) throw new Error('backup.json 缺少笔记清单');
  if (manifest.notes.length > MAX_BACKUP_NOTES) {
    throw new Error(`备份中的笔记数量超过上限（${MAX_BACKUP_NOTES}）`);
  }
  const listed = new Set();
  const listedExact = new Set();
  const notes = [];
  for (const [index, item] of manifest.notes.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`笔记清单第 ${index + 1} 项无效`);
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!NOTE_ID_RE.test(id) || id.includes('..')) {
      throw new Error(`笔记 id 无效：${id || '（空）'}`);
    }
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (file !== `notes/${id}.json`) {
      throw new Error(`笔记文件名无效：${file || '（空）'}`);
    }
    const key = file.toLowerCase();
    if (listed.has(key)) throw new Error(`笔记文件名重复：${file}`);
    listed.add(key);
    listedExact.add(file);
    const data = byName.get(file);
    if (!data) throw new Error(`备份缺少笔记文件：${file}`);
    if (data.byteLength > MAX_BACKUP_NOTE_BYTES) {
      throw new Error(`笔记文件超过大小上限：${file}`);
    }
    const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
    notes.push({
      id,
      title: rawTitle,
      file,
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : null,
      bytes: data,
    });
  }
  return { notes, listedExact };
}

/**
 * Parse a backup ZIP. Returns null when the archive is a normal ZIP without
 * `backup.json` (for example a single `.pxproj.zip`), so callers can fall
 * through to single-project import.
 *
 * @param {Uint8Array} bytes
 * @returns {{
 *   version: number,
 *   kind: string,
 *   exportedAt: number|null,
 *   projects: Array<{file: string, name: string, bytes: Uint8Array}>,
 *   notes: Array<{id: string, title: string, file: string, updatedAt: number|null, bytes: Uint8Array}>,
 * } | null}
 */
export function parseBackupArchive(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('备份数据无效');
  if (bytes.byteLength > MAX_BACKUP_BYTES) throw new Error('备份文件超过 288 MiB 上限');
  let entries;
  try {
    entries = readStoredZip(bytes, {
      maxEntries: MAX_BACKUP_ENTRIES,
      maxEntryBytes: MAX_BACKUP_BYTES,
      maxTotalBytes: MAX_BACKUP_BYTES,
    });
  } catch (error) {
    throw new Error(`ZIP 无法读取：${error.message || error}`);
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry.bytes]));
  if (!byName.has('backup.json')) return null;

  const manifestBytes = byName.get('backup.json');
  if (manifestBytes.byteLength > MAX_BACKUP_MANIFEST_BYTES) {
    throw new Error('backup.json 超过大小上限');
  }
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  } catch {
    throw new Error('backup.json 不是有效的 JSON');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('backup.json 格式无效');
  }
  if (manifest.format !== undefined && manifest.format !== BACKUP_FORMAT) {
    throw new Error('不是 Pixweft 备份文件');
  }

  const version = manifest.version;
  const kind = manifest.kind;
  if (version === 1) {
    if (kind === BACKUP_KIND_FULL) {
      throw new Error('这是全量应用备份，但版本号仍是 1，当前版本不支持恢复');
    }
    if (kind !== undefined && kind !== BACKUP_KIND_PROJECTS) {
      throw new Error(`不支持的备份类型：${String(kind)}`);
    }
    const { projects, listedExact: projectExact } = parseProjects(manifest, byName);
    const listedExact = new Set([...projectExact]);
    for (const entry of entries) {
      if (entry.name === 'backup.json') continue;
      if (!listedExact.has(entry.name)) {
        throw new Error(`备份包含未列出的文件：${entry.name}`);
      }
    }
    return {
      version: 1,
      kind: BACKUP_KIND_PROJECTS,
      exportedAt: Number.isFinite(manifest.exportedAt) ? manifest.exportedAt : null,
      projects,
      notes: [],
    };
  }
  if (version === 2) {
    if (kind !== BACKUP_KIND_FULL) {
      throw new Error(`不支持的备份类型：${String(kind)}`);
    }
    const {
      projects,
      listedExact: projectExact,
    } = parseProjects(manifest, byName);
    const {
      notes,
      listedExact: noteExact,
    } = parseNotes(manifest, byName);
    const listedExact = new Set([...projectExact, ...noteExact]);
    for (const entry of entries) {
      if (entry.name === 'backup.json') continue;
      if (!listedExact.has(entry.name)) {
        throw new Error(`备份包含未列出的文件：${entry.name}`);
      }
    }
    return {
      version: 2,
      kind: BACKUP_KIND_FULL,
      exportedAt: Number.isFinite(manifest.exportedAt) ? manifest.exportedAt : null,
      projects,
      notes,
    };
  }

  throw new Error(`不支持的备份版本：${String(version)}`);
}
const BACKUP_NAME_MAX = 240; // leaves room for a "-N" suffix under ZIP's 255 cap

function trimBackupBase(raw) {
  return raw
    .replace(/\.(pxproj|zip)$/i, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

function fitBackupStem(chars, suffix, fallback) {
  const tail = `${suffix}.pxproj`;
  let count = chars.length;
  while (count > 1 && chars.slice(0, count).join('').length + tail.length > 255) count -= 1;
  const stem = trimBackupBase(chars.slice(0, count).join(''));
  return `${stem || fallback}${tail}`;
}

/**
 * Export-side project file name. Mirrors what parseBackupArchive accepts:
 * a basename ending in .pxproj without `..`, path separators or control
 * characters, within ZIP's 255-character entry name cap. Export and import
 * share these rules so a backup we write is always one we can read.
 */
export function backupProjectFileName(name, fallback = 'project') {
  const cleaned = trimBackupBase(typeof name === 'string' ? name : '');
  const chars = Array.from(cleaned || fallback);
  let base = chars;
  while (base.length > 1 && base.join('').length > BACKUP_NAME_MAX) base = base.slice(0, -1);
  const finalBase = trimBackupBase(base.join('')) || fallback;
  return `${finalBase}.pxproj`;
}

/** Unique (case-insensitive, like the importer) backup file name in `used`. */
export function uniqueBackupFileName(name, fallback, used) {
  const taken = used instanceof Set ? used : new Set();
  const first = backupProjectFileName(name, fallback);
  const stemChars = Array.from(first.slice(0, -'.pxproj'.length));
  let file = first;
  let n = 2;
  while (taken.has(file.toLowerCase())) {
    file = fitBackupStem(stemChars, `-${n}`, fallback);
    n += 1;
  }
  taken.add(file.toLowerCase());
  return file;
}

/** Refuse to build a backup archive the importer would reject. */
export function assertBackupExportBounds({
  projectCount = 0,
  entryCount = 0,
  manifestBytes = 0,
  totalBytes = 0,
} = {}) {
  if (projectCount > MAX_BACKUP_PROJECTS) {
    throw new Error(`备份中的工程数量超过上限（${MAX_BACKUP_PROJECTS}）`);
  }
  if (entryCount > MAX_BACKUP_ENTRIES) {
    throw new Error(`备份条目超过上限（${MAX_BACKUP_ENTRIES}）`);
  }
  if (manifestBytes > MAX_BACKUP_MANIFEST_BYTES) {
    throw new Error('backup.json 超过大小上限');
  }
  if (totalBytes > MAX_BACKUP_BYTES) {
    throw new Error('备份文件超过 288 MiB 上限');
  }
}
