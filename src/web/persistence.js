// Persistence and file flows: autosave, open/import, export, snapshots,
// recovery and the loss-report dialogs.

import {
  state,
  ui,
  LAST_PROJECT_KEY,
  SAVE_TRAILING_MS,
  SAVE_MIN_INTERVAL_MS,
  SNAPSHOT_MIN_MS,
  DRAFT_MAX_BYTES,
  DRAFT_KEY,
  MAX_DOCS,
  layerIndex,
} from './state.js';
import { $, playPageEnter } from './dom.js';
import { ICONS, svg } from './glyphs.js';
import * as store from './storage.js';
import { createSaveCoordinator } from './save-coordinator.js';
import { storeZip } from './zip.js';
import { normalizeFolderItems } from './folder-import.js';
import { importProjectCopies } from './project-copies.js';
import {
  BACKUP_FORMAT,
  BACKUP_KIND,
  BACKUP_VERSION,
  MAX_BACKUP_BYTES,
  assertBackupExportBounds,
  MAX_BACKUP_ENTRIES,
  MAX_BACKUP_MANIFEST_BYTES,
  MAX_BACKUP_NOTES,
  MAX_BACKUP_NOTE_BYTES,
  MAX_BACKUP_ASSETS,
  MAX_BACKUP_ASSET_BYTES,
  backupAssetFileName,
  backupNoteFileName,
  isBackupArchive,
  isBackupNoteId,
  isZipBytes,
  parseBackupArchive,
  uniqueBackupFileName,
} from './backup.js';
import { saveBytes } from './desktop.js';
import { notesBackupBundle, notesImportBackup, notesImportBackupAssets } from './notes/index.js';
import { diag, diagError } from './diagnostics.js';
import {
  activeDoc,
  activateDoc,
  captureView,
  createDoc,
  mirrorDoc,
  removeDoc,
  storeActiveView,
} from './docs.js';
import {
  toast,
  currentName,
  refreshLayers,
  refreshActiveThumbnail,
  refreshActiveFrameThumbnail,
  refreshPalette,
  refreshTabs,
  refreshTimeline,
  syncTabState,
  updateDirty,
  updateSaveStatus,
  updateStatus,
  updateTitle,
  updateUndoButtons,
  setEditHandler,
  showSaveNotice,
  stopPlayback,
  syncOnion,
  pushSymmetry,
} from './chrome.js';
import { fitView, refreshCanvas } from './render.js';
import { schedulePush, scheduleLibraryMetaPush, markRemoteAdopted, hashBytes, pushNotice } from './sync/index.js';
import { normalizeLibraryMeta } from './sync/library-meta.js';
import init, { Session } from './pkg/pixel_wasm.js';
import {
  createProjectUuid,
  formatAsepriteError,
  formatAsepriteLossItem,
  importAsepriteProject,
} from './aseprite-persistence.js';
import { PREF_KEYS, getJSON, getString, remove as removePref, setJSON, setString } from './prefs.js';
import {
  EXPORT_FORMATS,
  EXPORT_PRESETS,
  EXPORT_RANGES,
  SHEET_PRESETS,
  exportFileNames,
  exportFrameIndices,
  exportCreditEffective,
  exportTraceError,
  safeBaseName,
  sheetPresetDefaults,
  spriteSheetError,
  spriteSheetSize,
} from './export-policy.js';
import {
  buildDeliveryLicense,
  buildDeliveryManifest,
  buildDeliveryReadme,
  deliveryPackageName,
  deliveryReservedName,
} from './delivery.js';
import {
  PUBLISH_BACKGROUNDS,
  PUBLISH_FORMATS,
  decodePngRgba,
  generatePublishOutputs,
  publishPackageName,
  publishPreset,
} from './publish.js';
import {
  appendTraceEntry,
  authorMetadata,
  buildWatermarkOverlay,
  loadAuthor,
  newTraceId,
} from './author.js';

function newProjectId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Small PNG for the project gallery; stored only in IndexedDB. */
function captureSessionThumbnail(session) {
  try {
    const size = 96;
    const rgba = session.frame_thumbnail(0, size);
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(size, size);
    image.data.set(rgba);
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

/** Cheap save-time thumbnail from the already-rendered current frame. */
function captureDisplayThumbnail() {
  try {
    if (!state.imageData || !state.cw || !state.ch) return null;
    const size = 96;
    const source = document.createElement('canvas');
    source.width = state.cw;
    source.height = state.ch;
    source.getContext('2d').putImageData(state.imageData, 0, 0);
    const out = document.createElement('canvas');
    out.width = size;
    out.height = size;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    const scale = Math.min(size / state.cw, size / state.ch);
    const width = Math.max(1, Math.round(state.cw * scale));
    const height = Math.max(1, Math.round(state.ch * scale));
    ctx.drawImage(source, 0, 0, state.cw, state.ch,
      Math.round((size - width) / 2), Math.round((size - height) / 2), width, height);
    return out.toDataURL('image/png');
  } catch {
    return null;
  }
}

function renderProjectThumb(el, data) {
  if (!el || !data) return;
  el.textContent = '';
  const img = document.createElement('img');
  img.alt = '';
  img.src = data;
  el.appendChild(img);
}

async function ensureProjectThumbnail(rec, el) {
  if (!rec || !el || rec.thumbnail) return;
  try {
    await init();
    const openDoc = state.docs.find((doc) => doc.projectId === rec.id);
    let data = null;
    if (openDoc?.session) {
      data = captureDisplayThumbnail() || captureSessionThumbnail(openDoc.session);
    } else {
      const full = await store.loadProject(rec.id);
      if (!full) return;
      const session = Session.from_bytes(full.bytes);
      try {
        data = captureSessionThumbnail(session);
      } finally {
        session.free();
      }
    }
    if (!data) return;
    await store.saveThumbnail(rec.id, data);
    rec.thumbnail = data;
    renderProjectThumb(el, data);
    if (rec.id === homeSelectedId) renderHomeInspector();
  } catch {
    // A missing/old record keeps the checker placeholder.
  }
}

const RECENT_PROJECTS_KEY = PREF_KEYS.recentProjects;

function recentProjectIds() {
  try {
    const saved = getJSON(RECENT_PROJECTS_KEY, []);
    return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string').slice(0, 10) : [];
  } catch {
    return [];
  }
}

function markRecentProject(id) {
  if (!id) return;
  try {
    const next = [id, ...recentProjectIds().filter((item) => item !== id)].slice(0, 10);
    setJSON(RECENT_PROJECTS_KEY, next);
  } catch {
    // Recent history is a convenience, not project data.
  }
}

function forgetRecentProject(id) {
  try {
    setJSON(RECENT_PROJECTS_KEY, recentProjectIds().filter((item) => item !== id));
  } catch {
    // ignore
  }
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function draftFits(size) {
  return size <= DRAFT_MAX_BYTES;
}

function encodeBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function decodeBase64(text) {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

// Written synchronously on pagehide/visibilitychange, where an async IndexedDB
// write may not get a chance to finish. Small docs only; localStorage is sync.
export function saveDraft() {
  if (!state.session || !ui.dirty) return false;
  try {
    const bytes = state.session.to_bytes();
    if (!draftFits(bytes.length)) return false;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      projectId: ui.projectId,
      name: currentName(),
      bytes: encodeBase64(bytes),
      savedAt: Date.now(),
    }));
    return true;
  } catch (e) {
    diagError('save.draft_failed', e);
    return false;
  }
}

export function loadDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (!draft || !draft.bytes) return null;
    return { ...draft, bytes: decodeBase64(draft.bytes) };
  } catch {
    clearDraft();
    return null;
  }
}

export function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* private mode */
  }
}

/** Clear the exit draft only when it belongs to `projectId`. Deleting an
 *  inactive library row must not wipe another document's unsaved draft. */
function clearDraftForProject(projectId) {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (draft && draft.projectId === projectId) clearDraft();
  } catch {
    /* corrupt draft: leave it for the recovery path */
  }
}

function sessionStats(session) {
  try {
    const frames = JSON.parse(session.frames_json());
    let palette = [];
    try {
      const colors = JSON.parse(session.palette_json());
      if (Array.isArray(colors)) {
        palette = colors
          .filter((hex) => typeof hex === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex))
          .slice(0, 64)
          .map((hex) => hex.toLowerCase());
      }
    } catch { /* palette derivation is best-effort */ }
    return {
      width: session.canvas_width(),
      height: session.canvas_height(),
      frameCount: Array.isArray(frames) && frames.length ? frames.length : 1,
      palette,
    };
  } catch {
    return null;
  }
}

function serializeDocForSave(doc) {
  // The coordinator has already ensured doc.projectId exists. Mirror it into
  // the file so the bytes carry the same stable identity the shell syncs under,
  // including for documents opened from pre-v5 records.
  if (doc.session.project_id() !== doc.projectId) {
    doc.session.set_project_id(doc.projectId);
  }
  const author = loadAuthor();
  try {
    // Always mirror the current local profile (empty clears the manifest
    // fields) so an emptied profile cannot leave a stale attribution behind.
    doc.session.set_project_author(JSON.stringify({
      name: author.name,
      handle: author.handle,
      homepage: author.homepage,
      license: author.license,
      copyright: author.copyright,
    }));
  } catch { /* metadata must not block saving pixels */ }
  const bytes = doc.session.to_bytes();
  // Capture identity before the await: an edit landing during the write must
  // not be reported as saved. Revision is cheap; content_hash walks 4 MiB+
  // per cel and would stall a 1024² save.
  const revision = doc.session.revision();
  // The cached display frame belongs to the active document only; a
  // background document's thumbnail must come from its own session.
  const thumbnail = doc.id === state.activeDocId
    ? captureDisplayThumbnail()
    : captureSessionThumbnail(doc.session);
  const stats = sessionStats(doc.session);
  return { bytes, revision, thumbnail, stats };
}

// Serialize saves: a later call always waits for the previous write. The
// protocol itself lives in headless save-coordinator.js; this file only wires
// IndexedDB, serialization and DOM feedback into it.
const saveCoordinator = createSaveCoordinator({
  store,
  clock: () => Date.now(),
  createId: newProjectId,
  serialize: serializeDocForSave,
  activeDoc,
  schedulePush: (job) => schedulePush(job, {
    onResult: (result) => {
      // A push that lost the conditional write is not visible anywhere else;
      // say so instead of letting the user believe the change is on the
      // remote.
      const notice = pushNotice(result);
      if (notice) toast(notice);
    },
  }),
  rememberProject: (projectId, doc) => {
    // A background save must not move the last-opened pointer away from the
    // document the user is actually looking at.
    const active = activeDoc();
    if (doc && active && active.id !== doc.id) return;
    try {
      localStorage.setItem(LAST_PROJECT_KEY, projectId);
    } catch { /* private mode / quota: the project itself is saved */ }
  },
  onStatusChange: (status) => {
    state.saveStatus = status;
    // A successful write fires "saved" just before onSaved mirrors the doc;
    // refreshing here would read the previous dirty flag, so saved paths are
    // refreshed in onSaved (or at shell-initiated setStatus call sites).
    if (status.status !== 'saved') {
      updateDirty();
      updateSaveStatus();
    }
    if (status.status === 'error' && status.error) {
      diagError('save.failed', status.error, { bools: { conflict: Boolean(status.error.conflict) } });
    }
  },
  onSaved: ({ doc, bytes }) => {
    if (doc.id === state.activeDocId) {
      mirrorDoc(doc);
      hideRecovery();
      clearDraft();
    }
    diag('save.ok', { nums: { bytes: bytes ? bytes.length : 0 } });
    updateDirty();
    updateSaveStatus();
    syncTabState();
  },
  onConflictCopy: ({ doc, notice, bytes }) => {
    if (doc.id === state.activeDocId) {
      mirrorDoc(doc);
      hideRecovery();
      clearDraft();
    }
    diag('save.conflict_copy', {
      enums: { error: 'conflict' },
      nums: { bytes: bytes ? bytes.length : 0 },
    });
    updateDirty();
    updateSaveStatus();
    syncTabState();
    toast(notice);
    showSaveNotice(notice);
  },
  logError: (error) => {
    console.error(error);
    const phase = error && error.conflict ? 'copy' : 'write';
    diagError('save.failed', error, { enums: { phase }, bools: { conflict: Boolean(error && error.conflict) } });
  },
  logSnapshotError: (error) => {
    console.warn('snapshot', error);
    diagError('save.snapshot_failed', error);
  },
  snapshotMinMs: SNAPSHOT_MIN_MS,
  trailingMs: SAVE_TRAILING_MS,
  minIntervalMs: SAVE_MIN_INTERVAL_MS,
});

export function autosave(force = false) {
  return saveCoordinator.save(activeDoc, { force });
}

/** Save one specific document through the same queue and conflict rules. */
export function saveDoc(doc) {
  if (!doc) return true;
  return saveCoordinator.save(doc);
}

export function saveToast(ok) {
  if (ok) {
    toast(saveCoordinator.notice() || '已保存');
    return;
  }
  const { error } = saveCoordinator.status();
  const message = (error && error.message) || '保存失败，点击状态栏重试';
  toast(message);
}

// A gesture should be on disk within ~1 s, without writing on every stroke:
// first edit waits 300 ms; further edits are coalesced until the 1 s floor.
export function scheduleAutosave() {
  saveCoordinator.schedule();
}

export function cancelScheduledSave() {
  saveCoordinator.cancelScheduled();
}

/** Mirror a shell-initiated save state change into the coordinator. */
export function setSaveStatus(status) {
  saveCoordinator.setStatus(status);
}

export function afterEdit(structureChanged = false) {
  ui.dirty = true;
  const doc = activeDoc();
  if (doc) doc.dirty = true;
  if (structureChanged) refreshLayers();
  else refreshActiveThumbnail();
  // Palette edits (and undo/redo) are structural too; strokes skip this.
  if (structureChanged) refreshPalette();
  if (structureChanged) refreshTimeline();
  else refreshActiveFrameThumbnail();
  refreshCanvas();
  updateDirty();
  updateUndoButtons();
  updateTitle();
  updateStatus();
  syncTabState();
  scheduleAutosave();
}

function refreshDocumentUi() {
  syncOnion();
  pushSymmetry();
  state.imageData = null;
  updateSaveStatus();
  refreshLayers();
  refreshPalette();
  refreshTimeline();
  refreshCanvas();
  updateUndoButtons();
  updateDirty();
  updateTitle();
  updateStatus();
  refreshTabs();
}

/** Activate a freshly built Session in a new tab, or replace the active one. */
function adoptSession(
  session,
  { name = 'Untitled', dirty = false, mode = 'new', projectId = null, keepIdentity = false, newIdentity = false } = {}
) {
  if (mode === 'new' && state.docs.length >= MAX_DOCS) {
    toast(`最多同时打开 ${MAX_DOCS} 个文档`);
    return null;
  }
  // Identity lives in the document : an explicit id (local record
  // key) wins, then the file's id, then a fresh one. On replace, keep the
  // local id only when the incoming file is pre-v5 and carries none.
  let id = newIdentity ? null : projectId || session.project_id() || null;
  if (!newIdentity && keepIdentity && activeDoc() && !session.project_id()) {
    id = activeDoc().projectId || id;
  }
  if (!id) id = newProjectId();
  session.set_project_id(id);

  let doc;
  if (mode === 'replace' && activeDoc()) {
    doc = activeDoc();
    doc.session = session;
    doc.name = name;
    doc.projectId = id;
    doc.savedRevision = null;
    doc.dirty = dirty;
    doc.recordUpdatedAt = null;
    doc.lastSavedAt = 0;
    doc.view = null;
    activateDoc(doc, { fresh: true });
  } else {
    doc = createDoc(session, { name, dirty, projectId: id });
    activateDoc(doc, { fresh: true });
  }
  fitView();
  doc.view = captureView();
  saveCoordinator.resetSnapshotThrottle();
  saveCoordinator.setStatus({ status: 'idle', error: null });
  state.imageData = null;
  syncOnion();
  $('#doc-name').value = doc.name;
  refreshDocumentUi();
  return doc;
}

function applyNewBackgroundPreference(session) {
  // Web new documents default to a transparent canvas so the theme's checker
  // is actually visible; the setting can still choose opaque white.
  if (getJSON(PREF_KEYS.newBackground, 'transparent') !== 'white') {
    try { session.set_background_color(0); } catch { /* older wasm */ }
  }
}

export async function newDocument(width, height) {
  stopPlayback();
  let session;
  try {
    session = new Session(width, height);
  } catch (e) {
    toast(`无法创建 ${width}×${height}：${e.message || e}`);
    return;
  }
  state.clipboard = null;
  ui.fg = [0, 0, 0, 255];
  ui.bg = [255, 255, 255, 255];
  applyNewBackgroundPreference(session);
  adoptSession(session, { name: 'Untitled', mode: 'replace' });
}

export async function newTab(width = 64, height = 64) {
  stopPlayback();
  if (state.docs.length >= MAX_DOCS) {
    toast(`最多同时打开 ${MAX_DOCS} 个文档`);
    return;
  }
  let session;
  try {
    session = new Session(width, height);
  } catch (e) {
    toast(`无法创建 ${width}×${height}：${e.message || e}`);
    return;
  }
  state.clipboard = null;
  applyNewBackgroundPreference(session);
  adoptSession(session, { name: 'Untitled', mode: 'new' });
}

/** Copy the active project into a new tab with a fresh identity and history. */
export async function duplicateDocument() {
  if (!state.session) return;
  stopPlayback();
  try {
    const copy = Session.from_bytes(state.session.to_bytes());
    let name = `${currentName()} 副本`;
    if (new TextEncoder().encode(name).length > 200) name = '副本';
    copy.set_document_name(name);
    const doc = adoptSession(copy, { name, dirty: true, mode: 'new', newIdentity: true });
    if (!doc) {
      // MAX_DOCS refusal: adoptSession did not take ownership of the copy.
      copy.free();
      return;
    }
    const saved = await autosave();
    toast(saved ? `已复制为 ${name}` : `已复制为 ${name}（尚未保存）`);
  } catch (err) {
    toast(`复制失败：${err.message || err}`);
  }
}

export async function switchDoc(id) {
  const doc = state.docs.find((item) => item.id === id);
  if (!doc || doc.id === state.activeDocId) return;
  if (state.gesture) return;
  stopPlayback();
  ui.playTag = null;
  storeActiveView();
  if (!(await autosave())) {
    toast('保存失败，已取消切换');
    return;
  }
  activateDoc(doc);
  saveCoordinator.setStatus({ status: doc.dirty ? 'idle' : 'saved', error: null });
  refreshDocumentUi();
}

/**
 * Drop every open tab that belongs to `projectId` without saving it.
 * Deletion is about removing the record: autosaving first would recreate it.
 * The last tab is replaced by a clean, unsaved canvas so the editor keeps a
 * valid session (the app never runs with zero documents).
 */
