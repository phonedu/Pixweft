// Public facade of the notes module. The host imports ONLY this file.
// Lexical is never imported statically here — `./note-editor.js` is loaded on
// demand when a note page opens, keeping the vendor bundle out of first paint.

import { createNotePage } from './note-page.js';
import { createNotesHome } from './notes-home.js';
import { buildNewNoteRecord } from './note-store.js';

let deps = null;
let page = null;
let home = null;
let initialized = false;

function toast(message, options) {
  if (deps && deps.host && typeof deps.host.toast === 'function') deps.host.toast(message, options);
}

/**
 * Wire the notes module once. `store`, `normalize` and `host` are injected by
 * the host shell (ports); notes never reaches into host modules.
 */
export function initNotes(nextDeps) {
  if (initialized) return;
  if (!nextDeps || !nextDeps.store || !nextDeps.normalize || !nextDeps.host) {
    throw new Error('initNotes requires { store, normalize, host }');
  }
  deps = nextDeps;
  initialized = true;

  home = createNotesHome({
    store: deps.store,
    host: deps.host,
    onOpenNote: (noteId) => { void openNote(noteId); },
    onNewNote: () => { void createAndOpenNewNote(); },
  });
  page = createNotePage({
    store: deps.store,
    normalize: deps.normalize,
    host: deps.host,
    loadEditor: () => import('./note-editor.js'),
    onLibraryChanged: () => { if (home) void home.refresh(); },
    onClosed: () => { if (home) void home.openNotesSection(); },
  });
  home.init();
}

/** Commands contributed to the host command palette. */
export function notesCommands() {
  return [
    {
      id: 'n:note',
      title: '笔记库',
      group: '笔记',
      run: () => openNotesHome(),
    },
    {
      id: 'n:snap',
      title: '插入当前画布快照',
      group: '笔记',
      run: () => insertCurrentSnapshot('frame'),
    },
  ];
}

export async function openNotesHome(options = {}) {
  if (!initialized) return false;
  if (page && page.isOpen()) {
    const closed = await page.close();
    if (!closed) return false;
  }
  await home.openNotesSection({ projectId: options.projectId || null });
  return true;
}

export async function openNote(noteId) {
  if (!initialized || !noteId) return false;
  const ok = await page.open(noteId);
  if (ok && home) void home.refresh();
  return ok;
}

export async function closeNotes() {
  if (!initialized || !page) return true;
  return page.close();
}

export async function createAndOpenNewNote() {
  if (!initialized) return null;
  let built;
  try {
    built = buildNewNoteRecord(deps.normalize);
  } catch (error) {
    toast((error && error.message) || '新建笔记失败', { kind: 'error' });
    return null;
  }
  let saved;
  try {
    saved = await deps.store.saveNote(built.record, null);
  } catch (error) {
    toast(`新建笔记失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
    return null;
  }
  void saved;
  if (home) await home.refresh();
  const ok = await page.open(built.doc.id);
  if (ok && home) void home.refresh();
  return ok ? built.doc.id : null;
}

export async function insertCurrentSnapshot(kind = 'frame') {
  if (!initialized || !page || !page.isOpen()) {
    toast('请先打开一篇笔记，再插入快照');
    return false;
  }
  return page.insertCanvasSnapshot(kind === 'layer' ? 'layer' : 'frame');
}