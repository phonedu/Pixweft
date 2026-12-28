// Public sync controller surface.
//
// Glue-free on purpose: this module moves bytes and reports status. The editor
// decides when to push/pull and how to apply a pulled document. Every failure
// becomes a status value; nothing here throws into the editing path.
//
// Baseline/state logic lives in state.js, pure decisions in core.js, provider
// identity in backends.js; this module wires them to the legacy entry points.

import {
  SYNC_ENABLED,
  SYNC_PROVIDER,
  SYNC_MAX_BYTES,
  SYNC_NOTES_MAX_BYTES,
  SYNC_CRED_KEY,
  SYNC_STATE_KEY,
  SYNC_V2_STATE_KEY,
  SYNC_V2_SECRETS_KEY,
  SYNC_PUSH_DEBOUNCE_MS,
  SYNC_PUSH_MIN_INTERVAL_MS,
  SYNC_API_BASE,
  SYNC_GITHUB_API_BASE,
  SYNC_REMOTE_DIR,
} from './config.js';
import { createGiteeProvider } from './gitee.js';
import { createGithubProvider } from './github.js';
import { createWebDavProvider } from './webdav.js';
import { createNativeFetch } from './transport.js';
import {
  SYNC_ERROR,
  SyncError,
  isSyncError,
  redactSecrets,
  sanitizeSecret,
} from './provider.js';
import { makeBackend, notesDirFor } from './backends.js';
import {
  activeBackend,
  deleteSecret,
  loadSecrets,
  loadState,
  removeBackend,
  saveSecrets,
  saveV2State,
  secretValues,
  setActiveBackend,
  setBaseline,
  setLastRun,
  setNoteBaseline,
  setNotesInitialized,
  storageOrNull,
  upsertBackend,
} from './state.js';
import {
  conflictRemoteKey,
  isConflictRemoteKey,
  isProjectKey,
  planBackendSync,
  planNotesBackendSync,
  planProjectSync,
} from './core.js';
import {
  classifyPlan,
  deferBackgroundDownloads,
  previewItems,
  previewNoteItems,
  skipReason,
  summarizePlans,
  LIBRARY_ACTION,
} from './library.js';
import {
  encodeLibraryMeta,
  mergeLibraryMeta,
  normalizeLibraryMeta,
  parseLibraryMetaBytes,
} from './library-meta.js';
import { diag, diagError, diagnosticErrorCode } from '../diagnostics.js';

function diagnosticsProvider(storage) {
  try {
    const backend = activeBackend(loadState(storage));
    return ['gitee', 'github', 'webdav'].includes(backend?.provider) ? backend.provider : 'none';
  } catch {
    return 'none';
  }
}

function diagnosticsAction(action) {
  return ['created', 'uploaded', 'pushed', 'adopted', 'none', 'pulled', 'deferred',
    'disabled', 'stale', 'error', 'conflict', 'merged', 'skipped', 'synced'].includes(action)
    ? action
    : 'none';
}

let listener = null;
let syncStatus = { phase: 'idle', message: '', at: 0 };
// One pending slot per project: saving a second project must not drop the
// first project's queued push. Each project keeps its own debounce and its
// own rate limit, so a busy project never starves another one.
const pendingJobs = new Map();
const pushTimers = new Map();
const lastPushAt = new Map();
let pendingMetaJob = null;
let metaTimer = null;
let lastMetaPushAt = 0;
// Pushes run one after another: a burst of saves must not overlap writes.
let pushChain = Promise.resolve();

function setStatus(phase, message = '') {
  syncStatus = { phase, message, at: Date.now() };
  if (listener) {
    try {
      listener({ ...syncStatus });
    } catch {
      /* listeners never break sync */
    }
  }
}

export function setStatusListener(fn) {
  listener = fn;
}

export function getStatus() {
  return { ...syncStatus };
}

export function deviceId(storage) {
  const box = storageOrNull(storage);
  if (!box) return 'device';
  const key = 'pixeltool:sync:device';
  try {
    let id = box.getItem(key);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `d-${Date.now().toString(36)}`).slice(0, 16);
      box.setItem(key, id);
    }
    return id;
  } catch {
    return 'device';
  }
}