function discardOpenProject(projectId) {
  if (!projectId) return;
  for (const doc of [...state.docs]) {
    if (doc.projectId !== projectId) continue;
    const wasActive = doc.id === state.activeDocId;
    const next = removeDoc(doc);
    if (next) {
      activateDoc(next);
      saveCoordinator.setStatus({ status: next.dirty ? 'idle' : 'saved', error: null });
      refreshDocumentUi();
    } else if (wasActive) {
      const session = new Session(64, 64);
      adoptSession(session, { name: 'Untitled', mode: 'new' });
    } else {
      refreshTabs();
    }
  }
}

/**
 * Delete the project behind the active document, with confirmation. Used by
 * the editor's More menu; the Home library has its own per-row delete.
 */
export async function deleteActiveProject() {
  const doc = activeDoc();
  const id = doc?.projectId;
  if (!id) {
    toast('当前工程尚未保存');
    return;
  }
  const name = doc.name || '未命名';
  openProjectActionDialog({
    title: '删除工程',
    message: `删除「${name}」的本地记录与快照，并关闭其标签；远端工程不受影响。`,
    confirmLabel: '删除',
    danger: true,
    onConfirm: async () => {
      // Let an in-flight save finish first: otherwise its IDB write can land
      // after removeProject and recreate the record we just deleted.
      cancelScheduledSave();
      await saveCoordinator.flush();
      await store.removeProject(id);
      // Snapshots are best-effort; a failure must not keep the tab open.
      try { await store.removeSnapshots(id); } catch { /* best-effort */ }
      forgetRecentProject(id);
      if (localStorage.getItem(LAST_PROJECT_KEY) === id) {
        localStorage.removeItem(LAST_PROJECT_KEY);
      }
      clearDraftForProject(id);
      discardOpenProject(id);
      toast('已删除本地工程');
      await openProjectsDialog({ home: true });
    },
  });
}

export async function closeDoc(id) {
  const doc = state.docs.find((item) => item.id === id);
  if (!doc) return;
  if (state.docs.length === 1) {
    toast('至少保留一个文档');
    return;
  }
  if (doc.id === state.activeDocId) {
    if (state.gesture) return;
    stopPlayback();
    ui.playTag = null;
    storeActiveView();
    if (!(await autosave())) {
      toast('保存失败，已取消关闭');
      return;
    }
  } else if (doc.dirty && !(await saveDoc(doc))) {
    // A background tab can still hold edits the autosave debounce has not
    // written yet (a new tab opened inside that window, for example). Save
    // the tab's own document before removing it instead of dropping the work.
    toast('保存失败，已取消关闭');
    return;
  }
  const next = removeDoc(doc);
  if (next) {
    activateDoc(next);
    saveCoordinator.setStatus({ status: next.dirty ? 'idle' : 'saved', error: null });
    refreshDocumentUi();
  } else {
    refreshTabs();
  }
}

/**
 * e2e hook: hold the next save between byte capture and the IndexedDB write,
 * so a test can rename while that save is in flight.
 */
export function holdNextSaveForTest(ms) {
  saveCoordinator.holdNextForTest(ms);
}

/**
 * Rename one open document (active or background). Returns false when the
 * name was rejected so callers do not report success.
 */
export function renameDoc(doc, name) {
  if (!doc) return false;
  const isActive = doc === activeDoc();
  const next = (name || '').trim() || 'Untitled';
  if (new TextEncoder().encode(next).length > 200) {
    toast('名称过长（最多约 60 个汉字）');
    if (isActive) $('#doc-name').value = doc.name;
    return false;
  }
  const beforeRevision = doc.session.revision();
  try {
    doc.session.set_document_name(next);
  } catch (e) {
    // Invalid names keep the previous one; the input mirrors it again.
    toast(e.message || String(e));
    if (isActive) $('#doc-name').value = doc.name;
    return false;
  }
  // Compare the manifest name (revision), not just the display name: an
  // imported file can show a name that the session has not stored yet.
  const contentRenamed = doc.session.revision() !== beforeRevision;
  const recordRenamed = next !== doc.name;
  if (!contentRenamed && !recordRenamed) {
    // Same name: do not queue a write or push just because `change` fired.
    if (isActive) $('#doc-name').value = doc.name;
    return true;
  }
  doc.name = next;
  doc.dirty = true;
  if (isActive) {
    ui.dirty = true;
    $('#doc-name').value = doc.name;
    syncTabState();
    updateDirty();
    updateSaveStatus();
    scheduleAutosave();
  } else {
    refreshTabs();
  }
  return true;
}

export function renameActiveDoc(name) {
  return renameDoc(activeDoc(), name);
}

/** Keep the active tab and close the rest (debug/e2e helper; dirty tabs save first). */
export async function closeOtherTabs() {
  const keep = state.activeDocId;
  for (const doc of [...state.docs]) {
    if (doc.id !== keep) await closeDoc(doc.id);
  }
}

/** Why replacing the active session now would lose work, or null when safe. */
function replaceBlockReason({ allowDirty = false } = {}) {
  if (state.gesture) return '正在绘制';
  if (state.saveStatus?.status === 'saving') return '正在保存';
  if (allowDirty) return null;
  const doc = activeDoc();
  if ((doc && doc.dirty) || ui.dirty) return '有未保存改动';
  return null;
}

export async function openBytes(
  bytes,
  name,
  {
    mode = 'new',
    projectId = null,
    keepIdentity = false,
    newIdentity = false,
    allowDirty = false,
  } = {}
) {
  await init();
  if (mode === 'replace') {
    const reason = replaceBlockReason({ allowDirty });
    if (reason) {
      toast(`已取消替换：${reason}`);
      return false;
    }
  }
  stopPlayback();
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    toast(`打开失败：${e.message || e}`);
    return false;
  }
  state.clipboard = null;
  const adopted = adoptSession(session, {
    name: name || 'Untitled',
    mode,
    projectId,
    keepIdentity,
    newIdentity,
  });
  if (!adopted) session.free();
  return !!adopted;
}

function download(bytes, filename, type) {
  return saveBytes(bytes, filename, type);
}

function isPngBytes(bytes) {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  );
}

function isAsepriteBytes(bytes) {
  return (
    bytes.length >= 128 &&
    bytes[4] === 0xe0 && bytes[5] === 0xa5
  );
}

/** Import `.aseprite` bytes as a saved, independent project in a new tab. */
export async function importAsepriteBytes(bytes, fileName) {
  if (state.docs.length >= MAX_DOCS) {
    throw new Error(`最多同时打开 ${MAX_DOCS} 个文档`);
  }
  if (state.session) {
    storeActiveView();
    if (!(await autosave())) throw new Error('保存失败，已取消导入');
  }
  const result = await importAsepriteProject(bytes, fileName, {
    listProjects: () => store.listProjects(),
    openDocuments: () => state.docs,
    createSession: (source, name) => Session.from_aseprite(source, name),
    createProjectId: () => createProjectUuid(),
    createProject: (id, name, projectBytes) =>
      store.createProject(id, name, projectBytes),
    removeProject: (id) => store.removeProject(id),
    openSession: (session, metadata) => {
      stopPlayback();
      const previous = activeDoc();
      storeActiveView();
      const doc = adoptSession(session, {
        name: metadata.name,
        mode: 'new',
        projectId: metadata.projectId,
      });
      if (!doc) return null;
      try {
        doc.savedRevision = metadata.savedRevision;
        doc.dirty = false;
        doc.recordUpdatedAt = metadata.updatedAt;
        doc.lastSavedAt = metadata.updatedAt;
        mirrorDoc(doc);
        saveCoordinator.setStatus({ status: 'saved', error: null });
        markRecentProject(doc.projectId);
        try { localStorage.setItem(LAST_PROJECT_KEY, doc.projectId); } catch { /* ignore */ }
        updateDirty();
        updateSaveStatus();
        refreshTabs();
        return doc;
      } catch (error) {
        removeDoc(doc);
        if (previous && state.docs.includes(previous)) {
          activateDoc(previous);
          saveCoordinator.setStatus({ status: previous.dirty ? 'idle' : 'saved', error: null });
          refreshDocumentUi();
        } else {
          refreshTabs();
        }
        throw error;
      }
    },
  });
  state.clipboard = null;
  return result;
}

// An import that started on the settings page ends there: the settings
// dialog stays open instead of dropping the user into the editor.
let keepSettingsOnImport = false;

export function setImportKeepsSettings(value) {
  keepSettingsOnImport = Boolean(value);
}

function closeImportDialogs() {
  const projects = $('#projects-dialog');
  if (projects) projects.hidden = true;
  const settings = $('#settings-dialog');
  if (settings && !keepSettingsOnImport) settings.hidden = true;
  const chooser = $('#import-dialog');
  if (chooser) chooser.hidden = true;
}

export async function openFile(file) {
  // Flush pending edits before the session is replaced.
  if (state.session && !(await autosave())) {
    toast('保存失败，已取消打开');
    return;
  }
  if (file.size > 288 * 1024 * 1024) {
    toast('文件过大（超过 288 MiB）');
    return;
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  // iOS may hand back a PNG without a .png suffix (or with an uppercase one);
  // classify by content so a valid PNG never falls through to the project path.
  const png = isPngBytes(buf);

  if (png) {
    if (file.size > 8 * 1024 * 1024) {
      toast('PNG 过大（超过 8 MiB）');
      return;
    }
    let choice = null;
    if (getString(PREF_KEYS.lossAck, '') !== '1') {
      choice = await showLossDialog('import-png', { allowSkip: true });
      if (!choice.ok) return;
    }
    const name = file.name.replace(/\.(png|jpe?g|heic|webp)$/i, '');
    stopPlayback();
    let session;
    try {
      session = Session.from_png(buf, name);
    } catch (e) {
      toast(`无法导入 PNG：${e.message || e}`);
      return;
    }
    if (choice?.skip) {
      try {
        setString(PREF_KEYS.lossAck, '1');
      } catch { /* ignore */ }
    }
    state.clipboard = null;
    const doc = adoptSession(session, { name: name || 'import', dirty: true });
    if (!doc) {
      // MAX_DOCS refusal: adoptSession did not take ownership of the session.
      session.free();
      return;
    }
    ui.dirty = true;
    doc.dirty = true;
    updateDirty();
    updateTitle();
    const ok = await autosave();
    closeImportDialogs();
    toast(ok ? '已导入 PNG（新标签，单图层）' : '已导入，但保存到本机失败');
    if (ok) {
      showSaveNotice(`已导入 PNG：${state.cw}×${state.ch}，单图层；当前标签保持不变`);
    }
    return;
  }

  if (/\.aseprite$/i.test(file.name) || isAsepriteBytes(buf)) {
    let result;
    try {
      result = await importAsepriteBytes(buf, file.name);
    } catch (e) {
      toast(`无法导入 Aseprite：${formatAsepriteError(e)}`);
      return null;
    }
    closeImportDialogs();
    await showAsepriteReport(result);
    toast('已导入 Aseprite 工程（新标签）');
    return result;
  }

  if ((file.type || '').startsWith('image/') || /\.png$/i.test(file.name)) {
    toast('无法导入 PNG：文件损坏或不是有效的 PNG');
    return;
  }

  if (isZipBytes(buf) && isBackupArchive(buf)) {
    let archive;
    try {
      archive = parseBackupArchive(buf);
    } catch (e) {
      toast(`无法导入备份：${e.message || e}`);
      return;
    }
    if (!archive) {
      toast('无法导入备份：缺少备份清单');
      return;
    }
    await importBackupProjects(archive);
    return;
  }

  // Android browsers may save an unknown extension as `<name>.pxproj.zip`.
  const name = file.name.replace(/\.pxproj(\.zip)?$/i, '');
  // File import is an independent copy: never reuse the file's projectId and
  // never overwrite an existing local record .
  if (!(await openBytes(buf, name, { newIdentity: true }))) return;
  const doc = activeDoc();
  doc.recordUpdatedAt = null;
  // The record does not exist until the forced save lands: keep the doc dirty
  // so a failed write is retried by close/switch instead of looking saved.
  doc.dirty = true;
  mirrorDoc(doc);
  updateDirty();
  closeImportDialogs();
  const ok = await autosave(true);
  updateSaveStatus();
  toast(ok ? '已导入工程' : '已导入，但保存到本机失败');
}

/**
 * Import a project downloaded from `projects/` .
 *
 * Reuses the file's `projectId`; if that project is already open (or already
 * has a local record), activate it instead of duplicating/overwriting. On a
 * fresh import, seed the sync state so the next push is a no-op.
 */
export async function importRemoteProject({ bytes, key, sha, hash, backendId }) {
  // Decode once: the Session built here is handed to `adoptSession` on the
  // fresh-import path (a legal 2 MiB file can decode to hundreds of MiB).
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    diagError('import.failed', e, { enums: { source: 'remote' }, nums: { bytes: bytes ? bytes.length : 0 } });
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  const id = session.project_id();

  if (id) {
    const open = state.docs.find((doc) => doc.projectId === id);
    if (open) {
      session.free();
      await switchDoc(open.id);
      toast('该工程已打开');
      return open;
    }
    let rec;
    try {
      rec = await store.loadProject(id);
    } catch (e) {
      // An unreadable record must not be treated as absent: the forced save
      // below would skip conflict detection and overwrite it.
      session.free();
      toast(`无法检查本地工程：${e.message || e}`);
      return null;
    }
    if (rec) {
      session.free();
      await openStoredProject(id);
      const opened = activeDoc();
      if (opened && opened.projectId === id) {
        toast('已打开本地工程；如需云端版本请用「立即同步」');
        return opened;
      }
      toast('无法打开本地工程');
      return null;
    }
  }

  let doc;
  try {
    doc = adoptSession(session, { name: key || 'cloud', mode: 'new' });
  } catch (e) {
    session.free();
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  if (!doc) {
    // MAX_DOCS refusal: adoptSession did not take ownership of the session.
    session.free();
    return null;
  }

  // The manifest name is part of the content hash and later exports; keep it
  // (fall back to the remote key only when the file has no usable name).
  const manifestName = doc.session.document_name();
  const chosen = manifestName && manifestName.trim() ? manifestName : key || doc.name;
  if (chosen !== manifestName) {
    try {
      doc.session.set_document_name(chosen);
    } catch { /* keep the manifest name */ }
  }
  doc.name = doc.session.document_name();
  doc.recordUpdatedAt = null;
  // Save first: only seed the sync baseline and mark the doc clean after the
  // local record actually exists (a failed write must stay dirty and unsynced).
  doc.dirty = true;
  mirrorDoc(doc);
  refreshTabs();
  updateDirty();
  updateSaveStatus();
  const savedId = doc.projectId;
  const ok = await autosave(true);
  if (!ok) {
    // The tab stays open with dirty=true and the error save state; reopening
    // the same remote would hit the already-open branch, so the caller tells
    // the user to retry saving instead of reporting a failed import.
    updateDirty();
    updateSaveStatus();
    return null;
  }
  // The save coordinator owns savedRevision/dirty; only refresh the mirror.
  mirrorDoc(doc);
  updateDirty();
  updateSaveStatus();

  // Seed the baseline after the save succeeded; keeping the actual remote key
  // prevents a pre-v5 file from being replaced by a new one. A save conflict
  // turns this tab into a conflict copy under a new id, so skip that case.
  if (doc.projectId === savedId) {
    const seeded = markRemoteAdopted(doc.projectId, doc.name, key, sha, hash, undefined, backendId);
    if (!seeded) toast('同步基线未保存；下次推送可能新建云端文件');
  }
  return doc;
}

/**
 * Number of local project records.
 * The metadata store answers this without reading a single project byte, so
 * the settings page can show the library size cheaply.
 */
export async function countLibraryProjects() {
  const records = await store.listProjects();
  return records.length;
}

/**
 * Every local project record with its content hash.
 * The record id is the project id the sync layer uses, so the whole library
 * can be planned without opening a document.
 */
export async function listLibraryProjects() {
  const records = await store.listProjects();
  const out = [];
  for (const rec of records) {
    let full = null;
    try {
      full = await store.loadProject(rec.id);
    } catch {
      // One unreadable record must not hide the rest of the library.
      continue;
    }
    if (!full || !full.bytes) continue;
    const bytes = full.bytes instanceof Uint8Array ? full.bytes : new Uint8Array(full.bytes);
    out.push({
      projectId: rec.id,
      name: full.name || rec.name || '',
      bytes,
      hash: await hashBytes(bytes),
      updatedAt: full.updatedAt || rec.updatedAt || 0,
    });
  }
  return out;
}

/**
 * Write remote bytes into an existing local record.
 * The write is conditional on the record's timestamp: another tab that
 * changed the project in the meantime wins, and the sync reports the project
 * as skipped instead of overwriting newer local work.
 */
/** Core project-id rule (matches sync/core.js PROJECT_ID_RE). */
function isProjectId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** Manifest project id inside `.pxproj` bytes, or null when unreadable. */
export function peekRemoteProjectId(bytes) {
  let probe = null;
  try {
    probe = Session.from_bytes(bytes);
    return probe.project_id() || null;
  } catch {
    return null;
  } finally {
    try { probe?.free?.(); } catch { /* best effort */ }
  }
}

/** True when the local library already has a record under `projectId` (or it is unreadable). */
export async function hasLocalProjectRecord(projectId) {
  try {
    return Boolean(await store.loadProject(projectId));
  } catch {
    // An unreadable record must not be treated as absent.
    return true;
  }
}

export async function applyRemoteToLibrary({ projectId, name, bytes }) {
  const rec = await store.loadProject(projectId).catch(() => null);
  if (!rec) return false;
  // Never replace a working record with bytes the editor cannot open: the
  // baseline would advance and the damaged copy would stick until repair.
  let probe = null;
  try {
    probe = Session.from_bytes(bytes);
  } catch {
    return false;
  } finally {
    try { probe?.free?.(); } catch { /* best effort for rejected bytes */ }
  }
  try {
    await store.saveProject(projectId, name || rec.name, bytes, rec.updatedAt, rec.thumbnail || null, null);
    return true;
  } catch (error) {
    if (error && error.conflict) return false;
    throw error;
  }
}

/**
 * Import a cloud project into the local library as a new record.
 * The file's own project id is authoritative; a record with that id already
 * in the library is never overwritten, so a cloud copy can never replace
 * local work.
 */
export async function importRemoteToLibrary({ bytes, key, sha, hash, backendId }) {
  let session;
  try {
    session = Session.from_bytes(bytes);
  } catch (e) {
    toast(`云端工程无法打开：${e.message || e}`);
    return null;
  }
  let payload = bytes;
  try {
    const manifestId = session.project_id();
    const manifestName = session.document_name();
    if (manifestId && !isProjectId(manifestId)) {
      toast('云端工程标识非法，未导入');
      return null;
    }
    // Pre-v5 files carry no id: keep the remote key when it is already a valid
    // id, otherwise mint a fresh one (the baseline still records the remote key).
    const projectId = manifestId || (isProjectId(key) ? key : createProjectUuid());
    if (!projectId) {
      toast('云端工程缺少标识，未导入');
      return null;
    }
    const existing = await store.loadProject(projectId).catch(() => null);
    if (existing) {
      toast('云端工程已在本机，未覆盖');
      return null;
    }
    // A pre-v5 file carries no project id: stamp the record key into the
    // payload so the next sync recognises the same project.
    if (!manifestId) {
      try {
        session.set_project_id(projectId);
        payload = session.to_bytes();
      } catch { /* keep the original bytes */ }
    }
    const name = manifestName && manifestName.trim() ? manifestName : (key || 'cloud');
    await store.createProject(projectId, name, payload, null);
    // Seed the baseline before the next run: without it the project would be
    // uploaded a second time under a second remote key. A remote key outside
    // the project-id rule cannot be addressed by the planner, so never point
    // a baseline at it: the next sync uploads the record under its own id.
    if (isProjectId(key)) {
      const seeded = markRemoteAdopted(projectId, name, key, sha, hash, undefined, backendId);
      if (!seeded) toast('同步基线未保存；下次同步可能新建云端文件');
    } else {
      toast('云端文件名不符合工程 id 规则：已导入本机，下次同步将上传为新工程');
    }
    return { projectId, name };
  } catch (error) {
    if (error && error.conflict) {
      toast('云端工程已在本机，未覆盖');
      return null;
    }
    toast(`导入云端工程失败：${error.message || error}`);
    return null;
  } finally {
    session.free();
  }
}

export async function openStoredProject(id) {
  await startupSessionGate;
  // Already open: activate instead of duplicating the tab.
  const existing = state.docs.find((doc) => doc.projectId === id);
  if (existing) {
    await switchDoc(existing.id);
    markRecentProject(id);
    return;
  }
  let rec = null;
  try {
    rec = await store.loadProject(id);
  } catch (e) {
    toast(`读取失败：${e.message || e}`);
    return;
  }
  if (!rec) {
    toast('工程不存在');
    return;
  }
  if (!(await openBytes(rec.bytes, rec.name, { mode: 'new', projectId: rec.id }))) return;
  const doc = activeDoc();
  doc.projectId = rec.id;
  doc.savedRevision = doc.session.revision();
  doc.dirty = false;
  doc.recordUpdatedAt = rec.updatedAt || null;
  doc.lastSavedAt = rec.updatedAt || 0;
  mirrorDoc(doc);
  state.lastLoadedAt = rec.updatedAt || 0;
  saveCoordinator.setStatus({ status: 'saved', error: null });
  try {
    localStorage.setItem(LAST_PROJECT_KEY, rec.id);
  } catch { /* ignore */ }
  markRecentProject(rec.id);
  updateDirty();
  updateSaveStatus();
  refreshTabs();
  toast(`已打开「${rec.name || '未命名'}」`);
}

// On narrow Home the bottom capsule sits above the dialog in the stacking
// order, so a card menu opened near the bottom would be covered by it. The
// open menu is temporarily portalled to <body> and positioned fixed above the
// capsule; closing restores it to its card wrapper.
let floatingProjectMenu = null;

function detachProjectMenu(menu) {
  const wrap = projectMenuWrapOf(menu);
  if (!wrap || !wrap.classList.contains('project-menu-wrap')) return;
  floatingProjectMenu = { menu, wrap };
  if (menu.parentElement !== document.body) document.body.appendChild(menu);
  menu.classList.add('is-fixed');
}

function restoreProjectMenu(menu) {
  if (floatingProjectMenu?.menu !== menu) return;
  const { wrap } = floatingProjectMenu;
  floatingProjectMenu = null;
  menu.classList.remove('is-fixed');
  menu.style.left = '';
  menu.style.top = '';
  menu.style.maxHeight = '';
  wrap.appendChild(menu);
}

function projectMenuWrapOf(menu) {
  return floatingProjectMenu?.menu === menu ? floatingProjectMenu.wrap : menu.parentElement;
}

function closeProjectMenus() {
  document.querySelectorAll('.project-menu').forEach((menu) => {
    const wrap = projectMenuWrapOf(menu);
    restoreProjectMenu(menu);
    menu.hidden = true;
    wrap?.querySelector('.project-menu-btn')?.setAttribute('aria-expanded', 'false');
  });
}

let projectMenuDismissBound = false;
function bindProjectMenuDismiss() {
  if (projectMenuDismissBound) return;
  projectMenuDismissBound = true;
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest('.project-menu-wrap') || event.target.closest('.project-menu')) return;
    closeProjectMenus();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openMenu = [...document.querySelectorAll('.project-menu')]
      .find((menu) => !menu.hidden);
    if (!openMenu) return;
    const wrap = projectMenuWrapOf(openMenu);
    const active = document.activeElement;
    const inside = active instanceof Element && Boolean(wrap?.contains(active));
    const trigger = wrap?.querySelector('.project-menu-btn');
    closeProjectMenus();
    if (!inside) return;
    event.preventDefault();
    event.stopPropagation();
    trigger?.focus({ preventScroll: true });
  }, true);
  document.addEventListener('scroll', (event) => {
    if (!floatingProjectMenu) return;
    const { menu, wrap } = floatingProjectMenu;
    if (event.target instanceof Element && event.target.closest('.project-menu')) return;
    const rect = wrap.getBoundingClientRect();
    if (!wrap.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
      closeProjectMenus();
      return;
    }
    placeProjectMenu(menu);
  }, true);
  window.addEventListener('resize', () => {
    if (floatingProjectMenu) closeProjectMenus();
  });
}

