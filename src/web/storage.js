// IndexedDB persistence for `.pxproj` blobs.
//
// The interface is deliberately tiny so a future sync backend (e.g. a
// Cloudflare Worker) can be dropped in by implementing the same four methods.

const DB_NAME = 'pixeltool';
const DB_VERSION = 8;
const STORE = 'projects';
const META = 'projectMeta';
const SNAPSHOTS = 'snapshots';
const THEMES = 'themes';
const THEME_ASSETS = 'themeAssets';
const NOTES = 'notes';
const NOTE_SNAPSHOTS = 'noteSnapshots';
const NOTE_TOMBSTONES = 'noteTombstones';
const NOTE_DRAFTS = 'noteDrafts';
const NOTE_ASSETS = 'noteAssets';
const NOTE_INDEX = 'noteIndex';
const SNAPSHOT_SLOTS = 3;
/// Snapshots are a fallback; do not triple the quota for very large projects.
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;

/** @type {Promise<IDBDatabase> | null} */
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(SNAPSHOTS)) {
        db.createObjectStore(SNAPSHOTS, { keyPath: 'slot' });
      }
      if (!db.objectStoreNames.contains(THEMES)) {
        db.createObjectStore(THEMES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(THEME_ASSETS)) {
        db.createObjectStore(THEME_ASSETS, { keyPath: 'id' });
      }
      // v7: project notes live in their own stores, never inside `.pxproj`.
      // `notes` is the durable note record, `noteSnapshots` is a derived cache
      // keyed by globally unique refId, `noteTombstones` blocks sync revive.
      if (!db.objectStoreNames.contains(NOTES)) {
        db.createObjectStore(NOTES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(NOTE_SNAPSHOTS)) {
        db.createObjectStore(NOTE_SNAPSHOTS, { keyPath: 'refId' });
      }
      if (!db.objectStoreNames.contains(NOTE_TOMBSTONES)) {
        db.createObjectStore(NOTE_TOMBSTONES, { keyPath: 'noteId' });
      }
      // v8: local-only draft slots for new notes (never listed/synced/backed up).
      // `noteAssets` (content-addressed by sha256) and `noteIndex` (derived,
      // keyed by noteId) are created in the same migration so M2 asset/index
      // tasks share one DB version bump.
      if (!db.objectStoreNames.contains(NOTE_DRAFTS)) {
        db.createObjectStore(NOTE_DRAFTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(NOTE_ASSETS)) {
        db.createObjectStore(NOTE_ASSETS, { keyPath: 'sha256' });
      }
      if (!db.objectStoreNames.contains(NOTE_INDEX)) {
        db.createObjectStore(NOTE_INDEX, { keyPath: 'noteId' });
      }
      if ((event.oldVersion || 0) < 3 && db.objectStoreNames.contains(STORE)) {
        const tx = req.transaction;
        const store = tx.objectStore(STORE);
        const meta = tx.objectStore(META);
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const rec = row.value;
          meta.put({
            id: rec.id,
            name: rec.name,
            createdAt: rec.updatedAt || 0,
            updatedAt: rec.updatedAt,
            size: rec.bytes?.byteLength || 0,
            thumbnail: rec.thumbnail || null,
            schemaVersion: rec.schemaVersion || 1,
          });
          row.continue();
        };
      }
      // v6: creation time for the library's 创建时间 sort. Older records only
      // know their last save, so the last save is the best known creation time.
      if ((event.oldVersion || 0) >= 3 && (event.oldVersion || 0) < 6) {
        const tx = req.transaction;
        for (const name of [STORE, META]) {
          const cursor = tx.objectStore(name).openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            const rec = row.value;
            if (!rec.createdAt) row.update({ ...rec, createdAt: rec.updatedAt || 0 });
            row.continue();
          };
        }
      }
    };
    // Another tab still holds the old version: fail visibly instead of leaving
    // every save pending forever.
    req.onblocked = () =>
      reject(new Error('数据库升级被其他 Pixweft 标签页阻塞，请关闭其他标签页后重试'));
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer version take over instead of blocking it.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
  // A failed open must not poison later attempts.
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function run(storeName, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        // 'strict' asks the browser to flush before reporting commit where
        // supported; older engines ignore the options argument.
        let tx;
        try {
          tx = db.transaction(storeName, mode, { durability: 'strict' });
        } catch {
          tx = db.transaction(storeName, mode);
        }
        const store = tx.objectStore(storeName);
        let result;
        try {
          result = fn(store);
        } catch (e) {
          reject(e);
          return;
        }
        tx.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      })
  );
}

