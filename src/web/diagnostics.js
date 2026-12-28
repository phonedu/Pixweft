// Local diagnostics ring buffer.
//
// Privacy boundary: every entry is built from a fixed catalog of event
// kinds plus whitelisted numbers, booleans, short enum tokens and app-local
// `file.js:line:col` locations. Raw error messages, project names, file paths,
// tokens and device identifiers never enter this module. Data stays in one
// isolated localStorage key (plus the desktop shell's rotated log file) and is
// never uploaded or written into `.pxproj` / the project store.

import { storeZip } from './zip.js';

export const DIAG_SCHEMA_VERSION = 1;
export const DIAG_KEY = 'pixeltool:diagnostics';
export const DIAG_ENABLED_KEY = 'pixeltool:diagnostics:enabled';
export const DIAG_MAX_ENTRIES = 200;
export const DIAG_MAX_BYTES = 64 * 1024;
export const DIAG_CHANGE_EVENT = 'pixeltool:diagnostics-changed';

const MAX_AT = 4_102_444_800_000; // 2100-01-01, rejects absurd clock values
const MAX_NUMBER = 1_000_000_000_000_000;
const MAX_FIELDS = 12;
const MAX_FRAMES = 5;
const LOC_RE = /^[A-Za-z0-9_.-]+\.js:[0-9]{1,7}:[0-9]{1,7}$/;
const CODE_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ENUM_VALUE_RE = /^[A-Za-z0-9._:/-]{1,40}$/;
const BUILD_RE = /^\d{8}\.\d{2}$/;

const ERROR_CODES = [
  'abort', 'auth', 'conflict', 'http', 'invalid', 'invalid-or-storage', 'network', 'not-found',
  'project-id-conflict', 'quota', 'range', 'remote', 'security', 'storage', 'syntax', 'timeout',
  'too-large', 'type', 'unknown',
];
const PROVIDERS = ['gitee', 'github', 'webdav', 'none'];
const SYNC_ACTIONS = [
  'created', 'uploaded', 'pushed', 'adopted', 'none', 'pulled', 'deferred',
  'disabled', 'stale', 'error', 'conflict', 'merged', 'skipped', 'synced',
];
const FORMATS = ['pxproj', 'png', 'gif', 'apng', 'sheet', 'package', 'theme', 'trace', 'palette', 'other'];
const IMPORT_SOURCES = ['project', 'png', 'aseprite', 'backup', 'folder', 'remote', 'layer', 'palette'];
const STORAGE_OPS = ['load', 'save', 'list', 'delete', 'draft', 'theme', 'author', 'other'];
const THEME_OPS = ['load', 'save', 'install', 'delete', 'export', 'import', 'repo', 'asset'];
const SHELL_OPS = ['open', 'save', 'folder', 'external', 'log'];
const RESOURCE_TAGS = ['script', 'link', 'img', 'video', 'audio', 'other'];