let projectActionHandler = null;
let pendingActionConfirm = null;

function settleActionConfirm(result) {
  const resolve = pendingActionConfirm;
  pendingActionConfirm = null;
  if (resolve) resolve(result);
}

function closeProjectActionDialog() {
  $('#project-action-dialog').hidden = true;
  projectActionHandler = null;
  settleActionConfirm(false);
}

/** Promise-based confirm using the shared project action dialog (HostPort.confirm). */
export function confirmAction({ title, message = '', confirmLabel = '确定', danger = false }) {
  return new Promise((resolve) => {
    if (pendingActionConfirm) {
      const prev = pendingActionConfirm;
      pendingActionConfirm = null;
      prev(false);
    }
    pendingActionConfirm = resolve;
    openProjectActionDialog({
      title,
      message,
      name: null,
      confirmLabel,
      danger,
      onConfirm: async () => {
        if (pendingActionConfirm === resolve) {
          pendingActionConfirm = null;
          resolve(true);
        }
      },
    });
  });
}

function openProjectActionDialog({
  title,
  message,
  name = null,
  confirmLabel = '确定',
  danger = false,
  onConfirm,
}) {
  $('#project-action-title').textContent = title;
  $('#project-action-message').textContent = message || '';
  $('#project-action-name-row').hidden = name === null;
  $('#project-action-name').value = name || '';
  const ok = $('#project-action-ok');
  ok.textContent = confirmLabel;
  ok.classList.toggle('danger', danger);
  projectActionHandler = onConfirm;
  const actionDialog = $('#project-action-dialog');
  actionDialog._pendingOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  actionDialog.hidden = false;
  if (name !== null) {
    $('#project-action-name').focus();
    $('#project-action-name').select();
  } else {
    ok.focus();
  }
}

/** Bind the shared project action dialog once. */
(function wireProjectActionDialog() {
  const dialog = $('#project-action-dialog');
  if (!dialog) return;
  $('#project-action-cancel').onclick = closeProjectActionDialog;
  $('#project-action-ok').onclick = async () => {
    const handler = projectActionHandler;
    if (!handler) return;
    const name = $('#project-action-name-row').hidden
      ? null
      : $('#project-action-name').value.trim();
    if (name !== null && !name) {
      toast('名称不能为空');
      return;
    }
    try {
      await handler(name);
      closeProjectActionDialog();
    } catch (e) {
      toast(e.message || String(e));
    }
  };
  dialog.addEventListener('pointerdown', (event) => {
    if (event.target === dialog) closeProjectActionDialog();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || dialog.hidden) return;
    closeProjectActionDialog();
    event.preventDefault();
    event.stopPropagation();
  }, true);
})();

let projectsHomeMode = false;
let startupSessionGate = Promise.resolve();
let projectsCache = null;
let projectsSort = { key: 'edit', dir: 'desc' };
let projectsFolder = 'all';
let projectsSearch = '';
let projectsPickOn = false;
const projectsPick = new Set();
let homeLibraryWired = false;
let homeLibraryDismissBound = false;
let categoriesCache = null;
let libraryMetaCache = null;
let moveDialogIds = [];
let libraryMenuKey = '';

// Display order in the sort menu: name first, then creation and edit time.
// Each key has its own two directions; `desc` is "newest first" for times.
const LIB_SORTS = {
  name: { label: '名称', icon: 'type', dirs: { asc: 'A→Z', desc: 'Z→A' } },
  created: { label: '创建时间', icon: 'clock', dirs: { desc: '新→旧', asc: '旧→新' } },
  edit: { label: '编辑时间', icon: 'pencil', dirs: { desc: '新→旧', asc: '旧→新' } },
};
const LIB_SORT_DEFAULT = { key: 'edit', dir: 'desc' };
const HOME_B4_QUERY = '(min-width: 1440px)';
let homeSelectedId = null;
// v1 stored a bare key; map old favourites onto the closest new pair.
const LIB_SORT_LEGACY = {
  edit: { key: 'edit', dir: 'desc' },
  name: { key: 'name', dir: 'asc' },
  size: { key: 'edit', dir: 'desc' },
};
const DEFAULT_CATEGORY_ID = 'inbox';
const LIB_MENU_TRIGGERS = '#libMore,#libSort';

function libEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function parseLibrarySort(value) {
  const text = String(value || '');
  if (Object.hasOwn(LIB_SORT_LEGACY, text)) return { ...LIB_SORT_LEGACY[text] };
  const [key, dir] = text.split(':');
  if (Object.hasOwn(LIB_SORTS, key) && Object.hasOwn(LIB_SORTS[key].dirs, dir)) return { key, dir };
  return null;
}

function readLibrarySort() {
  return parseLibrarySort(getString(PREF_KEYS.librarySort, '')) || { ...LIB_SORT_DEFAULT };
}

function librarySortText(sort = projectsSort) {
  const spec = LIB_SORTS[sort.key] || LIB_SORTS.edit;
  const dir = spec.dirs[sort.dir] ? sort.dir : 'desc';
  return `${spec.label} ${spec.dirs[dir]}`;
}

function loadCategories() {
  if (categoriesCache) return categoriesCache;
  const raw = getJSON(PREF_KEYS.libraryCategories, null);
  const list = [];
  const seenIds = new Set();
  const seenNames = new Set();
  const add = (item) => {
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string') return;
    const id = item.id.trim();
    const name = item.name.trim();
    if (!id || !name || seenIds.has(id) || seenNames.has(name)) return;
    seenIds.add(id);
    seenNames.add(name);
    const updatedAt = Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0
      ? Math.floor(Number(item.updatedAt))
      : 0;
    list.push({ id, name, updatedAt });
  };
  if (Array.isArray(raw)) {
    raw.forEach((item) => {
      if (item && item.id !== 'all' && item.id !== 'archive' && item.id !== 'new') add(item);
    });
  }
  if (!list.some((item) => item.id === DEFAULT_CATEGORY_ID)) {
    list.unshift({ id: DEFAULT_CATEGORY_ID, name: '未分类', updatedAt: 0 });
  }
  const inbox = list.find((item) => item.id === DEFAULT_CATEGORY_ID);
  if (inbox) inbox.name = '未分类';
  categoriesCache = list;
  return list;
}

function scheduleLibraryMetaSync() {
  scheduleLibraryMetaPush(() => getLibraryMetaSnapshot(), {
    onResult: (out) => {
      if (out && out.merged) applySyncedLibraryMeta(out.merged);
    },
  });
}

function saveCategories() {
  setJSON(PREF_KEYS.libraryCategories, loadCategories());
  scheduleLibraryMetaSync();
}

export function getLibraryMetaSnapshot() {
  const projects = {};
  for (const [id, raw] of Object.entries(loadLibraryMeta())) {
    if (!raw || typeof raw !== 'object') continue;
    projects[id] = {
      category: raw.category,
      archived: Boolean(raw.archived),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Math.floor(Number(raw.updatedAt)) : 0,
    };
  }
  return normalizeLibraryMeta({ categories: loadCategories(), projects });
}

/** Apply the merged organization snapshot returned by a sync run. */
export function applySyncedLibraryMeta(merged) {
  const normalized = normalizeLibraryMeta(merged);
  const nextCategories = normalized.categories.map((item) => ({ ...item }));
  const nextMeta = {};
  for (const [id, entry] of Object.entries(normalized.projects)) nextMeta[id] = { ...entry };
  const prevCategories = getJSON(PREF_KEYS.libraryCategories, null);
  const prevMeta = getJSON(PREF_KEYS.libraryMeta, null);
  const savedCategories = setJSON(PREF_KEYS.libraryCategories, nextCategories);
  const savedMeta = savedCategories && setJSON(PREF_KEYS.libraryMeta, nextMeta);
  if (!savedCategories || !savedMeta) {
    // Roll back the half-written pair (including "key did not exist before");
    // caches still hold the previous state.
    if (prevCategories !== null) setJSON(PREF_KEYS.libraryCategories, prevCategories);
    else removePref(PREF_KEYS.libraryCategories);
    if (prevMeta !== null) setJSON(PREF_KEYS.libraryMeta, prevMeta);
    else removePref(PREF_KEYS.libraryMeta);
    return false;
  }
  categoriesCache = nextCategories;
  libraryMetaCache = nextMeta;
  return true;
}

function loadLibraryMeta() {
  if (libraryMetaCache) return libraryMetaCache;
  const raw = getJSON(PREF_KEYS.libraryMeta, null);
  libraryMetaCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
  return libraryMetaCache;
}

function saveLibraryMeta() {
  setJSON(PREF_KEYS.libraryMeta, loadLibraryMeta());
}

function categoryExists(id) {
  return loadCategories().some((item) => item.id === id);
}

function categoryName(id) {
  return (loadCategories().find((item) => item.id === id) || { name: '未分类' }).name;
}

function getProjectLibraryMeta(id) {
  const map = loadLibraryMeta();
  const raw = map[id] && typeof map[id] === 'object' ? map[id] : {};
  return {
    category: categoryExists(raw.category) ? raw.category : DEFAULT_CATEGORY_ID,
    archived: Boolean(raw.archived),
  };
}

function setProjectLibraryMeta(id, patch) {
  if (!id) return;
  const map = loadLibraryMeta();
  const prev = getProjectLibraryMeta(id);
  const prevStamp = Number.isFinite(Number(map[id]?.updatedAt)) ? Number(map[id].updatedAt) : 0;
  const next = { ...prev, ...patch };
  if (!categoryExists(next.category)) next.category = DEFAULT_CATEGORY_ID;
  next.archived = Boolean(next.archived);
  map[id] = {
    category: next.category,
    archived: next.archived,
    updatedAt: Math.max(Date.now(), prevStamp + 1),
  };
  saveLibraryMeta();
  scheduleLibraryMetaSync();
}

function cleanupProjectLibraryMeta(id) {
  const map = loadLibraryMeta();
  if (Object.hasOwn(map, id)) {
    delete map[id];
    saveLibraryMeta();
  }
}

function newCategoryId() {
  return `cat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

async function ensureProjectStats(rec) {
  if (!rec || !rec.id) return;
  if (rec.width > 0 && rec.height > 0 && rec.frameCount > 0 && Array.isArray(rec.palette)) return;
  try {
    await init();
    const full = await store.loadProject(rec.id);
    if (!full || !full.bytes) return;
    let session = null;
    try {
      session = Session.from_bytes(full.bytes);
      const stats = sessionStats(session);
      if (!stats || !(stats.width > 0) || !(stats.height > 0)) return;
      rec.width = stats.width;
      rec.height = stats.height;
      rec.frameCount = stats.frameCount;
      rec.palette = stats.palette || [];
      await store.updateProjectMeta(rec.id, stats);
    } finally {
      if (session) session.free();
    }
  } catch {
    // Derived metadata is best-effort; the project still opens without it.
  }
}

function agoText(ms) {
  const now = Date.now();
  const diff = Math.max(0, now - ms);
  const min = 60 * 1000;
  const hour = 60 * min;
  const day = 24 * hour;
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff < min) return '刚刚';
  if (diff < hour) return `${Math.max(1, Math.round(diff / min))} 分钟前`;
  const today = new Date(now);
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(today, d)) return `今天 ${hm}`;
  const y = new Date(now - day);
  if (sameDay(y, d)) return `昨天 ${hm}`;
  if (diff < 7 * day) return `周${'日一二三四五六'[d.getDay()]} ${hm}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function projectDisplayName(rec) {
  return rec.name || '未命名';
}

function projectSpecText(rec, category) {
  const dims = rec.width > 0 && rec.height > 0 ? `${rec.width} × ${rec.height}` : '';
  const frames = rec.frameCount > 0 ? `${rec.frameCount} 帧` : '';
  return [category, dims, frames, formatBytes(rec.size)].filter(Boolean).join(' · ');
}

function filteredLibraryItems() {
  const projects = projectsCache || [];
  const q = projectsSearch.trim().toLowerCase();
  const qCompact = q.replace(/\s+/g, '');
  const items = [];
  for (const rec of projects) {
    const meta = getProjectLibraryMeta(rec.id);
    if (projectsFolder === 'archive') {
      if (!meta.archived) continue;
    } else {
      if (meta.archived) continue;
      if (projectsFolder !== 'all' && meta.category !== projectsFolder) continue;
    }
    if (q) {
      const names = `${projectDisplayName(rec)} ${categoryName(meta.category)} ${projectSpecText(rec, '')}`.toLowerCase();
      const compact = names.replace(/\s+/g, '').replace(/[×x]/g, 'x');
      const qCompactX = qCompact.replace(/[×x]/g, 'x');
      if (!names.includes(q) && !compact.includes(qCompactX)) continue;
    }
    items.push({ rec, meta });
  }
  const { key, dir } = projectsSort;
  const sign = dir === 'asc' ? 1 : -1;
  items.sort((a, b) => {
    // Name ties (and equal timestamps) fall back to newest edit first so the
    // order stays stable and predictable.
    const fresh = (b.rec.updatedAt || 0) - (a.rec.updatedAt || 0);
    if (key === 'name') {
      return sign * projectDisplayName(a.rec).localeCompare(projectDisplayName(b.rec), 'zh-Hans-CN')
        || fresh
        || a.rec.id.localeCompare(b.rec.id);
    }
    const field = key === 'created' ? 'createdAt' : 'updatedAt';
    const av = a.rec[field] || a.rec.updatedAt || 0;
    const bv = b.rec[field] || b.rec.updatedAt || 0;
    return sign * (av - bv) || fresh || a.rec.id.localeCompare(b.rec.id);
  });
  return items;
}

function libraryTitle() {
  // The heading names the library, not the selected chip: tag selection is
  // carried by the highlighted chip so the title never jumps on click.
  if (projectsPickOn) return `已选 ${projectsPick.size}`;
  return '全部工程';
}

function syncHomeSearchClear() {
  const input = $('#home-search');
  const label = document.querySelector('.home-search');
  if (label) label.classList.toggle('has-val', Boolean(input && input.value));
}

function homePreviewAllowed() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia(HOME_B4_QUERY).matches;
}

