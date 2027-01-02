// Notes sync controller: moved out of index.js so the notes side stays small
// and DOM-free. The host injects credentials/context/status adapters; this
// module moves bytes and reports results, never writes local note storage.

import { SYNC_NOTES_ASSET_MAX_BYTES, SYNC_NOTES_MAX_BYTES } from './config.js';
import { SYNC_ERROR, isSyncError } from './provider.js';
import {
  NOTE_ID_RE,
  conflictRemoteKey,
  isConflictRemoteKey,
  planNotesBackendSync,
} from './core.js';
import {
  classifyPlan,
  previewNoteItems,
  skipReason,
  summarizePlans,
  LIBRARY_ACTION,
} from './library.js';
import {
  activeBackend,
  loadState,
  saveV2State,
  setLastRun,
  setNoteBaseline,
  setNotesInitialized,
} from './state.js';

export const NOTE_ASSET_DIR = 'assets';
export const NOTE_ASSET_MIME_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
});

const SHA_RE = /^[0-9a-f]{64}$/;

/** Extension used by content-addressed note assets (see contract SER-06). */
export function noteAssetExtension(mime) {
  return NOTE_ASSET_MIME_EXT[String(mime || '').toLowerCase()] || null;
}

/** Remote filename key for one asset: `<sha256>.<ext>`. */
export function noteAssetFileName(sha256, mime) {
  const sha = String(sha256 || '').toLowerCase();
  const ext = noteAssetExtension(mime);
  if (!SHA_RE.test(sha) || !ext) return null;
  return `${sha}.${ext}`;
}

/** Parse an asset remote key; returns `{sha256, mime, ext}` or null. */
export function parseNoteAssetFileName(name) {
  const match = /^([0-9a-f]{64})\.(png|jpg|webp|gif)$/.exec(String(name || ''));
  if (!match) return null;
  const mime = Object.keys(NOTE_ASSET_MIME_EXT).find((key) => NOTE_ASSET_MIME_EXT[key] === match[2]);
  return mime ? { sha256: match[1], mime, ext: match[2] } : null;
}

/** Extract valid asset refs from NoteDoc JSON bytes (or an already parsed doc). */
export function extractNoteAssetRefs(bytesOrDoc) {
  let doc = bytesOrDoc;
  if (bytesOrDoc instanceof Uint8Array || bytesOrDoc instanceof ArrayBuffer || ArrayBuffer.isView(bytesOrDoc)) {
    try {
      const bytes = bytesOrDoc instanceof Uint8Array
        ? bytesOrDoc
        : new Uint8Array(bytesOrDoc.buffer || bytesOrDoc, bytesOrDoc.byteOffset || 0, bytesOrDoc.byteLength);
      doc = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return [];
    }
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.refs)) return [];
  const out = [];
  const seen = new Set();
  for (const ref of doc.refs) {
    if (!ref || ref.kind !== 'asset') continue;
    const sha = typeof ref.sha256 === 'string' ? ref.sha256.toLowerCase() : '';
    const mime = typeof ref.mime === 'string' ? ref.mime : '';
    if (!SHA_RE.test(sha) || !noteAssetExtension(mime) || seen.has(sha)) continue;
    seen.add(sha);
    out.push({ sha256: sha, mime });
  }
  return out;
}

function toUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

/** Validate one local asset entry from the shell; null when unusable. */
export async function validateLocalAsset(entry, hashBytes) {
  if (!entry || typeof entry !== 'object') return null;
  const bytes = toUint8(entry.bytes);
  const sha = String(entry.sha256 || '').toLowerCase();
  const mime = String(entry.mime || '').toLowerCase();
  const key = noteAssetFileName(sha, mime);
  if (!bytes || !key || bytes.byteLength < 1 || bytes.byteLength > SYNC_NOTES_ASSET_MAX_BYTES) return null;
  if (hashBytes) {
    try {
      if (await hashBytes(bytes) !== sha) return null;
    } catch {
      return null;
    }
  }
  return { sha256: sha, mime, key, bytes };
}