/** Legacy remote key = base64url(name). New syncs use the stable projectId. */
export function remoteKey(name) {
  const text = String(name || 'Untitled').slice(0, 48);
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return (btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') || 'untitled').slice(0, 64);
}

/** Old device-suffixed conflict id; kept for compatibility checks/tests. */
export function conflictId(key, device = 'device') {
  const safeDevice = String(device).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'device';
  return `${key}-conflict-${safeDevice}`;
}

export async function hashBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function secretFor(secrets, backendId) {
  const secret = secrets?.backends?.[backendId];
  return secret && typeof secret === 'object' ? secret : null;
}

function hasRequiredSecret(provider, secret) {
  if (provider === 'webdav') return Boolean(secret?.username && secret?.password);
  return Boolean(secret?.token);
}

function providerFor(backend, secret) {
  if (backend.provider === 'gitee' || backend.provider === 'github') {
    const token = secret?.token;
    if (!token) throw new SyncError(SYNC_ERROR.AUTH, '缺少访问令牌');
    if (backend.provider === 'gitee') {
      return createGiteeProvider({
        repo: backend.config.repo,
        token,
        base: backend.config.base || SYNC_API_BASE,
        remoteDir: backend.config.remoteDir || SYNC_REMOTE_DIR,
      });
    }
    return createGithubProvider({
      repo: backend.config.repo,
      token,
      base: backend.config.base || SYNC_GITHUB_API_BASE,
      remoteDir: backend.config.remoteDir || SYNC_REMOTE_DIR,
    });
  }
  if (backend.provider === 'webdav') {
    if (!secret?.username || !secret?.password) {
      throw new SyncError(SYNC_ERROR.AUTH, '缺少 WebDAV 用户名或密码');
    }
    const nativeInvoke = typeof window !== 'undefined' && window.__TAURI__?.core?.invoke;
    return createWebDavProvider({
      url: backend.config.repo,
      username: secret.username,
      password: secret.password,
      remoteDir: backend.config.remoteDir || SYNC_REMOTE_DIR,
      fetchImpl: typeof nativeInvoke === 'function' ? createNativeFetch(nativeInvoke) : undefined,
    });
  }
  throw new SyncError(SYNC_ERROR.INVALID, `未知同步提供方：${backend.provider}`);
}

function contextFor(storage, backendId = null) {
  const state = loadState(storage);
  const backend = backendId ? state.backends?.[backendId] : activeBackend(state);
  if (!backend) throw new SyncError(SYNC_ERROR.AUTH, '未配置同步仓库与令牌');
  const secrets = loadSecrets(storage);
  const secret = secretFor(secrets, backend.id);
  if (!hasRequiredSecret(backend.provider, secret)) {
    throw new SyncError(
      SYNC_ERROR.AUTH,
      backend.provider === 'webdav' ? '缺少 WebDAV 用户名或密码' : '缺少访问令牌',
    );
  }
  return { state, backend, secrets, secret, provider: providerFor(backend, secret) };
}

function providerForNotes(backend, secret) {
  const remoteDir = notesDirFor(backend);
  const ext = '.json';
  const maxBytes = SYNC_NOTES_MAX_BYTES;
  if (backend.provider === 'gitee' || backend.provider === 'github') {
    const token = secret?.token;
    if (!token) throw new SyncError(SYNC_ERROR.AUTH, '缺少访问令牌');
    if (backend.provider === 'gitee') {
      return createGiteeProvider({
        repo: backend.config.repo,
        token,
        base: backend.config.base || SYNC_API_BASE,
        remoteDir,
        ext,
        maxBytes,
      });
    }
    return createGithubProvider({
      repo: backend.config.repo,
      token,
      base: backend.config.base || SYNC_GITHUB_API_BASE,
      remoteDir,
      ext,
      maxBytes,
    });
  }
  if (backend.provider === 'webdav') {
    if (!secret?.username || !secret?.password) {
      throw new SyncError(SYNC_ERROR.AUTH, '缺少 WebDAV 用户名或密码');
    }
    const nativeInvoke = typeof window !== 'undefined' && window.__TAURI__?.core?.invoke;
    return createWebDavProvider({
      url: backend.config.repo,
      username: secret.username,
      password: secret.password,
      remoteDir,
      ext,
      maxBytes,
      fetchImpl: typeof nativeInvoke === 'function' ? createNativeFetch(nativeInvoke) : undefined,
    });
  }
  throw new SyncError(SYNC_ERROR.INVALID, `未知同步提供方：${backend.provider}`);
}

function contextForNotes(storage, backendId = null, providerOverride = null) {
  const state = loadState(storage);
  const backend = backendId ? state.backends?.[backendId] : activeBackend(state);
  if (!backend) throw new SyncError(SYNC_ERROR.AUTH, '未配置同步仓库与令牌');
  const secrets = loadSecrets(storage);
  const secret = secretFor(secrets, backend.id);
  if (!hasRequiredSecret(backend.provider, secret)) {
    throw new SyncError(
      SYNC_ERROR.AUTH,
      backend.provider === 'webdav' ? '缺少 WebDAV 用户名或密码' : '缺少访问令牌',
    );
  }
  return {
    state,
    backend,
    secrets,
    secret,
    provider: providerOverride || providerForNotes(backend, secret),
  };
}

export function loadCredentials(storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  if (!backend) return null;
  const secrets = loadSecrets(storage);
  const secret = secretFor(secrets, backend.id);
  if (!hasRequiredSecret(backend.provider, secret)) return null;
  if (backend.provider === 'gitee') return { repo: backend.config.repo, token: secret.token };
  if (backend.provider === 'webdav') {
    return {
      repo: backend.config.repo,
      username: secret.username,
      password: secret.password,
      provider: backend.provider,
    };
  }
  return { ...backend.config, token: secret.token, provider: backend.provider };
}

/** Non-secret summary of the active backend for the settings form. */
export function credentialInfo(storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  if (!backend) return null;
  const secrets = loadSecrets(storage);
  const secret = secretFor(secrets, backend.id);
  return {
    provider: backend.provider,
    repo: backend.config?.repo || '',
    hasToken: hasRequiredSecret(backend.provider, secret),
    backendId: backend.id,
  };
}

export function saveCredentials(cred, storage) {
  const box = storageOrNull(storage);
  if (!box) throw new SyncError(SYNC_ERROR.AUTH, '当前环境无法保存凭据');
  const provider = cred.provider || SYNC_PROVIDER;
  const repo = typeof cred?.repo === 'string' ? cred.repo.trim() : '';
  if (!repo) {
    throw new SyncError(
      SYNC_ERROR.AUTH,
      provider === 'webdav' ? 'WebDAV 地址、用户名和密码都必须填写' : '仓库与 token 都必须填写',
    );
  }
  const backend = makeBackend(provider, {
    repo,
    base: cred.base,
    remoteDir: cred.remoteDir,
    notesDir: cred.notesDir,
  });
  const state = loadState(storage);
  // Switching to another repository/backend must keep every old backend's
  // baselines intact; only the new backend is added/switched to active.
  const nextState = setActiveBackend(upsertBackend(state, backend), backend.id);
  const secrets = loadSecrets(storage);
  const incoming = sanitizeSecret({ token: cred.token, username: cred.username, password: cred.password });
  // Leaving the secret blank keeps the stored credential for this exact
  // backend, so the settings form never has to echo anything back.
  const resolved = { ...(secretFor(secrets, backend.id) || {}), ...incoming };
  if (provider === 'webdav') {
    if (!resolved.username || !resolved.password) {
      throw new SyncError(SYNC_ERROR.AUTH, 'WebDAV 地址、用户名和密码都必须填写');
    }
  } else if (!resolved.token) {
    throw new SyncError(SYNC_ERROR.AUTH, '仓库与 token 都必须填写');
  }
  const nextSecrets = {
    version: secrets.version,
    backends: {
      ...secrets.backends,
      [backend.id]: resolved,
    },
  };
  if (!saveSecrets(nextSecrets, box) || !saveV2State(nextState, box)) {
    throw new SyncError(SYNC_ERROR.STORAGE, '同步配置未能保存');
  }
  // Migration/legacy keys are no longer authoritative once v2 is saved.
  try {
    box.removeItem(SYNC_CRED_KEY);
    box.removeItem(SYNC_STATE_KEY);
  } catch { /* best-effort cleanup */ }
  setStatus('idle');
}

export function clearCredentials(storage) {
  const box = storageOrNull(storage);
  if (!box) return;
  const state = loadState(storage);
  const activeId = state.activeBackendId;
  if (activeId) {
    saveV2State(removeBackend(state, activeId), box);
    const secrets = loadSecrets(storage);
    saveSecrets(deleteSecret(secrets, activeId), box);
  }
  try {
    box.removeItem(SYNC_CRED_KEY);
    box.removeItem(SYNC_STATE_KEY);
  } catch { /* best-effort cleanup */ }
  setStatus(activeBackend(loadState(storage)) ? 'idle' : 'unconfigured');
}

/**
 * Remove only the stored secret of one backend, keeping its configuration and
 * baselines (and every other backend's secret). Returns false when there was
 * nothing to clear.
 */
export function clearBackendCredentials(backendId, storage) {
  const box = storageOrNull(storage);
  if (!box || !backendId) return false;
  const state = loadState(storage);
  if (!state.backends?.[backendId]) return false;
  const secrets = loadSecrets(storage);
  if (!secrets.backends?.[backendId]) return false;
  if (!saveSecrets(deleteSecret(secrets, backendId), box)) {
    throw new SyncError(SYNC_ERROR.STORAGE, '同步凭据未能清除');
  }
  setStatus(configured(storage) ? 'idle' : 'unconfigured');
  return true;
}

/** Compatibility view of the active backend's baselines in the old flat shape. */
export function loadSyncState(storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  if (!backend) return {};
  const out = {};
  for (const [id, baseline] of Object.entries(backend.baselines || {})) {
    out[id] = {
      ...baseline,
      key: baseline.remoteKey,
      sha: baseline.remoteSha,
      hash: baseline.contentHash,
    };
  }
  return out;
}

export function saveSyncState(flat, storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  if (!backend) return false;
  const baselines = {};
  for (const [id, entry] of Object.entries(flat || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const projectId = entry.projectId || id;
    baselines[projectId] = {
      projectId,
      remoteKey: entry.key || entry.remoteKey || id,
      remoteSha: entry.sha || entry.remoteSha || null,
      contentHash: entry.hash || entry.contentHash || null,
      name: entry.name || '',
      syncedAt: Number(entry.syncedAt) || 0,
      deviceId: entry.deviceId || '',
    };
  }
  return saveV2State({
    ...state,
    backends: { ...state.backends, [backend.id]: { ...backend, baselines } },
  }, storage);
}

export function configured(storage) {
  if (!SYNC_ENABLED) return false;
  const state = loadState(storage);
  const backend = activeBackend(state);
  if (!backend) return false;
  return Boolean(hasRequiredSecret(backend.provider, secretFor(loadSecrets(storage), backend.id)));
}

export function configStatus(storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  return {
    enabled: SYNC_ENABLED,
    configured: Boolean(SYNC_ENABLED && backend && hasRequiredSecret(backend.provider, secretFor(loadSecrets(storage), backend.id))),
    provider: backend?.provider || SYNC_PROVIDER,
    activeBackendId: backend?.id || null,
    maxBytes: SYNC_MAX_BYTES,
    phase: syncStatus.phase,
  };
}

export function listBackends(storage) {
  const state = loadState(storage);
  const secrets = loadSecrets(storage);
  return Object.values(state.backends || {}).map((backend) => ({
    id: backend.id,
    provider: backend.provider,
    config: { ...backend.config },
    active: backend.id === state.activeBackendId,
    hasToken: hasRequiredSecret(backend.provider, secretFor(secrets, backend.id)),
    baselineCount: Object.keys(backend.baselines || {}).length,
  }));
}

export function activateBackend(backendId, storage) {
  const state = loadState(storage);
  if (!state.backends?.[backendId]) return false;
  if (!saveV2State(setActiveBackend(state, backendId), storage)) return false;
  setStatus('idle');
  return true;
}

function describe(error, storage) {
  if (!isSyncError(error)) return '同步失败';
  return redactSecrets(error.message, secretValues(loadSecrets(storage)));
}

/** Redacted user-facing error text; exported for UI/tests. */
export function redactErrorMessage(error, storage) {
  return describe(error, storage);
}

async function getRemoteInfo(provider, key) {
  try {
    const remote = await provider.get(key);
    if (!remote) return null;
    const hash = await hashBytes(remote.bytes);
    return { ...remote, hash };
  } catch (error) {
    if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) return null;
    throw error;
  }
}

function baselineInfo(baseline) {
  return baseline
    ? {
        remoteKey: baseline.remoteKey,
        remoteSha: baseline.remoteSha,
        contentHash: baseline.contentHash,
      }
    : null;
}

function saveRunAndBaseline(storage, _state, backendId, projectId, baseline, run) {
  // Reload at write time: a backend switch or another project's save during
  // the network await must not be overwritten by our stale snapshot.
  const current = loadState(storage);
  if (!current.backends?.[backendId]) return false;
  let next = current;
  if (baseline) next = setBaseline(next, backendId, projectId, baseline);
  next = setLastRun(next, backendId, { at: Date.now(), ...run });
  return saveV2State(next, storage);
}

function markNotesConfirmed(storage, backendId) {
  const current = loadState(storage);
  if (!current.backends?.[backendId]?.notesInitialized) {
    saveV2State(setNotesInitialized(current, backendId, true), storage);
  }
}

function saveRunOnly(storage, _state, backendId, run, { notesInitialized = false } = {}) {
  const current = loadState(storage);
  if (!current.backends?.[backendId]) return false;
  let next = setLastRun(current, backendId, { at: Date.now(), ...run });
  if (notesInitialized) next = setNotesInitialized(next, backendId, true);
  return saveV2State(next, storage);
}

function baselineRecord(projectId, remoteKeyValue, remoteSha, contentHash, name, storage) {
  return {
    projectId,
    remoteKey: remoteKeyValue,
    remoteSha,
    contentHash,
    name: name || '',
    syncedAt: Date.now(),
    deviceId: deviceId(storage),
  };
}

function noteBaselineRecord(noteId, remoteKeyValue, remoteSha, contentHash, title, storage) {
  return {
    noteId,
    remoteKey: remoteKeyValue,
    remoteSha,
    contentHash,
    title: title || '',
    syncedAt: Date.now(),
    deviceId: deviceId(storage),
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

async function resolveRemoteForProject({ provider, backend, projectId, name, localHash }) {
  const baseline = backend.baselines?.[projectId] || null;
  let remoteKeyValue = baseline?.remoteKey || projectId;
  let remote = await getRemoteInfo(provider, remoteKeyValue);
  if (!remote && !baseline) {
    // Pre-v5 remotes were keyed by project name. Adopt one only when the bytes
    // match, so a rename never creates a second orphan file.
    const legacyKey = remoteKey(name);
    if (legacyKey !== remoteKeyValue) {
      const legacy = await getRemoteInfo(provider, legacyKey);
      if (legacy) {
        if (legacy.hash === localHash) {
          remoteKeyValue = legacyKey;
          remote = legacy;
        } else {
          return { baseline: null, remoteKey: remoteKeyValue, remote: null, legacyConflict: true };
        }
      }
    }
  }
  return { baseline, remoteKey: remoteKeyValue, remote, legacyConflict: false };
}

/** List remote project files. Never throws into the shell. */
export async function listRemote({ storage } = {}) {
  if (!configured(storage)) {
    return { ok: false, action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  try {
    const { provider } = contextFor(storage);
    setStatus('syncing', '正在读取云端列表');
    const files = await provider.list();
    setStatus('idle');
    return { ok: true, files };
  } catch (error) {
    diagError('sync.list_failed', error, { enums: { provider: diagnosticsProvider(storage) } });
    setStatus('error', describe(error, storage));
    return { ok: false, action: 'error', message: describe(error, storage) };
  }
}

/** Download one remote project by key. */
export async function fetchRemote(key, { storage } = {}) {
  if (!configured(storage)) {
    return { ok: false, action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  try {
    const { provider, backend } = contextFor(storage);
    setStatus('syncing', '正在下载云端工程');
    const remote = await provider.get(key);
    const hash = await hashBytes(remote.bytes);
    setStatus('idle');
    return { ok: true, bytes: remote.bytes, sha: remote.sha, hash, backendId: backend.id };
  } catch (error) {
    diagError('sync.fetch_failed', error, { enums: { provider: diagnosticsProvider(storage) } });
    setStatus('error', describe(error, storage));
    return { ok: false, action: 'error', message: describe(error, storage) };
  }
}

/** Resolve one project on the remote side without writing local storage. */
export async function lookupRemoteProject(projectId, { storage, name = '' } = {}) {
  if (!projectId) return { ok: false, reason: 'invalid' };
  if (!configured(storage)) return { ok: false, reason: 'disabled' };
  try {
    const { provider, backend } = contextFor(storage);
    const base = backend.baselines?.[projectId] || null;
    let key = base?.remoteKey || projectId;
    let remote = await getRemoteInfo(provider, key);
    if (!remote && !base && name) {
      const legacy = remoteKey(name);
      if (legacy !== key) {
        const candidate = await getRemoteInfo(provider, legacy);
        if (candidate) {
          key = legacy;
          remote = candidate;
        }
      }
    }
    if (!remote) return { ok: true, exists: false, backendId: backend.id, key };
    return {
      ok: true,
      exists: true,
      key,
      bytes: remote.bytes,
      sha: remote.sha,
      hash: remote.hash,
      backendId: backend.id,
    };
  } catch (error) {
    return { ok: false, reason: 'error', message: describe(error, storage) };
  }
}

/** Extract the original note id from a conflict-copy remote key. */
export function conflictNoteIdOf(key) {
  const match = /^(.*)-conflict-[A-Za-z0-9_-]+$/.exec(String(key || ''));
  return match && match[1] ? match[1] : null;
}

/** Download one remote note (or conflict copy) by remote key. */
export async function fetchRemoteNote(key, { storage, provider: providerOverride = null } = {}) {
  if (!configured(storage)) {
    return { ok: false, action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  try {
    const { provider, backend } = contextForNotes(storage, null, providerOverride);
    setStatus('syncing', '正在下载云端笔记');
    const remote = await getRemoteInfo(provider, key);
    if (!remote) {
      setStatus('idle');
      return { ok: false, action: 'not-found', message: '云端笔记不存在' };
    }
    setStatus('idle');
    return { ok: true, bytes: remote.bytes, sha: remote.sha, hash: remote.hash, backendId: backend.id };
  } catch (error) {
    diagError('sync.fetch_note_failed', error, { enums: { provider: diagnosticsProvider(storage) } });
    setStatus('error', describe(error, storage));
    return { ok: false, action: 'error', message: describe(error, storage) };
  }
}

/**
 * Delete one remote conflict-copy file after the user resolved it locally.
 * Ordinary notes are deliberately rejected: sync never deletes main notes.
 */
export async function removeRemoteConflictCopy(key, { storage, provider: providerOverride = null } = {}) {
  if (!configured(storage)) return { ok: false, reason: 'disabled' };
  if (!isConflictRemoteKey(key)) return { ok: false, reason: 'invalid' };
  try {
    const { provider } = contextForNotes(storage, null, providerOverride);
    const remote = await getRemoteInfo(provider, key);
    if (!remote) return { ok: true, removed: false };
    await provider.remove(key, remote.sha);
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, reason: 'error', message: describe(error, storage) };
  }
}

function markBaseline(projectId, name, key, sha, hash, storage, phase, backendId = null) {
  const state = loadState(storage);
  const backend = backendId ? state.backends?.[backendId] : activeBackend(state);
  if (!backend) {
    setStatus('error', '同步基线未保存');
    return false;
  }
  const id = projectId || key;
  const next = setBaseline(
    state,
    backend.id,
    id,
    baselineRecord(id, key || id, sha, hash, name, storage)
  );
  const ok = saveV2State(
    setLastRun(next, backend.id, { at: Date.now(), action: phase === 'synced' ? 'pulled' : phase, error: null }),
    storage
  );
  setStatus(ok ? phase : 'error', ok ? '' : '同步基线未保存');
  return ok;
}

/** Mark a freshly imported remote as the synced baseline for this project. */
export function markRemoteAdopted(projectId, name, key, sha, hash, storage, backendId = null) {
  return markBaseline(projectId, name, key, sha, hash, storage, 'synced', backendId);
}

/** Mark a pulled/applied remote as the synced baseline. */
export function markPulled(projectId, name, key, sha, hash, storage, phase = 'synced', backendId = null) {
  return markBaseline(projectId, name, key, sha, hash, storage, phase, backendId);
}

/** Mark a pulled/applied note as the synced baseline. */
export function markNotePulled(noteId, title, key, sha, hash, storage, phase = 'synced', backendId = null) {
  const state = loadState(storage);
  const backend = backendId ? state.backends?.[backendId] : activeBackend(state);
  if (!backend) {
    setStatus('error', '笔记同步基线未保存');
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
  setStatus(ok ? phase : 'error', ok ? '' : '笔记同步基线未保存');
  return ok;
}

/** The pulled bytes could not be applied; ask the user to sync again. */
export function markSyncStale(message = '本地有未保存改动，请重新同步') {
  setStatus('stale', message);
}

function staleForPlan(storage, state, backend, projectId, remoteKeyValue, plan) {
  const messages = {
    'remote-missing': '远端工程缺失，未自动重建；请手动处理',
    deferred: '',
  };
  const message = messages[plan.reason] || messages[plan.action]
    || (plan.action === 'remote-missing' ? messages['remote-missing'] : '云端已更新，请重试同步');
  setStatus(plan.action === 'deferred' ? 'idle' : 'stale', plan.action === 'deferred' ? '' : message);
  saveRunOnly(storage, state, backend.id, { action: plan.action, reason: plan.reason || '' });
  return {
    action: plan.action === 'deferred' ? 'deferred' : 'stale',
    key: remoteKeyValue,
    reason: plan.reason || plan.action,
  };
}

async function conditionalUpload({
  provider,
  storage,
  state,
  backend,
  id,
  name,
  bytes,
  hash,
  remoteKeyValue,
  remoteSha,
  hadBaseline,
}) {
  let out;
  try {
    out = await provider.put(remoteKeyValue, bytes, remoteSha);
  } catch (error) {
    if (!isSyncError(error) || error.code !== SYNC_ERROR.CONFLICT) throw error;
    // Conditional write lost the race: re-read before deciding anything.
    const fresh = await getRemoteInfo(provider, remoteKeyValue);
    if (fresh && fresh.hash === hash) {
      const saved = saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baselineRecord(id, remoteKeyValue, fresh.sha, hash, name, storage),
        { action: hadBaseline ? 'none' : 'adopted', error: null }
      );
      setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
      return { action: hadBaseline ? 'none' : 'adopted', key: remoteKeyValue };
    }
    setStatus('stale', '云端已更新，请重新同步');
    saveRunOnly(storage, state, backend.id, { action: 'stale', reason: 'conditional-conflict' });
    return { action: 'stale', key: remoteKeyValue, reason: 'conditional-conflict' };
  }
  const saved = saveRunAndBaseline(
    storage,
    state,
    backend.id,
    id,
    baselineRecord(id, remoteKeyValue, out.sha || null, hash, name, storage),
    { action: 'pushed', error: null }
  );
  setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
  return { action: 'pushed', sha: out.sha, key: remoteKeyValue };
}

/** Create/update the remote file for a local project. Never pulls. */
export async function pushOnly({ projectId, name, bytes }, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const { state, backend, provider } = contextFor(storage);
  const id = projectId || remoteKey(name);
  const hash = await hashBytes(bytes);
  setStatus('syncing', '正在推送');
  try {
    const found = await resolveRemoteForProject({ provider, backend, projectId: id, name, localHash: hash });
    if (found.legacyConflict) {
      setStatus('stale', '云端已有同名旧工程，需手动导入或另存');
      saveRunOnly(storage, state, backend.id, { action: 'stale', reason: 'legacy-name-conflict' });
      return { action: 'stale', key: found.remoteKey, reason: 'legacy-name-conflict' };
    }
    const plan = planProjectSync({
      projectId: id,
      local: { hash },
      remote: found.remote,
      base: baselineInfo(found.baseline),
      remoteKey: found.remoteKey,
    });
    if (plan.action === 'equal') {
      const saved = saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baselineRecord(id, found.remoteKey, found.remote.sha, found.remote.hash || hash, name, storage),
        { action: found.baseline ? 'none' : 'adopted', error: null }
      );
      setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
      return { action: found.baseline ? 'none' : 'adopted', key: found.remoteKey };
    }
    if (plan.action === 'create') {
      const out = await provider.put(found.remoteKey, bytes, null);
      const saved = saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baselineRecord(id, found.remoteKey, out.sha || null, hash, name, storage),
        { action: 'created', error: null }
      );
      setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
      return { action: 'created', sha: out.sha, key: found.remoteKey };
    }
    if (plan.action === 'upload') {
      return await conditionalUpload({
        provider,
        storage,
        state,
        backend,
        id,
        name,
        bytes,
        hash,
        remoteKeyValue: found.remoteKey,
        remoteSha: found.remote.sha,
        hadBaseline: Boolean(found.baseline),
      });
    }
    return staleForPlan(storage, state, backend, id, found.remoteKey, plan);
  } catch (error) {
    setStatus('error', describe(error, storage));
    throw error;
  }
}

/** Manual/boot sync. Returns {action:'pull', key, remote, conflict} when the
 *  caller must apply the remote document, or a push result otherwise. */
export async function syncNow({ projectId, name, bytes, dirty = false }, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const { state, backend, provider } = contextFor(storage);
  const id = projectId || remoteKey(name);
  const hash = await hashBytes(bytes);
  setStatus('syncing', '正在同步');
  try {
    const found = await resolveRemoteForProject({ provider, backend, projectId: id, name, localHash: hash });
    if (found.legacyConflict) {
      setStatus('stale', '云端已有同名旧工程，需手动导入或另存');
      saveRunOnly(storage, state, backend.id, { action: 'stale', reason: 'legacy-name-conflict' });
      return { action: 'stale', key: found.remoteKey, reason: 'legacy-name-conflict' };
    }
    const plan = planProjectSync({
      projectId: id,
      local: { hash, dirty },
      remote: found.remote,
      base: baselineInfo(found.baseline),
      remoteKey: found.remoteKey,
    });
    if (plan.action === 'equal') {
      const baseline = baselineRecord(
        id,
        found.remoteKey,
        found.remote.sha,
        found.remote.hash || hash,
        name,
        storage
      );
      const saved = saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baseline,
        { action: found.baseline ? 'none' : 'adopted', error: null }
      );
      setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
      return { action: found.baseline ? 'none' : 'adopted', key: found.remoteKey };
    }
    if (plan.action === 'create') {
      const out = await provider.put(found.remoteKey, bytes, null);
      const saved = saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baselineRecord(id, found.remoteKey, out.sha || null, hash, name, storage),
        { action: 'created', error: null }
      );
      setStatus(saved ? 'synced' : 'error', saved ? '' : '同步基线未保存');
      return { action: 'created', sha: out.sha, key: found.remoteKey };
    }
    if (plan.action === 'upload') {
      return await conditionalUpload({
        provider,
        storage,
        state,
        backend,
        id,
        name,
        bytes,
        hash,
        remoteKeyValue: found.remoteKey,
        remoteSha: found.remote.sha,
        hadBaseline: Boolean(found.baseline),
      });
    }
    if (plan.action === 'download') {
      setStatus('pulled');
      return {
        action: 'pull',
        key: found.remoteKey,
        backendId: backend.id,
        remote: {
          bytes: found.remote.bytes,
          sha: found.remote.sha,
          hash: found.remote.hash,
        },
        conflict: false,
      };
    }
    if (plan.action === 'conflict') {
      const conflictKeyValue = plan.conflictKey;
      let existing = null;
      try {
        existing = await getRemoteInfo(provider, conflictKeyValue);
      } catch (error) {
        if (!isSyncError(error) || error.code !== SYNC_ERROR.NOT_FOUND) throw error;
      }
      if (!existing) {
        await provider.put(conflictKeyValue, bytes, null);
      } else if (existing.hash !== hash) {
        await provider.put(conflictKeyValue, bytes, existing.sha);
      }
      const message = plan.reason === 'first-contact-different'
        ? '云端已有同名工程；本地版本已另存冲突副本'
        : '已上传冲突副本，载入云端版本';
      setStatus('conflict', message);
      saveRunOnly(storage, state, backend.id, { action: 'conflict', conflictKey: conflictKeyValue });
      return {
        action: 'pull',
        key: found.remoteKey,
        backendId: backend.id,
        conflict: true,
        conflictKey: conflictKeyValue,
        remote: {
          bytes: found.remote.bytes,
          sha: found.remote.sha,
          hash: found.remote.hash,
        },
      };
    }
    return staleForPlan(storage, state, backend, id, found.remoteKey, plan);
  } catch (error) {
    setStatus('error', describe(error, storage));
    throw error;
  }
}

/** Boot-time pull only when the remote changed and the local copy is clean. */
export async function pullIfRemoteNewer({ projectId, name, hash } = {}, { storage } = {}) {
  if (!configured(storage)) return { action: 'disabled' };
  const { state, backend, provider } = contextFor(storage);
  const id = projectId || remoteKey(name);
  const baseline = backend.baselines?.[id] || null;
  if (!baseline) return { action: 'none' };
  try {
    const remote = await getRemoteInfo(provider, baseline.remoteKey || id);
    if (!remote || remote.sha === baseline.remoteSha) return { action: 'none' };
    if (baseline.contentHash && hash !== baseline.contentHash) return { action: 'local-dirty' };
    const plan = planProjectSync({
      projectId: id,
      local: { hash },
      remote,
      base: baselineInfo(baseline),
      remoteKey: baseline.remoteKey || id,
    });
    if (plan.action === 'download') {
      setStatus('pulled');
      return {
        action: 'pull',
        key: baseline.remoteKey || id,
        backendId: backend.id,
        remote: { bytes: remote.bytes, sha: remote.sha, hash: remote.hash },
        conflict: false,
      };
    }
    if (plan.action === 'equal') {
      saveRunAndBaseline(
        storage,
        state,
        backend.id,
        id,
        baselineRecord(id, baseline.remoteKey || id, remote.sha, remote.hash, name, storage),
        { action: 'none', error: null }
      );
    }
    return { action: 'none' };
  } catch (error) {
    setStatus('error', describe(error, storage));
    return { action: 'error', reason: (error && error.code) || '' };
  }
}

/**
 * User facing notice for a push that did not land.
 *
 * A conditional write can lose the race against another device; the push
 * then stops without touching the remote. The local save is safe, but the
 * user has to know that the change is not on the remote yet.
 */
/**
 * User facing notice for a push that did not land.
 *
 * A conditional write can lose the race against another device; the push
 * then stops without touching the remote. The local save is safe, but the
 * user has to know that the change is not on the remote yet.
 *
 * Every branch says the same thing first: the change did not reach the
 * remote. The reason only decides where the user is sent next.
 */
export function pushNotice(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.action === 'stale') {
    const reason = result.reason || '';
    if (reason === 'conditional-conflict' || reason === SYNC_ERROR.CONFLICT) {
      return '云端已更新，本次改动未上云；到设置「同步全部工程」可另存冲突副本';
    }
    if (reason === 'legacy-name-conflict') {
      return '云端已有同名旧工程，本次改动未上云；到设置「同步全部工程」可手动导入或另存';
    }
    if (reason === 'remote-missing') {
      return '云端工程已不在，本次改动未上云；到设置「同步全部工程」可手动处理';
    }
    return '本次改动未上云，只保存在本机';
  }
  if (result.action === 'error') {
    return result.reason === SYNC_ERROR.CONFLICT
      ? '云端已更新，本次改动未上云；到设置「同步全部工程」可另存冲突副本'
      : '同步失败，本次改动未上云，只保存在本机';
  }
  return null;
}

export function schedulePush(job, { storage, onResult } = {}) {
  if (!configured(storage)) return { scheduled: false };
  if (!job || !job.name || !job.bytes) return { scheduled: false };
  const withId = { ...job, projectId: job.projectId || remoteKey(job.name) };
  const key = withId.projectId;
  // The newest bytes win, but only for this project: another project's queued
  // push stays queued. The shell passes one shared reporter, so replacing an
  // entry never leaves a caller waiting for a result that cannot arrive.
  pendingJobs.set(key, { job: withId, storage, onResult });
  if (pushTimers.has(key)) return { scheduled: true };
  const last = lastPushAt.get(key) || 0;
  const since = Date.now() - last;
  const delay = last === 0
    ? SYNC_PUSH_DEBOUNCE_MS
    : Math.max(SYNC_PUSH_DEBOUNCE_MS, SYNC_PUSH_MIN_INTERVAL_MS - since);
  const timer = setTimeout(() => {
    pushTimers.delete(key);
    const next = pendingJobs.get(key);
    if (!next) return;
    pendingJobs.delete(key);
    // One push at a time: two concurrent pushes would race for the same
    // baseline in local storage. A slow push (it is bounded by the request
    // timeout) therefore delays the projects queued behind it.
    pushChain = pushChain.then(() => runScheduledPush(key, next));
  }, delay);
  pushTimers.set(key, timer);
  return { scheduled: true };
}

/**
 * Push one queued project and report the outcome to whoever queued it.
 *
 * The rate limit is stamped when the push actually starts, so a project that
 * waited behind another project's slow push still keeps its own interval.
 */
async function runScheduledPush(key, next) {
  lastPushAt.set(key, Date.now());
  const provider = diagnosticsProvider(next.storage);
  const bytes = next.job?.bytes?.length || 0;
  try {
    const result = await pushOnly(next.job, { storage: next.storage });
    if (result && result.action === 'error') {
      diag('sync.auto_push_failed', {
        enums: { provider, action: 'error', error: diagnosticErrorCode({ code: result.reason }) },
        nums: { bytes, status: result.status },
      });
    } else if (result) {
      diag('sync.auto_push', {
        enums: { provider, action: diagnosticsAction(result.action) },
        nums: { bytes },
      });
    }
    if (typeof next.onResult === 'function') next.onResult(result);
  } catch (error) {
    diag('sync.auto_push_failed', {
      enums: { provider, action: 'error', error: diagnosticErrorCode(error) },
      nums: { bytes, status: error && Number(error.status) },
    });
    /* status already reports it; local save is unaffected */
    if (typeof next.onResult === 'function') {
      next.onResult({ action: 'error', reason: (error && error.code) || 'push-failed' });
    }
  }
}

/**
 * Drop every queued push. A push that already started keeps running: a
 * remote write cannot be taken back.
 */
export function cancelScheduledPush() {
  for (const timer of pushTimers.values()) clearTimeout(timer);
  pushTimers.clear();
  pendingJobs.clear();
  if (metaTimer) clearTimeout(metaTimer);
  metaTimer = null;
  pendingMetaJob = null;
}

export function init() {
  if (!SYNC_ENABLED) return { enabled: false };
  const cred = loadCredentials();
  setStatus(cred ? 'idle' : 'unconfigured');
  return { enabled: Boolean(cred), configured: Boolean(cred) };
}

/** Baselines indexed by the remote key they were written under. */
function baselinesByRemoteKey(baselines) {
  const map = new Map();
  for (const [projectId, baseline] of Object.entries(baselines || {})) {
    if (!baseline) continue;
    map.set(baseline.remoteKey || projectId, baseline);
  }
  return map;
}

/**
 * Remote listing with content hashes.
 * A file whose sha still matches the baseline keeps the recorded hash: the
 * bytes do not have to be downloaded again on every run.
 */
async function remoteSnapshot(provider, baselines, listedFiles = null) {
  const files = Array.isArray(listedFiles) ? listedFiles : await provider.list();
  const byKey = baselinesByRemoteKey(baselines);
  const out = [];
  const invalid = [];
  for (const file of files) {
    const key = String(file.key || '');
    // Classify BEFORE downloading: an illegal or over-long remote key would
    // otherwise throw inside provider.get and abort the whole library sync.
    const conflict = isConflictRemoteKey(key);
    if (!key || key.length > 96 || (!conflict && !isProjectKey(key))) {
      invalid.push(file);
      continue;
    }
    const base = byKey.get(file.key);
    if (base && base.remoteSha && base.remoteSha === file.sha && base.contentHash) {
      out.push({ key: file.key, sha: file.sha, hash: base.contentHash, bytes: null });
      continue;
    }
    let remote;
    try {
      remote = await provider.get(file.key);
    } catch (error) {
      // The file vanished between the listing and the read: it is gone, not
      // a failed sync.
      if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) continue;
      throw error;
    }
    const bytes = remote.bytes;
    out.push({ key: file.key, sha: remote.sha || file.sha, hash: await hashBytes(bytes), bytes });
  }
  return { files: out, invalid };
}

/**
 * Upload the local bytes as a deterministic conflict copy.
 * The copy is idempotent: the same content hash maps to the same key, so a
 * repeated run rewrites the same file instead of piling up copies.
 */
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

function supportsLibraryMeta(provider) {
  return typeof provider?.getLibraryMeta === 'function'
    && typeof provider?.putLibraryMeta === 'function';
}

async function fetchRemoteLibraryMeta(provider) {
  try {
    return await provider.getLibraryMeta();
  } catch (error) {
    if (isSyncError(error) && error.code === SYNC_ERROR.NOT_FOUND) return null;
    throw error;
  }
}

/**
 * Merge categories and category/archive marks with the remote sidecar and
 * upload only when the merged result differs. A conditional-write conflict
 * re-reads the remote once and merges again, so two devices do not overwrite
 * each other with a stale full snapshot.
 */
async function syncLibraryMetaWithProvider(provider, localRaw) {
  if (!supportsLibraryMeta(provider)) return { supported: false };
  const localMeta = normalizeLibraryMeta(localRaw);
  let remote = await fetchRemoteLibraryMeta(provider);
  let remoteMeta = remote ? parseLibraryMetaBytes(remote.bytes) : normalizeLibraryMeta(null);
  let merged = mergeLibraryMeta(localMeta, remoteMeta);
  let remoteSha = remote?.sha || null;
  let uploaded = false;

  async function upload(result, sha) {
    const out = await provider.putLibraryMeta(encodeLibraryMeta(result.merged), sha);
    remoteSha = out.sha || remoteSha;
    uploaded = true;
  }

  if (merged.remoteChanged) {
    try {
      await upload(merged, remoteSha);
    } catch (error) {
      if (!isSyncError(error) || error.code !== SYNC_ERROR.CONFLICT) throw error;
      remote = await fetchRemoteLibraryMeta(provider);
      remoteMeta = remote ? parseLibraryMetaBytes(remote.bytes) : normalizeLibraryMeta(null);
      merged = mergeLibraryMeta(localMeta, remoteMeta);
      if (merged.remoteChanged) await upload(merged, remote?.sha || null);
    }
  }

  return {
    supported: true,
    merged: merged.merged,
    localChanged: merged.localChanged,
    remoteChanged: merged.remoteChanged,
    uploaded,
    sha: remoteSha,
  };
}

/** Sync only the library organization sidecar against the active backend. */
export async function syncLibraryMeta(libraryMeta, { storage } = {}) {
  if (!configured(storage)) {
    return { action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  const { backend, provider } = contextFor(storage);
  if (!supportsLibraryMeta(provider)) return { action: 'unsupported', backendId: backend.id };
  setStatus('syncing', '正在同步分类与归档');
  try {
    const out = await syncLibraryMetaWithProvider(provider, libraryMeta);
    setStatus('synced');
    return { action: 'synced', backendId: backend.id, ...out };
  } catch (error) {
    diagError('sync.meta_failed', error, { enums: { provider: diagnosticsProvider(storage) } });
    setStatus('error', describe(error, storage));
    throw error;
  }
}

/**
 * Queue a background sync of the organization sidecar after a local edit.
 * `buildPayload` is called when the timer fires so rapid edits collapse into
 * the latest category/archive state instead of uploading stale snapshots.
 */
export function scheduleLibraryMetaPush(buildPayload, {
  storage,
  onResult,
  delay = SYNC_PUSH_DEBOUNCE_MS,
  minInterval = SYNC_PUSH_MIN_INTERVAL_MS,
} = {}) {
  if (!configured(storage)) return { scheduled: false };
  pendingMetaJob = { buildPayload, storage, onResult };
  if (metaTimer) clearTimeout(metaTimer);
  const wait = Math.max(0, delay, minInterval - (Date.now() - lastMetaPushAt));
  metaTimer = setTimeout(() => {
    metaTimer = null;
    const next = pendingMetaJob;
    pendingMetaJob = null;
    if (!next) return;
    pushChain = pushChain.then(() => runScheduledMetaPush(next));
  }, wait);
  return { scheduled: true };
}

async function runScheduledMetaPush(next) {
  lastMetaPushAt = Date.now();
  try {
    const payload = typeof next.buildPayload === 'function' ? next.buildPayload() : next.buildPayload;
    const result = await syncLibraryMeta(payload, { storage: next.storage });
    diag('sync.meta_synced', {
      enums: { provider: diagnosticsProvider(next.storage), action: diagnosticsAction(result?.action) },
      bools: { merged: Boolean(result?.localChanged || result?.remoteChanged) },
    });
    if (typeof next.onResult === 'function') next.onResult(result);
  } catch (error) {
    diagError('sync.meta_failed', error, { enums: { provider: diagnosticsProvider(next.storage) } });
    if (typeof next.onResult === 'function') {
      next.onResult({ action: 'error', reason: (error && error.code) || 'meta-push-failed' });
    }
  }
}

/**
 * Sync the whole project library against one backend.
 *
 * `projects` comes from the shell: every local record with its content
 * hash and bytes. The controller moves bytes and reports what the shell has
 * to apply locally; it never writes to the project library itself.
 *
 * Rules that must not drift:
 * - deletions never travel: a missing local project keeps its remote file;
 * - a missing remote file is never re-created behind the user's back;
 * - a first sync against a backend without baselines returns a preview and
 *   writes nothing until the user confirms;
 * - a cloud project is imported as a new local record, never over one.
 */
export async function syncLibrary({
  projects = [],
  confirm = false,
  previewOnly = false,
  libraryMeta = null,
} = {}, { storage } = {}) {
  if (!configured(storage)) {
    return { action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  const { state, backend, provider } = contextFor(storage);
  const baselines = backend.baselines || {};
  setStatus('syncing', '正在同步工程库');
  try {
    const snapshot = await remoteSnapshot(provider, baselines);
    const remoteFiles = snapshot.files;
    const remoteByKey = new Map(remoteFiles.map((file) => [file.key, file]));
    // A project without a baseline may still own a pre-v5 remote file that
    // was keyed by the project name. Adopting that key keeps one project on
    // one remote file instead of importing the same work twice.
    const localProjects = projects.map((project) => {
      const base = baselines[project.projectId];
      const openInBackground = Boolean(project.openInBackground);
      if (base) {
        return {
          projectId: project.projectId,
          name: project.name,
          hash: project.hash,
          dirty: Boolean(project.dirty),
          openInBackground,
        };
      }
      let key = project.projectId;
      if (!remoteByKey.has(key)) {
        const legacyKey = remoteKey(project.name);
        if (legacyKey !== key && remoteByKey.has(legacyKey)) key = legacyKey;
      }
      return {
        projectId: project.projectId,
        remoteKey: key,
        name: project.name,
        hash: project.hash,
        dirty: Boolean(project.dirty),
        openInBackground,
      };
    });
    // A pull for a project still open in a background tab is deferred: its
    // local record must stay as the tab's canvas until that tab closes,
    // otherwise the next save from the tab would push stale bytes back.
    const backendPlan = planBackendSync({ localProjects, remoteFiles, baselines });
    const plans = deferBackgroundDownloads(backendPlan.plans, localProjects);
    const invalidRemote = [...snapshot.invalid, ...(backendPlan.invalidRemoteFiles || [])];
    const invalidSkipped = invalidRemote.map((file) => ({
      projectId: file.key,
      name: file.key,
      reason: '云端文件名不符合工程 id 规则，已跳过',
      action: 'skip',
      code: 'invalid-remote-key',
    }));
    const names = Object.fromEntries(projects.map((project) => [project.projectId, project.name]));
    const summary = summarizePlans(plans);
    summary.total += invalidSkipped.length;
    summary.skip += invalidSkipped.length;
    const firstSync = Object.keys(baselines).length === 0;
    if ((firstSync && !confirm) || previewOnly) {
      setStatus('preview', '首次同步需要确认');
      return {
        action: 'preview',
        preview: [
          ...invalidSkipped.map((row) => ({ projectId: row.projectId, name: row.name, kind: 'skip', text: row.reason })),
          ...previewItems(plans, names),
        ],
        summary,
        skipped: invalidSkipped,
        localCount: projects.length,
        remoteCount: remoteFiles.length + invalidRemote.length,
        backendId: backend.id,
      };
    }

    const projectById = new Map(projects.map((project) => [project.projectId, project]));
    const uploaded = [];
    const applied = [];
    const conflicts = [];
    const skipped = [...invalidSkipped];

    for (const plan of plans) {
      const classified = classifyPlan(plan);
      const { kind } = classified;
      const project = projectById.get(plan.projectId) || null;
      const name = project?.name || plan.projectId;

      if (kind === LIBRARY_ACTION.EQUAL) {
        // First contact with equal content adopts the remote file instead of
        // uploading a second copy; a rewritten remote file (new sha, same
        // bytes) refreshes the baseline so it is not downloaded again.
        const remote = remoteByKey.get(plan.remoteKey);
        const sha = remote?.sha || plan.remoteSha || null;
        const hash = remote?.hash || plan.remoteHash || null;
        const base = baselines[plan.projectId];
        if (!base || base.remoteSha !== sha || base.contentHash !== hash) {
          saveRunAndBaseline(
            storage,
            state,
            backend.id,
            plan.projectId,
            baselineRecord(plan.projectId, plan.remoteKey, sha, hash, name, storage),
            { action: base ? 'none' : 'adopted', error: null }
          );
        }
        continue;
      }

      if (kind === LIBRARY_ACTION.UPLOAD) {
        const bytes = project?.bytes;
        if (!bytes) {
          skipped.push({ projectId: plan.projectId, name, reason: '本机内容不可用', action: plan.action, code: 'missing-bytes' });
          continue;
        }
        try {
          const expected = plan.action === 'create' ? null : (plan.remoteSha || null);
          const out = await provider.put(plan.remoteKey, bytes, expected);
          saveRunAndBaseline(
            storage,
            state,
            backend.id,
            plan.projectId,
            baselineRecord(plan.projectId, plan.remoteKey, out.sha || null, plan.localHash, name, storage),
            { action: plan.action === 'create' ? 'created' : 'pushed', error: null }
          );
          uploaded.push({ projectId: plan.projectId, name, key: plan.remoteKey });
        } catch (error) {
          if (!isSyncError(error) || error.code !== SYNC_ERROR.CONFLICT) throw error;
          // The remote moved while we were planning: read it back before
          // deciding whether this is a conflict or a lost race.
          const fresh = await getRemoteInfo(provider, plan.remoteKey);
          if (fresh && fresh.hash === plan.localHash) {
            saveRunAndBaseline(
              storage,
              state,
              backend.id,
              plan.projectId,
              baselineRecord(plan.projectId, plan.remoteKey, fresh.sha, plan.localHash, name, storage),
              { action: 'none', error: null }
            );
            continue;
          }
          const copy = await uploadConflictCopy(provider, plan.conflictKey || conflictRemoteKey(plan.projectId, plan.localHash), bytes, plan.localHash);
          conflicts.push({
            projectId: plan.projectId,
            name,
            key: plan.remoteKey,
            conflictKey: copy.key,
            sha: fresh?.sha || plan.remoteSha || null,
            hash: fresh?.hash || plan.remoteHash || null,
            bytes: fresh?.bytes || null,
          });
        }
        continue;
      }

      if (kind === LIBRARY_ACTION.CONFLICT) {
        const remote = remoteByKey.get(plan.remoteKey);
        let conflictKey = plan.conflictKey;
        if (project?.bytes && conflictKey) {
          const copy = await uploadConflictCopy(provider, conflictKey, project.bytes, plan.localHash);
          conflictKey = copy.key;
        }
        conflicts.push({
          projectId: plan.projectId,
          name,
          key: plan.remoteKey,
          conflictKey,
          sha: remote?.sha || plan.remoteSha || null,
          hash: remote?.hash || plan.remoteHash || null,
          bytes: remote?.bytes || null,
        });
        continue;
      }

      if (kind === LIBRARY_ACTION.IMPORT || kind === LIBRARY_ACTION.DOWNLOAD) {
        let remote = remoteByKey.get(plan.remoteKey);
        if (!remote?.bytes) {
          remote = await getRemoteInfo(provider, plan.remoteKey);
        }
        applied.push({
          kind: kind === LIBRARY_ACTION.IMPORT ? 'import' : 'download',
          projectId: plan.projectId,
          name,
          key: plan.remoteKey,
          bytes: remote?.bytes || null,
          sha: remote?.sha || plan.remoteSha || null,
          hash: remote?.hash || plan.remoteHash || null,
        });
        continue;
      }

      skipped.push({
        projectId: plan.projectId,
        name,
        reason: skipReason(plan),
        action: plan.action,
        code: classified.reason,
      });
    }

    let libraryMetaResult = null;
    if (libraryMeta) {
      try {
        libraryMetaResult = await syncLibraryMetaWithProvider(provider, libraryMeta);
      } catch (error) {
        libraryMetaResult = { supported: true, error: describe(error, storage) };
      }
    }

    const result = {
      action: 'synced',
      uploaded,
      applied,
      conflicts,
      skipped,
      summary,
      libraryMeta: libraryMetaResult,
      localCount: projects.length,
      remoteCount: remoteFiles.length,
      backendId: backend.id,
    };
    saveRunOnly(storage, state, backend.id, {
      action: 'library-sync',
      summary,
      uploaded: uploaded.length,
      applied: applied.length,
      conflicts: conflicts.length,
      skipped: skipped.length,
      error: null,
    });
    if (conflicts.length) {
      setStatus('conflict', conflicts.length === 1 ? '1 个工程双方都改过，已保留冲突副本' : `${conflicts.length} 个工程双方都改过，已保留冲突副本`);
    } else if (libraryMetaResult?.error) {
      setStatus('error', libraryMetaResult.error);
    } else {
      setStatus('synced');
    }
    return result;
  } catch (error) {
    setStatus('error', describe(error, storage));
    throw error;
  }
}

/**
 * Sync all local notes against the backend's notes directory.
 *
 * `notes` comes from the shell: `{ noteId, title, bytes, hash, dirty? }`.
 * Rules mirror project sync and add the note-specific guarantees:
 * - local tombstones are never resurrected from cloud;
 * - local deletion is not propagated to the remote file;
 * - remote conflict copies become read-only local rows (`conflicts` and
 *   `remoteConflicts`), never merged into the main note;
 * - a first sync without baselines returns a preview and writes nothing.
 * The controller never writes local storage; the shell applies `applied` and
 * `conflicts`, then calls `markNotePulled` for each applied remote note.
 */
export async function syncNotes({
  notes = [],
  tombstones = [],
  confirm = false,
  previewOnly = false,
} = {}, { storage, provider: providerOverride = null } = {}) {
  if (!configured(storage)) {
    return { action: 'disabled', message: '未配置同步仓库与令牌' };
  }
  const { state, backend, provider } = contextForNotes(storage, null, providerOverride);
  const baselines = backend.noteBaselines || {};
  // Recording the confirmation before any network work keeps a confirmed first
  // sync from asking for the same confirmation again after a transient failure.
  if (confirm && !previewOnly) markNotesConfirmed(storage, backend.id);
  setStatus('syncing', '正在同步笔记');
  try {
    const listed = await provider.list();
    const tombstoneByKey = new Map();
    for (const tombstone of tombstones || []) {
      if (tombstone && tombstone.noteId) tombstoneByKey.set(tombstone.noteId, tombstone);
    }
    const normalListed = listed.filter((file) => !isConflictRemoteKey(file.key));
    const conflictListed = listed.filter((file) => isConflictRemoteKey(file.key)
      && !tombstoneByKey.has(file.key));
    const noteSnapshot = await remoteSnapshot(provider, baselines, normalListed);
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
    if ((firstSync && !confirm) || previewOnly) {
      setStatus('preview', '首次同步需要确认');
      return {
        action: 'preview',
        kind: 'notes',
        preview: [...previewNoteItems(plans, names), ...conflictPreview, ...invalidPreview],
        summary,
        localCount: localNotes.length,
        remoteCount: normalListed.length,
        conflictCount: conflictListed.length,
        backendId: backend.id,
      };
    }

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

    for (const plan of plans) {
      const classified = classifyPlan(plan);
      const { kind } = classified;
      const local = noteById.get(plan.noteId) || null;
      const title = local?.title || plan.noteId;

      if (kind === LIBRARY_ACTION.EQUAL) {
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
      localCount: localNotes.length,
      remoteCount: normalListed.length,
      backendId: backend.id,
    };
    saveRunOnly(storage, state, backend.id, {
      action: 'notes-sync',
      summary,
      uploaded: uploaded.length,
      applied: applied.length,
      conflicts: conflicts.length,
      skipped: skipped.length,
      error: null,
    }, { notesInitialized: true });
    if (conflicts.length) {
      setStatus(
        'conflict',
        conflicts.length === 1 ? '1 篇笔记双方都改过，已保留冲突副本' : `${conflicts.length} 篇笔记双方都改过，已保留冲突副本`
      );
    } else {
      setStatus('synced');
    }
    return result;
  } catch (error) {
    setStatus('error', describe(error, storage));
    throw error;
  }
}

/** Library-level status for the settings page and the home badge. */
export function libraryStatus(storage) {
  const state = loadState(storage);
  const backend = activeBackend(state);
  const secrets = loadSecrets(storage);
  const baselines = backend?.baselines || {};
  const noteBaselines = backend?.noteBaselines || {};
  const lastRun = backend?.lastRun || null;
  return {
    configured: Boolean(SYNC_ENABLED && backend && hasRequiredSecret(backend.provider, secretFor(secrets, backend.id))),
    backendId: backend?.id || null,
    synced: Object.keys(baselines).length,
    noteSynced: Object.keys(noteBaselines).length,
    notesInitialized: Boolean(backend?.notesInitialized),
    lastRun,
    summary: lastRun?.summary || null,
  };
}

export {
  SYNC_ENABLED,
  SYNC_ERROR,
  SyncError,
  isSyncError,
  conflictRemoteKey,
  isConflictRemoteKey,
  SYNC_V2_STATE_KEY,
  SYNC_V2_SECRETS_KEY,
};