function homePreviewOpenPreference() {
  const saved = getString(PREF_KEYS.libraryPreview, '');
  if (saved === '1') return true;
  if (saved === '0') return false;
  return typeof window !== 'undefined' && window.innerWidth >= 1600;
}

function homePreviewVisible() {
  return homePreviewAllowed() && homePreviewOpenPreference();
}

function syncHomePreview() {
  const dialog = $('#projects-dialog');
  if (dialog) dialog.dataset.preview = homePreviewVisible() ? '1' : '0';
  const btn = $('#home-preview-toggle');
  if (btn) {
    const open = homePreviewOpenPreference();
    btn.setAttribute('aria-pressed', String(open));
    btn.title = open ? '隐藏预览栏' : '显示预览栏';
    btn.setAttribute('aria-label', btn.title);
  }
}

function setHomePreview(open) {
  setString(PREF_KEYS.libraryPreview, open ? '1' : '0');
  syncHomePreview();
  paintHomeLibrary();
}

function renderHomeSidebar() {
  const main = $('#home-nav-main');
  if (!main) return;
  const projects = projectsCache || [];
  let alive = 0;
  let archived = 0;
  let totalBytes = 0;
  const categories = loadCategories();
  const counts = new Map([[DEFAULT_CATEGORY_ID, 0]]);
  for (const category of categories) counts.set(category.id, 0);
  for (const rec of projects) {
    totalBytes += rec.size || 0;
    const meta = getProjectLibraryMeta(rec.id);
    if (meta.archived) {
      archived += 1;
      continue;
    }
    alive += 1;
    counts.set(meta.category, (counts.get(meta.category) || 0) + 1);
  }
  const navButton = (id, name, iconInner, count, extraClass = '') => {
    const btn = libEl('button', 'home-nav-item');
    btn.type = 'button';
    btn.dataset.folder = id;
    const active = projectsFolder === id;
    btn.setAttribute('aria-current', active ? 'true' : 'false');
    btn.classList.toggle('is-on', active);
    const icon = libEl('span', `home-nav-ico${extraClass ? ` ${extraClass}` : ''}`);
    icon.innerHTML = makeSvg(iconInner, 16);
    const text = libEl('span', 'home-nav-text', name);
    const num = libEl('span', 'home-nav-count', String(count));
    btn.append(icon, text, num);
    btn.onclick = () => setLibraryFolder(id);
    return btn;
  };
  main.replaceChildren(
    navButton('all', '全部工程', '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>', alive),
    navButton(DEFAULT_CATEGORY_ID, '未分类', '<path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>', counts.get(DEFAULT_CATEGORY_ID) || 0),
  );
  const catHost = $('#home-cat-nav');
  if (catHost) {
    const custom = categories.filter((category) => category.id !== DEFAULT_CATEGORY_ID);
    catHost.replaceChildren(...custom.map((category) => navButton(
      category.id,
      category.name,
      '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>',
      counts.get(category.id) || 0,
      'is-dot',
    )));
  }
  const other = $('#home-nav-other');
  if (other) {
    other.replaceChildren(navButton(
      'archive',
      '归档',
      '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/>',
      archived,
    ));
  }
  const storage = $('#home-storage-meta');
  if (storage) storage.textContent = projects.length
    ? `${projects.length} 个工程 · 共 ${formatBytes(totalBytes)}`
    : '还没有本地工程';
}

function renderLibraryChips() {
  const host = $('#libChips');
  if (!host) return;
  const projects = projectsCache || [];
  let alive = 0;
  let archived = 0;
  const counts = new Map([[DEFAULT_CATEGORY_ID, 0]]);
  for (const item of loadCategories()) counts.set(item.id, 0);
  for (const rec of projects) {
    const meta = getProjectLibraryMeta(rec.id);
    if (meta.archived) {
      archived += 1;
      continue;
    }
    alive += 1;
    counts.set(meta.category, (counts.get(meta.category) || 0) + 1);
  }
  const chips = [{ id: 'all', name: '全部', count: alive }]
    .concat(loadCategories().map((category) => ({ id: category.id, name: category.name, count: counts.get(category.id) || 0 })))
    .concat([{ id: 'archive', name: '归档', count: archived }]);
  if (!chips.some((chip) => chip.id === projectsFolder)) projectsFolder = 'all';
  host.replaceChildren();
  for (const chip of chips) {
    const active = projectsFolder === chip.id;
    const btn = libEl('button', `lchip${active ? ' is-on' : ''}`, chip.name);
    btn.type = 'button';
    btn.dataset.folder = chip.id;
    btn.title = chip.name;
    btn.setAttribute('aria-pressed', String(active));
    btn.tabIndex = active ? 0 : -1;
    btn.append(libEl('em', '', String(chip.count)));
    btn.onclick = () => setLibraryFolder(chip.id);
    host.appendChild(btn);
  }
}

function updateLibraryToolbar(count) {
  const sortLabel = librarySortText();
  const sortBtn = $('#libSort');
  if (sortBtn) {
    sortBtn.title = `排序：${sortLabel}`;
    sortBtn.setAttribute('aria-label', `排序：${sortLabel}`);
  }
  const title = $('#libTitle');
  if (title) {
    title.textContent = libraryTitle();
    // Projects/Notes segment is the header title; multi-select swaps in "已选 N".
    title.hidden = !projectsPickOn;
  }
  const seg = $('#libSeg');
  if (seg) seg.hidden = Boolean(projectsPickOn);
  const countEl = $('#projects-count');
  if (countEl) countEl.textContent = String(count);
  const lib = $('#home-lib');
  if (lib) lib.dataset.sel = projectsPickOn ? '1' : '0';
  const selAll = $('#selAll');
  if (selAll) {
    const ids = filteredLibraryItems().map((item) => item.rec.id);
    const allSelected = ids.length > 0 && ids.every((id) => projectsPick.has(id));
    selAll.hidden = !projectsPickOn;
    selAll.textContent = allSelected ? '取消全选' : '全选';
  }
  const selN = $('#selN');
  if (selN) selN.textContent = `已选 ${projectsPick.size}`;
  const archiveBtn = document.querySelector('#selBar [data-selact="archive"]');
  if (archiveBtn) archiveBtn.textContent = projectsFolder === 'archive' ? '恢复归档' : '归档';
  document.querySelectorAll('#selBar [data-selact]').forEach((btn) => {
    btn.disabled = projectsPick.size === 0;
  });
  renderLibraryChips();
  renderHomeSidebar();
}

function makeSvg(inner, size = 16) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
const LIB_ICON = {
  check: '<path d="m5 12 4 4L19 6"/>',
};

function buildProjectMenu(rec, meta, setMenuOpen) {
  const actions = libEl('div', 'project-menu');
  actions.setAttribute('role', 'menu');
  actions.hidden = true;
  actions.addEventListener('click', (event) => event.stopPropagation());
  const action = (label, className, handler) => {
    const btn = libEl('button', `project-action${className ? ` ${className}` : ''}`, label);
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.onclick = (event) => {
      event.stopPropagation();
      setMenuOpen(false);
      Promise.resolve()
        .then(handler)
        .catch((error) => toast(error.message || String(error)));
    };
    actions.appendChild(btn);
    return btn;
  };
  const sep = () => actions.appendChild(libEl('div', 'project-menu-sep'));
  action('改名…', '', () => openRenameProject(rec));
  action('复制工程', '', () => duplicateProjectRecord(rec));
  action('导出…', '', () => exportStoredProject(rec));
  sep();
  action('归入分类标签…', '', () => openMoveDialog([rec.id]));
  action('在文件夹中显示', '', () => toast('工程保存在浏览器本机存储中，暂不支持在文件夹中显示'));
  action(meta.archived ? '恢复归档' : '归档', '', () => setProjectsArchived([rec.id], !meta.archived));
  sep();
  action('删除工程…', 'danger', () => confirmDeleteProjects([rec.id]));
  return actions;
}

function createProjectItem(rec, meta) {
  const name = projectDisplayName(rec);
  const category = categoryName(meta.category);
  const item = libEl('li', 'project-item');
  item.dataset.id = rec.id;
  const card = libEl('div', 'project-card hcard');
  card.dataset.id = rec.id;
  card.dataset.sel = projectsPick.has(rec.id) ? '1' : '0';
  card.classList.toggle('is-preview-selected', !projectsPickOn && homeSelectedId === rec.id);
  card.title = name;

  const openCard = () => {
    if (projectsPickOn) {
      togglePick(rec.id);
      return;
    }
    const dialog = $('#projects-dialog');
    if (dialog) dialog.hidden = true;
    playPageEnter();
    openStoredProject(rec.id);
  };

  const selectForPreview = () => {
    homeSelectedId = rec.id;
    const list = $('#projects-list');
    list?.querySelectorAll('.project-card.is-preview-selected').forEach((el) => {
      el.classList.remove('is-preview-selected');
    });
    card.classList.add('is-preview-selected');
    renderHomeInspector();
  };

  const activateCard = () => {
    if (projectsPickOn) {
      togglePick(rec.id);
      return;
    }
    if (homePreviewVisible()) {
      selectForPreview();
      return;
    }
    openCard();
  };

  const check = libEl('button', 'hc-check');
  check.type = 'button';
  check.setAttribute('aria-label', `选择 ${name}`);
  check.setAttribute('aria-pressed', String(projectsPick.has(rec.id)));
  check.innerHTML = makeSvg(LIB_ICON.check, 12);
  check.onclick = (event) => {
    event.stopPropagation();
    togglePick(rec.id);
  };

  const thumb = libEl('span', 'project-thumb');
  thumb.setAttribute('aria-hidden', 'true');
  if (rec.thumbnail) renderProjectThumb(thumb, rec.thumbnail);
  else ensureProjectThumbnail(rec, thumb);

  // The title is the real open control; the card also opens on pointer clicks
  // elsewhere so the whole tile stays clickable without nesting buttons in a
  // role=button container (invalid ARIA and fragile keyboard order).
  const nameEl = libEl('button', 'project-name', name);
  nameEl.type = 'button';
  nameEl.setAttribute('aria-label', `打开工程「${name}」`);
  nameEl.onclick = (event) => {
    event.stopPropagation();
    activateCard();
  };
  const metaEl = libEl('span', 'project-meta', projectSpecText(rec, category));
  const timeEl = libEl('span', 'project-time hcm-time', agoText(rec.updatedAt));

  const menuWrap = libEl('span', 'project-menu-wrap');
  const menuButton = libEl('button', 'project-menu-btn');
  menuButton.type = 'button';
  menuButton.title = '更多操作';
  menuButton.setAttribute('aria-label', `「${name}」更多操作`);
  menuButton.setAttribute('aria-haspopup', 'menu');
  menuButton.setAttribute('aria-expanded', 'false');
  menuButton.innerHTML = makeSvg('<circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none"/>', 16);
  let actions = null;
  const setMenuOpen = (isOpen) => {
    if (!actions) return;
    actions.hidden = !isOpen;
    menuButton.setAttribute('aria-expanded', String(isOpen));
  };
  actions = buildProjectMenu(rec, meta, setMenuOpen);
  menuButton.onclick = (event) => {
    event.stopPropagation();
    if (!actions.hidden) {
      setMenuOpen(false);
      restoreProjectMenu(actions);
      return;
    }
    closeProjectMenus();
    setMenuOpen(true);
    placeProjectMenu(actions);
  };
  menuWrap.append(menuButton, actions);

  const titleRow = libEl('span', 'project-title-row');
  titleRow.append(nameEl, menuWrap);
  const metaWrap = libEl('div', 'hcard-meta');
  metaWrap.append(titleRow, metaEl, timeEl);
  card.append(check, thumb, metaWrap);

  card.onclick = (event) => {
    if (event.target.closest('.project-menu-wrap') || event.target.closest('.hc-check')) return;
    if (event.target.closest('.project-name')) return;
    activateCard();
  };
  const openOnDoubleClick = (event) => {
    if (projectsPickOn || !homePreviewVisible()) return;
    event.preventDefault();
    event.stopPropagation();
    openCard();
  };
  card.ondblclick = openOnDoubleClick;
  nameEl.ondblclick = openOnDoubleClick;
  item.appendChild(card);
  return item;
}

/** Flip the card menu upward when it would leave the library scroll area. */
function placeProjectMenu(actions) {
  actions.classList.remove('is-up');
  const wrap = projectMenuWrapOf(actions);
  if (!wrap) return;
  const capsule = document.querySelector('#home-nav.home-capsule');
  const capsuleShown = Boolean(capsule && getComputedStyle(capsule).display !== 'none');
  if (capsuleShown) {
    detachProjectMenu(actions);
    const pad = 8;
    const gap = 4;
    const capBox = capsule.getBoundingClientRect();
    const wrapBox = wrap.getBoundingClientRect();
    const viewW = window.innerWidth;
    const viewH = window.innerHeight;
    const topLimit = pad;
    const bottomLimit = Math.min(viewH - pad, capBox.top - pad);
    const firstBox = actions.getBoundingClientRect();
    const width = firstBox.width;
    const left = Math.min(Math.max(pad, wrapBox.right - width), Math.max(pad, viewW - pad - width));
    const available = Math.max(120, bottomLimit - topLimit);
    if (firstBox.height > available) actions.style.maxHeight = `${Math.round(available)}px`;
    const height = actions.getBoundingClientRect().height;
    let top = wrapBox.bottom + gap;
    if (top + height > bottomLimit) top = wrapBox.top - gap - height;
    top = Math.min(Math.max(topLimit, top), Math.max(topLimit, bottomLimit - height));
    actions.style.left = `${Math.round(left)}px`;
    actions.style.top = `${Math.round(top)}px`;
    return;
  }
  const box = actions.getBoundingClientRect();
  const wrapBox = wrap.getBoundingClientRect();
  const host = actions.closest('#projects-list');
  const hostBox = host ? host.getBoundingClientRect() : null;
  const bottomLimit = Math.min(window.innerHeight, hostBox ? hostBox.bottom : window.innerHeight) - 6;
  const topLimit = Math.max(0, hostBox ? hostBox.top : 0);
  if (box.bottom > bottomLimit && wrapBox.top - 2 - box.height >= topLimit) {
    actions.classList.add('is-up');
  }
}

function paintHomeLibrary() {
  if (!projectsCache) return;
  const dialog = $('#projects-dialog');
  if (!dialog) return;
  const list = $('#projects-list');
  if (!list) return;
  const scrollTop = list.scrollTop;
  const items = filteredLibraryItems();
  if (!projectsPickOn) {
    if (!homeSelectedId || !items.some((item) => item.rec.id === homeSelectedId)) {
      homeSelectedId = items[0]?.rec.id || null;
    }
  }
  // Capture focus before replaceChildren so checkbox toggles, chips and card
  // keyboard actions keep their place instead of dropping focus to <body>.
  const active = document.activeElement;
  let focusSpec = null;
  if (active && active !== list && list.contains(active)) {
    const item = active.closest('.project-item');
    const id = item?.dataset.id || '';
    if (id) {
      let kind = 'open';
      if (active.classList.contains('hc-check')) kind = 'check';
      else if (active.classList.contains('project-menu-btn')) kind = 'menu';
      focusSpec = { id, kind };
    }
  }
  const activeChip = active?.closest?.('#libChips .lchip');
  const chipFolder = activeChip?.dataset.folder || null;
  const activeNav = active?.closest?.('#home-sidebar .home-nav-item');
  const navFolder = activeNav?.dataset.folder || null;
  list.classList.add('home-grid', 'expanded');
  list.replaceChildren();

  if (!items.length) {
    const hasProjects = projectsCache.length > 0;
    const q = projectsSearch.trim();
    const empty = libEl('li', 'empty');
    let message = '这里还没有工程';
    if (!hasProjects) message = '还没有本地工程';
    else if (projectsFolder === 'archive') message = '归档是空的';
    else if (q) message = `没有匹配的工程`;
    else if (projectsFolder !== 'all') message = '这个分类标签下还没有工程';
    const b = libEl('b', '', message);
    empty.appendChild(b);
    if (q) {
      const hint = libEl('span', '', `名称、尺寸、分类标签或体积里没有「${q}」`);
      empty.appendChild(hint);
      const clear = libEl('button', '', '清空搜索');
      clear.type = 'button';
      clear.id = 'hClearQ';
      clear.onclick = () => clearLibrarySearch();
      empty.appendChild(clear);
    } else if (projectsFolder === 'archive') {
      empty.appendChild(libEl('span', '', '在工程卡片的 ⋯ 菜单里归档后，工程会收纳到这里'));
    } else if (!hasProjects) {
      empty.appendChild(libEl('span', '', '点「新建」开一张，或从「更多 → 打开工程 / 导入图像」进来'));
    } else if (projectsFolder !== 'all') {
      empty.appendChild(libEl('span', '', '可以在工程卡片的 ⋯ 菜单里把它归入这个分类标签'));
    }
    if (projectsPickOn) empty.style.gridColumn = '1 / -1';
    list.appendChild(empty);
  } else {
    for (const { rec, meta } of items) list.appendChild(createProjectItem(rec, meta));
  }
  updateLibraryToolbar(items.length);
  syncHomePreview();
  renderHomeInspector(items);
  list.scrollTop = scrollTop;
  const more = $('#projects-more');
  if (more) more.hidden = true;
  if (focusSpec) {
    const item = list.querySelector(`.project-item[data-id="${CSS.escape(focusSpec.id)}"]`);
    const selector = focusSpec.kind === 'check'
      ? '.hc-check'
      : focusSpec.kind === 'menu' ? '.project-menu-btn' : '.project-name';
    const target = item?.querySelector(selector)
      || item?.querySelector('.project-name')
      || list.querySelector('.project-name')
      || document.querySelector('#libChips .lchip');
    target?.focus({ preventScroll: true });
  } else if (chipFolder) {
    const chip = document.querySelector(`#libChips .lchip[data-folder="${CSS.escape(chipFolder)}"]`)
      || document.querySelector('#libChips .lchip');
    chip?.focus({ preventScroll: true });
  } else if (navFolder) {
    const nav = document.querySelector(`#home-sidebar .home-nav-item[data-folder="${CSS.escape(navFolder)}"]`);
    nav?.focus({ preventScroll: true });
  }
}

