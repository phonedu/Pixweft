import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIAG_KEY,
  DIAG_ENABLED_KEY,
  DIAG_MAX_ENTRIES,
  DIAG_MAX_BYTES,
  DIAG_EVENTS,
  DIAG_CHANGE_EVENT,
  createDiagnostics,
  diagnosticErrorCode,
  sanitizeStack,
  formatDiagnosticEntry,
} from '../src/web/diagnostics.js';

function memoryStorage(limit = Infinity) {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (key === DIAG_KEY && String(value).length > limit) {
        const error = new Error('quota exceeded');
        error.name = 'QuotaExceededError';
        throw error;
      }
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

test('catalog exposes fixed event codes and does not include arbitrary fields', () => {
  for (const code of [
    'app.start', 'app.ready', 'app.boot_failed', 'runtime.error', 'runtime.rejection',
    'save.ok', 'save.failed', 'sync.manual_result', 'sync.library_done', 'import.failed',
    'export.done', 'theme.failed', 'command.failed',
  ]) {
    assert.ok(DIAG_EVENTS[code], `missing catalog entry ${code}`);
  }
  assert.equal(DIAG_EVENTS['save.failed'].level, 'error');
  assert.equal(DIAG_EVENTS['save.conflict_copy'].level, 'warn');
});

test('ring buffer keeps the newest entries up to the count cap', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  for (let i = 0; i < DIAG_MAX_ENTRIES + 5; i += 1) {
    assert.ok(d.record('save.ok', { nums: { bytes: i } }));
    clock.advance(20_000);
  }
  const snap = d.getSnapshot();
  assert.equal(snap.count, DIAG_MAX_ENTRIES);
  assert.equal(snap.entries[0].nums.bytes, 5);
  assert.equal(snap.entries[snap.entries.length - 1].nums.bytes, DIAG_MAX_ENTRIES + 4);
  assert.ok(snap.bytes <= DIAG_MAX_BYTES);
  const raw = JSON.parse(storage.getItem(DIAG_KEY));
  assert.equal(raw.length, DIAG_MAX_ENTRIES);
});

test('quota failures shed oldest records instead of throwing or touching other keys', () => {
  const storage = memoryStorage(1200);
  storage.setItem('pixeltool:projects', '{"keep":true}');
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 60; i += 1) {
      d.record('save.ok', { nums: { bytes: i } });
      clock.advance(20_000);
    }
  });
  const stored = storage.getItem(DIAG_KEY) || '[]';
  assert.ok(stored.length <= 1200);
  const snap = d.getSnapshot();
  assert.ok(snap.count > 0 && snap.count < 60);
  assert.equal(snap.entries[snap.entries.length - 1].nums.bytes, 59);
  assert.equal(storage.getItem('pixeltool:projects'), '{"keep":true}');
});

test('unknown events, unknown fields and raw text never enter the record', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  assert.equal(d.record('not.a.real.event', { nums: { bytes: 1 } }), null);
  assert.equal(d.record('__proto__', {}), null);

  const rawText = 'PRIVATE-PROJECT-NAME /private/work/hero.pxproj token=abc123';
  const entry = d.record('save.failed', {
    enums: { error: rawText, phase: 'write', extra: 'leak' },
    nums: { bytes: 12, extra: 5 },
    bools: { conflict: true, extra: true },
    loc: ['../outside.js:1:1', 'not a loc'],
    message: rawText,
  });
  assert.ok(entry);
  assert.deepEqual(entry.enums, { phase: 'write' });
  assert.deepEqual(entry.nums, { bytes: 12 });
  assert.deepEqual(entry.bools, { conflict: true });
  assert.equal(entry.loc, undefined);
  assert.ok(!JSON.stringify(entry).includes('PRIVATE-PROJECT'));

  clock.advance(1_000);
  const failure = d.recordError('save.failed', new Error(rawText), { enums: { phase: 'write' } });
  assert.ok(failure);
  assert.equal(failure.enums.error, 'unknown');
  assert.ok(!JSON.stringify(d.getSnapshot().entries).includes('PRIVATE-PROJECT'));
  assert.ok(!JSON.stringify(d.getSnapshot().entries).includes('rawText'));
});

test('error values are mapped to a fixed enum with optional HTTP status', () => {
  assert.equal(diagnosticErrorCode(null), 'unknown');
  assert.equal(diagnosticErrorCode({ conflict: true }), 'conflict');
  assert.equal(diagnosticErrorCode({ code: 'auth' }), 'auth');
  assert.equal(diagnosticErrorCode({ name: 'QuotaExceededError' }), 'quota');
  assert.equal(diagnosticErrorCode({ name: 'AbortError' }), 'abort');
  assert.equal(diagnosticErrorCode({ name: 'TypeError' }), 'type');
  assert.equal(diagnosticErrorCode({ status: 401 }), 'auth');
  assert.equal(diagnosticErrorCode({ status: 409 }), 'conflict');
  assert.equal(diagnosticErrorCode({ status: 413 }), 'too-large');
  assert.equal(diagnosticErrorCode({ status: 500 }), 'remote');

  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  const entry = d.recordError('sync.list_failed', { status: 404, message: 'owner/repo/secret' }, {
    enums: { provider: 'github' },
  });
  assert.ok(entry);
  assert.deepEqual(entry.enums, { provider: 'github', error: 'not-found' });
  assert.equal(entry.nums.status, 404);
  assert.ok(!JSON.stringify(entry).includes('owner/repo/secret'));
});