function deviceIdFor(storage) {
  try {
    if (!storage) return 'device';
    const key = 'pixeltool:sync:device';
    let id = storage.getItem(key);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `d-${Date.now().toString(36)}`).slice(0, 16);
      storage.setItem(key, id);
    }
    return id;
  } catch {
    return 'device';
  }
}

function noteBaselineRecord(noteId, remoteKeyValue, remoteSha, contentHash, title, storage) {
  return {
    noteId,
    remoteKey: remoteKeyValue,
    remoteSha,
    contentHash,
    title: title || '',
    syncedAt: Date.now(),
    deviceId: deviceIdFor(storage),
  };
}

function saveNoteRunAndBaseline(storage, backendId, noteId, baseline, run) {
  const current = loadState(storage);
  if (!current.backends?.[backendId]) return false;
  let next = current;
  if (baseline) next = setNoteBaseline(next, backendId, noteId, baseline);
  next = setLastRun(next, backendId, { at: Date.now(), ...run });
  return saveV2State(next, storage);
}

function saveRunOnly(storage, backendId, run, { notesInitialized = false } = {}) {
  const current = loadState(storage);
  if (!current.backends?.[backendId]) return false;
  let next = setLastRun(current, backendId, { at: Date.now(), ...run });
  if (notesInitialized) next = setNotesInitialized(next, backendId, true);
  return saveV2State(next, storage);
}

function markNotesConfirmed(storage, backendId) {
  const current = loadState(storage);
  if (!current.backends?.[backendId]?.notesInitialized) {
    saveV2State(setNotesInitialized(current, backendId, true), storage);
  }
}

function baselinesByRemoteKey(baselines) {
  const map = new Map();
  for (const [noteId, baseline] of Object.entries(baselines || {})) {
    if (!baseline) continue;
    map.set(baseline.remoteKey || noteId, baseline);
  }
  return map;
}

/**
 * Remote listing with content hashes; a file whose sha still matches its
 * baseline reuses the stored hash instead of downloading the bytes again.
 */
async function remoteSnapshot({ provider, baselines, listedFiles, hashBytes }) {
  const files = Array.isArray(listedFiles) ? listedFiles : await provider.list();
  const byKey = baselinesByRemoteKey(baselines);
  const out = [];
  const invalid = [];
  for (const file of files) {
    const key = String(file.key || '');
    const conflict = isConflictRemoteKey(key);
    // Prefilter only structurally unsafe keys; planNotesBackendSync reports
    // legacy/invalid note ids as invalidFiles so previews stay complete.
    if (!key || key.length > 96 || (!conflict && !/^[A-Za-z0-9_-]{1,64}$/.test(key))) {
      invalid.push(file);
      continue;
    }
    const base = byKey.get(file.key);
    if (base && base.remoteSha && base.remoteSha === file.sha && base.contentHash) {
      out.push({ key: file.key, sha: file.sha, hash: base.contentHash, bytes: null, size: file.size || 0 });
      continue;
    }
    let remote;
    try {
      remote = await provider.get(file.key);
    } catch (error) {
      if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) continue;
      throw error;
    }
    out.push({
      key: file.key,
      sha: remote.sha || file.sha,
      hash: await hashBytes(remote.bytes),
      bytes: remote.bytes,
      size: remote.size || remote.bytes?.byteLength || file.size || 0,
    });
  }
  return { files: out, invalid };
}

/**
 * Build the notes sync controller over injected host adapters:
 * - configured(storage) -> boolean
 * - contextForNotes(storage, backendId, providerOverride, assetProviderOverride)
 * - hashBytes(bytes) -> sha256 hex
 * - setStatus(phase, message)
 * - describe(error, storage) -> redacted message
 * - diagError(event, error, meta)
 * - diagnosticsProvider(storage) -> provider enum
 */