function statFieldsFrom(stats) {
  const out = {};
  if (!stats || typeof stats !== 'object') return out;
  for (const key of ['width', 'height', 'frameCount']) {
    const value = stats[key];
    if (Number.isInteger(value) && value > 0) out[key] = value;
  }
  if (Array.isArray(stats.palette)) {
    const palette = stats.palette
      .filter((hex) => typeof hex === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex))
      .slice(0, 64)
      .map((hex) => hex.toLowerCase());
    if (palette.length) out.palette = palette;
  }
  return out;
}

/**
 * @returns {Promise<Array<{id: string, name: string, createdAt: number, updatedAt: number, size: number, width?: number, height?: number, frameCount?: number}>>}
 */
export async function listProjects() {
  const all = await run(META, 'readonly', (store) => store.getAll());
  return (all || [])
    .map((rec) => {
      const entry = {
        id: rec.id,
        name: rec.name,
        createdAt: rec.createdAt || rec.updatedAt || 0,
        updatedAt: rec.updatedAt,
        size: rec.size || 0,
        thumbnail: rec.thumbnail || null,
        schemaVersion: rec.schemaVersion || 1,
      };
      const stats = statFieldsFrom(rec);
      if (stats.width && stats.height) {
        entry.width = stats.width;
        entry.height = stats.height;
      }
      if (stats.frameCount) entry.frameCount = stats.frameCount;
      if (stats.palette) entry.palette = stats.palette;
      return entry;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** @returns {Promise<{id: string, name: string, bytes: Uint8Array, updatedAt: number} | null>} */
export async function loadProject(id) {
  const rec = await run(STORE, 'readonly', (store) => store.get(id));
  return rec || null;
}

/**
 * Save the project record.
 *
 * `expectedUpdatedAt` is the timestamp this tab last saw; when the stored
 * record is newer, another tab wrote it and this save is refused instead of
 * silently overwriting. Returns the new `updatedAt`.
 */
export async function saveProject(id, name, bytes, expectedUpdatedAt = null, thumbnail = null, stats = undefined) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    let updatedAt = 0;
    const read = store.get(id);
    read.onsuccess = () => {
      const existing = read.result;
      // A missing record with an expectation means it was removed or belongs
      // to another browser profile: treat it as a conflict, not a re-create.
      const conflict =
        expectedUpdatedAt !== null &&
        (!existing || existing.updatedAt !== expectedUpdatedAt);
      if (conflict) {
        const error = new Error('工程已在其他标签页修改');
        error.conflict = true;
        reject(error);
        try {
          tx.abort();
        } catch { /* already aborting */ }
        return;
      }
      const previous = existing && existing.updatedAt ? existing.updatedAt : 0;
      updatedAt = Math.max(Date.now(), previous + 1);
      const createdAt = existing?.createdAt || existing?.updatedAt || updatedAt;
      // `undefined` keeps previously derived stats (rename/thumbnail writes);
      // `null` explicitly clears them when the bytes changed elsewhere.
      const statFields = stats === undefined
        ? statFieldsFrom(existing)
        : statFieldsFrom(stats);
      // Preserve unknown record fields; bytes/name are the authoritative pair.
      const record = { ...(existing || {}), id, name, bytes, createdAt, updatedAt, schemaVersion: 1 };
      for (const key of ['width', 'height', 'frameCount', 'palette']) {
        if (statFields[key]) record[key] = statFields[key];
        else delete record[key];
      }
      const thumb = thumbnail ?? existing?.thumbnail;
      if (thumb) record.thumbnail = thumb;
      else delete record.thumbnail;
      store.put(record);
      meta.put({
        id,
        name,
        createdAt,
        updatedAt,
        size: bytes?.byteLength || 0,
        thumbnail: thumb || null,
        schemaVersion: 1,
        ...statFields,
      });
    };
    tx.oncomplete = () => resolve(updatedAt);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Create a new project atomically; refuse an existing id instead of overwriting it. */
export async function createProject(id, name, bytes, thumbnail = null, stats = null) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const projects = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    let updatedAt = 0;
    const read = projects.get(id);
    read.onsuccess = () => {
      if (read.result) {
        const error = new Error('工程 id 已存在，未覆盖原记录');
        error.conflict = true;
        reject(error);
        try { tx.abort(); } catch { /* already aborting */ }
        return;
      }
      updatedAt = Date.now();
      const statFields = statFieldsFrom(stats);
      const record = { id, name, bytes, createdAt: updatedAt, updatedAt, schemaVersion: 1, ...statFields };
      if (thumbnail) record.thumbnail = thumbnail;
      projects.add(record);
      meta.add({
        id,
        name,
        createdAt: updatedAt,
        updatedAt,
        size: bytes?.byteLength || 0,
        thumbnail: thumbnail || null,
        schemaVersion: 1,
        ...statFields,
      });
    };
    tx.oncomplete = () => resolve(updatedAt);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Keep a gallery thumbnail without touching the project bytes or timestamp. */
export async function saveThumbnail(id, thumbnail) {
  if (!thumbnail) return false;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META], 'readwrite');
    }
    const store = tx.objectStore(STORE);
    const meta = tx.objectStore(META);
    const read = store.get(id);
    read.onsuccess = () => {
      const rec = read.result;
      if (!rec) {
        resolve(false);
        return;
      }
      store.put({ ...rec, thumbnail });
      const entry = meta.get(id);
      entry.onsuccess = () => {
        const prev = entry.result;
        meta.put(prev
          ? { ...prev, thumbnail }
          : {
            id: rec.id,
            name: rec.name,
            createdAt: rec.createdAt || rec.updatedAt || 0,
            updatedAt: rec.updatedAt,
            size: rec.bytes?.byteLength || 0,
            thumbnail,
            schemaVersion: rec.schemaVersion || 1,
          });
      };
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Merge derived display metadata into projectMeta without touching bytes/time. */
export async function updateProjectMeta(id, patch) {
  if (!id || !patch) return false;
  const fields = statFieldsFrom(patch);
  if (!Object.keys(fields).length) return false;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(META, 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction(META, 'readwrite');
    }
    const meta = tx.objectStore(META);
    let found = false;
    const req = meta.get(id);
    req.onsuccess = () => {
      const prev = req.result;
      if (!prev) return;
      found = true;
      meta.put({ ...prev, ...fields });
    };
    tx.oncomplete = () => resolve(found);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function removeProject(id) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([STORE, META, NOTE_SNAPSHOTS], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([STORE, META, NOTE_SNAPSHOTS], 'readwrite');
    }
    tx.objectStore(STORE).delete(id);
    tx.objectStore(META).delete(id);
    // Note snapshot thumbnails derive from project pixels; a permanently
    // deleted project invalidates its cached thumbnails (notes stay).
    const snaps = tx.objectStore(NOTE_SNAPSHOTS);
    const all = snaps.getAll();
    all.onsuccess = () => {
      for (const snap of all.result || []) {
        if (snap.projectId === id) snaps.delete(snap.refId);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Rename a stored record without changing its id or bytes. */
export async function renameProject(id, name) {
  const rec = await loadProject(id);
  if (!rec) throw new Error('工程记录已不存在');
  return saveProject(id, name, rec.bytes, rec.updatedAt, rec.thumbnail || null);
}

/** Remove only the recovery snapshots belonging to one project. */
export async function removeSnapshots(projectId) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(SNAPSHOTS, 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction(SNAPSHOTS, 'readwrite');
    }
    const store = tx.objectStore(SNAPSHOTS);
    const all = store.getAll();
    all.onsuccess = () => {
      for (const rec of all.result || []) {
        if (rec.projectId === projectId) store.delete(rec.slot);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Write a rotating recovery snapshot (independent of the project record).
 *
 * Three slots are kept: a crash during a project write cannot take all
 * snapshots with it, and the newest one is offered for recovery on boot.
 */
export async function saveSnapshot(projectId, name, bytes) {
  // Skip very large projects: three full copies could starve the primary
  // record's quota, and the project record already holds this save.
  if (bytes.byteLength > SNAPSHOT_MAX_BYTES) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(SNAPSHOTS, 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction(SNAPSHOTS, 'readwrite');
    }
    const store = tx.objectStore(SNAPSHOTS);
    const read = store.getAll();
    read.onsuccess = () => {
      const slots = read.result || [];
      let slot = 0;
      if (slots.length >= SNAPSHOT_SLOTS) {
        slot = slots.reduce((a, b) => (a.savedAt <= b.savedAt ? a : b)).slot;
      } else {
        const used = new Set(slots.map((rec) => rec.slot));
        while (used.has(slot)) slot += 1;
      }
      store.put({ slot, projectId, name, bytes, savedAt: Date.now() });
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** @returns {Promise<{slot: number, projectId: string, name: string, bytes: Uint8Array, savedAt: number} | null>} */
export async function latestSnapshot(projectId) {
  const slots = await run(SNAPSHOTS, 'readonly', (store) => store.getAll());
  const list = projectId ? slots.filter((slot) => slot.projectId === projectId) : slots;
  if (!list.length) return null;
  return list.reduce((a, b) => (a.savedAt >= b.savedAt ? a : b));
}

export async function clearSnapshots() {
  await run(SNAPSHOTS, 'readwrite', (store) => store.clear());
}

// ---------- custom themes ----------
// Themes are UI preferences, not project data: they never enter `.pxproj`,
// sync or the document hash. The store is separate so deleting a project does
// not take the user's colours with it.

/** @returns {Promise<Array<object>>} newest first */
export async function listThemes() {
  const all = await run(THEMES, 'readonly', (store) => store.getAll());
  return (all || []).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

/** @returns {Promise<object | null>} */
export async function loadTheme(id) {
  if (!id) return null;
  const rec = await run(THEMES, 'readonly', (store) => store.get(id));
  return rec || null;
}

export async function saveTheme(theme) {
  if (!theme || !theme.id) throw new Error('主题缺少 id');
  await run(THEMES, 'readwrite', (store) => store.put(theme));
  return theme;
}

export async function removeTheme(id) {
  if (!id) return;
  await run(THEMES, 'readwrite', (store) => store.delete(id));
}

// ---------- theme assets (workspace background) ----------
// A theme stores only `background.assetId`; the image Blob lives here. Assets
// are garbage-collected when no theme references them anymore.

/** @returns {Promise<object | null>} */
export async function loadThemeAsset(id) {
  if (!id) return null;
  const rec = await run(THEME_ASSETS, 'readonly', (store) => store.get(id));
  return rec || null;
}

/** @returns {Promise<Array<{id: string}>>} */
export async function listThemeAssets() {
  return (await run(THEME_ASSETS, 'readonly', (store) => store.getAll())) || [];
}

export async function saveThemeAsset(asset) {
  if (!asset || !asset.id) throw new Error('背景资源缺少 id');
  await run(THEME_ASSETS, 'readwrite', (store) => store.put(asset));
  return asset;
}

export async function removeThemeAsset(id) {
  if (!id) return;
  await run(THEME_ASSETS, 'readwrite', (store) => store.delete(id));
}

/**
 * Write a theme and a new background asset in one transaction, so a failed
 * save cannot leave a theme pointing at a missing image (or an orphan asset).
 */
export async function saveThemeWithAssets(theme, assets = []) {
  if (!theme || !theme.id) throw new Error('主题缺少 id');
  const list = (Array.isArray(assets) ? assets : [assets]).filter(Boolean);
  if (!list.length) return saveTheme(theme);
  for (const asset of list) {
    if (!asset.id) throw new Error('背景资源缺少 id');
  }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite');
    }
    try {
      for (const asset of list) tx.objectStore(THEME_ASSETS).put(asset);
      tx.objectStore(THEMES).put(theme);
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(theme);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Remove assets no saved theme references. Safe to run after any theme edit. */
export async function garbageCollectThemeAssets() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite', { durability: 'strict' });
    } catch {
      tx = db.transaction([THEMES, THEME_ASSETS], 'readwrite');
    }
    const themes = tx.objectStore(THEMES).getAll();
    themes.onsuccess = () => {
      const used = new Set((themes.result || [])
        .flatMap((theme) => [theme.background?.assetId, theme.homeBackground?.assetId])
        .filter(Boolean));
      const assets = tx.objectStore(THEME_ASSETS).getAllKeys();
      assets.onsuccess = () => {
        for (const key of assets.result || []) {
          if (!used.has(key)) tx.objectStore(THEME_ASSETS).delete(key);
        }
      };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// ---------- project notes (v7) ----------
// Notes are a standalone library: they do not live in `.pxproj`, are never
// keyed by project, and have their own three stores. `noteSnapshots` is a
// derived cache (refId is a globally unique UUID) and `noteTombstones` only
// exists to stop a later sync pull from reviving a note deleted on this device.

function txStores(db, names, mode) {
  try {
    return db.transaction(names, mode, { durability: 'strict' });
  } catch {
    return db.transaction(names, mode);
  }
}

/** Lightweight note list metadata; never deserializes `doc`. */
export async function listNotes() {
  const all = await run(NOTES, 'readonly', (store) => store.getAll());
  return (all || [])
    .map((rec) => ({
      id: rec.id,
      title: rec.title || '',
      excerpt: rec.excerpt || '',
      fallbackTitle: rec.fallbackTitle || '',
      createdAt: rec.createdAt || rec.updatedAt || 0,
      updatedAt: rec.updatedAt || 0,
      refs: Array.isArray(rec.refs) ? rec.refs : [],
      conflict: Boolean(rec.conflict),
      conflictOf: rec.conflictOf || null,
      pinnedAt: Number(rec.pinnedAt) || 0,
      trashedAt: Number(rec.trashedAt) || 0,
      trashExpiresAt: Number(rec.trashExpiresAt) || 0,
    }))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** @returns {Promise<object | null>} full record including canonical `doc` JSON */
export async function loadNote(id) {
  if (!id) return null;
  const rec = await run(NOTES, 'readonly', (store) => store.get(id));
  return rec || null;
}

/**
 * Save a note record with the same `expectedUpdatedAt` multi-tab guard as
 * `saveProject`. Returns the authoritative `updatedAt`.
 * Also removes snapshot cache rows this note no longer references.
 */
export async function saveNote(record, expectedUpdatedAt = null) {
  if (!record || !record.id) throw new Error('笔记缺少 id');
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTES, NOTE_SNAPSHOTS], 'readwrite');
    const notes = tx.objectStore(NOTES);
    const snaps = tx.objectStore(NOTE_SNAPSHOTS);
    let updatedAt = 0;
    const read = notes.get(record.id);
    read.onsuccess = () => {
      const existing = read.result;
      const conflict =
        expectedUpdatedAt === 'absent'
          ? Boolean(existing)
          : expectedUpdatedAt !== null &&
            (!existing || existing.updatedAt !== expectedUpdatedAt);
      if (conflict) {
        const error = new Error('笔记已在其他标签页修改');
        error.conflict = true;
        reject(error);
        try { tx.abort(); } catch { /* already aborting */ }
        return;
      }
      const previous = existing?.updatedAt || 0;
      // Notes callers normalize `doc.updatedAt` to at least `previous + 1`
      // before saving, so the row stamp and the canonical JSON timestamp stay
      // identical. The max() is only a defensive monotonic fallback.
      updatedAt = Math.max(Number(record.updatedAt) || 0, previous + 1);
      const createdAt = existing?.createdAt ?? record.createdAt ?? updatedAt;
      const refs = Array.isArray(record.refs) ? record.refs : [];
      const rec = {
        ...(existing || {}),
        ...record,
        id: record.id,
        title: typeof record.title === 'string' ? record.title : '',
        excerpt: typeof record.excerpt === 'string' ? record.excerpt : '',
        createdAt,
        updatedAt,
        refs,
        doc: record.doc,
      };
      notes.put(rec);
      const keep = new Set(refs.map((r) => r && r.id).filter(Boolean));
      const all = snaps.getAll();
      all.onsuccess = () => {
        for (const snap of all.result || []) {
          if (snap.noteId === record.id && !keep.has(snap.refId)) snaps.delete(snap.refId);
        }
      };
    };
    tx.oncomplete = () => resolve(updatedAt);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// Local-only record metadata (pinned / trash): never in NoteDoc, never synced,
// never backed up. `null` removes the field from the row.
const NOTE_META_KEYS = new Set(['pinnedAt', 'trashedAt', 'trashExpiresAt']);

/** Patch local record metadata on an existing note row; returns the row or null. */
export async function updateNoteMeta(id, patch) {
  if (!id || !patch || typeof patch !== 'object') return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTES], 'readwrite');
    const store = tx.objectStore(NOTES);
    let out = null;
    const read = store.get(id);
    read.onsuccess = () => {
      const existing = read.result;
      if (!existing) return;
      let changed = false;
      const next = { ...existing };
      for (const key of NOTE_META_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const value = patch[key];
        if (value === null || value === undefined) {
          if (key in next) { delete next[key]; changed = true; }
        } else {
          next[key] = Number(value) || 0;
          changed = true;
        }
      }
      if (changed) store.put(next);
      out = next;
    };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Save a read-only conflict copy row. Never collides with a normal note id. */
export async function saveConflictCopy(record) {
  if (!record || !record.id || !record.conflictOf) throw new Error('冲突副本缺少 id');
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTES], 'readwrite');
    const notes = tx.objectStore(NOTES);
    const read = notes.get(record.id);
    read.onsuccess = () => {
      const existing = read.result;
      const createdAt = existing?.createdAt ?? (Number(record.createdAt) || Number(record.updatedAt) || Date.now());
      const previous = existing?.updatedAt || 0;
      // Overwriting the same conflict copy stays monotonic (max(now, previous+1)).
      const updatedAt = Math.max(Number(record.updatedAt) || 0, previous + 1);
      notes.put({
        ...record,
        id: record.id,
        conflict: true,
        conflictOf: record.conflictOf,
        title: typeof record.title === 'string' ? record.title : '',
        excerpt: typeof record.excerpt === 'string' ? record.excerpt : '',
        fallbackTitle: typeof record.fallbackTitle === 'string' ? record.fallbackTitle : '',
        createdAt,
        updatedAt,
        refs: Array.isArray(record.refs) ? record.refs : [],
      });
    };
    tx.oncomplete = () => resolve(record.id);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Delete a note locally: remove record + its snapshot cache, write a tombstone. */
export async function removeNote(id) {
  if (!id) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTES, NOTE_SNAPSHOTS, NOTE_TOMBSTONES, NOTE_INDEX], 'readwrite');
    tx.objectStore(NOTES).delete(id);
    tx.objectStore(NOTE_INDEX).delete(id);
    const tombstones = tx.objectStore(NOTE_TOMBSTONES);
    const readTomb = tombstones.get(id);
    readTomb.onsuccess = () => {
      const prev = readTomb.result || {};
      tombstones.put({ ...prev, noteId: id, deletedAt: Date.now() });
    };
    const all = tx.objectStore(NOTE_SNAPSHOTS).getAll();
    all.onsuccess = () => {
      for (const snap of all.result || []) {
        if (snap.noteId === id) tx.objectStore(NOTE_SNAPSHOTS).delete(snap.refId);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function listNoteTombstones() {
  return (await run(NOTE_TOMBSTONES, 'readonly', (store) => store.getAll())) || [];
}

export async function getNoteTombstone(noteId) {
  if (!noteId) return null;
  return (await run(NOTE_TOMBSTONES, 'readonly', (store) => store.get(noteId))) || null;
}

export async function saveNoteTombstone(tombstone) {
  if (!tombstone || !tombstone.noteId) throw new Error('墓碑缺少 noteId');
  await run(NOTE_TOMBSTONES, 'readwrite', (store) => store.put(tombstone));
  return tombstone;
}

export async function removeNoteTombstone(noteId) {
  if (!noteId) return;
  await run(NOTE_TOMBSTONES, 'readwrite', (store) => store.delete(noteId));
}

// ---------- local note drafts (v8) ----------
// A newly created note stays here until the editor closes with effective
// content. Draft rows are local-only: never listed, synced, backed up or
// tombstoned.

export async function listNoteDrafts() {
  const all = (await run(NOTE_DRAFTS, 'readonly', (store) => store.getAll())) || [];
  return all.slice().sort((a, b) => (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0));
}

export async function loadNoteDraft(id) {
  if (!id) return null;
  return (await run(NOTE_DRAFTS, 'readonly', (store) => store.get(id))) || null;
}

export async function saveNoteDraft(draft) {
  if (!draft || !draft.id || typeof draft.doc !== 'string') throw new Error('草稿缺少 id 或文档');
  await run(NOTE_DRAFTS, 'readwrite', (store) => store.put(draft));
  return draft;
}

export async function removeNoteDraft(id) {
  if (!id) return;
  await run(NOTE_DRAFTS, 'readwrite', (store) => store.delete(id));
}

// ---------- local note image assets (v8) ----------
// Content-addressed by sha256: one row per unique image bytes. Notes keep an
// `asset` ref pointing at `sha256`; binary bytes never enter NoteDoc. Rows are
// local-only until sync/backup support ships.

function assetSha(value) {
  const sha = typeof value === 'string' ? value.toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('图片资产缺少有效 sha256');
  return sha;
}

function assetDataBuffer(data) {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  throw new Error('图片资产缺少字节数据');
}

export async function getNoteAsset(sha256) {
  if (!sha256) return null;
  let key;
  try { key = assetSha(sha256); } catch { return null; }
  return (await run(NOTE_ASSETS, 'readonly', (store) => store.get(key))) || null;
}

export async function hasNoteAsset(sha256) {
  return Boolean(await getNoteAsset(sha256));
}

export async function listNoteAssetKeys() {
  return ((await run(NOTE_ASSETS, 'readonly', (store) => store.getAllKeys())) || []).map(String);
}

/** May reject with QuotaExceededError; callers degrade with a toast. */
export async function saveNoteAsset(asset) {
  if (!asset || typeof asset !== 'object') throw new Error('图片资产无效');
  const sha256 = assetSha(asset.sha256);
  const rec = {
    sha256,
    mime: typeof asset.mime === 'string' ? asset.mime : '',
    bytes: Number(asset.bytes) || 0,
    width: Number(asset.width) || 0,
    height: Number(asset.height) || 0,
    name: typeof asset.name === 'string' ? asset.name : '',
    data: assetDataBuffer(asset.data),
    createdAt: Number(asset.createdAt) || Date.now(),
  };
  await run(NOTE_ASSETS, 'readwrite', (store) => store.put(rec));
  return rec;
}

export async function removeNoteAsset(sha256) {
  if (!sha256) return;
  let key;
  try { key = assetSha(sha256); } catch { return; }
  await run(NOTE_ASSETS, 'readwrite', (store) => store.delete(key));
}

// ---------- derived full-text note index (v8) ----------
// keyPath `noteId`. Rebuildable from `notes` rows, local-only: never in
// NoteDoc, sync or backup.

export async function listNoteIndex() {
  return (await run(NOTE_INDEX, 'readonly', (store) => store.getAll())) || [];
}

export async function getNoteIndexEntry(noteId) {
  if (!noteId) return null;
  return (await run(NOTE_INDEX, 'readonly', (store) => store.get(noteId))) || null;
}

/** Bulk upsert derived index rows in one transaction. */
export async function saveNoteIndexEntries(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && entry.noteId) : [];
  if (!list.length) return 0;
  await run(NOTE_INDEX, 'readwrite', (store) => {
    for (const entry of list) store.put(entry);
  });
  return list.length;
}

export async function removeNoteIndexEntries(noteIds) {
  const ids = Array.isArray(noteIds) ? noteIds.filter(Boolean) : [];
  if (!ids.length) return 0;
  await run(NOTE_INDEX, 'readwrite', (store) => {
    for (const id of ids) store.delete(id);
  });
  return ids.length;
}

// ---------- derived note snapshot thumbnails ----------
// keyPath `refId` (globally unique UUID). Cache rows are discardable and never
// enter NoteDoc, sync or backup.

export async function getNoteSnapshot(refId) {
  if (!refId) return null;
  return (await run(NOTE_SNAPSHOTS, 'readonly', (store) => store.get(refId))) || null;
}

/** Bulk read by refId; returns a plain object keyed by refId. */
export async function getNoteSnapshots(refIds = []) {
  const ids = Array.from(new Set((refIds || []).filter(Boolean)));
  if (!ids.length) return {};
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTE_SNAPSHOTS], 'readonly');
    const store = tx.objectStore(NOTE_SNAPSHOTS);
    const out = {};
    for (const id of ids) {
      const req = store.get(id);
      req.onsuccess = () => {
        if (req.result) out[id] = req.result;
      };
    }
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function listNoteSnapshots(filter = {}) {
  const all = (await run(NOTE_SNAPSHOTS, 'readonly', (store) => store.getAll())) || [];
  return all.filter((rec) =>
    (!filter.noteId || rec.noteId === filter.noteId) &&
    (!filter.projectId || rec.projectId === filter.projectId));
}

/** May reject with QuotaExceededError; callers degrade to a placeholder. */
export async function saveNoteSnapshot(record) {
  if (!record || !record.refId) throw new Error('快照缓存缺少 refId');
  await run(NOTE_SNAPSHOTS, 'readwrite', (store) => store.put(record));
  return record;
}

export async function removeNoteSnapshot(refId) {
  if (!refId) return;
  await run(NOTE_SNAPSHOTS, 'readwrite', (store) => store.delete(refId));
}

export async function removeNoteSnapshotsByNote(noteId) {
  if (!noteId) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTE_SNAPSHOTS], 'readwrite');
    const store = tx.objectStore(NOTE_SNAPSHOTS);
    const all = store.getAll();
    all.onsuccess = () => {
      for (const snap of all.result || []) if (snap.noteId === noteId) store.delete(snap.refId);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function removeNoteSnapshotsByProject(projectId) {
  if (!projectId) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = txStores(db, [NOTE_SNAPSHOTS], 'readwrite');
    const store = tx.objectStore(NOTE_SNAPSHOTS);
    const all = store.getAll();
    all.onsuccess = () => {
      for (const snap of all.result || []) {
        if (snap.projectId === projectId) store.delete(snap.refId);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