// Fixed catalog: unknown codes are dropped, and only the listed fields survive
// sanitisation. `loc` is enabled only for exception-summary events.
export const DIAG_EVENTS = Object.freeze({
  'app.start': {
    level: 'info', label: '应用启动',
    nums: ['viewportW', 'viewportH', 'dpr10'],
    bools: ['online', 'standalone'],
    enums: { shell: ['web', 'desktop', 'android'], os: ['windows', 'macos', 'linux', 'android', 'ios', 'other'], lang: ['zh', 'en', 'other'], theme: ['light', 'dark', 'system', 'hc'], build: BUILD_RE },
  },
  'app.ready': { level: 'info', label: '启动完成', nums: ['durationMs'] },
  'app.boot_failed': { level: 'error', label: '启动失败', enums: { error: ERROR_CODES }, nums: ['frames'], loc: true },
  'app.session_init_failed': { level: 'error', label: '初始化编辑内核失败', enums: { error: ERROR_CODES }, nums: ['frames'], loc: true },
  'app.session_load_failed': { level: 'error', label: '读取上次工程失败', enums: { error: ERROR_CODES }, nums: ['frames'], loc: true },
  'app.home_load_failed': { level: 'error', label: '首页加载失败', enums: { error: ERROR_CODES }, nums: ['frames'], loc: true },
  'app.pull_failed': { level: 'error', label: '启动时同步拉取失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['status'] },
  'app.online': { level: 'info', label: '恢复在线' },
  'app.offline': { level: 'warn', label: '已离线' },
  'app.sw_failed': { level: 'warn', label: '离线缓存注册失败', enums: { error: ERROR_CODES } },
  'storage.persist_result': { level: 'info', label: '持久存储申请结果', bools: ['granted'] },
  'runtime.error': {
    level: 'error', label: '未捕获异常',
    enums: { error: ERROR_CODES, source: ['js', 'wasm', 'resource'], resource: RESOURCE_TAGS },
    nums: ['line', 'col', 'frames'], loc: true,
  },
  'runtime.rejection': { level: 'error', label: '未处理的异步异常', enums: { error: ERROR_CODES }, nums: ['frames'], loc: true },
  'command.failed': { level: 'error', label: '命令执行失败', enums: { error: ERROR_CODES } },

  'save.ok': { level: 'info', label: '保存成功', nums: ['bytes', 'ms', 'revision'], bools: ['forced', 'snapshot'] },
  'save.failed': { level: 'error', label: '保存失败', enums: { error: ERROR_CODES, phase: ['serialize', 'write', 'copy', 'status'] }, nums: ['bytes', 'status'], bools: ['conflict'] },
  'save.conflict_copy': { level: 'warn', label: '保存冲突，已另存副本', enums: { error: ['conflict'] }, nums: ['bytes'] },
  'save.snapshot_failed': { level: 'warn', label: '恢复快照写入失败', enums: { error: ERROR_CODES }, nums: ['bytes'] },
  'save.draft_failed': { level: 'warn', label: '退出草稿写入失败', enums: { error: ERROR_CODES } },
  'save.delete_failed': { level: 'error', label: '删除工程失败', enums: { error: ERROR_CODES } },
  'storage.failed': { level: 'error', label: '本机存储操作失败', enums: { op: STORAGE_OPS, error: ERROR_CODES }, nums: ['bytes'] },

  'import.done': { level: 'info', label: '导入完成', enums: { source: IMPORT_SOURCES }, nums: ['bytes', 'count'] },
  'import.failed': { level: 'error', label: '导入失败', enums: { source: IMPORT_SOURCES, error: ERROR_CODES }, nums: ['bytes', 'status'] },
  'export.done': { level: 'info', label: '导出完成', enums: { format: FORMATS }, nums: ['bytes', 'frames'], bools: ['package', 'watermark', 'metadata', 'trace'] },
  'export.failed': { level: 'error', label: '导出失败', enums: { format: FORMATS, error: ERROR_CODES }, nums: ['bytes'] },
  'backup.done': { level: 'info', label: '本机备份导出完成', nums: ['count', 'bytes'] },
  'backup.failed': { level: 'error', label: '本机备份导出失败', enums: { error: ERROR_CODES }, nums: ['count'] },

  'sync.list_failed': { level: 'error', label: '读取云端列表失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['status'] },
  'sync.fetch_failed': { level: 'error', label: '下载云端工程失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['status'] },
  'sync.manual_result': { level: 'info', label: '手动同步结果', enums: { provider: PROVIDERS, action: SYNC_ACTIONS }, nums: ['ms', 'bytes', 'status'], bools: ['conflict', 'dirty'] },
  'sync.manual_failed': { level: 'error', label: '手动同步失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['ms', 'status'] },
  'sync.auto_push': { level: 'info', label: '自动推送结果', enums: { provider: PROVIDERS, action: SYNC_ACTIONS }, nums: ['bytes'] },
  'sync.auto_push_failed': { level: 'error', label: '自动推送失败', enums: { provider: PROVIDERS, action: SYNC_ACTIONS, error: ERROR_CODES }, nums: ['bytes', 'status'] },
  'sync.library_preview': { level: 'info', label: '首次同步预览', enums: { provider: PROVIDERS }, nums: ['total', 'upload', 'download', 'import', 'conflict', 'skip', 'localCount'] },
  'sync.library_done': { level: 'info', label: '工程库同步完成', enums: { provider: PROVIDERS }, nums: ['total', 'uploaded', 'downloaded', 'imported', 'conflicted', 'skipped', 'deferred', 'ms', 'metaError'], bools: ['metaApplied'] },
  'sync.library_failed': { level: 'error', label: '工程库同步失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['ms', 'status'] },
  'sync.meta_failed': { level: 'error', label: '分类与归档同步失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, nums: ['status'] },
  'sync.meta_synced': { level: 'info', label: '分类与归档已同步', enums: { provider: PROVIDERS, action: SYNC_ACTIONS }, bools: ['merged'] },
  'sync.apply_failed': { level: 'warn', label: '应用云端版本失败', enums: { provider: PROVIDERS, error: ERROR_CODES }, bools: ['conflict'] },
  'sync.config_saved': { level: 'info', label: '同步配置已保存', enums: { provider: PROVIDERS }, bools: ['hasToken'] },
  'sync.config_failed': { level: 'error', label: '保存同步配置失败', enums: { provider: PROVIDERS, error: ERROR_CODES } },
  'sync.credentials_cleared': { level: 'info', label: '已清除同步凭据', enums: { provider: PROVIDERS } },

  'theme.failed': { level: 'error', label: '主题操作失败', enums: { op: THEME_OPS, error: ERROR_CODES }, nums: ['status'] },
  'shell.failed': { level: 'error', label: '原生壳操作失败', enums: { op: SHELL_OPS, error: ERROR_CODES } },
});

function byteLength(text) {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length * 3;
  }
}

function clampAt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AT) return 0;
  return Math.round(n);
}

function cleanNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_NUMBER) return null;
  if (Number.isInteger(value)) return value;
  return Math.round(value * 1000) / 1000;
}

function matchesEnum(spec, value) {
  if (typeof value !== 'string') return false;
  if (spec instanceof RegExp) return spec.test(value);
  return Array.isArray(spec) && spec.includes(value);
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const spec = DIAG_EVENTS[raw.code];
  if (!spec || !CODE_RE.test(raw.code)) return null;
  const at = clampAt(raw.at);
  if (!at) return null;
  const entry = { v: DIAG_SCHEMA_VERSION, at, level: spec.level, code: raw.code };

  if (spec.nums && raw.nums && typeof raw.nums === 'object') {
    const out = {};
    let count = 0;
    for (const key of spec.nums) {
      if (count >= MAX_FIELDS) break;
      if (!Object.prototype.hasOwnProperty.call(raw.nums, key)) continue;
      const value = cleanNumber(raw.nums[key]);
      if (value === null) continue;
      out[key] = value;
      count += 1;
    }
    if (count) entry.nums = out;
  }
  if (spec.bools && raw.bools && typeof raw.bools === 'object') {
    const out = {};
    let count = 0;
    for (const key of spec.bools) {
      if (count >= MAX_FIELDS) break;
      if (typeof raw.bools[key] !== 'boolean') continue;
      out[key] = raw.bools[key];
      count += 1;
    }
    if (count) entry.bools = out;
  }
  if (spec.enums && raw.enums && typeof raw.enums === 'object') {
    const out = {};
    let count = 0;
    for (const [key, rule] of Object.entries(spec.enums)) {
      if (count >= MAX_FIELDS) break;
      if (!Object.prototype.hasOwnProperty.call(raw.enums, key)) continue;
      if (!FIELD_RE.test(key)) continue;
      const value = raw.enums[key];
      if (!matchesEnum(rule, value)) continue;
      if (rule instanceof RegExp && !ENUM_VALUE_RE.test(value)) continue;
      out[key] = value;
      count += 1;
    }
    if (count) entry.enums = out;
  }
  if (spec.loc && Array.isArray(raw.loc)) {
    const seen = new Set();
    const loc = [];
    for (const frame of raw.loc) {
      if (typeof frame !== 'string' || !LOC_RE.test(frame) || seen.has(frame)) continue;
      seen.add(frame);
      loc.push(frame);
      if (loc.length >= MAX_FRAMES) break;
    }
    if (loc.length) entry.loc = loc;
  }
  return entry;
}

function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function moduleBaseUrl() {
  try {
    return new URL('./', import.meta.url);
  } catch {
    return null;
  }
}

function appFileName(token, baseUrl) {
  if (typeof token !== 'string' || !token) return null;
  let value = token.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol === 'data:' || url.protocol === 'blob:') {
      // Inline/blob frames still use our own bundle; only the basename is kept.
      const base = (url.pathname || '').split('/').pop() || '';
      return /^[A-Za-z0-9_.-]+\.js$/.test(base) ? base : null;
    }
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return null;
    if (baseUrl && baseUrl.protocol !== 'file:' && (url.protocol === 'file:' || url.origin !== baseUrl.origin || !url.pathname.startsWith(baseUrl.pathname))) {
      return null;
    }
    value = url.pathname;
  } else if (baseUrl) {
    let url;
    try {
      url = new URL(value, baseUrl);
    } catch {
      return null;
    }
    if ((baseUrl.protocol === 'file:') === (url.protocol === 'file:')) {
      if (url.origin !== baseUrl.origin || !url.pathname.startsWith(baseUrl.pathname)) return null;
    }
    value = url.pathname;
  } else if (value.includes('/') || value.includes('\\')) {
    return null;
  }
  const base = value.split(/[?#]/)[0].replace(/\\/g, '/').split('/').pop() || '';
  return /^[A-Za-z0-9_.-]+\.js$/.test(base) ? base : null;
}

function sanitizeLocation(fileName, line, col, baseUrl = moduleBaseUrl()) {
  const file = appFileName(fileName, baseUrl);
  if (!file) return null;
  const ln = Number(line);
  const cl = Number(col);
  if (!Number.isInteger(ln) || ln < 0 || ln > 9_999_999) return null;
  if (!Number.isInteger(cl) || cl < 0 || cl > 9_999_999) return null;
  return `${file}:${ln}:${cl}`;
}

/** Keep at most the first five app-local bundle locations from a stack. */
export function sanitizeStack(stack, baseUrl = moduleBaseUrl()) {
  if (typeof stack !== 'string' || !stack) return [];
  const out = [];
  const seen = new Set();
  for (const line of stack.split('\n').slice(0, 60)) {
    if (out.length >= MAX_FRAMES) break;
    const match = /(?:\(|\s|^)((?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?[^\s()]*?\.js):(\d+):(\d+)(?:\)|\s|$)/.exec(line);
    if (!match) continue;
    const loc = sanitizeLocation(match[1], Number(match[2]), Number(match[3]), baseUrl);
    if (!loc || seen.has(loc)) continue;
    seen.add(loc);
    out.push(loc);
  }
  return out;
}

function errorLike(value) {
  return Boolean(
    value && typeof value === 'object' &&
    (typeof value.name === 'string' || typeof value.stack === 'string' || 'message' in value)
  );
}

/** Map any thrown value to a fixed enum without ever storing its message. */
export function diagnosticErrorCode(error) {
  if (!error) return 'unknown';
  if (typeof error === 'object' && error.conflict === true) return 'conflict';
  const rawCode = typeof error === 'object' && typeof error.code === 'string' ? error.code.toLowerCase() : '';
  const mappedCode = rawCode.replace(/_/g, '-');
  if (ERROR_CODES.includes(mappedCode)) return mappedCode;
  if (['notfound', 'not_found', 'enotfound'].includes(mappedCode)) return 'not-found';
  if (['invalid', 'invalid-argument', 'invalidargument', 'bad-request'].includes(mappedCode)) return 'invalid';
  if (['network', 'net', 'econnrefused', 'econnreset', 'fetch-failed'].includes(mappedCode)) return 'network';
  if (['timeout', 'etimedout', 'timedout'].includes(mappedCode)) return 'timeout';
  const status = typeof error === 'object' ? Number(error.status || error.statusCode) : 0;
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 410) return 'not-found';
  if (status === 409 || status === 412) return 'conflict';
  if (status === 413) return 'too-large';
  if (status === 408) return 'timeout';
  if (status === 429) return 'remote';
  if (status >= 500) return 'remote';
  if (status >= 400) return 'http';
  if (typeof error === 'object') {
    const name = String(error.name || '');
    if (name === 'QuotaExceededError') return 'quota';
    if (name === 'AbortError') return 'abort';
    if (name === 'SecurityError' || name === 'NotAllowedError') return 'security';
    if (name === 'NotFoundError') return 'not-found';
    if (name === 'SyntaxError') return 'syntax';
    if (name === 'RangeError') return 'range';
    if (name === 'TypeError') return 'type';
    if (name === 'TimeoutError') return 'timeout';
    if (name === 'InvalidStateError' || name === 'DataCloneError') return 'invalid';
    if (['ConstraintError', 'VersionError', 'TransactionInactiveError', 'UnknownError'].includes(name)) return 'storage';
    // Only inspect text for storage quota; the text is never stored.
    const message = typeof error.message === 'string' ? error.message : '';
    if (/quota|exceeded|空间不足|存储已满/i.test(message)) return 'quota';
    if (/timeout|超时/i.test(message)) return 'timeout';
    if (/failed to fetch|network|连接失败/i.test(message)) return 'network';
  }
  return 'unknown';
}

function framesFor(error) {
  if (!errorLike(error) || typeof error.stack !== 'string') return [];
  return sanitizeStack(error.stack);
}

function detectEnvironment(target, build) {
  const nav = (target && target.navigator) || (typeof navigator !== 'undefined' ? navigator : null);
  const ua = String(nav?.userAgent || '');
  const android = /Android/i.test(ua);
  const shell = android ? 'android' : target && target.__TAURI__ ? 'desktop' : 'web';
  let os = 'other';
  if (android) os = 'android';
  else if (/Windows/i.test(ua)) os = 'windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) os = 'macos';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'ios';
  else if (/Linux/i.test(ua)) os = 'linux';
  const language = String(nav?.language || '').toLowerCase();
  const lang = language.startsWith('zh') ? 'zh' : language.startsWith('en') ? 'en' : 'other';
  let theme = 'system';
  try {
    const declared = target?.document?.documentElement?.dataset?.theme;
    if (['light', 'dark', 'system', 'hc'].includes(declared)) theme = declared;
    else if (target?.matchMedia) theme = target.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch { /* theme detection is best effort */ }
  let standalone = false;
  try {
    standalone = Boolean(nav?.standalone) || Boolean(target?.matchMedia?.('(display-mode: standalone)')?.matches);
  } catch { /* ignore */ }
  const width = Number(target?.innerWidth);
  const height = Number(target?.innerHeight);
  const dpr = Number(target?.devicePixelRatio);
  const nums = {};
  if (Number.isFinite(width) && width > 0) nums.viewportW = Math.round(width);
  if (Number.isFinite(height) && height > 0) nums.viewportH = Math.round(height);
  if (Number.isFinite(dpr) && dpr > 0) nums.dpr10 = Math.round(dpr * 10);
  const enums = { shell, os, lang, theme };
  if (typeof build === 'string' && BUILD_RE.test(build)) enums.build = build;
  return {
    nums,
    bools: { online: nav ? nav.onLine !== false : true, standalone },
    enums,
  };
}

function defaultNotify() {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(DIAG_CHANGE_EVENT));
    }
  } catch { /* observers are best effort */ }
}