function renderHomeInspector(items = filteredLibraryItems()) {
  const single = $('#home-insp-single');
  const multi = $('#home-insp-multi');
  const kicker = $('#home-insp-kicker');
  const openBtn = $('#home-insp-open');
  if (!single || !multi) return;
  if (projectsPickOn) {
    single.hidden = true;
    multi.hidden = false;
    if (kicker) kicker.textContent = '多选';
    if (openBtn) openBtn.hidden = true;
    const selected = [...projectsPick]
      .map((id) => (projectsCache || []).find((rec) => rec.id === id))
      .filter(Boolean);
    const thumbs = $('#home-multi-thumbs');
    if (thumbs) {
      thumbs.replaceChildren();
      if (!selected.length) {
        const empty = libEl('div', 'home-multi-empty', '尚未选择工程；点卡片左上角勾选框或「全选」。');
        empty.style.gridColumn = '1 / -1';
        thumbs.appendChild(empty);
      } else {
        for (const rec of selected.slice(0, 4)) {
          const slot = libEl('div', 'home-multi-thumb');
          const img = document.createElement('img');
          img.alt = '';
          img.src = rec.thumbnail || './icon.svg';
          slot.appendChild(img);
          thumbs.appendChild(slot);
        }
        if (selected.length > 4) {
          const more = libEl('div', 'home-multi-more', `+${selected.length - 4}`);
          thumbs.lastElementChild?.appendChild(more);
        }
      }
    }
    const title = $('#home-multi-title');
    if (title) title.textContent = `已选 ${selected.length} 个工程`;
    const sub = $('#home-multi-sub');
    if (sub) sub.textContent = '批量操作只影响本机工程库；归档与分类标签会随工程库同步。';
    const meta = $('#home-multi-meta');
    if (meta) {
      meta.replaceChildren();
      const bytes = selected.reduce((sum, rec) => sum + (rec.size || 0), 0);
      const archived = selected.filter((rec) => getProjectLibraryMeta(rec.id).archived).length;
      for (const [label, value] of [
        ['数量', `${selected.length} 个工程`],
        ['总大小', formatBytes(bytes)],
        ['归档', archived ? `${archived} 个` : '无'],
      ]) {
        const row = libEl('div', 'home-meta-row');
        row.append(libEl('dt', '', label), libEl('dd', '', value));
        meta.appendChild(row);
      }
    }
    return;
  }
  single.hidden = false;
  multi.hidden = true;
  if (kicker) kicker.textContent = '选中工程';
  if (openBtn) openBtn.hidden = false;
  const rec = (projectsCache || []).find((item) => item.id === homeSelectedId)
    || items[0]?.rec || null;
  if (!rec) {
    homeSelectedId = null;
    const thumb = $('#home-insp-thumb');
    if (thumb) thumb.src = './icon.svg';
    const name = $('#home-insp-name');
    if (name) name.textContent = '未选中工程';
    const tag = $('#home-insp-tag');
    if (tag) tag.hidden = true;
    const sub = $('#home-insp-sub');
    if (sub) sub.textContent = '从中间网格选择一张工程卡片查看预览。';
    const meta = $('#home-insp-meta');
    if (meta) meta.replaceChildren();
    const palette = $('#home-insp-palette');
    if (palette) palette.replaceChildren();
    if (openBtn) openBtn.disabled = true;
    return;
  }
  homeSelectedId = rec.id;
  if (openBtn) openBtn.disabled = false;
  const libMeta = getProjectLibraryMeta(rec.id);
  const category = categoryName(libMeta.category);
  const thumb = $('#home-insp-thumb');
  if (thumb) thumb.src = rec.thumbnail || './icon.svg';
  const name = $('#home-insp-name');
  if (name) name.textContent = projectDisplayName(rec);
  const tag = $('#home-insp-tag');
  if (tag) {
    tag.hidden = false;
    tag.replaceChildren();
    const dot = libEl('i', '');
    tag.append(dot, document.createTextNode(libMeta.archived ? `${category} · 已归档` : category));
  }
  const sub = $('#home-insp-sub');
  if (sub) sub.textContent = libMeta.archived
    ? '已归档；恢复归档后会回到对应分类。'
    : `修改于 ${agoText(rec.updatedAt)}`;
  const meta = $('#home-insp-meta');
  if (meta) {
    meta.replaceChildren();
    const dims = rec.width > 0 && rec.height > 0 ? `${rec.width} × ${rec.height} px` : '—';
    const rows = [
      ['画布', dims],
      ['帧数', rec.frameCount > 0 ? `${rec.frameCount} 帧` : '—'],
      ['大小', formatBytes(rec.size || 0)],
      ['归档', libMeta.archived ? '已归档' : '未归档'],
      ['修改时间', formatStamp(rec.updatedAt)],
      ['文件', '本机工程库 · .pxproj'],
    ];
    for (const [label, value] of rows) {
      const row = libEl('div', 'home-meta-row');
      row.append(libEl('dt', '', label), libEl('dd', '', value));
      meta.appendChild(row);
    }
  }
  const paletteHost = $('#home-insp-palette');
  if (paletteHost) {
    paletteHost.replaceChildren();
    const palette = Array.isArray(rec.palette) ? rec.palette : [];
    const head = libEl('div', 'home-insp-section-head');
    const left = libEl('span', '', '色板');
    const right = libEl('strong', '', palette.length ? `${palette.length} 色` : '暂无');
    head.append(left, right);
    paletteHost.appendChild(head);
    const swatches = libEl('div', 'home-swatches');
    for (const hex of palette.slice(0, 8)) {
      const sw = libEl('span', 'home-swatch');
      sw.style.backgroundColor = hex;
      sw.title = hex;
      swatches.appendChild(sw);
    }
    if (palette.length > 8) swatches.appendChild(libEl('span', 'home-swatch-more', `+${palette.length - 8}`));
    if (!palette.length) swatches.appendChild(libEl('span', 'home-swatch-more', '保存工程后生成'));
    paletteHost.appendChild(swatches);
  }
}

function clearLibrarySearch() {
  projectsSearch = '';
  const input = $('#home-search');
  if (input) input.value = '';
  syncHomeSearchClear();
  paintHomeLibrary();
}

function setLibrarySort(sort) {
  const parsed = parseLibrarySort(`${sort?.key}:${sort?.dir}`);
  if (!parsed) return;
  projectsSort = parsed;
  setString(PREF_KEYS.librarySort, `${parsed.key}:${parsed.dir}`);
  paintHomeLibrary();
}

function setLibraryFolder(id) {
  if (id !== 'all' && id !== 'archive' && !categoryExists(id)) return;
  projectsFolder = id;
  projectsPickOn = false;
  projectsPick.clear();
  closeLibraryMenu();
  paintHomeLibrary();
}

function enterSelection() {
  projectsPickOn = true;
  projectsPick.clear();
  closeLibraryMenu();
  paintHomeLibrary();
}

function exitSelection() {
  projectsPickOn = false;
  projectsPick.clear();
  paintHomeLibrary();
}

function togglePick(id) {
  if (!projectsPickOn) {
    projectsPickOn = true;
    projectsPick.clear();
  }
  if (projectsPick.has(id)) projectsPick.delete(id);
  else projectsPick.add(id);
  paintHomeLibrary();
}

function toggleSelectAll() {
  const ids = filteredLibraryItems().map((item) => item.rec.id);
  const allSelected = ids.length > 0 && ids.every((id) => projectsPick.has(id));
  if (allSelected) projectsPick.clear();
  else ids.forEach((id) => projectsPick.add(id));
  paintHomeLibrary();
}

function openRenameProject(rec) {
  openProjectActionDialog({
    title: '重命名工程',
    message: '只改本地显示名；projectId、内容、分类标签与归档状态不变。',
    name: projectDisplayName(rec),
    onConfirm: async (next) => {
      await startupSessionGate;
      // Target the tab that actually owns this project id: another tab may be
      // active in the background while the Home library is visible.
      const target = state.docs.find((doc) => doc.projectId === rec.id);
      if (target) {
        const beforeName = target.name;
        if (!renameDoc(target, next)) throw new Error('名称无效');
        if (!(await saveDoc(target))) {
          try { target.session.set_document_name(beforeName); } catch { /* keep best effort */ }
          target.name = beforeName;
          if (target === activeDoc()) {
            $('#doc-name').value = beforeName;
            syncTabState();
            updateDirty();
            updateSaveStatus();
          } else {
            refreshTabs();
          }
          throw new Error('保存失败，未改名');
        }
      } else {
        await store.renameProject(rec.id, next);
      }
      await renderProjectsGallery();
      toast(`已重命名为「${next}」`);
    },
  });
}

async function duplicateProjectRecord(rec) {
  await startupSessionGate;
  const full = await store.loadProject(rec.id);
  if (!full) throw new Error('工程记录已不存在');
  const session = Session.from_bytes(full.bytes);
  try {
    const id = newProjectId();
    session.set_project_id(id);
    const copyName = `${projectDisplayName(rec)} 副本`;
    session.set_document_name(copyName);
    const bytes = session.to_bytes();
    const stats = sessionStats(session);
    await store.saveProject(id, copyName, bytes, null, rec.thumbnail || null, stats);
    toast(`已复制为「${copyName}」`);
  } finally {
    session.free();
  }
  await renderProjectsGallery();
}

async function exportStoredProject(rec) {
  const dialog = $('#projects-dialog');
  if (dialog) dialog.hidden = true;
  playPageEnter();
  await openStoredProject(rec.id);
  if (state.session && activeDoc()?.projectId === rec.id) {
    openExportDialog();
  }
}

async function exportProjectsZip(ids) {
  const entries = [];
  const used = new Set();
  for (const id of ids) {
    const full = await store.loadProject(id).catch(() => null);
    if (!full || !full.bytes) continue;
    const rec = (projectsCache || []).find((item) => item.id === id);
    const base = safeBaseName(rec?.name || full.name || 'project', 'project');
    let file = `${base}.pxproj`;
    if (used.has(file)) file = `${base}-${id}.pxproj`;
    used.add(file);
    entries.push({ name: file, data: full.bytes });
  }
  if (!entries.length) {
    toast('没有可导出的工程');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const ok = await download(storeZip(entries), `pixweft-projects-${stamp}.zip`, 'application/zip');
  if (!ok) return;
  if (projectsPickOn) exitSelection();
  toast(`已导出 ${entries.length} 个工程源文件`);
}

function setProjectsCategory(ids, categoryId) {
  if (!categoryExists(categoryId)) return;
  for (const id of ids) setProjectLibraryMeta(id, { category: categoryId });
  if (projectsPickOn) {
    projectsPickOn = false;
    projectsPick.clear();
  }
  paintHomeLibrary();
}

function setProjectsArchived(ids, archived) {
  for (const id of ids) setProjectLibraryMeta(id, { archived });
  if (projectsPickOn) {
    projectsPickOn = false;
    projectsPick.clear();
  }
  paintHomeLibrary();
  toast(archived ? `已归档 ${ids.length} 个工程` : `已恢复 ${ids.length} 个工程`);
}

function closeMoveDialog() {
  const dialog = $('#library-move-dialog');
  if (dialog) dialog.hidden = true;
  moveDialogIds = [];
}

function renderMoveDialog() {
  const list = $('#library-move-list');
  if (!list) return;
  list.replaceChildren();
  const ids = moveDialogIds;
  const shared = ids.length === 1 ? getProjectLibraryMeta(ids[0]).category : null;
  const categories = loadCategories();
  for (const cat of categories) {
    const btn = libEl('button', `library-move-item${shared === cat.id ? ' is-on' : ''}`);
    btn.type = 'button';
    btn.dataset.cat = cat.id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(shared === cat.id));
    btn.tabIndex = -1;
    btn.append(libEl('span', 'ck', shared === cat.id ? '✓' : ''), libEl('span', '', cat.name));
    btn.onclick = () => {
      const count = moveDialogIds.length;
      setProjectsCategory(moveDialogIds, cat.id);
      const targetName = categoryName(cat.id);
      closeMoveDialog();
      toast(`已移动 ${count} 个工程到「${targetName}」`);
    };
    list.appendChild(btn);
  }
  const radios = [...list.querySelectorAll('.library-move-item')];
  const initial = radios.find((item) => item.getAttribute('aria-checked') === 'true') || radios[0];
  if (initial) initial.tabIndex = 0;
  list.onkeydown = (event) => {
    const at = radios.indexOf(document.activeElement);
    if (at < 0) return;
    let next = null;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (at + 1) % radios.length;
    else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (at - 1 + radios.length) % radios.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = radios.length - 1;
    if (next == null) return;
    event.preventDefault();
    radios.forEach((item, index) => { item.tabIndex = index === next ? 0 : -1; });
    radios[next].focus({ preventScroll: true });
  };
}

function openMoveDialog(ids) {
  if (!ids || !ids.length) return;
  closeLibraryMenu();
  moveDialogIds = ids.slice();
  const title = $('#library-move-title');
  const msg = $('#library-move-message');
  if (title) title.textContent = ids.length > 1 ? `归入分类标签 · ${ids.length} 个` : '归入分类标签';
  if (msg) msg.textContent = '分类与归档状态会随工程库同步（独立保存在远端元数据里，不写入 .pxproj）；排序偏好仅保留在本机。';
  renderMoveDialog();
  const dialog = $('#library-move-dialog');
  if (dialog) dialog.hidden = false;
}

function openNewCategoryDialog(assignIds = null) {
  closeMoveDialog();
  openProjectActionDialog({
    title: '新建分类标签',
    message: '分类与归档状态会随工程库同步（独立保存在远端元数据里，不写入 .pxproj）；排序偏好仅保留在本机。',
    name: '',
    confirmLabel: '新建',
    onConfirm: async (rawName) => {
      const name = String(rawName || '').trim();
      if (!name) throw new Error('分类标签名不能为空');
      if (name.length > 40) throw new Error('分类标签名最多 40 个字符');
      if (loadCategories().some((item) => item.name === name)) throw new Error('已经有同名分类标签');
      const cat = { id: newCategoryId(), name, updatedAt: Date.now() };
      loadCategories().push(cat);
      saveCategories();
      if (assignIds && assignIds.length) {
        for (const id of assignIds) setProjectLibraryMeta(id, { category: cat.id });
        projectsPickOn = false;
        projectsPick.clear();
      }
      projectsFolder = cat.id;
      await renderProjectsGallery();
      toast(`已新建分类标签「${name}」`);
    },
  });
}

async function removeProjectsByIds(ids) {
  await startupSessionGate;
  cancelScheduledSave();
  await saveCoordinator.flush();
  for (const id of ids) {
    try {
      await store.removeProject(id);
    } catch (e) {
      diagError('save.delete_failed', e);
      throw e;
    }
    try { await store.removeSnapshots(id); } catch { /* best-effort */ }
    forgetRecentProject(id);
    if (localStorage.getItem(LAST_PROJECT_KEY) === id) {
      localStorage.removeItem(LAST_PROJECT_KEY);
    }
    clearDraftForProject(id);
    discardOpenProject(id);
    cleanupProjectLibraryMeta(id);
  }
  projectsPickOn = false;
  projectsPick.clear();
  await renderProjectsGallery();
}

function confirmDeleteProjects(ids) {
  if (!ids || !ids.length) return;
  const names = ids.map((id) => {
    const rec = (projectsCache || []).find((item) => item.id === id);
    return rec ? projectDisplayName(rec) : id;
  });
  const label = ids.length > 1 ? `删除这 ${ids.length} 个工程` : `删除「${names[0]}」`;
  const hasOpen = ids.some((id) => state.docs.some((doc) => doc.projectId === id));
  openProjectActionDialog({
    title: ids.length > 1 ? `删除 ${ids.length} 个工程` : '删除工程',
    message: `${label}的本地记录与快照${hasOpen ? '，并关闭正在编辑的标签' : ''}；远端工程不受影响。${ids.length > 1 ? `（${names.slice(0, 4).join('、')}${names.length > 4 ? ' 等' : ''}）` : ''}`,
    confirmLabel: ids.length > 1 ? `删除 ${ids.length} 个` : '删除',
    danger: true,
    onConfirm: async () => {
      await removeProjectsByIds(ids);
      toast(ids.length > 1 ? `已删除 ${ids.length} 个工程` : '已删除本地工程');
    },
  });
}

let libraryMenuTrigger = null;
function closeLibraryMenu({ restoreFocus = false } = {}) {
  const menu = $('#library-menu');
  if (menu) menu.hidden = true;
  document.querySelectorAll(LIB_MENU_TRIGGERS).forEach((trigger) => {
    trigger.setAttribute('aria-expanded', 'false');
  });
  const trigger = libraryMenuTrigger;
  libraryMenuTrigger = null;
  libraryMenuKey = '';
  if (restoreFocus && trigger && trigger.getClientRects().length) {
    trigger.focus({ preventScroll: true });
  }
}

function libraryMenuItem(action, label, current = false, icon = '') {
  const glyph = icon && ICONS[icon] ? `<span class="mi-ic" aria-hidden="true">${svg(ICONS[icon], 16)}</span>` : '';
  // The selected mark trails the label so the leading icon column stays aligned.
  const check = current ? `<span class="ck" aria-hidden="true">${svg(ICONS.check, 14)}</span>` : '';
  return `<button type="button" class="menu-item${current ? ' is-on' : ''}" role="menuitem" data-libact="${action}">${glyph}<span class="mi-tx">${label}</span>${check}</button>`;
}

function libraryMenuNote(text) {
  return `<div class="menu-note"><span class="mi-ic" aria-hidden="true">${svg(ICONS.info, 12)}</span><span>${text}</span></div>`;
}

/** Sort rows: one line per key (icon + name) with its two direction choices on the right. */
function librarySortRows() {
  let html = '';
  for (const [key, spec] of Object.entries(LIB_SORTS)) {
    const active = projectsSort.key === key;
    const chips = Object.entries(spec.dirs).map(([dir, text]) => {
      const on = active && projectsSort.dir === dir;
      return `<button type="button" class="menu-dir${on ? ' is-on' : ''}" role="menuitemradio" aria-checked="${on}" data-libact="lsort:${key}:${dir}">${text}</button>`;
    }).join('');
    html += `<div class="menu-sort-row${active ? ' is-on' : ''}" role="group" aria-label="${spec.label}">`
      + `<span class="mi-ic" aria-hidden="true">${svg(ICONS[spec.icon], 16)}</span>`
      + `<span class="mi-tx">${spec.label}</span>`
      + `<span class="menu-dirs">${chips}</span>`
      + '</div>';
  }
  return html;
}

function openLibraryMenu(kind, anchor) {
  const menu = $('#library-menu');
  if (!menu || !anchor) return;
  const already = !menu.hidden && libraryMenuKey === kind;
  if (already) {
    closeLibraryMenu();
    return;
  }
  closeLibraryMenu();
  closeProjectMenus();
  let html = '';
  if (kind === 'sort') {
    html += '<div class="menu-label">排序方式</div>';
    html += librarySortRows();
    html += libraryMenuNote('只在本机记住');
  } else {
    // Single flat group: the old 整理/文件 headings and dividers only split the items.
    html += libraryMenuItem('select', '多选', projectsPickOn, 'squareCheck');
    html += libraryMenuItem('openfile', '打开工程 / 导入图像…', false, 'folderOpen');
    html += libraryMenuNote('支持 .pxproj / ZIP / PNG / .aseprite');
  }
  menu.innerHTML = html;
  // Clear the previous anchor position first: a stale inline `left` narrows
  // the shrink-to-fit width before it is measured, so a wider menu (filter)
  // would be positioned using the old, smaller width.
  menu.style.left = '';
  menu.style.top = '';
  menu.hidden = false;
  libraryMenuKey = kind;
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth || 248;
  const height = menu.offsetHeight || 200;
  let left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  libraryMenuTrigger = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  menu.querySelector('.menu-item, .menu-dir')?.focus();
}

