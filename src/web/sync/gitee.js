// Gitee Contents API provider .
//
// One file per project: projects/<id>.pxproj. Writes are conditional on the
// file sha; Gitee reports a stale sha as 400 (not 409), so both map to
// SYNC_ERROR.CONFLICT. The provider never logs the token and never retries.

import {
  SYNC_API_BASE,
  SYNC_MAX_BYTES,
  SYNC_REMOTE_DIR,
  SYNC_TIMEOUT_MS,
  SYNC_LIBRARY_META_FILE,
  SYNC_LIBRARY_META_MAX_BYTES,
} from './config.js';
import { SYNC_ERROR, SyncError } from './provider.js';

// Matches the core/manifest project-id rule: a leading `-`/`_` is allowed
// (core ids do not require an alphanumeric first character).
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Abort a request that hangs; Safari without `AbortSignal.timeout` falls back. */
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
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
  const binary = atob(text.replace(/\s/g, ''));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function repoPath(repo) {
  return repo.split('/').map(encodeURIComponent).join('/');
}

function errorFor(status, action) {
  const make = (code, message) => new SyncError(code, message, { status });
  if (status === 401) return make(SYNC_ERROR.AUTH, 'Gitee 令牌无效或已过期');
  if (status === 413) return make(SYNC_ERROR.TOO_LARGE, '工程超过 Gitee 单文件上限');
  if (status === 400 || status === 409 || status === 412) {
    return make(SYNC_ERROR.CONFLICT, '远端已更新，需要另存冲突副本');
  }
  if (status === 404) return make(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
  return make(SYNC_ERROR.REMOTE, `Gitee ${action} 失败（${status}）`);
}

export function createGiteeProvider({
  repo,
  token,
  base = SYNC_API_BASE,
  fetchImpl = globalThis.fetch,
  remoteDir = SYNC_REMOTE_DIR,
  ext = '.pxproj',
  maxBytes = SYNC_MAX_BYTES,
  timeoutMs = SYNC_TIMEOUT_MS,
} = {}) {
  if (!REPO_RE.test(repo || '')) {
    throw new SyncError(SYNC_ERROR.AUTH, '仓库格式应为 owner/name');
  }
  if (!token) throw new SyncError(SYNC_ERROR.AUTH, '缺少 Gitee token');
  if (typeof fetchImpl !== 'function') {
    throw new SyncError(SYNC_ERROR.NETWORK, '当前环境没有 fetch');
  }
  if (ext !== '' && !/^\.[A-Za-z0-9]{1,16}$/.test(ext)) {
    throw new SyncError(SYNC_ERROR.INVALID, '同步文件扩展名非法');
  }

  const root = `${base}/repos/${repoPath(repo)}/contents`;
  const dirUrl = `${root}/${encodeURIComponent(remoteDir)}`;
  const metaUrl = `${dirUrl}/${encodeURIComponent(SYNC_LIBRARY_META_FILE)}`;
  const auth = { authorization: `token ${token}` };

  async function request(url, init = {}) {
    try {
      return await fetchImpl(url, {
        ...init,
        signal: init.signal || timeoutSignal(timeoutMs),
        headers: { ...auth, ...(init.headers || {}) },
      });
    } catch (cause) {
      throw new SyncError(SYNC_ERROR.NETWORK, '无法连接 Gitee', { cause });
    }
  }

  function fileUrl(key) {
    if (!ID_RE.test(key)) throw new SyncError(SYNC_ERROR.REMOTE, '同步 key 含非法字符');
    return `${dirUrl}/${encodeURIComponent(`${key}${ext}`)}`;
  }

  async function list() {
    const res = await request(dirUrl, { headers: { accept: 'application/json' } });
    // An empty repo has no projects/ directory yet: treat it as empty.
    if (res.status === 404) return [];
    if (!res.ok) throw errorFor(res.status, '列目录');
    const body = await res.json();
    if (!Array.isArray(body)) return [];
    return body
      .filter((item) => item && item.type === 'file'
        && (ext === '' ? !String(item.name).startsWith('.') : String(item.name).endsWith(ext))
        && String(item.name) !== SYNC_LIBRARY_META_FILE)
      .map((item) => {
        const key = ext === '' ? String(item.name) : String(item.name).slice(0, -ext.length);
        return { id: key, key, name: item.name, sha: item.sha, size: item.size };
      });
  }

  async function get(key) {
    const res = await request(fileUrl(key), { headers: { accept: 'application/json' } });
    if (!res.ok) throw errorFor(res.status, '读取');
    const body = await res.json();
    // Gitee returns 200 + [] for a missing file path, not 404.
    if (Array.isArray(body)) {
      throw new SyncError(SYNC_ERROR.NOT_FOUND, '远端文件不存在');
    }
    if (!body || typeof body.content !== 'string') {
      throw new SyncError(SYNC_ERROR.REMOTE, 'Gitee 未返回文件内容');
    }
    const bytes = decodeBase64(body.content);
    // PUT already enforces the cap; a larger remote must not import only to
    // fail every later push.
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    return { bytes, sha: body.sha, size: body.size };
  }

  async function put(key, bytes, sha) {
    if (!bytes || typeof bytes.length !== 'number') {
      throw new SyncError(SYNC_ERROR.REMOTE, '工程内容为空');
    }
    if (bytes.length > maxBytes) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, `工程超过 ${maxBytes} 字节`);
    }
    const payload = {
      content: encodeBase64(bytes),
      message: sha ? `sync: update ${key}` : `sync: add ${key}`,
    };
    if (sha) payload.sha = sha;
    const res = await request(fileUrl(key), {
      method: sha ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw errorFor(res.status, sha ? '更新' : '创建');
    const body = await res.json().catch(() => ({}));
    return { sha: body.sha || body.content?.sha || null };
  }

  async function getLibraryMeta() {
    const res = await request(metaUrl, { headers: { accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw errorFor(res.status, '读取分类与归档');
    const body = await res.json();
    if (Array.isArray(body)) return null;
    if (!body || typeof body.content !== 'string') {
      throw new SyncError(SYNC_ERROR.REMOTE, 'Gitee 未返回分类与归档内容');
    }
    const bytes = decodeBase64(body.content);
    if (bytes.length > SYNC_LIBRARY_META_MAX_BYTES) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, '分类与归档元数据超过大小上限');
    }
    return { bytes, sha: body.sha, size: bytes.length };
  }

  async function putLibraryMeta(bytes, sha) {
    if (!bytes || typeof bytes.length !== 'number') {
      throw new SyncError(SYNC_ERROR.REMOTE, '分类与归档元数据为空');
    }
    if (bytes.length > SYNC_LIBRARY_META_MAX_BYTES) {
      throw new SyncError(SYNC_ERROR.TOO_LARGE, '分类与归档元数据超过大小上限');
    }
    const payload = {
      content: encodeBase64(bytes),
      message: sha ? 'sync: update library metadata' : 'sync: add library metadata',
    };
    if (sha) payload.sha = sha;
    const res = await request(metaUrl, {
      method: sha ? 'PUT' : 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw errorFor(res.status, sha ? '更新分类与归档' : '创建分类与归档');
    const body = await res.json().catch(() => ({}));
    return { sha: body.sha || body.content?.sha || null };
  }

  async function remove(key, sha) {
    if (!sha) throw new SyncError(SYNC_ERROR.CONFLICT, '删除远端文件需要 sha');
    // Gitee rejects DELETE with a JSON body (406); sha/message must be query params.
    const url = `${fileUrl(key)}?sha=${encodeURIComponent(sha)}&message=${encodeURIComponent(`sync: remove ${key}`)}`;
    const res = await request(url, { method: 'DELETE' });
    if (res.status === 404) return;
    if (!res.ok) throw errorFor(res.status, '删除');
  }

  async function probe() {
    await list();
    return { ok: true };
  }

  const capabilities = Object.freeze({
    conditionalWrite: true,
    list: true,
    remove: true,
    libraryMeta: true,
    maxBytes,
    provider: 'gitee',
  });

  return { list, get, put, remove, getLibraryMeta, putLibraryMeta, probe, capabilities, repo, dir: remoteDir, ext };
}
