// Application service: snapshot refs (four states), sourceStamp and thumbnail
// cache. Depends only on injected NoteStore / HostPort; no DOM or editor code.

export const REF_STATUSES = [
  'pending', 'ok', 'stale', 'missing', 'project-missing', 'not-here', 'deleted', 'unsupported',
];

export function newId() {
  return crypto.randomUUID();
}

/** Build a snapshot ref from a HostPort `captureSnapshot` target. */
export function assembleRef(target, id = newId()) {
  return {
    id,
    kind: 'snapshot',
    projectId: target.projectId,
    frameId: target.frameId ?? null,
    layerId: target.layerId ?? null,
    frameIndex: Number.isInteger(target.frameIndex) ? target.frameIndex : 0,
    canvasW: target.canvasW,
    canvasH: target.canvasH,
    labelSnapshot: typeof target.labelSnapshot === 'string' ? target.labelSnapshot : '',
  };
}

/** Cache invalidation stamp: project record updatedAt + target + snapshot canvas. */
export function sourceStampFor(ref, info) {
  const updated = info && info.updatedAt != null ? info.updatedAt : '';
  return [
    ref.projectId || '',
    ref.frameId || '',
    ref.layerId || '',
    `${ref.canvasW}x${ref.canvasH}`,
    updated,
  ].join('|');
}

export function statusLabel(status) {
  switch (status) {
    case 'ok': return '可用';
    case 'stale': return '已过期';
    case 'missing': return '目标缺失';
    case 'project-missing': return '工程不在本机';
    case 'not-here': return '未在此设备';
    case 'deleted': return '已删除';
    case 'unsupported': return '不支持的引用';
    default: return '检查中';
  }
}

export function refAriaLabel(view) {
  if (!view) return '快照引用';
  const ref = view.ref || {};
  const name = view.currentName || view.labelSnapshot || ref.labelSnapshot || '未命名工程';
  const status = statusLabel(view.status);
  const frame = view.status === 'missing'
    ? (ref.layerId ? '帧/层不存在' : '帧不存在')
    : `第 ${(Number.isInteger(view.frameIndex) ? view.frameIndex : ref.frameIndex ?? 0) + 1} 帧`;
  const suffix = view.status === 'stale' ? '· 尺寸已变' : '';
  return `${name} · ${frame} · ${status}${suffix ? ` ${suffix}` : ''}`;
}

/**
 * @param {object} opts
 * @param {object} opts.store   NoteStore port
 * @param {object} opts.host    HostPort
 * @param {string} opts.noteId
 * @param {(ref: object) => Promise<string|null>} opts.renderThumbnail host renderer
 */