function wireLibraryMenuOnce() {
  const menu = $('#library-menu');
  if (!menu) return;
  menu.addEventListener('keydown', (event) => {
    if (menu.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeLibraryMenu({ restoreFocus: true });
      return;
    }
    if (event.key === 'Tab') {
      closeLibraryMenu();
      return;
    }
    const items = [...menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement);
    let next = null;
    if (event.key === 'ArrowDown') next = (at + 1 + items.length) % items.length;
    else if (event.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next == null) return;
    event.preventDefault();
    items[next].focus({ preventScroll: true });
  });
  menu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-libact]');
    if (!item) return;
    const action = item.dataset.libact;
    if (action.startsWith('lsort:')) {
      const [, key, dir] = action.split(':');
      setLibrarySort({ key, dir });
      closeLibraryMenu({ restoreFocus: true });
    } else if (action === 'select') {
      closeLibraryMenu();
      enterSelection();
    } else if (action === 'openfile') {
      closeLibraryMenu();
      const dialog = $('#projects-dialog');
      if (dialog) dialog.hidden = true;
      const input = $('#file-input');
      if (input) input.click();
    }
  });
}

function wireHomeLibraryControls() {
  if (homeLibraryDismissBound) return;
  homeLibraryDismissBound = true;
  wireLibraryMenuOnce();
  projectsSort = readLibrarySort();
  const search = $('#home-search');
  if (search) {
    search.value = projectsSearch;
    search.addEventListener('input', () => {
      projectsSearch = search.value;
      syncHomeSearchClear();
      if (projectsCache) paintHomeLibrary();
      else void renderProjectsGallery();
    });
  }
  const searchClear = $('#home-search-clear');
  if (searchClear) {
    searchClear.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      clearLibrarySearch();
      search?.focus();
    };
  }
  syncHomeSearchClear();
  const sort = $('#libSort');
  if (sort) sort.onclick = () => openLibraryMenu('sort', sort);
  const more = $('#libMore');
  if (more) more.onclick = () => openLibraryMenu('more', more);
  const chipHost = $('#libChips');
  if (chipHost) {
    chipHost.addEventListener('keydown', (event) => {
      const chips = [...chipHost.querySelectorAll('.lchip')];
      if (!chips.length) return;
      const at = chips.indexOf(document.activeElement);
      if (at < 0) return;
      let next = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (at + 1) % chips.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (at - 1 + chips.length) % chips.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = chips.length - 1;
      if (next == null) return;
      event.preventDefault();
      chips.forEach((chip, index) => { chip.tabIndex = index === next ? 0 : -1; });
      chips[next].focus({ preventScroll: true });
    });
  }
  const chipAdd = $('#chipAdd');
  if (chipAdd) chipAdd.onclick = () => openNewCategoryDialog(null);
  const catAdd = $('#home-cat-add');
  if (catAdd) catAdd.onclick = () => openNewCategoryDialog(null);
  const previewToggle = $('#home-preview-toggle');
  if (previewToggle) previewToggle.onclick = () => setHomePreview(!homePreviewOpenPreference());
  const inspClose = $('#home-insp-close');
  if (inspClose) inspClose.onclick = () => setHomePreview(false);
  const inspOpen = $('#home-insp-open');
  if (inspOpen) inspOpen.onclick = () => {
    if (projectsPickOn || !homeSelectedId) return;
    const rec = (projectsCache || []).find((item) => item.id === homeSelectedId);
    if (!rec) return;
    const dialog = $('#projects-dialog');
    if (dialog) dialog.hidden = true;
    playPageEnter();
    openStoredProject(rec.id);
  };
  window.addEventListener('resize', () => {
    const dialog = $('#projects-dialog');
    if (!dialog || dialog.hidden) return;
    const before = homePreviewVisible();
    syncHomePreview();
    if (before !== homePreviewVisible()) paintHomeLibrary();
  });
  const selAll = $('#selAll');
  if (selAll) selAll.onclick = toggleSelectAll;
  const selDone = $('#selDone');
  if (selDone) selDone.onclick = exitSelection;
  const selBar = $('#selBar');
  if (selBar) {
    selBar.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-selact]');
      if (!btn) return;
      const action = btn.dataset.selact;
      const ids = [...projectsPick];
      if (!ids.length) {
        toast('先在列表里选几个工程');
        return;
      }
      if (action === 'move') openMoveDialog(ids);
      else if (action === 'archive') setProjectsArchived(ids, projectsFolder !== 'archive');
      else if (action === 'export') void exportProjectsZip(ids);
      else if (action === 'del') confirmDeleteProjects(ids);
    });
  }
  const moveCancel = $('#library-move-cancel');
  if (moveCancel) moveCancel.onclick = closeMoveDialog;
  const moveNew = $('#library-move-new');
  if (moveNew) {
    moveNew.onclick = () => {
      const ids = moveDialogIds.slice();
      closeMoveDialog();
      openNewCategoryDialog(ids);
    };
  }
  const moveDialog = $('#library-move-dialog');
  if (moveDialog) {
    moveDialog.addEventListener('pointerdown', (event) => {
      if (event.target === moveDialog) closeMoveDialog();
    });
  }
  document.addEventListener('pointerdown', (event) => {
    if (event.target.closest('#library-menu') || event.target.closest(LIB_MENU_TRIGGERS)) return;
    closeLibraryMenu();
  });
  // Capture so closing the library popup or move dialog never falls through to
  // the editor's Escape handler (which would also dismiss the whole home screen).
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const menu = $('#library-menu');
    if (menu && !menu.hidden) {
      closeLibraryMenu({ restoreFocus: true });
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const move = $('#library-move-dialog');
    if (move && !move.hidden) {
      closeMoveDialog();
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

async function renderProjectsGallery() {
  wireHomeLibraryControls();
  const dialog = $('#projects-dialog');
  const hero = $('#home-hero');
  const heroName = $('#home-hero-name');
  const heroMeta = $('#home-hero-meta');
  const heroImg = $('#home-hero-img');
  const heroKicker = $('#home-hero-kicker');
  const countStart = $('#projects-count');
  if (countStart) countStart.textContent = '';
  const list = $('#projects-list');
  const continueBtn = $('#projects-continue');
  list.replaceChildren();
  continueBtn.hidden = true;
  continueBtn.onclick = null;
  if (hero) hero.hidden = true;
  if (heroImg) heroImg.src = './icon.svg';
  if (heroKicker) heroKicker.textContent = '继续上次';
  const moreStart = $('#projects-more');
  if (moreStart) moreStart.hidden = true;
  let projects = null;
  try {
    projects = await store.listProjects();
    for (const rec of projects) await ensureProjectStats(rec);
  } catch (e) {
    console.error(e);
    projects = null;
  }
  projectsCache = projects;
  if (!projects) {
    const failed = libEl('li', 'empty', '读取本地工程失败，请重试或稍后再打开');
    list.appendChild(failed);
    updateLibraryToolbar(0);
    return;
  }
  if (!projects.length) {
    if (hero) hero.hidden = false;
    if (heroKicker) heroKicker.textContent = '开始创作';
    if (heroName) heroName.textContent = '新建或导入第一个工程';
    if (heroMeta) heroMeta.textContent = '从空白画布开始，或在设置中导入已有 .pxproj / PNG / .aseprite';
    continueBtn.hidden = false;
    continueBtn.textContent = '新建工程';
    continueBtn.onclick = () => $('#projects-new').click();
  } else {
    const lastId = localStorage.getItem(LAST_PROJECT_KEY);
    const last = projects.find((rec) => rec.id === lastId);
    if (last) {
      continueBtn.hidden = false;
      continueBtn.textContent = '继续绘制';
      hero.hidden = false;
      if (heroImg) heroImg.src = last.thumbnail || './icon.svg';
      if (heroKicker) heroKicker.textContent = '继续上次';
      heroName.textContent = projectDisplayName(last);
      const dims = last.width > 0 && last.height > 0 ? `${last.width} × ${last.height} · ` : '';
      const frames = last.frameCount > 0 ? `${last.frameCount} 帧 · ` : '';
      heroMeta.textContent = `${dims}${frames}${formatStamp(last.updatedAt)}`;
      continueBtn.onclick = () => {
        dialog.hidden = true;
        playPageEnter();
        openStoredProject(last.id);
      };
    } else {
      continueBtn.hidden = true;
      hero.hidden = true;
    }
  }
  paintHomeLibrary();
}

/** Serialize Home actions behind the startup session load. */
export function setStartupSessionGate(promise) {
  startupSessionGate = promise || Promise.resolve();
}

export async function openProjectsDialog(options = {}) {
  bindProjectMenuDismiss();
  if (typeof options === 'boolean') projectsHomeMode = options;
  else if (typeof options.home === 'boolean') projectsHomeMode = options.home;
  const dialog = $('#projects-dialog');
  const wasHidden = dialog.hidden;
  if (wasHidden) {
    projectsPickOn = false;
    projectsPick.clear();
    projectsSearch = '';
    const input = $('#home-search');
    if (input) input.value = '';
    syncHomeSearchClear();
    projectsSort = readLibrarySort();
    closeLibraryMenu();
    closeMoveDialog();
    closeProjectMenus();
  }
  dialog.classList.add('home');
  const closeRow = document.querySelector('#projects-dialog .home-close-row');
  if (closeRow) closeRow.hidden = projectsHomeMode;
  $('#projects-new').onclick = () => {
    dialog.hidden = true;
    dialog.dispatchEvent(new CustomEvent('projects-new', { bubbles: true, detail: { fromHome: true } }));
  };
  $('#projects-cancel').onclick = () => {
    dialog.hidden = true;
  };

  await renderProjectsGallery();
  const homeShell = dialog.querySelector('.home-shell');
  if (homeShell) homeShell.scrollTop = 0;
  const capsule = $('#home-nav');
  if (capsule) {
    capsule.dataset.active = 'home';
    capsule.classList.remove('enter');
    if (wasHidden && document.documentElement.dataset.motionReady === '1') {
      void capsule.offsetWidth;
      capsule.classList.add('enter');
    }
  }
  dialog.hidden = false;
}

/** Refresh the Home gallery when the library changed under it. */
export async function refreshProjectsList() {
  const dialog = $('#projects-dialog');
  if (!dialog || dialog.hidden) return false;
  const shell = dialog.querySelector('.home-shell');
  const scrollTop = shell ? shell.scrollTop : 0;
  await renderProjectsGallery();
  if (shell) shell.scrollTop = scrollTop;
  return true;
}

export async function openLastProject() {
  const last = localStorage.getItem(LAST_PROJECT_KEY);
  if (last) {
    const rec = await store.loadProject(last);
    if (rec && (await openBytes(rec.bytes, rec.name, { mode: 'new', projectId: rec.id }))) {
      const doc = activeDoc();
      doc.projectId = rec.id;
      doc.savedRevision = doc.session.revision();
      doc.dirty = false;
      doc.recordUpdatedAt = rec.updatedAt || null;
      doc.lastSavedAt = rec.updatedAt || 0;
      mirrorDoc(doc);
      state.lastLoadedAt = rec.updatedAt || 0;
      updateDirty();
      refreshTabs();
      return true;
    }
  }
  return false;
}

export function formatStamp(ms) {
  return new Date(ms).toLocaleString();
}

export function hideRecovery() {
  const bar = $('#recovery');
  if (bar) bar.hidden = true;
}

/** Keep edits made after the recovery bar appeared in their own local record. */
async function preserveBeforeRecovery(snap) {
  const doc = activeDoc();
  if (!doc || !(doc.dirty || ui.dirty)) return true;
  const blocked = replaceBlockReason({ allowDirty: true });
  if (blocked) {
    toast(`已取消恢复：${blocked}`);
    return false;
  }
  // Reuse one id across retries so a blocked/retried restore does not pile up
  // 「（恢复前）」 records.
  const id = snap.recoveryCopyId || (snap.recoveryCopyId = newProjectId());
  const base = (doc.name || 'Untitled').slice(0, 180);
  const name = `${base}（恢复前）`;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const revision = doc.session.revision();
      await store.saveProject(id, name, doc.session.to_bytes(), null);
      if (doc.session.revision() === revision) {
        toast(`当前改动已另存为「${name}」`);
        return true;
      }
    }
    toast('文档仍在变化，已取消恢复');
    return false;
  } catch (e) {
    toast(`保存当前改动失败：${e.message || e}`);
    return false;
  }
}

// Offer a recovery snapshot; the user chooses, nothing is overwritten silently.
export function showRecovery(snap, message) {
  const bar = $('#recovery');
  $('#recovery-text').textContent = message;
  bar.hidden = false;

  $('#recovery-restore').onclick = async () => {
    // A same-project autosave would be overwritten by the snapshot; keep the
    // edits in a separate record so the user can still open them later.
    if (!(await preserveBeforeRecovery(snap))) return;
    if (
      await openBytes(snap.bytes, snap.name, {
        mode: 'replace',
        keepIdentity: true,
        allowDirty: true,
      })
    ) {
      const doc = activeDoc();
      // The snapshot may be pre-v5 (no id); keep the identity adoptSession
      // preserved instead of clearing it.
      if (!doc.projectId && snap.projectId) {
        doc.projectId = snap.projectId;
        doc.session.set_project_id(doc.projectId);
      }
      doc.savedRevision = null;
      doc.dirty = true;
      doc.recordUpdatedAt = null;
      mirrorDoc(doc);
      state.lastSavedAt = 0;
      saveCoordinator.setStatus({ status: 'idle', error: null });
      updateDirty();
      updateSaveStatus();
      refreshTabs();
      const saved = await autosave();
      if (saved) {
        bar.hidden = true;
        clearDraft();
        toast(`已恢复 ${formatStamp(snap.savedAt)} 的快照`);
      } else {
        // Keep the recovery bar and draft so the user can retry instead of
        // losing the entry point after a failed save.
        toast('恢复快照后保存到本机失败，请重试保存');
      }
    }
  };
  $('#recovery-discard').onclick = async () => {
    bar.hidden = true;
    // Wait for any in-flight save before clearing, so it cannot re-create the
    // slots right after the discard.
    await saveCoordinator.flush();
    await store.clearSnapshots().catch(() => {});
    clearDraft();
    toast('已丢弃快照');
  };
}

const LOSS_COPY = {
  'export-png': {
    title: '导出 PNG',
    items: [
      '只导出当前帧的合成画面（单张 PNG）',
      '图层/帧结构、调色板不会写入 PNG',
      '隐藏图层不参与合成；文档背景色会合成进 PNG（alpha=0 时透明）',
    ],
  },
  'import-png': {
    title: '导入 PNG',
    items: [
      '会作为新标签打开；当前标签保持不变',
      '导入为单图层、单帧文档',
      '图层/帧结构、调色板、背景色无法从 PNG 恢复',
      '支持 RGB/RGBA/灰度/调色板 PNG；16-bit 会降为 8-bit',
      '透明通道保留；画布上限 1024×1024',
    ],
  },
};

function restoreDialogFocus(opener) {
  if (opener && opener.isConnected && opener.offsetParent !== null) {
    try { opener.focus(); } catch { /* ignore */ }
  }
}

function resetLossDialogChrome() {
  const hint = $('#loss-hint');
  if (hint) {
    hint.hidden = true;
    hint.textContent = '';
  }
  const cancel = $('#loss-cancel');
  cancel.hidden = false;
  const ok = $('#loss-ok');
  ok.textContent = '继续';
}

