// Pure whole-file sync decisions.
//
// No fetch, DOM or storage access here: callers provide already-computed
// content hashes (SHA-256 of the complete .pxproj bytes). Keeping this module
// side-effect free makes the three-way table and guards directly testable and
// easy to port to another shell later.

import { SYNC_ERROR, SyncError } from './provider.js';

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Notes use bare UUIDs everywhere (note id, block id, ref id); conflict-copy
// remote keys are a separate key suffix outside the NoteDoc id namespace.
export const NOTE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_RE = /^[0-9a-f]{8,64}$/;

/** True when `value` is a valid project id / ordinary remote key. */
export function isProjectKey(value) {
  return PROJECT_ID_RE.test(String(value || ''));
}

/** Deterministic remote key for a conflict copy; never a normal project key. */
export function conflictRemoteKey(projectId, contentHash) {
  if (!PROJECT_ID_RE.test(projectId || '')) {
    throw new SyncError(SYNC_ERROR.INVALID, '同步工程 id 含非法字符');
  }
  const hash = String(contentHash || '').toLowerCase();
  if (!HASH_RE.test(hash)) {
    throw new SyncError(SYNC_ERROR.INVALID, '冲突副本需要内容 hash');
  }
  return `${projectId}-conflict-${hash.slice(0, 8)}`;
}

/** Conflict copies (new hash keys and old device-suffixed keys) are not claims. */
export function isConflictRemoteKey(key) {
  return /-conflict-[A-Za-z0-9_-]+$/.test(String(key || ''));
}

function hasLocal(local) {
  return Boolean(local && local.exists !== false);
}

function hasRemote(remote) {
  return Boolean(remote && remote.exists !== false);
}

/**
 * Plan one project against one backend.
 *
 * `local`: `{ hash, dirty? }` or null/absent.
 * `remote`: `{ sha, hash }` or null/absent; `hash` is required when remote exists.
 * `base`: previous baseline `{ remoteKey, remoteSha, contentHash }` or null.
 *
 * Deletions are never propagated by this core: a missing local project with a
 * baseline returns `local-deleted`, and a missing remote with a baseline
 * returns `remote-missing`, both for the UI/preview layer to handle. First
 * contact never overwrites: equal content is adopted, different content is a
 * conflict needing confirmation.
 */
