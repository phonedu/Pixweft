// Library organization metadata shared across devices.
//
// Categories and per-project category/archive marks form one small JSON
// sidecar. They never enter .pxproj: project bytes stay the sync identity and
// the frozen document format is untouched. View/sort/search preferences are
// deliberately absent here because they describe one screen, not the library.

import {
  SYNC_LIBRARY_META_FILE,
  SYNC_LIBRARY_META_MAX_BYTES,
} from './config.js';
import { SYNC_ERROR, SyncError } from './provider.js';

export const LIBRARY_META_VERSION = 1;
export const LIBRARY_META_KEY = SYNC_LIBRARY_META_FILE;
export const LIBRARY_META_LIMIT = SYNC_LIBRARY_META_MAX_BYTES;
export const DEFAULT_CATEGORY_ID = 'inbox';

const CATEGORY_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_CATEGORY_IDS = new Set(['all', 'archive', 'new']);

function timestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function cleanName(value) {
  return typeof value === 'string' ? value.trim().slice(0, 40) : '';
}

function pickCategory(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  // Deterministic tie-break so every device converges without a coordinator.
  return a.name >= b.name ? a : b;
}

function pickProject(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  // Legacy records may lack timestamps. Prefer keeping an explicit bucket and
  // archived state over falling back to the defaults, deterministically.
  if (a.category !== b.category) {
    const aDefault = a.category === DEFAULT_CATEGORY_ID;
    const bDefault = b.category === DEFAULT_CATEGORY_ID;
    if (aDefault !== bDefault) return aDefault ? b : a;
    return a.category >= b.category ? a : b;
  }
  if (a.archived !== b.archived) return a.archived ? a : b;
  return a;
}

function addCategory(map, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = cleanName(raw.name);
  if (!CATEGORY_ID_RE.test(id) || RESERVED_CATEGORY_IDS.has(id) || !name) return;
  const entry = { id, name, updatedAt: timestamp(raw.updatedAt) };
  map.set(id, pickCategory(map.get(id), entry));
}

/** Normalize local or remote payloads into the canonical in-memory shape. */
export function normalizeLibraryMeta(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const categories = new Map();
  if (Array.isArray(source.categories)) {
    for (const item of source.categories) addCategory(categories, item);
  }
  if (!categories.has(DEFAULT_CATEGORY_ID)) {
    categories.set(DEFAULT_CATEGORY_ID, {
      id: DEFAULT_CATEGORY_ID,
      name: '未分类',
      updatedAt: 0,
    });
  }
  if (categories.has(DEFAULT_CATEGORY_ID)) {
    const inbox = categories.get(DEFAULT_CATEGORY_ID);
    // The reserved default bucket keeps its fixed meaning even if a malformed
    // payload tries to rename it.
    categories.set(DEFAULT_CATEGORY_ID, {
      id: DEFAULT_CATEGORY_ID,
      name: '未分类',
      updatedAt: inbox.updatedAt,
    });
  }
  const categoryList = [...categories.values()].sort((a, b) => {
    if (a.id === DEFAULT_CATEGORY_ID) return -1;
    if (b.id === DEFAULT_CATEGORY_ID) return 1;
    return a.updatedAt - b.updatedAt || a.id.localeCompare(b.id);
  });
  const validCategories = new Set(categoryList.map((item) => item.id));

  const projects = {};
  const rawProjects = source.projects && typeof source.projects === 'object' && !Array.isArray(source.projects)
    ? source.projects
    : {};
  const ids = Object.keys(rawProjects).sort();
  for (const id of ids) {
    if (!PROJECT_ID_RE.test(id)) continue;
    const entry = rawProjects[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const category = typeof entry.category === 'string' && validCategories.has(entry.category)
      ? entry.category
      : DEFAULT_CATEGORY_ID;
    projects[id] = {
      category,
      archived: Boolean(entry.archived),
      updatedAt: timestamp(entry.updatedAt),
    };
  }
  return { version: LIBRARY_META_VERSION, categories: categoryList, projects };
}

/** Deterministic JSON bytes for content comparison and remote upload. */
export function serializeLibraryMeta(meta) {
  const normalized = normalizeLibraryMeta(meta);
  const projects = {};
  for (const id of Object.keys(normalized.projects).sort()) {
    const entry = normalized.projects[id];
    projects[id] = {
      category: entry.category,
      archived: entry.archived,
      updatedAt: entry.updatedAt,
    };
  }
  return JSON.stringify({
    version: normalized.version,
    categories: normalized.categories.map((item) => ({
      id: item.id,
      name: item.name,
      updatedAt: item.updatedAt,
    })),
    projects,
  });
}

export function encodeLibraryMeta(meta) {
  return new TextEncoder().encode(serializeLibraryMeta(meta));
}

/** Parse a remote sidecar; corrupt data fails closed and is never overwritten. */
export function parseLibraryMetaBytes(bytes) {
  if (!bytes || typeof bytes.length !== 'number') {
    throw new SyncError(SYNC_ERROR.INVALID, '云端分类与归档元数据为空');
  }
  if (bytes.length > LIBRARY_META_LIMIT) {
    throw new SyncError(SYNC_ERROR.TOO_LARGE, '云端分类与归档元数据超过大小上限');
  }
  let raw;
  try {
    const text = new TextDecoder().decode(bytes);
    raw = JSON.parse(text);
  } catch {
    throw new SyncError(SYNC_ERROR.INVALID, '云端分类与归档元数据损坏，未覆盖');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== LIBRARY_META_VERSION) {
    throw new SyncError(SYNC_ERROR.INVALID, '云端分类与归档元数据版本不支持，未覆盖');
  }
  return normalizeLibraryMeta(raw);
}

/**
 * Merge two organization snapshots.
 *
 * Categories union by stable id; each project's category/archive state is
 * resolved per project (newest timestamp wins, ties use a deterministic rule),
 * so one device's edit does not wipe another device's categories. The return
 * value reports whether either side has to be rewritten to converge.
 */
export function mergeLibraryMeta(localRaw, remoteRaw) {
  const local = normalizeLibraryMeta(localRaw);
  const remote = normalizeLibraryMeta(remoteRaw);
  const categories = new Map();
  for (const item of [...local.categories, ...remote.categories]) {
    addCategory(categories, item);
  }
  if (!categories.has(DEFAULT_CATEGORY_ID)) {
    categories.set(DEFAULT_CATEGORY_ID, { id: DEFAULT_CATEGORY_ID, name: '未分类', updatedAt: 0 });
  }
  const mergedProjects = {};
  const ids = new Set([...Object.keys(local.projects), ...Object.keys(remote.projects)]);
  for (const id of [...ids].sort()) {
    mergedProjects[id] = pickProject(local.projects[id], remote.projects[id]);
  }
  const merged = normalizeLibraryMeta({
    version: LIBRARY_META_VERSION,
    categories: [...categories.values()],
    projects: mergedProjects,
  });
  const localText = serializeLibraryMeta(local);
  const remoteText = serializeLibraryMeta(remote);
  const mergedText = serializeLibraryMeta(merged);
  return {
    merged,
    localChanged: localText !== mergedText,
    remoteChanged: remoteText !== mergedText,
  };
}