// Show the exchange-format loss report and resolve with the user's choice.
function showLossDialog(kind, { withScale = false, allowSkip = false } = {}) {
  return new Promise((resolve) => {
    const copy = LOSS_COPY[kind];
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    $('#loss-title').textContent = copy.title;
    const list = $('#loss-list');
    list.replaceChildren(
      ...copy.items.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = !withScale;
    $('#loss-skip-row').hidden = !allowSkip;
    $('#loss-skip').checked = false;

    const finish = (result) => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve(result);
    };
    dialog._cancel = () => finish({ ok: false });
    $('#loss-ok').onclick = () =>
      finish({
        ok: true,
        scale: withScale ? Number($('#loss-scale').value) : 1,
        skip: allowSkip && $('#loss-skip').checked,
      });
    $('#loss-cancel').onclick = () => finish({ ok: false });
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

// Show the post-import `.aseprite` loss report (or "no loss") in the shared
// loss dialog; resolves when the user closes it.
function showAsepriteReport(result) {
  return new Promise((resolve) => {
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    const items = Array.isArray(result?.lossReport?.items) ? result.lossReport.items : [];
    const name = result?.name || result?.document?.name || '未命名';
    $('#loss-title').textContent = '已导入 Aseprite 工程';
    const hint = $('#loss-hint');
    if (hint) {
      hint.textContent = items.length
        ? `「${name}」已作为新工程打开并保存在本机；导入时进行了以下转换或忽略：`
        : `「${name}」已作为新工程打开并保存在本机，导入过程没有损失。`;
      hint.hidden = false;
    }
    const list = $('#loss-list');
    const lines = items.length
      ? items.map(formatAsepriteLossItem)
      : ['无损失：图层、帧、Cel、调色板与标签已完整导入。'];
    list.replaceChildren(
      ...lines.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = true;
    $('#loss-skip-row').hidden = true;
    $('#loss-cancel').hidden = true;
    $('#loss-ok').textContent = '关闭';
    const finish = () => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve();
    };
    dialog._cancel = finish;
    $('#loss-ok').onclick = finish;
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

function showImportReport(title, hint, lines) {
  return new Promise((resolve) => {
    const dialog = $('#loss-dialog');
    const opener = document.activeElement;
    resetLossDialogChrome();
    $('#loss-title').textContent = title;
    const hintEl = $('#loss-hint');
    hintEl.textContent = hint;
    hintEl.hidden = false;
    $('#loss-list').replaceChildren(
      ...lines.map((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        return li;
      })
    );
    $('#loss-scale-row').hidden = true;
    $('#loss-skip-row').hidden = true;
    $('#loss-cancel').hidden = true;
    $('#loss-ok').textContent = '关闭';
    const finish = () => {
      dialog.hidden = true;
      dialog._cancel = null;
      resetLossDialogChrome();
      restoreDialogFocus(opener);
      resolve();
    };
    dialog._cancel = finish;
    $('#loss-ok').onclick = finish;
    dialog.hidden = false;
    $('#loss-ok').focus();
  });
}

function copyImportDeps() {
  return {
    createSession: (bytes) => Session.from_bytes(bytes),
    createProjectId: newProjectId,
    createProject: (id, name, bytes) => store.createProject(id, name, bytes, null),
    markRecentProject,
    openDocuments: () => state.docs,
    maxDocs: MAX_DOCS,
    openStoredProject,
    activeDocument: () => activeDoc(),
    warn: (label, error) => console.warn('imported project failed', label, error),
    showReport: showImportReport,
    toast,
  };
}

async function importBackupProjects(archive) {
  closeImportDialogs();
  const projects = Array.isArray(archive.projects) ? archive.projects : [];
  const notes = Array.isArray(archive.notes) ? archive.notes : [];
  const assets = Array.isArray(archive.assets) ? archive.assets : [];
  if (!projects.length && !notes.length && !assets.length) {
    toast('备份里没有工程、笔记或图片');
    return;
  }
  let assetResult = { imported: 0, skipped: 0, failed: 0 };
  if (assets.length) {
    try {
      assetResult = await notesImportBackupAssets(assets.map((item) => ({
        sha256: item.sha256,
        mime: item.mime,
        bytes: item.bytes,
        width: item.width,
        height: item.height,
        name: item.name,
        data: item.data,
      })));
    } catch {
      assetResult = { imported: 0, skipped: 0, failed: assets.length };
    }
  }
  let noteResult = { imported: 0, skipped: 0, failed: 0 };
  if (notes.length) {
    try {
      noteResult = await notesImportBackup(notes.map((item) => ({ id: item.id, bytes: item.bytes })));
    } catch {
      noteResult = { imported: 0, skipped: 0, failed: notes.length };
    }
  }
  const summaryParts = [];
  if (notes.length) {
    summaryParts.push(
      `笔记导入 ${noteResult.imported} 篇${noteResult.skipped ? `，跳过已存在 ${noteResult.skipped} 篇` : ''}${noteResult.failed ? `，失败 ${noteResult.failed} 篇` : ''}`
    );
  }
  if (assets.length) {
    summaryParts.push(
      `图片导入 ${assetResult.imported} 张${assetResult.skipped ? `，跳过已存在 ${assetResult.skipped} 张` : ''}${assetResult.failed ? `，失败 ${assetResult.failed} 张` : ''}`
    );
  }
  const noteSummary = summaryParts.join('，');
  if (!projects.length) {
    toast(noteSummary ? `备份已恢复：${noteSummary}` : '备份里的内容无法恢复');
    return;
  }
  await importProjectCopies(
    projects.map((item) => ({ name: item.name, label: item.name, bytes: item.bytes })),
    { title: '备份导入结果', sourceLabel: '备份', sourceKind: ' ZIP' },
    copyImportDeps()
  );
  if (noteSummary) toast(`备份已恢复：${noteSummary}`);
}

export async function importFolderFiles(items) {
  let normalized;
  try {
    normalized = normalizeFolderItems(items);
  } catch (e) {
    diagError('import.failed', e, { enums: { source: 'folder' } });
    toast(`无法导入文件夹：${e.message || e}`);
    return;
  }
  if (!normalized.length) {
    diag('import.failed', { enums: { source: 'folder', error: 'invalid' } });
    toast('文件夹里没有可导入的 .pxproj 工程');
    return;
  }
  closeImportDialogs();
  await importProjectCopies(
    normalized.map((item) => ({ name: item.name, label: item.path || item.name, bytes: item.bytes })),
    { title: '文件夹导入结果', sourceLabel: '文件夹', sourceKind: '文件夹' },
    copyImportDeps()
  );
}

export async function exportProject() {
  if (!state.session) return;
  // Android's document picker will not hand back an unknown ".pxproj" MIME
  // (tapping the file returns nothing), but it does return ".zip". Export the
  // same ZIP bytes with a ".pxproj.zip" name there; the importer strips the
  // suffix and restores the project name.
  const android = /Android/i.test(navigator.userAgent);
  const name = android ? `${currentName()}.pxproj.zip` : `${currentName()}.pxproj`;
  try {
    if (!(await download(state.session.to_bytes(), name, 'application/octet-stream'))) return;
    diag('export.done', { enums: { format: 'pxproj' } });
    toast(android ? '已导出工程（.pxproj.zip）' : '已导出 .pxproj');
  } catch (e) {
    diagError('export.failed', e, { enums: { format: 'pxproj' } });
    toast(`导出失败：${e.message || e}`);
  }
}

const EXPORT_PREFS_KEY = PREF_KEYS.exportPrefs;

function loadExportPrefs() {
  try {
    const saved = getJSON(EXPORT_PREFS_KEY, null);
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

function saveExportPrefs() {
  try {
    setJSON(EXPORT_PREFS_KEY, {
      format: $('#export-format').value,
      scale: $('#export-scale').value,
      range: $('#export-range').value,
      background: $('#export-background').value,
      loop: $('#export-loop').checked,
      columns: $('#export-columns').value,
      spacing: $('#export-spacing').value,
      margin: $('#export-margin').value,
      sheetPreset: $('#export-sheet-preset').value,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
      credit: $('#export-credit').checked,
      preset: $('#export-preset').value,
      metadata: $('#export-metadata').checked,
      watermark: $('#export-watermark').checked,
      watermarkKind: $('#export-watermark-kind').value,
      watermarkPos: $('#export-watermark-pos').value,
      watermarkOpacity: $('#export-watermark-opacity').value,
      trace: $('#export-trace').checked,
      package: $('#export-package').checked,
      publishPresets: [...document.querySelectorAll('[data-publish-preset]')]
        .filter((input) => input.checked)
        .map((input) => input.value),
      publishBackground: $('#export-publish-background').value,
      publishFormat: $('#export-publish-format').value,
      publishAlt: $('#export-publish-alt').value.slice(0, 300),
    });
  } catch {
    // A full/blocked store only loses remembered preferences.
  }
}

/** Frame indices in document order for the dialog's range choice. */
function exportIndices() {
  if (!state.session) return [ui.frame];
  const frames = JSON.parse(state.session.frames_json());
  let tags = [];
  try {
    tags = JSON.parse(state.session.tags_json());
  } catch {
    tags = [];
  }
  return exportFrameIndices({
    frames,
    tags,
    range: $('#export-range').value,
    activeFrame: ui.frame,
    tagId: $('#export-tag').value,
  });
}

function refreshExportTags() {
  const select = $('#export-tag');
  const previous = select.value;
  select.textContent = '';
  let tags = [];
  try {
    tags = JSON.parse(state.session?.tags_json?.() || '[]');
  } catch {
    tags = [];
  }
  const none = document.createElement('option');
  none.value = '';
  none.textContent = tags.length ? '选择标签' : '没有标签';
  none.disabled = true;
  select.appendChild(none);
  for (const tag of tags) {
    const option = document.createElement('option');
    option.value = tag.id;
    option.textContent = `${tag.name} (${tag.from}–${tag.to})`;
    select.appendChild(option);
  }
  select.value = tags.some((tag) => tag.id === previous)
    ? previous
    : (tags[0]?.id || '');
}

function updateExportInfo() {
  if (!state.session) return;
  const format = $('#export-format').value;
  if (format === 'publish') {
    const selected = [...document.querySelectorAll('[data-publish-preset]')]
      .filter((input) => input.checked)
      .map((input) => input.value);
    const note = selected.length
      ? `发布包 ZIP（图片 + publish-report.md） · 源画布 ${state.cw}×${state.ch}px`
      : '请至少勾选一个发布平台';
    $('#export-info').textContent = `${selected.length} 个平台 · ${note}`;
    return;
  }
  const scale = Number($('#export-scale').value) || 1;
  const indices = format === 'png' ? [ui.frame] : exportIndices();
  const count = indices.length;
  let width = state.cw * scale;
  let height = state.ch * scale;
  if (format === 'sheet') {
    const size = spriteSheetSize({
      width: state.cw,
      height: state.ch,
      count,
      scale,
      columns: $('#export-columns').value,
      spacing: $('#export-spacing').value,
      margin: $('#export-margin').value,
      padding: $('#export-padding').value,
    });
    width = size.width;
    height = size.height;
  }
  let note = '';
  if (format === 'gif') note = ' · GIF 仅有 1-bit 透明与 256 色，半透明/多色会降级';
  if (format === 'apng') note = ' · APNG 保留 alpha';
  if (format === 'sheet') {
    note = ' · PNG + JSON';
    const sheetError = spriteSheetError({
      count,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
    });
    if (sheetError) note += ` · ${sheetError}`;
  }
  $('#export-info').textContent = `${format === 'png' ? '当前帧' : `${count} 帧`} · ${width}×${height}${note}`;
}

let exportTraceId = '';

function syncExportTraceUi() {
  const on = $('#export-credit')?.checked !== false && $('#export-trace')?.checked === true;
  const id = $('#export-trace-id');
  if (id) id.textContent = exportTraceId || '—';
  const fields = $('#export-trace-fields');
  if (fields) fields.hidden = !on;
  const row = $('#export-trace-recipient-row');
  if (row) row.hidden = !on;
  const hint = $('#export-trace-hint');
  if (hint) hint.hidden = !on;
}

function syncExportCreditUi() {
  const on = $('#export-credit')?.checked !== false;
  const state = $('#export-credit-state');
  if (state) state.textContent = on ? '已启用' : '已关闭';
  const body = $('#export-credit-body');
  if (body) body.hidden = !on;
  const offHint = $('#export-credit-off-hint');
  if (offHint) offHint.hidden = on;
  const watermarkFields = $('#export-watermark-fields');
  if (watermarkFields) watermarkFields.hidden = !on || $('#export-watermark')?.checked !== true;
}

export function regenerateExportTrace() {
  exportTraceId = newTraceId();
  syncExportTraceUi();
  return exportTraceId;
}

function updateExportAuthorHint() {
  const hint = $('#export-watermark-hint');
  if (!hint) return;
  const profile = loadAuthor();
  const has = Boolean(profile.name || profile.signature);
  hint.textContent = has
    ? `署名：${profile.signature ? '签名图' : '文字'} · ${profile.name || '未命名'}；可在设置 → 作者修改。`
    : '还没有作者档案：去设置 → 作者填写显示名或签名图，否则本次不添加署名。';
}

export function applyExportPreset(preset) {
  const choice = EXPORT_PRESETS[preset];
  if (!choice) return;
  $('#export-credit').checked = true;
  $('#export-watermark').checked = choice.watermark;
  $('#export-metadata').checked = choice.metadata;
  $('#export-trace').checked = choice.trace;
  $('#export-package').checked = choice.package;
  if (choice.trace) {
    $('#export-background').value = 'transparent';
    if (!exportTraceId) exportTraceId = newTraceId();
  }
  syncExportFields();
}

export function applySheetPreset(preset) {
  const choice = Object.hasOwn(SHEET_PRESETS, preset) ? preset : 'generic';
  const defaults = sheetPresetDefaults(choice);
  $('#export-sheet-preset').value = choice;
  $('#export-padding').value = String(defaults.padding);
  $('#export-extrude').value = String(defaults.extrude);
  $('#export-template').value = defaults.template;
  syncExportFields();
}

export function syncExportFields() {
  const format = $('#export-format').value;
  const isPng = format === 'png';
  const isSheet = format === 'sheet';
  const isPublish = format === 'publish';
  $('#export-scale-field').hidden = isPublish;
  $('#export-range-row').hidden = isPng || isPublish;
  $('#export-tag-field').hidden = isPng || isPublish || $('#export-range').value !== 'tag';
  $('#export-background-row').hidden = isPublish;
  $('#export-loop-field').hidden = isPng || isSheet || isPublish;
  $('#export-sheet-row').hidden = !isSheet;
  $('#export-sheet-layout-row').hidden = !isSheet;
  $('#export-template-row').hidden = !isSheet;
  $('#export-publish-section').hidden = !isPublish;
  $('#export-package-row').hidden = isPublish;
  $('#export-package-hint').hidden = isPublish;
  $('#export-trace-group').hidden = isPublish;
  const metadataHint = $('#export-metadata-group .dialog-hint');
  if (metadataHint) {
    metadataHint.textContent = isPublish
      ? '把作者档案写入 PNG 的 iTXt 元数据（JPEG 不嵌入，将在报告中说明）；关闭后不写作者字段。'
      : '把作者档案写入导出图像/精灵表的内嵌元数据；关闭后不写作者字段。';
  }
  const sheetHint = $('#export-sheet-hint');
  sheetHint.hidden = !isSheet;
  if (isSheet) {
    sheetHint.textContent = sheetPresetDefaults($('#export-sheet-preset').value).hint;
  }
  syncExportCreditUi();
  updateExportInfo();
  updateExportAuthorHint();
  syncExportTraceUi();
  const opacity = $('#export-watermark-opacity');
  const opacityValue = $('#export-watermark-opacity-value');
  if (opacity && opacityValue) opacityValue.textContent = `${opacity.value}%`;
}

export function openExportDialog() {
  if (!state.session) return;
  const prefs = loadExportPrefs();
  if (EXPORT_FORMATS.includes(prefs.format)) $('#export-format').value = prefs.format;
  if (['1', '2', '4', '8'].includes(String(prefs.scale))) $('#export-scale').value = String(prefs.scale);
  if (EXPORT_RANGES.includes(prefs.range)) $('#export-range').value = prefs.range;
  if (['document', 'transparent'].includes(prefs.background)) {
    $('#export-background').value = prefs.background;
  }
  $('#export-loop').checked = prefs.loop !== false;
  $('#export-credit').checked = prefs.credit !== false;
  if (Object.keys(EXPORT_PRESETS).includes(prefs.preset)) {
    $('#export-preset').value = prefs.preset;
  }
  $('#export-metadata').checked = prefs.metadata !== false;
  $('#export-watermark').checked = prefs.watermark !== false;
  if (['auto', 'stamp', 'text'].includes(prefs.watermarkKind)) {
    $('#export-watermark-kind').value = prefs.watermarkKind;
  }
  if (['br', 'bl', 'tr', 'tl'].includes(prefs.watermarkPos)) {
    $('#export-watermark-pos').value = prefs.watermarkPos;
  }
  if (prefs.watermarkOpacity !== undefined) {
    $('#export-watermark-opacity').value = String(prefs.watermarkOpacity);
  }
  $('#export-trace').checked = prefs.trace === true;
  const savedPublishPresets = Array.isArray(prefs.publishPresets)
    ? prefs.publishPresets.filter((id) => publishPreset(id))
    : null;
  document.querySelectorAll('[data-publish-preset]').forEach((input) => {
    input.checked = savedPublishPresets
      ? savedPublishPresets.includes(input.value)
      : input.value === 'xiaohongshu';
  });
  if (PUBLISH_BACKGROUNDS.includes(prefs.publishBackground)) {
    $('#export-publish-background').value = prefs.publishBackground;
  }
  if (PUBLISH_FORMATS.includes(prefs.publishFormat)) {
    $('#export-publish-format').value = prefs.publishFormat;
  }
  $('#export-publish-alt').value = typeof prefs.publishAlt === 'string'
    ? prefs.publishAlt.slice(0, 300)
    : '';
  $('#export-package').checked = typeof prefs.package === 'boolean'
    ? prefs.package
    : Boolean(EXPORT_PRESETS[$('#export-preset').value]?.package);
  exportTraceId = newTraceId();
  $('#export-trace-recipient').value = '';
  for (const [id, key] of [
    ['#export-columns', 'columns'],
    ['#export-spacing', 'spacing'],
    ['#export-margin', 'margin'],
    ['#export-padding', 'padding'],
    ['#export-extrude', 'extrude'],
    ['#export-template', 'template'],
  ]) {
    if (prefs[key] !== undefined && prefs[key] !== null) {
      $(id).value = String(prefs[key]);
    }
  }
  const sheetPreset = Object.hasOwn(SHEET_PRESETS, prefs.sheetPreset)
    ? prefs.sheetPreset
    : 'generic';
  $('#export-sheet-preset').value = sheetPreset;
  const sheetDefaults = sheetPresetDefaults(sheetPreset);
  if (prefs.padding === undefined || prefs.padding === null) {
    $('#export-padding').value = String(sheetDefaults.padding);
  }
  if (prefs.extrude === undefined || prefs.extrude === null) {
    $('#export-extrude').value = String(sheetDefaults.extrude);
  }
  if (prefs.template === undefined || prefs.template === null) {
    $('#export-template').value = sheetDefaults.template;
  }
  refreshExportTags();
  $('#export-name').value = currentName();
  syncExportFields();
  $('#export-dialog').hidden = false;
  $('#export-format').focus();
}

export function closeExportDialog() {
  $('#export-dialog').hidden = true;
}

async function runPublishExportFlow(base, exportedAt) {
  const presetIds = [...document.querySelectorAll('[data-publish-preset]')]
    .filter((input) => input.checked)
    .map((input) => input.value)
    .filter((id) => publishPreset(id));
  if (!presetIds.length) {
    toast('请至少勾选一个发布平台');
    return;
  }
  const backgroundChoice = $('#export-publish-background').value;
  const formatPreference = $('#export-publish-format').value;
  const altText = $('#export-publish-alt').value.trim().slice(0, 300);
  const credit = exportCreditEffective({
    credit: $('#export-credit').checked,
    watermark: $('#export-watermark').checked,
    metadata: $('#export-metadata').checked,
    trace: false,
  });
  let watermarkUsed = false;
  try {
    const profile = loadAuthor();
    const hasIdentity = Boolean(
      profile.name || profile.handle || profile.homepage || profile.signature
      || profile.copyright || profile.license
    );
    // Always export a clean 1× transparent frame; publishing applies its own
    // background, integer scaling and per-target signature/overlay policy.
    state.session.clear_export_watermark();
    state.session.clear_export_metadata();
    state.session.clear_export_trace_id();
    const sourcePng = state.session.export_png_ex(ui.frame, 1, false);
    const source = await decodePngRgba(sourcePng);
    const metadataOn = credit.on && credit.metadata && hasIdentity;
    const buildWatermark = credit.on && credit.watermark && hasIdentity
      ? async (width, height) => {
          if (width * height > 2048 * 2048) return null;
          const overlay = await buildWatermarkOverlay(profile, {
            width,
            height,
            kind: $('#export-watermark-kind').value,
            position: $('#export-watermark-pos').value,
            opacity: Number($('#export-watermark-opacity').value) / 100,
          });
          if (overlay) watermarkUsed = true;
          return overlay;
        }
      : null;
    const generated = await generatePublishOutputs({
      sourceWidth: source.width,
      sourceHeight: source.height,
      sourceRgba: source.rgba,
      presetIds,
      backgroundChoice,
      formatPreference,
      altText,
      metadata: authorMetadata(profile),
      metadataOn,
      buildWatermark,
      projectName: currentName(),
      generatedAt: exportedAt,
    });
    const reportBytes = new TextEncoder().encode(generated.report);
    const packageEntries = [
      ...generated.outputs.map((item) => ({ name: item.name, data: item.data })),
      { name: 'publish-report.md', data: reportBytes },
    ];
    const zip = storeZip(packageEntries);
    const packageName = publishPackageName(base);
    if (!(await download(zip, packageName, 'application/zip'))) return;
    diag('export.done', {
      enums: { format: 'publish' },
      nums: { frames: 1, files: generated.outputs.length },
      bools: { package: true, watermark: watermarkUsed, metadata: metadataOn, trace: false },
    });
    toast(`已导出发布包 ZIP（${generated.imageCount} 张图片 + 报告）`);
    closeExportDialog();
  } catch (e) {
    diagError('export.failed', e, { enums: { format: 'publish' } });
    toast(`发布预处理失败：${e.message || e}`);
  } finally {
    state.session.clear_export_watermark();
    state.session.clear_export_metadata();
    state.session.clear_export_trace_id();
  }
}

export async function runExport() {
  if (!state.session) return;
  saveExportPrefs();
  const format = $('#export-format').value;
  const base = safeBaseName($('#export-name').value, currentName());
  const exportedAt = Date.now();
  if (format === 'publish') {
    await runPublishExportFlow(base, exportedAt);
    return;
  }
  const scale = Number($('#export-scale').value);
  const background = $('#export-background').value === 'document';
  const packageIt = $('#export-package').checked;
  const presetKey = Object.hasOwn(EXPORT_PRESETS, $('#export-preset').value)
    ? $('#export-preset').value
    : 'deliver';
  const diagFormat = packageIt ? 'package' : (['png', 'gif', 'apng', 'sheet'].includes(format) ? format : 'other');
  const indices = format === 'png' ? [ui.frame] : exportIndices();
  if (format !== 'png' && !indices.length) {
    toast('没有可导出的帧');
    return;
  }
  if (format === 'sheet') {
    const sheetError = spriteSheetError({
      count: indices.length,
      padding: $('#export-padding').value,
      extrude: $('#export-extrude').value,
      template: $('#export-template').value,
    });
    if (sheetError) {
      toast(sheetError);
      return;
    }
  }
  let overlaySet = false;
  let metadataSet = false;
  let traceSet = false;
  const credit = exportCreditEffective({
    credit: $('#export-credit').checked,
    watermark: $('#export-watermark').checked,
    metadata: $('#export-metadata').checked,
    trace: $('#export-trace').checked,
  });
  const traceOn = credit.trace;
  const watermarkOn = credit.watermark;
  const metadataOn = credit.metadata;
  if (traceOn) {
    const traceError = exportTraceError({ traceOn, format, backgroundDocument: background });
    if (traceError) {
      toast(traceError);
      return;
    }
    if (!exportTraceId) exportTraceId = newTraceId();
  }
  try {
    const profile = loadAuthor();
    const hasIdentity = Boolean(
      profile.name || profile.handle || profile.homepage || profile.signature
      || profile.copyright || profile.license
    );
    // Capture the editable project before temporary export state is applied;
    // the archive must represent the current in-memory document.
    let projectMeta = null;
    let projectBytes = null;
    if (packageIt) {
      const doc = activeDoc();
      if (!doc) {
        toast('没有可打包的工程');
        return;
      }
      if (!doc.projectId) doc.projectId = newProjectId();
      const projectFrames = JSON.parse(state.session.frames_json());
      projectBytes = serializeDocForSave(doc).bytes;
      projectMeta = {
        id: doc.projectId,
        name: currentName(),
        width: state.cw,
        height: state.ch,
        frameCount: projectFrames.length,
        file: `${base}.pxproj`,
      };
    }
    const overlayPixels = state.cw * scale * state.ch * scale;
    if (hasIdentity && watermarkOn
      && overlayPixels > 2048 * 2048) {
      toast('图像超过 2048×2048 像素，本次不添加可见署名');
    } else if (hasIdentity && watermarkOn) {
      const overlay = await buildWatermarkOverlay(profile, {
        width: state.cw * scale,
        height: state.ch * scale,
        kind: $('#export-watermark-kind').value,
        position: $('#export-watermark-pos').value,
        opacity: Number($('#export-watermark-opacity').value) / 100,
      });
      if (overlay) {
        state.session.set_export_watermark(overlay.width, overlay.height, overlay.data);
        overlaySet = true;
      }
    }
    if ((hasIdentity && metadataOn) || traceOn) {
      const metadata = authorMetadata(profile);
      if (traceOn) metadata.exportId = exportTraceId;
      state.session.set_export_metadata(JSON.stringify(metadata));
      metadataSet = true;
    }
    if (traceOn) {
      state.session.set_export_trace_id(exportTraceId);
      traceSet = true;
    }
    const outputs = [];
    let exportedFile = '';
    let sheetInfo = null;
    if (format === 'png') {
      const bytes = state.session.export_png_ex(ui.frame, scale, background);
      const [name] = exportFileNames('png', base, scale);
      exportedFile = name;
      outputs.push({ name, bytes, kind: 'image', mime: 'image/png' });
    } else if (format === 'gif' || format === 'apng') {
      const options = {
        frames: indices,
        scale,
        background,
        loop_play: $('#export-loop').checked,
      };
      const bytes = format === 'gif'
        ? state.session.export_animation_gif(JSON.stringify(options))
        : state.session.export_animation_apng(JSON.stringify(options));
      const [name] = exportFileNames(format, base);
      exportedFile = name;
      outputs.push({
        name,
        bytes,
        kind: 'image',
        mime: format === 'gif' ? 'image/gif' : 'image/apng',
      });
    } else {
      const preset = $('#export-sheet-preset').value;
      const sheetPreset = Object.hasOwn(SHEET_PRESETS, preset) ? preset : 'generic';
      const [sheetPngFile, sheetJsonFile] = exportFileNames('sheet', base);
      const options = {
        frames: indices,
        scale,
        background,
        preset: sheetPreset,
        columns: Math.max(1, Math.floor(Number($('#export-columns').value) || 1)),
        spacing: Math.max(0, Math.floor(Number($('#export-spacing').value) || 0)),
        margin: Math.max(0, Math.floor(Number($('#export-margin').value) || 0)),
        padding: Math.max(0, Math.floor(Number($('#export-padding').value) || 0)),
        extrude: Math.max(0, Math.floor(Number($('#export-extrude').value) || 0)),
        name: base,
        image: sheetPngFile,
        template: $('#export-template').value.trim() || '{name}_{index}',
      };
      const png = state.session.export_sprite_sheet_png(JSON.stringify(options));
      // The wasm JSON export returns a string; package bytes and hashes need
      // the encoded UTF-8 bytes (the single-file path lets saveBytes encode it).
      const json = new TextEncoder().encode(
        state.session.export_sprite_sheet_json(JSON.stringify(options))
      );
      exportedFile = sheetPngFile;
      outputs.push({ name: sheetPngFile, bytes: png, kind: 'sheet', mime: 'image/png' });
      outputs.push({ name: sheetJsonFile, bytes: json, kind: 'sheet-metadata', mime: 'application/json' });
      sheetInfo = {
        preset: sheetPreset,
        columns: options.columns,
        spacing: options.spacing,
        margin: options.margin,
        padding: options.padding,
        extrude: options.extrude,
        template: options.template,
      };
    }
    if (packageIt) {
      const reservedClash = deliveryReservedName(outputs.map((item) => item.name));
      if (reservedClash) {
        throw new Error(`导出文件名 ${reservedClash} 与交付档案保留文件名冲突，请更换工程名后重试`);
      }
      const projectFile = projectMeta.file;
      const payload = [
        { name: projectFile, bytes: projectBytes, kind: 'project' },
        ...outputs.map((item) => ({ name: item.name, bytes: item.bytes, kind: item.kind })),
      ];
      const licenseBytes = new TextEncoder().encode(buildDeliveryLicense({
        projectName: projectMeta.name,
        author: profile,
        exportedAt,
      }));
      const licenseFile = { name: 'LICENSE.txt', bytes: licenseBytes, kind: 'license' };
      const readmeText = buildDeliveryReadme({
        projectName: projectMeta.name,
        exportedAt,
        preset: presetKey,
        author: profile,
        files: [...payload, licenseFile, { name: 'README.md', kind: 'readme' }]
          .map((item) => ({ name: item.name, kind: item.kind })),
        traceOn,
        traceId: traceOn ? exportTraceId : '',
      });
      const readmeBytes = new TextEncoder().encode(readmeText);
      const readmeFile = { name: 'README.md', bytes: readmeBytes, kind: 'readme' };
      const hashed = [];
      for (const item of [...payload, licenseFile, readmeFile]) {
        hashed.push({
          name: item.name,
          kind: item.kind,
          bytes: item.bytes.byteLength,
          sha256: await hashBytes(item.bytes),
        });
      }
      const manifest = buildDeliveryManifest({
        exportedAt,
        project: projectMeta,
        author: profile,
        exportInfo: {
          format,
          preset: presetKey,
          scale,
          range: format === 'png' ? 'current' : $('#export-range').value,
          background: background ? 'document' : 'transparent',
          frameCount: indices.length,
          frames: indices,
          loop: (format === 'gif' || format === 'apng') ? $('#export-loop').checked : undefined,
          sheet: sheetInfo || undefined,
          metadata: metadataSet,
          watermark: overlaySet,
          trace: traceSet,
          traceId: traceOn ? exportTraceId : '',
        },
        files: hashed,
      });
      const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
      const packageName = deliveryPackageName(base);
      const packageEntries = [
        { name: projectFile, data: projectBytes },
        ...outputs.map((item) => ({ name: item.name, data: item.bytes })),
        { name: 'LICENSE.txt', data: licenseBytes },
        { name: 'README.md', data: readmeBytes },
        { name: 'manifest.json', data: manifestBytes },
      ];
      const zip = storeZip(packageEntries);
      if (!(await download(zip, packageName, 'application/zip'))) return;
      exportedFile = packageName;
      toast(`已导出交付档案 ZIP（${packageEntries.length} 个文件）`);
    } else if (format === 'png') {
      if (!(await download(outputs[0].bytes, outputs[0].name, 'image/png'))) return;
      toast(`已导出 PNG（${scale}×）`);
    } else if (format === 'gif' || format === 'apng') {
      if (!(await download(outputs[0].bytes, outputs[0].name, outputs[0].mime))) return;
      toast(format === 'gif'
        ? '已导出 GIF（半透明/超过 256 色可能降级）'
        : '已导出 APNG');
    } else {
      if (!(await download(outputs[0].bytes, outputs[0].name, 'image/png'))) return;
      let jsonSaved = false;
      let jsonError = null;
      try {
        jsonSaved = await download(outputs[1].bytes, outputs[1].name, 'application/json');
      } catch (e) {
        diagError('export.failed', e, { enums: { format: 'sheet' } });
        jsonError = e;
      }
      if (jsonSaved) toast('已导出精灵表 PNG + JSON');
      else if (jsonError) toast(`PNG 已导出，JSON 保存失败：${jsonError.message || jsonError}`);
      else toast('已导出精灵表 PNG；未保存 JSON');
    }
    diag('export.done', {
      enums: { format: diagFormat },
      nums: { frames: indices.length },
      bools: { package: packageIt, watermark: overlaySet, metadata: metadataSet, trace: traceSet },
    });
    if (traceOn) {
      appendTraceEntry({
        id: exportTraceId,
        projectId: activeDoc()?.projectId || null,
        projectName: currentName(),
        file: exportedFile,
        recipient: $('#export-trace-recipient').value,
      });
      exportTraceId = newTraceId();
    }
    closeExportDialog();
  } catch (e) {
    diagError('export.failed', e, { enums: { format: diagFormat } });
    toast(`导出失败：${e.message || e}`);
  } finally {
    if (overlaySet) state.session.clear_export_watermark();
    if (metadataSet) state.session.clear_export_metadata();
    if (traceSet) state.session.clear_export_trace_id();
  }
}

/** One ZIP with every local `.pxproj`, every note JSON and a manifest. */
export async function backupAllProjects() {
  if (state.session) {
    if (!(await autosave())) {
      toast('保存失败，已取消备份');
      return;
    }
  }
  let projects;
  try {
    projects = await store.listProjects();
  } catch (e) {
    diagError('storage.failed', e, { enums: { op: 'list' } });
    toast(`读取本地工程失败：${e.message || e}`);
    return;
  }
  let noteBundle;
  try {
    noteBundle = await notesBackupBundle();
  } catch (e) {
    diagError('backup.failed', e, { enums: { source: 'notes' } });
    toast(`备份失败：读取笔记失败（${e.message || e}），未生成备份`);
    return;
  }
  const localNotes = Array.isArray(noteBundle.notes) ? noteBundle.notes : [];
  const localAssets = Array.isArray(noteBundle.assets) ? noteBundle.assets : [];
  const entries = [];
  const manifest = [];
  const used = new Set();
  const unreadable = [];
  let projectBytes = 0;
  for (const record of projects) {
    let full;
    try {
      full = await store.loadProject(record.id);
    } catch {
      unreadable.push(record.name || record.id);
      continue;
    }
    if (!full || !(full.bytes instanceof Uint8Array)) {
      unreadable.push(record.name || record.id);
      continue;
    }
    // Share the importer's naming rules so every backup we write is one we can read.
    const file = uniqueBackupFileName(record.name, 'project', used);
    entries.push({ name: file, data: full.bytes });
    projectBytes += full.bytes.byteLength;
    manifest.push({
      id: record.id,
      name: record.name,
      file,
      updatedAt: record.updatedAt,
    });
  }
  if (unreadable.length) {
    diagError('backup.failed', new Error('unreadable projects'), { nums: { count: unreadable.length } });
    toast(`备份失败：${unreadable.length} 个工程读取失败（${unreadable.slice(0, 3).join('、')}${unreadable.length > 3 ? ' 等' : ''}），未生成备份`);
    return;
  }
  const noteManifest = [];
  for (const note of localNotes) {
    if (!note || !note.id) continue;
    if (!isBackupNoteId(note.id)) {
      diag('backup.failed', { enums: { error: 'invalid' }, nums: { count: entries.length } });
      toast('备份失败：笔记标识非法，未生成备份');
      return;
    }
    if (!(note.bytes instanceof Uint8Array) || note.bytes.byteLength > MAX_BACKUP_NOTE_BYTES) {
      diag('backup.failed', { enums: { error: 'too-large' }, nums: { count: entries.length } });
      toast(`备份失败：笔记 ${note.id} 超过备份上限（1 MiB），未生成备份`);
      return;
    }
    const file = backupNoteFileName(note.id);
    if (!file) {
      diag('backup.failed', { enums: { error: 'invalid' }, nums: { count: entries.length } });
      toast('备份失败：笔记标识非法，未生成备份');
      return;
    }
    entries.push({ name: file, data: note.bytes });
    noteManifest.push({
      id: note.id,
      title: note.title || '',
      file,
      updatedAt: note.updatedAt || 0,
    });
  }
  const assetManifest = [];
  let assetBytes = 0;
  for (const asset of localAssets) {
    if (!asset) continue;
    const file = backupAssetFileName(asset.sha256, asset.mime);
    if (!file || !(asset.data instanceof Uint8Array)) {
      diag('backup.failed', { enums: { error: 'invalid' }, nums: { count: entries.length } });
      toast('备份失败：图片资产数据无效，未生成备份');
      return;
    }
    if (!asset.data.byteLength || asset.data.byteLength > MAX_BACKUP_ASSET_BYTES || asset.data.byteLength !== asset.bytes) {
      diag('backup.failed', { enums: { error: 'too-large' }, nums: { count: entries.length } });
      toast(`备份失败：图片资产 ${file} 超过备份上限（1 MiB），未生成备份`);
      return;
    }
    entries.push({ name: file, data: asset.data });
    assetBytes += asset.data.byteLength;
    assetManifest.push({
      sha256: asset.sha256,
      mime: asset.mime,
      bytes: asset.bytes,
      width: asset.width,
      height: asset.height,
      name: asset.name || '',
      file,
    });
  }
  if (
    noteManifest.length > MAX_BACKUP_NOTES
    || assetManifest.length > MAX_BACKUP_ASSETS
    || entries.length + 1 > MAX_BACKUP_ENTRIES
  ) {
    diag('backup.failed', { enums: { error: 'range' }, nums: { count: entries.length } });
    toast(`备份失败：条目、笔记或图片数量超过备份上限（${MAX_BACKUP_NOTES} 篇 / ${MAX_BACKUP_ASSETS} 张 / ${MAX_BACKUP_ENTRIES} 条），未生成备份`);
    return;
  }
  const encoder = new TextEncoder();
  const stamp = new Date().toISOString().slice(0, 10);
  try {
    const manifestBytes = encoder.encode(JSON.stringify({
      format: BACKUP_FORMAT,
      kind: BACKUP_KIND,
      version: BACKUP_VERSION,
      exportedAt: Date.now(),
      projects: manifest,
      notes: noteManifest,
      assets: assetManifest,
    }, null, 2));
    entries.push({ name: 'backup.json', data: manifestBytes });
    assertBackupExportBounds({
      projectCount: manifest.length,
      noteCount: noteManifest.length,
      assetCount: assetManifest.length,
      entryCount: entries.length,
      manifestBytes: manifestBytes.byteLength,
      totalBytes: projectBytes + assetBytes + manifestBytes.byteLength,
    });
    const zip = storeZip(entries);
    if (zip.byteLength > MAX_BACKUP_BYTES) throw new Error('备份文件超过 288 MiB 上限');
    if (!(await download(zip, `pixweft-backup-${stamp}.zip`, 'application/zip'))) return;
    const backupParts = [`${manifest.length} 个工程`];
    if (noteManifest.length) backupParts.push(`${noteManifest.length} 篇笔记`);
    if (assetManifest.length) backupParts.push(`${assetManifest.length} 张图片`);
    diag('backup.done', {
      nums: {
        count: manifest.length,
        notes: noteManifest.length,
        assets: assetManifest.length,
        bytes: zip.length || zip.byteLength || 0,
      },
    });
    toast(`已备份 ${backupParts.join(' · ')}`);
  } catch (e) {
    diagError('backup.failed', e, { nums: { count: manifest.length, notes: noteManifest.length, assets: assetManifest.length } });
    toast(`备份失败：${e.message || e}`);
  }
}

/** Import a PNG as a new layer above the selected row. */
export async function importPngAsLayer(file) {
  if (!file || !state.session) return;
  if (file.size > 8 * 1024 * 1024) {
    diag('import.failed', { enums: { source: 'layer', error: 'too-large' }, nums: { bytes: file.size } });
    toast('PNG 过大（超过 8 MiB）');
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPngBytes(bytes)) {
    diag('import.failed', { enums: { source: 'layer', error: 'invalid' }, nums: { bytes: bytes.length } });
    toast('不是有效的 PNG');
    return;
  }
  const name = file.name.replace(/\.png$/i, '') || 'PNG 图层';
  try {
    const layerId = state.session.import_png_as_layer(layerIndex(), ui.frame, bytes, name);
    ui.layerId = layerId;
    afterEdit(true);
    diag('import.done', { enums: { source: 'layer' }, nums: { bytes: bytes.length, count: 1 } });
    toast(`已导入 PNG 图层：${name}`);
  } catch (e) {
    diagError('import.failed', e, { enums: { source: 'layer' }, nums: { bytes: bytes.length } });
    toast(`导入图层失败：${e.message || e}`);
  }
}

export async function exportPngFlow() {
  openExportDialog();
}

setEditHandler(afterEdit);