export function planProjectSync({ projectId, local, remote, base, remoteKey } = {}) {
  if (!PROJECT_ID_RE.test(projectId || '')) {
    throw new SyncError(SYNC_ERROR.INVALID, '同步工程 id 含非法字符');
  }
  const lp = hasLocal(local) ? local : null;
  const rp = hasRemote(remote) ? remote : null;
  const b = base || null;
  const key = b?.remoteKey || remoteKey || projectId;
  const localHash = lp?.hash || null;
  if (lp && !localHash) {
    throw new SyncError(SYNC_ERROR.INVALID, '本地内容 hash 缺失，无法规划同步');
  }

  if (lp?.dirty) {
    return { action: 'deferred', reason: 'local-dirty', projectId, remoteKey: key };
  }
  if (rp && !rp.hash) {
    throw new SyncError(SYNC_ERROR.INVALID, '远端内容 hash 缺失，无法规划同步');
  }
  const remoteHash = rp?.hash || null;
  const remoteSha = rp?.sha || null;

  if (!lp) {
    if (!rp) return { action: 'none', reason: 'both-missing', projectId, remoteKey: key };
    if (b) return { action: 'local-deleted', reason: 'local-missing-with-baseline', projectId, remoteKey: key };
    return {
      action: 'download',
      reason: 'first-contact-remote-only',
      projectId,
      remoteKey: key,
      remoteSha,
      remoteHash,
      firstSync: true,
      needsConfirmation: true,
    };
  }

  if (!rp) {
    if (b) {
      return { action: 'remote-missing', reason: 'remote-missing-with-baseline', projectId, remoteKey: key };
    }
    return {
      action: 'create',
      reason: 'first-contact-local-only',
      projectId,
      remoteKey: key,
      localHash,
      firstSync: true,
      needsConfirmation: false,
    };
  }

  if (localHash && remoteHash && localHash === remoteHash) {
    const converged = Boolean(b && localHash !== b.contentHash && remoteSha !== b.remoteSha);
    return {
      action: 'equal',
      reason: !b ? 'first-contact-equal' : converged ? 'converged' : 'same-content',
      projectId,
      remoteKey: key,
      remoteSha,
      remoteHash,
      firstSync: !b,
      needsConfirmation: false,
    };
  }

  if (!b) {
    return {
      action: 'conflict',
      reason: 'first-contact-different',
      projectId,
      remoteKey: key,
      conflictKey: conflictRemoteKey(projectId, localHash),
      localHash,
      remoteSha,
      remoteHash,
      firstSync: true,
      needsConfirmation: true,
    };
  }

  const baseHash = b.contentHash || null;
  const baseSha = b.remoteSha || null;
  const localUnchanged = Boolean(baseHash) && localHash === baseHash;
  const remoteUnchanged = Boolean(baseSha) && remoteSha === baseSha;

  if (localUnchanged && remoteUnchanged) {
    return {
      action: 'equal',
      reason: 'unchanged',
      projectId,
      remoteKey: key,
      remoteSha,
      remoteHash,
      firstSync: false,
      needsConfirmation: false,
    };
  }
  if (localUnchanged) {
    if (remoteHash === baseHash) {
      return {
        action: 'equal',
        reason: 'remote-content-same',
        projectId,
        remoteKey: key,
        remoteSha,
        remoteHash,
        firstSync: false,
        needsConfirmation: false,
      };
    }
    return {
      action: 'download',
      reason: 'remote-changed',
      projectId,
      remoteKey: key,
      remoteSha,
      remoteHash,
      firstSync: false,
      needsConfirmation: false,
    };
  }
  if (remoteUnchanged) {
    return {
      action: 'upload',
      reason: 'local-changed',
      projectId,
      remoteKey: key,
      remoteSha,
      localHash,
      firstSync: false,
      needsConfirmation: false,
    };
  }
  if (remoteHash && localHash && remoteHash === localHash) {
    return {
      action: 'equal',
      reason: 'converged',
      projectId,
      remoteKey: key,
      remoteSha,
      remoteHash,
      firstSync: false,
      needsConfirmation: false,
    };
  }
  return {
    action: 'conflict',
    reason: 'both-changed',
    projectId,
    remoteKey: key,
    conflictKey: conflictRemoteKey(projectId, localHash),
    localHash,
    remoteSha,
    remoteHash,
    firstSync: false,
    needsConfirmation: true,
  };
}

/**
 * Plan one note against one backend using the same three-way table as
 * projects. Notes add two product rules on top:
 * - a local tombstone always wins: the note is never resurrected from cloud;
 * - remote deletion is never propagated back to local storage.
 */
export function planNoteSync({ noteId, local, remote, base, remoteKey, tombstone } = {}) {
  if (!NOTE_ID_RE.test(noteId || '')) {
    throw new SyncError(SYNC_ERROR.INVALID, '同步笔记 id 含非法字符');
  }
  const b = base || null;
  const key = b?.remoteKey || remoteKey || noteId;
  if (tombstone) {
    return {
      action: 'skip',
      reason: 'tombstone',
      noteId,
      remoteKey: key,
      firstSync: false,
      needsConfirmation: false,
    };
  }
  const result = planProjectSync({ projectId: noteId, local, remote, base: b, remoteKey: key });
  const { projectId: _projectId, ...rest } = result;
  return { ...rest, noteId };
}

/**
 * Plan a whole note list against a backend's remote listing.
 * Conflict copy files are separated from ordinary note claims, just like
 * project sync, so they can be shown/imported as read-only rows instead of
 * being mistaken for the note with the same id prefix.
 */