export function createNotesSync(deps) {
  async function getRemoteInfo(provider, key) {
    try {
      const remote = await provider.get(key);
      if (!remote) return null;
      const hash = await deps.hashBytes(remote.bytes);
      return { ...remote, hash };
    } catch (error) {
      if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) return null;
      throw error;
    }
  }

  async function uploadConflictCopy(provider, conflictKey, bytes, hash) {
    const existing = await getRemoteInfo(provider, conflictKey);
    if (!existing) {
      const out = await provider.put(conflictKey, bytes, null);
      return { key: conflictKey, sha: out.sha || null };
    }
    if (existing.hash !== hash) {
      const out = await provider.put(conflictKey, bytes, existing.sha);
      return { key: conflictKey, sha: out.sha || null };
    }
    return { key: conflictKey, sha: existing.sha || null };
  }

  function conflictNoteIdOf(key) {
    const match = /^(.*)-conflict-[A-Za-z0-9_-]+$/.exec(String(key || ''));
    return match && match[1] ? match[1] : null;
  }

  /** Download one remote note (or conflict copy) by remote key. */
  async function fetchRemoteNote(key, { storage, provider: providerOverride = null } = {}) {
    if (!deps.configured(storage)) {
      return { ok: false, action: 'disabled', message: '未配置同步仓库与令牌' };
    }
    try {
      const { provider, backend } = deps.contextForNotes(storage, null, providerOverride, providerOverride);
      deps.setStatus('syncing', '正在下载云端笔记');
      const remote = await getRemoteInfo(provider, key);
      if (!remote) {
        deps.setStatus('idle');
        return { ok: false, action: 'not-found', message: '云端笔记不存在' };
      }
      deps.setStatus('idle');
      return { ok: true, bytes: remote.bytes, sha: remote.sha, hash: remote.hash, backendId: backend.id };
    } catch (error) {
      deps.diagError('sync.fetch_note_failed', error, { enums: { provider: deps.diagnosticsProvider(storage) } });
      deps.setStatus('error', deps.describe(error, storage));
      return { ok: false, action: 'error', message: deps.describe(error, storage) };
    }
  }

  /**
   * Delete one remote conflict-copy file after the user resolved it locally.
   * Ordinary notes are deliberately rejected: sync never deletes main notes.
   */
  async function removeRemoteConflictCopy(key, { storage, provider: providerOverride = null } = {}) {
    if (!deps.configured(storage)) return { ok: false, reason: 'disabled' };
    if (!isConflictRemoteKey(key)) return { ok: false, reason: 'invalid' };
    try {
      const { provider } = deps.contextForNotes(storage, null, providerOverride, providerOverride);
      const remote = await getRemoteInfo(provider, key);
      if (!remote) return { ok: true, removed: false };
      await provider.remove(key, remote.sha);
      return { ok: true, removed: true };
    } catch (error) {
      return { ok: false, reason: 'error', message: deps.describe(error, storage) };
    }
  }

  /** Mark a pulled/applied note as the synced baseline. */
  function markNotePulled(noteId, title, key, sha, hash, storage, phase = 'synced', backendId = null) {
    const state = loadState(storage);
    const backend = backendId ? state.backends?.[backendId] : activeBackend(state);
    if (!backend) {
      deps.setStatus('error', '笔记同步基线未保存');
      return false;
    }
    const id = noteId || key;
    const next = setNoteBaseline(
      state,
      backend.id,
      id,
      noteBaselineRecord(id, key || id, sha, hash, title, storage)
    );
    const ok = saveV2State(
      setLastRun(next, backend.id, { at: Date.now(), action: phase === 'synced' ? 'pulled' : phase, error: null }),
      storage
    );
    deps.setStatus(ok ? phase : 'error', ok ? '' : '笔记同步基线未保存');
    return ok;
  }

  async function collectAssets(assets, hashBytes) {
    const map = new Map();
    const skipped = [];
    for (const entry of Array.isArray(assets) ? assets : []) {
      const valid = await validateLocalAsset(entry, hashBytes);
      if (!valid) {
        skipped.push({ sha256: String(entry?.sha256 || '').slice(0, 64), reason: 'invalid-asset' });
        continue;
      }
      if (!map.has(valid.key)) map.set(valid.key, valid);
    }
    return { map, skipped };
  }

  async function uploadAssets({ assetProvider, remoteAssetsByKey, localAssets, hashBytes }) {
    const uploaded = [];
    const failed = new Map();
    const available = new Set(remoteAssetsByKey ? remoteAssetsByKey.keys() : []);
    for (const asset of localAssets.values()) {
      if (available.has(asset.key)) continue;
      try {
        await assetProvider.put(asset.key, asset.bytes, null);
        available.add(asset.key);
        uploaded.push({ sha256: asset.sha256, mime: asset.mime, key: asset.key });
      } catch (error) {
        if (isSyncError(error) && error.code === SYNC_ERROR.CONFLICT) {
          // Somebody else wrote the content-addressed file first: same bytes.
          available.add(asset.key);
          continue;
        }
        failed.set(asset.key, (error && error.message) || 'upload-failed');
      }
    }
    return { uploaded, failed, available };
  }

  async function downloadAssetsFor({ refs, noteId, assetProvider, remoteAssetsByKey, existingShas, assetsApplied, missingAssets, hashBytes }) {
    for (const ref of refs) {
      if (existingShas.has(ref.sha256)) continue;
      const key = noteAssetFileName(ref.sha256, ref.mime);
      if (!key || !remoteAssetsByKey || !remoteAssetsByKey.has(key)) {
        missingAssets.push({ noteId, sha256: ref.sha256, mime: ref.mime, reason: 'missing-remote-asset' });
        continue;
      }
      try {
        const remote = await assetProvider.get(key);
        const bytes = remote && remote.bytes;
        if (!bytes || bytes.byteLength > SYNC_NOTES_ASSET_MAX_BYTES) throw new Error('invalid asset size');
        const sha = await hashBytes(bytes);
        if (sha !== ref.sha256) throw new Error('asset hash mismatch');
        existingShas.add(ref.sha256);
        assetsApplied.push({ sha256: ref.sha256, mime: ref.mime, key, bytes });
      } catch (error) {
        missingAssets.push({
          noteId,
          sha256: ref.sha256,
          mime: ref.mime,
          reason: (error && error.message) || 'fetch-failed',
        });
      }
    }
  }

  /**
   * Sync all local notes + referenced assets against the notes directory.
   *
   * Rules mirror project sync and add note-specific guarantees:
   * - local tombstones are never resurrected from cloud;
   * - local deletion is not propagated to the remote file;
   * - remote conflict copies become read-only local rows;
   * - assets are content-addressed (`assets/<sha256>.<ext>`); uploads land
   *   before notes and a note whose asset could not be uploaded is skipped;
   * - downloads verify sha256 and report missing assets without touching the
   *   note document;
   * - a first sync without baselines returns a preview and writes nothing.
   */
  async function syncNotes({
    notes = [],
    tombstones = [],
    assets = [],
    existingAssets = [],
    confirm = false,
    previewOnly = false,
  } = {}, { storage, provider: providerOverride = null, assetProvider: assetProviderOverride = null } = {}) {
    if (!deps.configured(storage)) {
      return { action: 'disabled', message: '未配置同步仓库与令牌' };
    }
    const ctx = deps.contextForNotes(storage, null, providerOverride, assetProviderOverride);
    const { state, backend, provider, assetProvider } = ctx;
    const baselines = backend.noteBaselines || {};
    const { map: localAssets, skipped: assetSkipped } = await collectAssets(assets, deps.hashBytes);
    if (confirm && !previewOnly) markNotesConfirmed(storage, backend.id);
    deps.setStatus('syncing', '正在同步笔记');
    try {
      const listed = await provider.list();
      const tombstoneByKey = new Map();
      for (const tombstone of tombstones || []) {
        if (tombstone && tombstone.noteId) tombstoneByKey.set(tombstone.noteId, tombstone);
      }
      const normalListed = listed.filter((file) => !isConflictRemoteKey(file.key));
      const conflictListed = listed.filter((file) => isConflictRemoteKey(file.key)
        && !tombstoneByKey.has(file.key));
      const noteSnapshot = await remoteSnapshot({
        provider,
        baselines,
        listedFiles: normalListed,
        hashBytes: deps.hashBytes,
      });
      const remoteFiles = noteSnapshot.files;
      const remoteByKey = new Map(remoteFiles.map((file) => [file.key, file]));

      const localNotes = notes
        .filter((note) => note && !note.conflict)
        .map((note) => ({
          noteId: note.noteId || note.id,
          title: note.title || '',
          hash: note.hash,
          dirty: Boolean(note.dirty),
        }));
      const noteById = new Map();
      for (const note of notes) {
        if (!note) continue;
        const id = note.noteId || note.id;
        if (id) noteById.set(id, note);
      }
      const names = Object.fromEntries(localNotes.map((note) => [note.noteId, note.title || note.noteId]));
      const planned = planNotesBackendSync({
        localNotes,
        remoteFiles,
        baselines,
        tombstones: tombstones || [],
      });
      const plans = planned.plans;
      const invalidFiles = Array.isArray(planned.invalidFiles) ? planned.invalidFiles : [];
      const summary = summarizePlans(plans);
      const firstSync = !backend.notesInitialized && Object.keys(baselines).length === 0;
      const conflictPreview = conflictListed.map((file) => ({
        noteId: file.key,
        name: file.key,
        kind: LIBRARY_ACTION.CONFLICT,
        text: '云端冲突副本：导入为只读笔记',
      }));
      const invalidPreview = invalidFiles.map((file) => ({
        noteId: file.key || '（空）',
        name: file.key || '（空）',
        kind: LIBRARY_ACTION.SKIP,
        code: 'invalid-note-id',
        side: file.side,
        text: '文件名或 ID 格式无效，已跳过',
      }));
      const assetPreview = localAssets.size
        ? [{ noteId: 'assets', name: '图片资产', kind: LIBRARY_ACTION.UPLOAD, text: `上传本地图片资产 ${localAssets.size} 张` }]
        : [];
      if ((firstSync && !confirm) || previewOnly) {
        deps.setStatus('preview', '首次同步需要确认');
        return {
          action: 'preview',
          kind: 'notes',
          preview: [...previewNoteItems(plans, names), ...assetPreview, ...conflictPreview, ...invalidPreview],
          summary,
          localCount: localNotes.length,
          remoteCount: normalListed.length,
          conflictCount: conflictListed.length,
          assetCount: localAssets.size,
          backendId: backend.id,
        };
      }

      // Assets first: a remote note must never point at a missing upload.
      let remoteAssetsByKey = null;
      let assetError = null;
      try {
        const listedAssets = await assetProvider.list();
        remoteAssetsByKey = new Map();
        for (const file of listedAssets || []) {
          const parsed = parseNoteAssetFileName(file.key);
          if (parsed) remoteAssetsByKey.set(file.key, file);
        }
      } catch (error) {
        assetError = error;
      }
      const { uploaded: assetsUploaded, failed: failedAssets, available: availableAssets } = remoteAssetsByKey
        ? await uploadAssets({
            assetProvider,
            remoteAssetsByKey,
            localAssets,
            hashBytes: deps.hashBytes,
          })
        : { uploaded: [], failed: new Map(), available: new Set() };
      const existingShas = new Set();
      for (const sha of Array.isArray(existingAssets) ? existingAssets : []) {
        if (typeof sha === 'string' && SHA_RE.test(sha.toLowerCase())) existingShas.add(sha.toLowerCase());
      }
      for (const asset of localAssets.values()) existingShas.add(asset.sha256);

      const uploaded = [];
      const applied = [];
      const conflicts = [];
      const skipped = invalidFiles.map((file) => ({
        noteId: file.key || '（空）',
        title: file.key || '（空）',
        reason: '文件名或 ID 格式无效，已跳过',
        action: 'skip',
        code: 'invalid-note-id',
        side: file.side,
      }));
      for (const entry of assetSkipped) {
        skipped.push({
          noteId: 'assets',
          title: entry.sha256 || '图片资产',
          reason: '图片资产内容无效，已跳过',
          action: 'skip',
          code: entry.reason,
        });
      }
      const assetsApplied = [];
      const missingAssets = [];

      const localAssetKey = (sha256, mime) => noteAssetFileName(sha256, mime);
      const missingRefsForLocal = (local) => {
        if (!local?.bytes) return [];
        return extractNoteAssetRefs(local.bytes).filter((ref) => {
          const key = localAssetKey(ref.sha256, ref.mime);
          return !key || !availableAssets.has(key);
        });
      };

      for (const plan of plans) {
        const classified = classifyPlan(plan);
        const { kind } = classified;
        const local = noteById.get(plan.noteId) || null;
        const title = local?.title || plan.noteId;

        if (kind === LIBRARY_ACTION.EQUAL) {
          for (const ref of missingRefsForLocal(local)) {
            missingAssets.push({ noteId: plan.noteId, sha256: ref.sha256, mime: ref.mime, reason: 'missing-remote-asset' });
          }
          const remote = remoteByKey.get(plan.remoteKey);
          const sha = remote?.sha || plan.remoteSha || null;
          const hash = remote?.hash || plan.remoteHash || null;
          const base = baselines[plan.noteId];
          if (!base || base.remoteSha !== sha || base.contentHash !== hash) {
            saveNoteRunAndBaseline(
              storage,
              backend.id,
              plan.noteId,
              noteBaselineRecord(plan.noteId, plan.remoteKey, sha, hash, title, storage),
              { action: base ? 'none' : 'adopted', error: null }
            );
          }
          continue;
        }

        if (kind === LIBRARY_ACTION.UPLOAD) {
          const bytes = local?.bytes;
          if (!bytes) {
            skipped.push({
              noteId: plan.noteId, title, reason: '本机内容不可用', action: plan.action, code: 'missing-bytes',
            });
            continue;
          }
          if (missingRefsForLocal(local).length) {
            skipped.push({
              noteId: plan.noteId,
              title,
              reason: '图片资产未上传，本次跳过',
              action: plan.action,
              code: 'missing-asset',
            });
            continue;
          }
          try {
            const expected = plan.action === 'create' ? null : (plan.remoteSha || null);
            const out = await provider.put(plan.remoteKey, bytes, expected);
            saveNoteRunAndBaseline(
              storage,
              backend.id,
              plan.noteId,
              noteBaselineRecord(plan.noteId, plan.remoteKey, out.sha || null, plan.localHash, title, storage),
              { action: plan.action === 'create' ? 'created' : 'pushed', error: null }
            );
            uploaded.push({ noteId: plan.noteId, title, key: plan.remoteKey });
          } catch (error) {
            if (!isSyncError(error) || error.code !== SYNC_ERROR.CONFLICT) throw error;
            const fresh = await getRemoteInfo(provider, plan.remoteKey);
            if (fresh && fresh.hash === plan.localHash) {
              saveNoteRunAndBaseline(
                storage,
                backend.id,
                plan.noteId,
                noteBaselineRecord(plan.noteId, plan.remoteKey, fresh.sha, plan.localHash, title, storage),
                { action: 'none', error: null }
              );
              continue;
            }
            const copy = await uploadConflictCopy(
              provider,
              plan.conflictKey || conflictRemoteKey(plan.noteId, plan.localHash),
              bytes,
              plan.localHash
            );
            conflicts.push({
              noteId: plan.noteId,
              title,
              key: plan.remoteKey,
              conflictKey: copy.key,
              sha: fresh?.sha || plan.remoteSha || null,
              hash: fresh?.hash || plan.remoteHash || null,
              bytes: fresh?.bytes || null,
              localBytes: bytes,
            });
            if (fresh?.bytes) {
              applied.push({
                kind: 'download',
                noteId: plan.noteId,
                title,
                key: plan.remoteKey,
                bytes: fresh.bytes,
                sha: fresh.sha,
                hash: fresh.hash,
              });
            }
          }
          continue;
        }

        if (kind === LIBRARY_ACTION.CONFLICT) {
          if (missingRefsForLocal(local).length) {
            // Never apply the remote version when the local copy cannot be
            // saved locally/remotely without its image assets.
            skipped.push({
              noteId: plan.noteId,
              title,
              reason: '图片资产未上传，本次跳过',
              action: plan.action,
              code: 'missing-asset',
            });
            continue;
          }
          let remote = remoteByKey.get(plan.remoteKey) || null;
          if (!remote?.bytes) {
            remote = await getRemoteInfo(provider, plan.remoteKey);
          }
          let conflictKey = plan.conflictKey || conflictRemoteKey(plan.noteId, plan.localHash);
          if (local?.bytes) {
            const copy = await uploadConflictCopy(provider, conflictKey, local.bytes, plan.localHash);
            conflictKey = copy.key;
          }
          conflicts.push({
            noteId: plan.noteId,
            title,
            key: plan.remoteKey,
            conflictKey,
            sha: remote?.sha || plan.remoteSha || null,
            hash: remote?.hash || plan.remoteHash || null,
            bytes: remote?.bytes || null,
            localBytes: local?.bytes || null,
          });
          if (remote?.bytes) {
            applied.push({
              kind: 'download',
              noteId: plan.noteId,
              title,
              key: plan.remoteKey,
              bytes: remote.bytes,
              sha: remote.sha || plan.remoteSha || null,
              hash: remote.hash || plan.remoteHash || null,
            });
          }
          continue;
        }

        if (kind === LIBRARY_ACTION.IMPORT || kind === LIBRARY_ACTION.DOWNLOAD) {
          let remote = remoteByKey.get(plan.remoteKey);
          if (!remote?.bytes) remote = await getRemoteInfo(provider, plan.remoteKey);
          if (!remote?.bytes) {
            skipped.push({
              noteId: plan.noteId, title, reason: '云端内容不可用', action: plan.action, code: 'missing-remote-bytes',
            });
            continue;
          }
          applied.push({
            kind: kind === LIBRARY_ACTION.IMPORT ? 'import' : 'download',
            noteId: plan.noteId,
            title,
            key: plan.remoteKey,
            bytes: remote.bytes,
            sha: remote.sha || plan.remoteSha || null,
            hash: remote.hash || plan.remoteHash || null,
          });
          continue;
        }

        skipped.push({
          noteId: plan.noteId,
          title,
          reason: skipReason(plan),
          action: plan.action,
          code: classified.reason,
        });
      }

      // Pull the assets referenced by every remote note we are about to land.
      for (const item of applied) {
        const refs = extractNoteAssetRefs(item.bytes);
        await downloadAssetsFor({
          refs,
          noteId: item.noteId,
          assetProvider,
          remoteAssetsByKey,
          existingShas,
          assetsApplied,
          missingAssets,
          hashBytes: deps.hashBytes,
        });
      }

      const tombstoneRemote = [];
      for (const plan of plans) {
        if (plan.action === 'skip' && plan.reason === 'tombstone') {
          const remote = remoteByKey.get(plan.remoteKey);
          const sha = remote?.sha || null;
          const base = baselines[plan.noteId];
          tombstoneRemote.push({
            noteId: plan.noteId,
            key: plan.remoteKey,
            sha,
            size: remote?.size || 0,
            changedSinceBaseline: !base || !base.remoteSha || (sha ? base.remoteSha !== sha : true),
          });
        }
      }

      const remoteConflicts = conflictListed.map((file) => ({
        key: file.key,
        sha: file.sha || null,
        size: file.size || 0,
      }));
      const result = {
        action: 'synced',
        kind: 'notes',
        uploaded,
        applied,
        conflicts,
        remoteConflicts,
        skipped,
        summary,
        tombstoneRemote,
        assetsUploaded,
        assetsApplied,
        missingAssets,
        localCount: localNotes.length,
        remoteCount: normalListed.length,
        backendId: backend.id,
      };
      saveRunOnly(storage, backend.id, {
        action: 'notes-sync',
        summary,
        uploaded: uploaded.length,
        applied: applied.length,
        conflicts: conflicts.length,
        skipped: skipped.length,
        error: null,
      }, { notesInitialized: true });
      if (conflicts.length) {
        deps.setStatus(
          'conflict',
          conflicts.length === 1 ? '1 篇笔记双方都改过，已保留冲突副本' : `${conflicts.length} 篇笔记双方都改过，已保留冲突副本`
        );
      } else {
        deps.setStatus('synced');
      }
      return result;
    } catch (error) {
      deps.setStatus('error', deps.describe(error, storage));
      throw error;
    }
  }

  /**
   * List tombstoned local notes whose remote file still exists. Used by the
   * trash/library "云端可恢复" entry; never resurrects automatically.
   */
  async function listRestorableTombstones(tombstones = [], {
    storage,
    provider: providerOverride = null,
    assetProvider: assetProviderOverride = null,
  } = {}) {
    if (!deps.configured(storage)) return { ok: false, action: 'disabled', items: [] };
    const wanted = new Map();
    for (const tombstone of Array.isArray(tombstones) ? tombstones : []) {
      if (tombstone && tombstone.noteId) wanted.set(tombstone.noteId, tombstone);
    }
    if (!wanted.size) return { ok: true, items: [], backendId: null };
    try {
      const { provider, backend } = deps.contextForNotes(storage, null, providerOverride, assetProviderOverride);
      const listed = await provider.list();
      const baselines = backend.noteBaselines || {};
      const items = [];
      for (const file of listed || []) {
        if (!file || isConflictRemoteKey(file.key) || !wanted.has(file.key)) continue;
        if (!NOTE_ID_RE.test(file.key)) continue;
        const base = baselines[file.key] || null;
        const sha = file.sha || null;
        let hash = null;
        if (base && base.remoteSha && base.remoteSha === sha && base.contentHash) {
          hash = base.contentHash;
        }
        items.push({
          noteId: file.key,
          key: file.key,
          sha,
          hash,
          size: file.size || 0,
          changedSinceBaseline: !base || !base.remoteSha || (sha ? base.remoteSha !== sha : true),
        });
      }
      items.sort((a, b) => a.noteId.localeCompare(b.noteId));
      return { ok: true, items, backendId: backend.id };
    } catch (error) {
      return { ok: false, action: 'error', message: deps.describe(error, storage), items: [] };
    }
  }

  /**
   * Fetch one tombstoned note from the remote (plus its asset refs) for an
   * explicit user restore. Nothing is written locally here.
   */
  async function fetchTombstoneRestore(noteId, {
    storage,
    provider: providerOverride = null,
    assetProvider: assetProviderOverride = null,
  } = {}) {
    if (!deps.configured(storage)) return { ok: false, reason: 'disabled' };
    if (!noteId || !NOTE_ID_RE.test(noteId)) return { ok: false, reason: 'invalid' };
    try {
      const ctx = deps.contextForNotes(storage, null, providerOverride, assetProviderOverride);
      const { provider, assetProvider, backend } = ctx;
      const base = backend.noteBaselines?.[noteId] || null;
      const key = base?.remoteKey || noteId;
      deps.setStatus('syncing', '正在恢复云端笔记');
      const remote = await getRemoteInfo(provider, key);
      if (!remote) {
        deps.setStatus('idle');
        return { ok: false, reason: 'not-found' };
      }
      const refs = extractNoteAssetRefs(remote.bytes);
      const assetsApplied = [];
      const missingAssets = [];
      let remoteAssetsByKey = null;
      try {
        const listed = await assetProvider.list();
        remoteAssetsByKey = new Map();
        for (const file of listed || []) {
          if (parseNoteAssetFileName(file.key)) remoteAssetsByKey.set(file.key, file);
        }
      } catch {
        remoteAssetsByKey = null;
      }
      await downloadAssetsFor({
        refs,
        noteId,
        assetProvider,
        remoteAssetsByKey,
        existingShas: new Set(),
        assetsApplied,
        missingAssets,
        hashBytes: deps.hashBytes,
      });
      deps.setStatus('idle');
      return {
        ok: true,
        noteId,
        key,
        title: base?.title || '',
        bytes: remote.bytes,
        sha: remote.sha,
        hash: remote.hash,
        assetsApplied,
        missingAssets,
        backendId: backend.id,
      };
    } catch (error) {
      deps.setStatus('error', deps.describe(error, storage));
      return { ok: false, reason: 'error', message: deps.describe(error, storage) };
    }
  }

  return {
    syncNotes,
    fetchRemoteNote,
    removeRemoteConflictCopy,
    markNotePulled,
    conflictNoteIdOf,
    listRestorableTombstones,
    fetchTombstoneRestore,
  };
}

export { SYNC_NOTES_MAX_BYTES };