const THROTTLE_CODE_MS = {
  'save.ok': 15_000,
  'sync.meta_synced': 10_000,
  'sync.library_done': 10_000,
  'app.online': 5_000,
  'app.offline': 5_000,
};

/** Create an isolated diagnostics store (tests pass a fake storage/clock). */
export function createDiagnostics(options = {}) {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const shell = {
    writer: options.shellWriter || null,
    clearer: options.shellClearer || null,
    info: options.shellInfo || null,
  };
  let enabledFallback = true;
  const lastAt = new Map();

  function readEntries() {
    try {
      const raw = storage?.getItem(DIAG_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out = [];
      for (const item of parsed) {
        const entry = sanitizeEntry(item);
        if (entry) out.push(entry);
      }
      return out.slice(-DIAG_MAX_ENTRIES);
    } catch {
      return [];
    }
  }

  function writeEntries(entries) {
    let list = entries;
    let text = JSON.stringify(list);
    while (list.length && (list.length > DIAG_MAX_ENTRIES || byteLength(text) > DIAG_MAX_BYTES)) {
      list.shift();
      text = JSON.stringify(list);
    }
    const write = (items, body) => {
      if (!storage) return false;
      if (!items.length) storage.removeItem(DIAG_KEY);
      else storage.setItem(DIAG_KEY, body);
      return true;
    };
    try {
      return write(list, text);
    } catch {
      // Quota: shed the oldest half until the newest records fit.
      while (list.length > 1) {
        list = list.slice(Math.max(1, Math.ceil(list.length / 2)));
        text = JSON.stringify(list);
        try {
          storage.setItem(DIAG_KEY, text);
          return true;
        } catch { /* keep shedding */ }
      }
      try {
        storage?.removeItem(DIAG_KEY);
      } catch { /* ignore blocked storage */ }
      return false;
    }
  }

  function isEnabled() {
    try {
      const raw = storage?.getItem(DIAG_ENABLED_KEY);
      if (raw === '0') return false;
      if (raw === '1') return true;
    } catch { /* fall through to memory */ }
    return enabledFallback;
  }

  function setEnabled(enabled) {
    const value = Boolean(enabled);
    enabledFallback = value;
    try {
      storage?.setItem(DIAG_ENABLED_KEY, value ? '1' : '0');
    } catch { /* memory toggle still applies this session */ }
    notify();
    return value;
  }

  function throttleOk(code, level, at) {
    const windowMs = THROTTLE_CODE_MS[code] ?? (level === 'error' ? 500 : level === 'warn' ? 1_500 : 5_000);
    const previous = lastAt.get(code);
    if (windowMs > 0 && previous !== undefined && at >= previous && at - previous < windowMs) return false;
    lastAt.set(code, at);
    return true;
  }

  function notify() {
    if (typeof options.onChange === 'function') {
      try {
        options.onChange();
        return;
      } catch { /* fall through */ }
    }
    defaultNotify();
  }

  function callShell(fn, arg) {
    if (typeof fn !== 'function') return;
    try {
      const result = fn(arg);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* shell logging must never break app behavior */ }
  }

  function record(code, data = {}) {
    if (!isEnabled()) return null;
    const spec = DIAG_EVENTS[code];
    if (!spec) return null;
    const entry = sanitizeEntry({
      v: DIAG_SCHEMA_VERSION,
      at: Math.min(Math.max(Number(now()) || 0, 1), MAX_AT),
      code,
      nums: data?.nums,
      bools: data?.bools,
      enums: data?.enums,
      loc: data?.loc,
    });
    if (!entry) return null;
    if (!throttleOk(code, entry.level, entry.at)) return null;
    const entries = readEntries();
    entries.push(entry);
    writeEntries(entries);
    callShell(shell.writer, entry);
    notify();
    return entry;
  }

  function recordError(code, error, extra = {}) {
    if (!DIAG_EVENTS[code]) return null;
    const nums = { ...(extra.nums || {}) };
    const status = error && typeof error === 'object' ? Number(error.status ?? error.statusCode) : NaN;
    if (Number.isFinite(status) && status >= 100 && status <= 999) nums.status = Math.round(status);
    const data = {
      nums,
      bools: extra.bools ? { ...extra.bools } : undefined,
      enums: { ...(extra.enums || {}), error: diagnosticErrorCode(error) },
    };
    if (DIAG_EVENTS[code].loc) {
      const loc = Array.isArray(extra.loc) ? extra.loc.slice() : framesFor(error);
      if (loc.length) data.loc = loc;
    }
    return record(code, data);
  }

  function clear() {
    try {
      storage?.removeItem(DIAG_KEY);
    } catch { /* ignore blocked storage */ }
    lastAt.clear();
    callShell(shell.clearer);
    notify();
    return true;
  }

  function getSnapshot() {
    const entries = readEntries();
    const text = JSON.stringify(entries);
    return {
      enabled: isEnabled(),
      entries,
      count: entries.length,
      bytes: byteLength(text),
      oldestAt: entries[0]?.at ?? 0,
      newestAt: entries[entries.length - 1]?.at ?? 0,
    };
  }

  function setShell(patch = {}) {
    if ('writer' in patch) shell.writer = patch.writer || null;
    if ('clearer' in patch) shell.clearer = patch.clearer || null;
    if ('info' in patch) shell.info = patch.info || null;
  }

  function shellInfo() {
    if (typeof shell.info !== 'function') return null;
    try {
      return shell.info();
    } catch {
      return null;
    }
  }

  return { record, recordError, isEnabled, setEnabled, clear, getSnapshot, setShell, shellInfo, readEntries };
}

export function formatDiagnosticEntry(entry, options = {}) {
  if (!entry || !DIAG_EVENTS[entry.code]) return '';
  const fullDate = Boolean(options.date);
  const date = new Date(entry.at);
  const validDate = Number.isFinite(date.getTime());
  const pad = (n) => String(n).padStart(2, '0');
  const clock = validDate
    ? [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':')
    : '--:--:--';
  const time = fullDate && validDate
    ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`
    : clock;
  const label = DIAG_EVENTS[entry.code].label;
  const fields = [];
  if (entry.enums) {
    for (const [key, value] of Object.entries(entry.enums)) fields.push(`${key}=${value}`);
  }
  if (entry.nums) {
    for (const [key, value] of Object.entries(entry.nums)) fields.push(`${key}=${value}`);
  }
  if (entry.bools) {
    for (const [key, value] of Object.entries(entry.bools)) fields.push(`${key}=${value ? 'on' : 'off'}`);
  }
  if (entry.loc?.length) fields.push(`at=${entry.loc.join(',')}`);
  return `${time} [${entry.level}] ${label} (${entry.code})${fields.length ? ' · ' + fields.join(' ') : ''}`;
}

/** Re-sanitise a list of entries before putting them into a report or archive. */
export function sanitizeDiagnosticEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const raw of entries) {
    const clean = sanitizeEntry(raw);
    if (clean) out.push(clean);
  }
  return out;
}

function safeShellDir(dir) {
  if (typeof dir !== 'string') return '';
  const value = dir.trim();
  if (!value || value.length > 240) return '';
  if (!/^~(?:\/[A-Za-z0-9._ -]+)*$/.test(value)) return '';
  return value;
}

function shellInfoForReport(shellInfo) {
  if (!shellInfo || typeof shellInfo !== 'object' || !shellInfo.supported) return null;
  const files = Number.isFinite(Number(shellInfo.files)) ? Math.max(0, Math.trunc(Number(shellInfo.files))) : 0;
  const bytes = Number.isFinite(Number(shellInfo.bytes)) ? Math.max(0, Math.trunc(Number(shellInfo.bytes))) : 0;
  const dir = safeShellDir(shellInfo.dir);
  return { dir: dir || '（路径已隐藏）', files, bytes };
}

function formatLocalTimestamp(at, withOffset = false) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (!withOffset) return base;
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${base} (UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`;
}

function formatSizeShort(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Build the sanitized Markdown report shown in the preview and copied/exported
 * only after an explicit user action. Only whitelisted entries and fixed
 * metadata fields are rendered; shell paths are limited to `~`-relative text.
 */
export function buildDiagnosticReport(options = {}) {
  const snapshot = options.snapshot && typeof options.snapshot === 'object' ? options.snapshot : {};
  const generatedAt = Number.isFinite(Number(options.generatedAt)) ? Number(options.generatedAt) : Date.now();
  const build = typeof options.build === 'string' ? options.build : '';
  const includeEntries = options.includeEntries !== false;
  const rawEntries = Array.isArray(options.entries) ? options.entries : snapshot.entries;
  const entries = sanitizeDiagnosticEntries(rawEntries);
  const start = [...entries].reverse().find((entry) => entry.code === 'app.start');
  const enums = start?.enums || {};
  const nums = start?.nums || {};
  const bools = start?.bools || {};
  const shellInfo = shellInfoForReport(options.shellInfo);

  const lines = [
    '# Pixweft 诊断报告',
    '',
    '> 本报告在本机生成，不会自动上传，也不会写入任何网址。发送前请检查并按需删减内容。',
    '> 报告只包含固定事件码、白名单数值/枚举/应用内位置与脱敏后的环境摘要，不包含作品或工程名、文件路径、URL、令牌、密码、设备标识或错误原文。',
    '',
    '## 基本信息',
    '',
    `- 生成时间：${formatLocalTimestamp(generatedAt, true)}`,
    `- 版本构建：${build || enums.build || '—'}`,
    `- 运行壳：${enums.shell || '未知'} / 系统：${enums.os || '未知'}`,
    `- 语言与主题：${enums.lang || '未知'} / ${enums.theme || '未知'}`,
  ];
  if (Number.isFinite(nums.viewportW) && Number.isFinite(nums.viewportH)) {
    const dpr = Number.isFinite(nums.dpr10) ? `，缩放 ${(nums.dpr10 / 10).toFixed(1)}x` : '';
    lines.push(`- 窗口：${nums.viewportW}×${nums.viewportH}${dpr}`);
  } else {
    lines.push('- 窗口：未知');
  }
  const online = typeof bools.online === 'boolean' ? (bools.online ? '在线' : '离线') : '未知';
  const standalone = typeof bools.standalone === 'boolean' ? (bools.standalone ? '独立窗口' : '浏览器标签') : '未知';
  lines.push(`- 网络与形态：${online} / ${standalone}`);
  const enabled = snapshot.enabled !== false;
  const count = entries.length;
  const bytes = Number.isFinite(Number(snapshot.bytes)) ? Number(snapshot.bytes) : 0;
  const newestAt = Number.isFinite(Number(snapshot.newestAt)) ? Number(snapshot.newestAt) : 0;
  lines.push(`- 本机诊断：${enabled ? '开启' : '已暂停'} · ${count} 条 · ${formatSizeShort(bytes)}${newestAt ? ` · 最近写入 ${formatLocalTimestamp(newestAt)}` : ''}`);
  if (shellInfo) {
    lines.push(`- 桌面壳日志：${shellInfo.dir}（${shellInfo.files} 个文件，${formatSizeShort(shellInfo.bytes)}；单文件 2 MB，最多保留 2 份轮转）`);
  } else {
    lines.push('- 桌面壳日志：当前环境无桌面壳轮转日志');
  }
  lines.push('', '## 最近诊断记录', '');
  if (!includeEntries) {
    lines.push('未附带最近诊断记录（导出时可在选项中勾选附带）。');
  } else if (!entries.length) {
    lines.push('暂无诊断记录。');
  } else {
    for (const entry of entries) lines.push(`- ${formatDiagnosticEntry(entry, { date: true })}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Keep only valid, whitelisted JSON lines from one shell log file. */
export function sanitizeShellLogText(content) {
  if (typeof content !== 'string' || !content) return '';
  const lines = [];
  for (const raw of content.split(/\r?\n/)) {
    if (!raw || raw.length > 2048) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const clean = sanitizeEntry(parsed);
    if (!clean) continue;
    lines.push(JSON.stringify(clean));
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/**
 * Build the local diagnostics ZIP. `report.md` uses the (possibly user-edited)
 * preview text; recent entries and desktop logs are re-sanitised and bounded.
 * No network access or project data is involved.
 */
export function buildDiagnosticBundle(options = {}) {
  const encoder = new TextEncoder();
  const generatedAt = Number.isFinite(Number(options.generatedAt)) ? Number(options.generatedAt) : Date.now();
  const build = typeof options.build === 'string' ? options.build : '';
  const includeEntries = options.includeEntries !== false;
  const rawReport = typeof options.reportText === 'string' ? options.reportText : '';
  const report = rawReport.endsWith('\n') || !rawReport ? rawReport : `${rawReport}\n`;
  const files = [];
  const reportBytes = encoder.encode(report);
  files.push({ name: 'report.md', data: reportBytes });
  const entries = sanitizeDiagnosticEntries(options.entries);
  if (includeEntries) {
    const payload = `${JSON.stringify({
      schema: 1,
      app: 'Pixweft',
      build,
      exportedAt: generatedAt,
      count: entries.length,
      entries,
    }, null, 2)}\n`;
    files.push({ name: 'diagnostics-recent.json', data: encoder.encode(payload) });
  }
  const includedLogs = [];
  for (const log of Array.isArray(options.shellLogs) ? options.shellLogs : []) {
    if (!log || typeof log !== 'object') continue;
    const name = log.name === 'diagnostics.log' || log.name === 'diagnostics.log.1' ? log.name : '';
    if (!name || includedLogs.some((item) => item.name === name)) continue;
    const content = sanitizeShellLogText(log.content);
    if (!content) continue;
    includedLogs.push({ name, data: encoder.encode(content) });
  }
  for (const log of includedLogs) files.push(log);
  const manifest = {
    schema: 1,
    app: 'Pixweft',
    build,
    generatedAt,
    includeEntries: Boolean(includeEntries),
    includeShellLogs: includedLogs.length > 0,
    entryCount: includeEntries ? entries.length : 0,
    files: files.map((file) => ({ name: file.name, bytes: file.data.length })),
  };
  files.push({ name: 'manifest.json', data: encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`) });
  return storeZip(files);
}

const defaultDiag = createDiagnostics();
let globalHandlersInstalled = false;

export function diag(code, data) {
  return defaultDiag.record(code, data);
}

export function diagError(code, error, extra) {
  return defaultDiag.recordError(code, error, extra);
}

export function isDiagnosticsEnabled() {
  return defaultDiag.isEnabled();
}

export function setDiagnosticsEnabled(enabled) {
  return defaultDiag.setEnabled(enabled);
}

export function clearDiagnostics() {
  return defaultDiag.clear();
}

export function getDiagnosticsSnapshot() {
  return defaultDiag.getSnapshot();
}

export function getDiagnosticShellInfo() {
  return defaultDiag.shellInfo();
}

export function setDiagnosticShell(patch) {
  defaultDiag.setShell(patch);
}

function installGlobalHandlers(target) {
  // Capture phase: resource load errors do not bubble to window.
  target.addEventListener('error', (event) => {
    try {
      const el = event?.target;
      if (el && el !== target && typeof el.tagName === 'string') {
        const raw = el.tagName.toLowerCase();
        const resource = RESOURCE_TAGS.includes(raw) ? raw : 'other';
        diag('runtime.error', { enums: { source: 'resource', error: 'unknown', resource } });
        return;
      }
      const error = event?.error;
      const loc = [];
      if (event?.filename) {
        const parsed = sanitizeLocation(event.filename, Number(event.lineno) || 0, Number(event.colno) || 0);
        if (parsed) loc.push(parsed);
      }
      for (const frame of framesFor(error)) {
        if (!loc.includes(frame) && loc.length < MAX_FRAMES) loc.push(frame);
      }
      diag('runtime.error', { enums: { source: 'js', error: diagnosticErrorCode(error) }, loc });
    } catch { /* never recurse or throw from the global logger */ }
  }, true);
  target.addEventListener('unhandledrejection', (event) => {
    try {
      const reason = event?.reason;
      if (errorLike(reason)) {
        diagError('runtime.rejection', reason);
      } else {
        diag('runtime.rejection', { enums: { error: diagnosticErrorCode(reason) } });
      }
    } catch { /* ignore */ }
  });
  target.addEventListener('offline', () => diag('app.offline'));
  target.addEventListener('online', () => diag('app.online'));
}

/**
 * Wire global listeners and shell writer, then record the startup snapshot.
 * Safe to call once at boot; later calls only update shell hooks.
 */
export function initDiagnostics(options = {}) {
  const target = options.target ?? (typeof window !== 'undefined' ? window : null);
  if ('shellWriter' in options || 'shellClearer' in options || 'shellInfo' in options) {
    defaultDiag.setShell({
      writer: options.shellWriter,
      clearer: options.shellClearer,
      info: options.shellInfo,
    });
  }
  if (target && !globalHandlersInstalled) {
    globalHandlersInstalled = true;
    installGlobalHandlers(target);
  }
  if ('env' in options || 'build' in options) {
    const env = options.env || detectEnvironment(target, options.build);
    defaultDiag.record('app.start', env);
  }
}