export function planNotesBackendSync({
  localNotes = [],
  remoteFiles = [],
  baselines = {},
  tombstones = [],
} = {}) {
  const remoteByKey = new Map();
  const conflictFiles = [];
  for (const file of remoteFiles) {
    if (isConflictRemoteKey(file.key)) conflictFiles.push(file);
    else remoteByKey.set(file.key, file);
  }
  const tombstoneByNoteId = new Map();
  for (const tombstone of tombstones || []) {
    if (tombstone && tombstone.noteId) tombstoneByNoteId.set(tombstone.noteId, tombstone);
  }
  const plans = [];
  const invalidFiles = [];
  const claimed = new Set();
  const baselineByRemoteKey = new Map();
  for (const [noteId, baseline] of Object.entries(baselines || {})) {
    baselineByRemoteKey.set(baseline.remoteKey || noteId, baseline);
  }
  for (const note of localNotes) {
    const noteId = note && (note.noteId || note.id);
    if (!NOTE_ID_RE.test(noteId || '')) {
      invalidFiles.push({ side: 'local', key: noteId || '', reason: 'invalid-note-id' });
      continue;
    }
    const base = baselines[noteId] || null;
    const remoteKey = base?.remoteKey || note.remoteKey || noteId;
    const remote = remoteByKey.get(remoteKey) || null;
    plans.push(planNoteSync({
      noteId,
      local: note,
      remote,
      base,
      remoteKey,
      tombstone: tombstoneByNoteId.get(noteId) || null,
    }));
    claimed.add(noteId);
    claimed.add(remoteKey);
  }
  for (const [key, remote] of remoteByKey) {
    if (claimed.has(key)) continue;
    if (!NOTE_ID_RE.test(key)) {
      invalidFiles.push({ side: 'remote', key, reason: 'invalid-note-id' });
      continue;
    }
    plans.push(planNoteSync({
      noteId: key,
      local: null,
      remote,
      base: baselines[key] || baselineByRemoteKey.get(key) || null,
      remoteKey: key,
      tombstone: tombstoneByNoteId.get(key) || null,
    }));
  }
  return { plans, conflictFiles, invalidFiles };
}

/**
 * Plan a whole project list against a backend's remote listing.
 * `remoteFiles` entries need `{ key, sha, hash }`; conflict keys are separated
 * and never matched as ordinary projects.
 */
export function planBackendSync({ localProjects = [], remoteFiles = [], baselines = {} } = {}) {
  const remoteByKey = new Map();
  const conflictFiles = [];
  const invalidRemoteFiles = [];
  for (const file of remoteFiles) {
    if (isConflictRemoteKey(file.key)) conflictFiles.push(file);
    else if (PROJECT_ID_RE.test(String(file.key || ''))) remoteByKey.set(file.key, file);
    // A remote file whose key is not a valid project id (too long, illegal
    // characters) must never abort the whole library sync: report and skip it.
    else invalidRemoteFiles.push(file);
  }
  const plans = [];
  const claimed = new Set();
  const baselineByRemoteKey = new Map();
  for (const [projectId, baseline] of Object.entries(baselines || {})) {
    baselineByRemoteKey.set(baseline.remoteKey || projectId, baseline);
  }
  for (const project of localProjects) {
    const base = baselines[project.projectId] || null;
    // A project may carry the remote key it was adopted under (pre-v5
    // remotes were keyed by the project name); the baseline wins over it.
    const remoteKey = base?.remoteKey || project.remoteKey || project.projectId;
    const remote = remoteByKey.get(remoteKey) || null;
    plans.push(planProjectSync({
      projectId: project.projectId,
      local: project,
      remote,
      base,
      remoteKey,
    }));
    claimed.add(project.projectId);
    claimed.add(remoteKey);
  }
  for (const [key, remote] of remoteByKey) {
    if (claimed.has(key)) continue;
    plans.push(planProjectSync({
      projectId: key,
      local: null,
      remote,
      base: baselines[key] || baselineByRemoteKey.get(key) || null,
      remoteKey: key,
    }));
  }
  return { plans, conflictFiles, invalidRemoteFiles };
}