test('stack frames keep only app-local file basenames and positions', () => {
  const base = new URL('http://localhost:8080/app/');
  const stack = [
    'Error: secret-project-name at /secret/work/hero.pxproj',
    '    at draw (http://localhost:8080/app/app.js:123:4)',
    '    at foreign (https://evil.example/lib.js:1:1)',
    '    at local (http://localhost:8080/app/render.js:9:2)',
    '    at outside (http://localhost:8080/other/deep.js:7:7)',
    '    at relative (render.js:20:3)',
    '    at random (file:///secret/work/hidden.js:3:3)',
  ].join('\n');
  const frames = sanitizeStack(stack, base);
  assert.deepEqual(frames, ['app.js:123:4', 'render.js:9:2', 'render.js:20:3']);

  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  const error = new Error('secret-project-name');
  error.stack = stack;
  const entry = d.recordError('app.boot_failed', error);
  assert.ok(entry.loc.length >= 1);
  const text = JSON.stringify(entry);
  assert.ok(!text.includes('secret-project-name'));
  assert.ok(!text.includes('evil.example'));
  assert.ok(!text.includes('/secret/'));
});

test('toggle pauses new records while preserving existing ones', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  let changes = 0;
  const d = createDiagnostics({ storage, now: clock.now, onChange: () => { changes += 1; } });
  assert.equal(d.isEnabled(), true);
  assert.ok(d.record('save.ok', { nums: { bytes: 10 } }));
  const before = d.getSnapshot();

  d.setEnabled(false);
  assert.equal(d.isEnabled(), false);
  assert.equal(storage.getItem(DIAG_ENABLED_KEY), '0');
  clock.advance(60_000);
  assert.equal(d.record('save.ok', { nums: { bytes: 20 } }), null);
  assert.equal(d.recordError('save.failed', { code: 'auth' }), null);
  const paused = d.getSnapshot();
  assert.equal(paused.count, before.count);
  assert.equal(paused.enabled, false);
  assert.ok(changes >= 2);

  d.setEnabled(true);
  assert.equal(d.isEnabled(), true);
  clock.advance(20_000);
  assert.ok(d.record('save.ok', { nums: { bytes: 30 } }));
  assert.equal(d.getSnapshot().count, before.count + 1);
});

test('clear empties records, resets throttling and calls the shell clearer', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  const written = [];
  let cleared = 0;
  let changes = 0;
  const d = createDiagnostics({
    storage,
    now: clock.now,
    shellWriter: (entry) => written.push(entry),
    shellClearer: () => { cleared += 1; },
    onChange: () => { changes += 1; },
  });
  assert.ok(d.record('save.ok', { nums: { bytes: 1 } }));
  assert.equal(written.length, 1);
  assert.equal(written[0].code, 'save.ok');
  assert.equal(d.clear(), true);
  assert.equal(cleared, 1);
  assert.equal(d.getSnapshot().count, 0);
  assert.equal(storage.getItem(DIAG_KEY), null);
  assert.ok(changes >= 2);
  // Throttle memory was reset by clear, so the same code records immediately.
  assert.ok(d.record('save.ok', { nums: { bytes: 2 } }));
  assert.equal(d.getSnapshot().count, 1);
});

test('repeated events are throttled per code without blocking other codes', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  assert.ok(d.record('save.ok', { nums: { bytes: 1 } }));
  clock.advance(5_000);
  assert.equal(d.record('save.ok', { nums: { bytes: 2 } }), null);
  assert.ok(d.recordError('save.failed', { code: 'auth' }));
  clock.advance(499);
  assert.equal(d.recordError('save.failed', { code: 'auth' }), null);
  clock.advance(1);
  assert.ok(d.recordError('save.failed', { code: 'auth' }));
  clock.advance(15_000);
  assert.ok(d.record('save.ok', { nums: { bytes: 3 } }));
});

test('formatted lines are human-readable and contain no raw payload', () => {
  const storage = memoryStorage();
  const clock = fakeClock();
  const d = createDiagnostics({ storage, now: clock.now });
  const entry = d.recordError('sync.apply_failed', { status: 409 }, {
    enums: { provider: 'gitee' },
    bools: { conflict: true },
  });
  const line = formatDiagnosticEntry(entry);
  assert.match(line, /\[warn\] 应用云端版本失败 \(sync\.apply_failed\)/);
  assert.match(line, /provider=gitee/);
  assert.match(line, /error=conflict/);
  assert.match(line, /conflict=on/);
  assert.equal(formatDiagnosticEntry({ code: 'unknown.code' }), '');
  assert.equal(typeof DIAG_CHANGE_EVENT, 'string');
});