export function createSnapshotManager({ store, host, noteId, renderThumbnail }) {
  // Ref ids are UUIDs: input is case-insensitive and canonical output is
  // lowercase (contract IV-03), so every map/cache key is lowercased.
  const refKey = (id) => (typeof id === 'string' ? id.toLowerCase() : '');
  const refs = new Map();       // lower(refId) -> ref (input order = editor order maintained by page)
  const views = new Map();      // lower(refId) -> view
  const thumbCallbacks = new Map();
  const thumbInflight = new Map();
  let quotaWarned = false;
  let disposed = false;

  function setRefs(list) {
    const next = [];
    const keep = new Set();
    for (const ref of Array.isArray(list) ? list : []) {
      if (!ref || typeof ref.id !== 'string' || !ref.id) continue;
      const key = refKey(ref.id);
      if (keep.has(key)) continue;
      keep.add(key);
      next.push(ref);
    }
    for (const key of [...refs.keys()]) {
      if (!keep.has(key)) {
        thumbInflight.delete(key);
        thumbCallbacks.delete(key);
      }
    }
    const nextViews = new Map();
    for (const ref of next) {
      const key = refKey(ref.id);
      const prev = views.get(key);
      const view = prev && prev.ref === ref ? prev : (prev ? { ...prev, ref } : makePendingView(ref));
      nextViews.set(key, view);
    }
    refs.clear();
    views.clear();
    for (const ref of next) {
      const key = refKey(ref.id);
      refs.set(key, ref);
      views.set(key, nextViews.get(key));
    }
  }

  function makePendingView(ref) {
    return {
      refId: ref.id,
      ref,
      status: ref.kind === 'snapshot' ? 'pending' : 'unsupported',
      currentName: null,
      labelSnapshot: typeof ref.labelSnapshot === 'string' ? ref.labelSnapshot : '',
      renamed: false,
      canvasW: null,
      canvasH: null,
      frameIndex: Number.isInteger(ref.frameIndex) ? ref.frameIndex : null,
      sourceStamp: '',
      updatedAt: null,
    };
  }

  function addRef(ref) {
    const key = refKey(ref.id);
    refs.set(key, ref);
    const view = makePendingView(ref);
    views.set(key, view);
    return view;
  }

  function replaceRef(ref) {
    if (!ref || !ref.id) return;
    const key = refKey(ref.id);
    const prev = views.get(key);
    refs.set(key, ref);
    views.set(key, prev ? { ...prev, ref } : makePendingView(ref));
  }

  function removeRef(refId) {
    const key = refKey(refId);
    refs.delete(key);
    views.delete(key);
    thumbInflight.delete(key);
    thumbCallbacks.delete(key);
    if (store && typeof store.removeNoteSnapshot === 'function') {
      void Promise.resolve(store.removeNoteSnapshot(key || refId)).catch(() => {});
    }
  }

  async function resolveOne(ref) {
    if (!ref || ref.kind !== 'snapshot') {
      const view = makePendingView(ref || {});
      view.status = 'unsupported';
      if (ref && ref.id) views.set(refKey(ref.id), view);
      return view;
    }
    let info = null;
    try {
      info = await host.resolveRef(ref);
    } catch {
      info = null;
    }
    const status = info && REF_STATUSES.includes(info.status) ? info.status : 'missing';
    const currentName = info && typeof info.currentName === 'string' ? info.currentName : null;
    const canvasW = info && Number.isFinite(Number(info.canvasW)) ? Number(info.canvasW) : null;
    const canvasH = info && Number.isFinite(Number(info.canvasH)) ? Number(info.canvasH) : null;
    const frameIndex = info && Number.isInteger(info.frameIndex)
      ? info.frameIndex
      : (Number.isInteger(ref.frameIndex) ? ref.frameIndex : null);
    const sourceStamp = status === 'ok' || status === 'stale'
      ? sourceStampFor(ref, info)
      : '';
    const labelSnapshot = typeof ref.labelSnapshot === 'string' ? ref.labelSnapshot : '';
    const view = {
      refId: ref.id,
      ref,
      status,
      currentName,
      labelSnapshot,
      renamed: Boolean(
        labelSnapshot && currentName && currentName !== labelSnapshot
        && status !== 'project-missing' && status !== 'not-here' && status !== 'deleted'
      ),
      canvasW,
      canvasH,
      frameIndex,
      sourceStamp,
      updatedAt: info && info.updatedAt != null ? info.updatedAt : null,
    };
    if (refs.has(refKey(ref.id))) views.set(refKey(ref.id), view);
    return view;
  }

  function getView(refId) {
    return views.get(refKey(refId)) || null;
  }

  function getRefs() {
    return [...refs.values()];
  }

  async function resolveAll() {
    const list = [...refs.values()];
    const results = await Promise.all(list.map((ref) => resolveOne(ref)));
    // Drop refs removed while resolution was in flight.
    for (const id of [...views.keys()]) {
      if (!refs.has(id)) views.delete(id);
    }
    return results;
  }

  async function refreshOne(refId) {
    const key = refKey(refId);
    const ref = refs.get(key);
    if (!ref) return null;
    const view = await resolveOne(ref);
    // The cached thumbnail may now be invalid; drop callbacks so decorate reruns.
    thumbInflight.delete(key);
    return view;
  }

  function warnQuotaOnce() {
    if (quotaWarned) return;
    quotaWarned = true;
    if (host && typeof host.toast === 'function') {
      host.toast('快照缓存空间不足，已跳过缓存；笔记内容不受影响', { kind: 'error' });
    }
  }

  function settleThumb(refId, dataUrl) {
    const key = refKey(refId);
    const callbacks = thumbCallbacks.get(key);
    thumbCallbacks.delete(key);
    if (!callbacks) return;
    for (const cb of callbacks) {
      try { cb(dataUrl); } catch { /* view already gone */ }
    }
  }

  /**
   * Ask for a cached-or-rendered 96px thumbnail. Callback fires once per call
   * (synchronously for cache hits, async otherwise).
   */
  function ensureThumbnail(refId, cb) {
    if (disposed) { cb(null); return; }
    const key = refKey(refId);
    const ref = refs.get(key);
    const view = views.get(key);
    if (!ref || ref.kind !== 'snapshot' || !view) { cb(null); return; }
    if (view.status !== 'ok' && view.status !== 'stale') { cb(null); return; }

    const stamp = view.sourceStamp;
    if (thumbInflight.has(key)) {
      const pendingList = thumbCallbacks.get(key) || [];
      pendingList.push(cb);
      thumbCallbacks.set(key, pendingList);
      return;
    }
    const list = [cb];
    thumbCallbacks.set(key, list);
    thumbInflight.set(key, true);

    (async () => {
      let cached = null;
      try {
        cached = await store.getNoteSnapshot(key);
      } catch { cached = null; }
      if (disposed || !refs.has(key)) {
        thumbInflight.delete(key);
        return;
      }
      if (cached && cached.dataUrl && cached.sourceStamp === stamp) {
        thumbInflight.delete(key);
        settleThumb(key, cached.dataUrl);
        return;
      }
      let dataUrl = null;
      try {
        dataUrl = await renderThumbnail(ref);
      } catch { dataUrl = null; }
      if (dataUrl && !disposed && refs.has(key)) {
        try {
          await store.saveNoteSnapshot({
            refId: key,
            noteId,
            projectId: ref.projectId || '',
            dataUrl,
            sourceStamp: stamp,
          });
          // The ref may have been removed while the write was in flight: drop
          // the row instead of leaving an orphan cache entry behind.
          if (disposed || !refs.has(key)) {
            try { await store.removeNoteSnapshot(key); } catch { /* ignore */ }
          }
        } catch { warnQuotaOnce(); }
      }
      thumbInflight.delete(key);
      settleThumb(key, disposed || !refs.has(key) ? null : (dataUrl || null));
    })();
  }

  function dropThumbnailsFor(ids) {
    for (const id of ids) {
      const key = refKey(id);
      thumbInflight.delete(key);
      thumbCallbacks.delete(key);
    }
  }

  function setProjectStatus(projectId, status) {
    if (!projectId || !REF_STATUSES.includes(status)) return false;
    let changed = false;
    for (const [refId, ref] of refs) {
      if (!ref || ref.kind !== 'snapshot' || ref.projectId !== projectId) continue;
      const view = views.get(refId);
      if (!view || view.status !== 'project-missing') continue;
      views.set(refId, { ...view, status, renamed: false });
      changed = true;
    }
    return changed;
  }

  function dispose() {
    disposed = true;
    thumbCallbacks.clear();
    thumbInflight.clear();
  }

  return {
    setRefs,
    addRef,
    replaceRef,
    removeRef,
    getRefs,
    getView,
    resolveOne,
    resolveAll,
    refreshOne,
    ensureThumbnail,
    dropThumbnailsFor,
    setProjectStatus,
    dispose,
  };
}

/** Copy cached thumbnails from old ref ids to new ref ids (note duplication). */
export async function copySnapshotCache(store, noteId, pairs) {
  for (const { fromRefId, toRefId, toRef } of pairs) {
    try {
      const cached = await store.getNoteSnapshot(fromRefId);
      if (!cached || !cached.dataUrl) continue;
      const stamp = sourceStampFor(toRef, {
        updatedAt: cached.sourceStamp ? cached.sourceStamp.split('|').pop() : '',
      });
      await store.saveNoteSnapshot({
        refId: toRefId,
        noteId,
        projectId: toRef.projectId || '',
        dataUrl: cached.dataUrl,
        sourceStamp: stamp,
      });
    } catch { /* cache copy is best-effort */ }
  }
}