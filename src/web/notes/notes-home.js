// Interaction layer: the notes segment of the home library. Shares the host's
// home header/list DOM without importing host shell modules; persistence's
// project view is parked (hidden) while the notes segment is active.

import { el, svgIcon } from './notes-ui.js';
import {
  deriveExcerpt,
  deriveFallbackTitle,
  isPinnedRecord,
  isTrashedRecord,
  splitNotesByTrash,
  restoreNoteFromTrash,
  setNotePinned,
  purgeExpiredTrash,
  emptyTrash,
  trashRemainingDays,
} from './note-store.js';
import {
  buildNoteIndexEntry,
  ensureNoteIndex,
  noteMatchesQuery,
  highlightParts,
  buildSnippet,
  findMatchRanges,
} from './note-index.js';
import { gcNoteAssets } from './asset-store.js';
import {
  MARKDOWN_IMPORT_MAX_BYTES,
  MARKDOWN_PACKAGE_MAX_BYTES,
  importMarkdown,
  persistImportedAssets,
  summarizeMarkdownLosses,
  buildMarkdownPackage,
  parseMarkdownPackage,
  isMarkdownPackage,
} from './markdown.js';

const TAB_KEY = 'pixweft:notes:tab';
const SORT_KEY = 'pixweft:notes:sort';
const SEG_HIDDEN_KEY = 'pixweft:notes:seg-hidden';
const PROJECT_SEARCH_PLACEHOLDER = '搜索工程名、尺寸或分类标签…';
const NOTES_SEARCH_PLACEHOLDER = '搜索笔记标题或内容…';

const SORTS = {
  updated: {
    label: '更新时间',
    dirs: {
      desc: { label: '新→旧', full: '更新时间 新→旧' },
      asc: { label: '旧→新', full: '更新时间 旧→新' },
    },
  },
  title: {
    label: '标题',
    dirs: {
      asc: { label: 'A→Z', full: '标题 A→Z' },
      desc: { label: 'Z→A', full: '标题 Z→A' },
    },
  },
};

function readStoredTab() {
  try {
    const value = localStorage.getItem(TAB_KEY);
    return value === 'notes' ? 'notes' : 'projects';
  } catch {
    return 'projects';
  }
}

function writeStoredTab(tab) {
  try { localStorage.setItem(TAB_KEY, tab); } catch { /* private mode */ }
}

function readSegHidden() {
  try { return localStorage.getItem(SEG_HIDDEN_KEY) === '1'; } catch { return false; }
}

function readStoredSort() {
  try {
    const raw = localStorage.getItem(SORT_KEY);
    if (!raw) return { key: 'updated', dir: 'desc' };
    const [key, dir] = raw.split(':');
    if (SORTS[key] && SORTS[key].dirs[dir]) return { key, dir };
  } catch { /* ignore */ }
  return { key: 'updated', dir: 'desc' };
}

function writeStoredSort(sort) {
  try { localStorage.setItem(SORT_KEY, `${sort.key}:${sort.dir}`); } catch { /* ignore */ }
}

function sortLabel(sort) {
  const spec = SORTS[sort.key] || SORTS.updated;
  const dir = spec.dirs[sort.dir] ? sort.dir : 'desc';
  return spec.dirs[dir].full;
}

function agoText(ms) {
  const now = Date.now();
  const diff = Math.max(0, now - Number(ms || 0));
  const min = 60 * 1000;
  const hour = 60 * min;
  const day = 24 * hour;
  const d = new Date(Number(ms || now));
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

function todayStamp() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function displayTitle(rec) {
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  if (title) return { text: title, untitled: false };
  const fallback = typeof rec.fallbackTitle === 'string' ? rec.fallbackTitle.trim() : '';
  if (fallback) return { text: fallback, untitled: true };
  return { text: '未命名笔记', untitled: true };
}

function appendHighlighted(parent, text, query) {
  const parts = highlightParts(text, query);
  for (const part of parts) {
    if (!part.text) continue;
    if (part.hit) {
      const mark = document.createElement('mark');
      mark.className = 'notes-hit';
      mark.textContent = part.text;
      parent.appendChild(mark);
    } else {
      parent.appendChild(document.createTextNode(part.text));
    }
  }
}

/**
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.host
 * @param {(noteId: string) => void} deps.onOpenNote
 * @param {(draftId: string) => void} deps.onOpenDraft
 * @param {() => void} deps.onNewNote
 */
export function createNotesHome({ store, normalize, host, onOpenNote, onOpenDraft, onNewNote }) {
  const dialog = document.getElementById('projects-dialog');
  const homeLib = document.getElementById('home-lib');
  const notesView = document.getElementById('notes-home-view');
  const seg = document.getElementById('libSeg');
  const segProjects = document.getElementById('libSegProjects');
  const segNotes = document.getElementById('libSegNotes');
  const libTitle = document.getElementById('libTitle');
  const countEl = document.getElementById('projects-count');
  const selAll = document.getElementById('selAll');
  const libSort = document.getElementById('libSort');
  const libMore = document.getElementById('libMore');
  const newBtn = document.getElementById('projects-new');
  const search = document.getElementById('home-search');
  const searchClear = document.getElementById('home-search-clear');
  const searchLabel = search ? search.closest('.home-search') : null;
  const hero = document.getElementById('home-hero');
  const projectList = document.getElementById('projects-list');
  const chipsWrap = document.querySelector('#home-lib .lib-chips-wrap');
  const homeMore = document.querySelector('#home-lib .home-more');

  let active = false;
  let notesSearch = '';
  let notesSort = readStoredSort();
  let records = [];
  let drafts = [];
  let entries = {};
  let notesError = null;
  let viewMode = 'active';
  let viewFilterProjectId = null;
  let restorable = { loaded: false, loading: false, items: [], error: '' };
  let segHidden = readSegHidden();
  let projectParked = null;
  let refreshToken = 0;
  let refreshing = false;
  let lastDialogHidden = dialog ? dialog.hidden : true;
  let menu = null;
  let mdInput = null;
  let wasActiveWhenHidden = false;

  if (libTitle) libTitle.hidden = true;
  if (seg && seg.hidden !== segHidden) seg.hidden = segHidden;

  function toast(message, options) {
    if (host && typeof host.toast === 'function') host.toast(message, options);
  }

  // --- Segment buttons ---
  seg?.addEventListener('click', (event) => {
    const btn = event.target.closest('button');
    if (!btn) return;
    if (btn === segNotes) setTab('notes');
    else if (btn === segProjects) setTab('projects');
  });

  function paintSeg(tab) {
    if (!seg) return;
    seg.dataset.active = tab;
    if (segProjects) segProjects.setAttribute('aria-selected', String(tab === 'projects'));
    if (segNotes) segNotes.setAttribute('aria-selected', String(tab === 'notes'));
  }

  // --- Park / restore the project view on the shared home shell ---
  function parkProjects() {
    if (projectParked) return;
    projectParked = {
      searchValue: search ? search.value : '',
      searchPlaceholder: search ? search.getAttribute('placeholder') || PROJECT_SEARCH_PLACEHOLDER : '',
      searchAria: search ? search.getAttribute('aria-label') || '搜索工程' : '',
      heroHidden: hero ? hero.hidden : true,
      listHidden: projectList ? projectList.hidden : false,
      chipsHidden: chipsWrap ? chipsWrap.hidden : false,
      moreHidden: homeMore ? homeMore.hidden : false,
      selAllHidden: selAll ? selAll.hidden : true,
      sortLabel: libSort ? libSort.getAttribute('aria-label') || '' : '',
      sortTitle: libSort ? libSort.title : '',
      newDisplay: newBtn ? newBtn.style.display : '',
      countDisplay: countEl ? countEl.style.display : '',
    };
  }

  function applyNotesChrome() {
    if (!active || !dialog || dialog.hidden) return;
    dialog.dataset.notesActive = '1';
    if (homeLib) {
      homeLib.dataset.sel = '0';
      homeLib.dataset.notesActive = '1';
    }
    // Notes keeps its own "+ 新建" entry on narrow screens, where the project
    // library hides it in favour of the chip "+".
    if (newBtn) newBtn.style.display = 'inline-flex';
    if (countEl) {
      const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 820px)').matches;
      countEl.style.display = narrow ? 'none' : '';
    }
    if (hero && !hero.hidden) hero.hidden = true;
    if (projectList && !projectList.hidden) projectList.hidden = true;
    if (chipsWrap && !chipsWrap.hidden) chipsWrap.hidden = true;
    if (homeMore && !homeMore.hidden) homeMore.hidden = true;
    if (selAll && !selAll.hidden) selAll.hidden = true;
    if (notesView && notesView.hidden) notesView.hidden = false;
    if (libTitle && !libTitle.hidden) libTitle.hidden = true;
    if (seg && seg.hidden !== segHidden) seg.hidden = segHidden;
    if (search) {
      const wantPlaceholder = NOTES_SEARCH_PLACEHOLDER;
      if (search.getAttribute('placeholder') !== wantPlaceholder) search.setAttribute('placeholder', wantPlaceholder);
      if (search.getAttribute('aria-label') !== '搜索笔记') search.setAttribute('aria-label', '搜索笔记');
      if (search.value !== notesSearch) search.value = notesSearch;
    }
    if (searchLabel) searchLabel.classList.toggle('has-val', Boolean(notesSearch));
    const label = sortLabel(notesSort);
    if (libSort) {
      if (libSort.title !== `排序：${label}`) libSort.title = `排序：${label}`;
      if (libSort.getAttribute('aria-label') !== `排序：${label}`) libSort.setAttribute('aria-label', `排序：${label}`);
    }
    if (libMore && libMore.title !== '更多') libMore.title = '更多';
    paintSeg('notes');
  }

  function restoreProjects() {
    if (!projectParked) return;
    const parked = projectParked;
    projectParked = null;
    if (hero) hero.hidden = parked.heroHidden;
    if (projectList) projectList.hidden = parked.listHidden;
    if (chipsWrap) chipsWrap.hidden = parked.chipsHidden;
    if (homeMore) homeMore.hidden = parked.moreHidden;
    if (selAll) selAll.hidden = parked.selAllHidden;
    if (libSort) {
      libSort.title = parked.sortTitle;
      if (parked.sortLabel) libSort.setAttribute('aria-label', parked.sortLabel);
    }
    if (search) {
      search.value = parked.searchValue;
      search.setAttribute('placeholder', parked.searchPlaceholder);
      search.setAttribute('aria-label', parked.searchAria);
    }
    if (searchLabel) searchLabel.classList.toggle('has-val', Boolean(parked.searchValue));
    if (dialog) delete dialog.dataset.notesActive;
    if (homeLib) {
      homeLib.dataset.sel = '0';
      homeLib.dataset.notesActive = '0';
    }
    if (newBtn) newBtn.style.display = parked.newDisplay;
    if (countEl) countEl.style.display = parked.countDisplay;
    if (seg && seg.hidden !== segHidden) seg.hidden = segHidden;
    if (libTitle) libTitle.hidden = true;
    paintSeg('projects');
  }

  window.addEventListener('resize', () => {
    if (active) applyNotesChrome();
  });

  function enterNotes({ persist = true } = {}) {
    if (!notesView) return;
    if (active) {
      applyNotesChrome();
      return;
    }
    parkProjects();
    active = true;
    if (persist) writeStoredTab(segHidden ? 'projects' : 'notes');
    applyNotesChrome();
    void refresh();
  }

  function leaveNotes({ persist = true } = {}) {
    if (!active) {
      paintSeg('projects');
      return;
    }
    closeMenu();
    if (persist) writeStoredTab('projects');
    active = false;
    if (notesView) notesView.hidden = true;
    // Let persistence repaint the project library using its own sort/search state.
    const parked = projectParked;
    if (search) {
      search.value = parked ? parked.searchValue : '';
      search.setAttribute('placeholder', parked ? parked.searchPlaceholder : PROJECT_SEARCH_PLACEHOLDER);
      search.setAttribute('aria-label', parked ? parked.searchAria : '搜索工程');
    }
    // Dispatch AFTER active=false so persistence's own input handler runs.
    try {
      search?.dispatchEvent(new Event('input', { bubbles: true }));
    } catch { /* ignore */ }
    restoreProjects();
  }

  function setTab(tab, options = {}) {
    if (tab === 'notes') {
      if (segHidden) return;
      if (!active) enterNotes(options);
      else applyNotesChrome();
    } else if (tab === 'projects') {
      leaveNotes(options);
    }
  }

  // --- Intercept shared home controls while notes segment is active ---
  function intercept(selector, type, handler) {
    const target = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!target) return;
    target.addEventListener(type, (event) => {
      if (!active) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      handler(event);
    }, true);
  }

  intercept(libSort, 'click', () => {
    if (!libSort) return;
    if (menu && !menu.hidden && menu.dataset.kind === 'sort') closeMenu();
    else openSortMenu();
  });
  intercept(libMore, 'click', () => {
    if (!libMore) return;
    if (menu && !menu.hidden && menu.dataset.kind === 'more') closeMenu();
    else openMoreMenu();
  });
  intercept(newBtn, 'click', () => {
    closeMenu();
    if (typeof onNewNote === 'function') onNewNote();
  });
  intercept(search, 'input', () => {
    notesSearch = search ? search.value : '';
    if (searchLabel) searchLabel.classList.toggle('has-val', Boolean(notesSearch));
    paintNotesList();
  });
  intercept(searchClear, 'click', () => {
    notesSearch = '';
    if (search) {
      search.value = '';
      search.focus();
    }
    if (searchLabel) searchLabel.classList.remove('has-val');
    paintNotesList();
  });
  intercept(selAll, 'click', () => {});

  // --- Notes menu (sort / export all / trash) ---
  function ensureMenu() {
    if (menu) return menu;
    menu = el('div', 'notes-menu');
    menu.id = 'notes-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    document.body.appendChild(menu);
    menu.addEventListener('click', (event) => {
      const row = event.target.closest('[data-sortkey]');
      if (row) {
        const key = row.dataset.sortkey;
        const dir = row.dataset.sortdir;
        if (SORTS[key] && SORTS[key].dirs[dir]) {
          notesSort = { key, dir };
          writeStoredSort(notesSort);
          closeMenu();
          applyNotesChrome();
          paintNotesList();
        }
        return;
      }
      const act = event.target.closest('[data-notesact]');
      if (!act) return;
      const action = act.dataset.notesact;
      if (action === 'export-all') {
        closeMenu();
        void exportAllNotes();
      } else if (action === 'import-markdown') {
        closeMenu();
        pickMarkdownImport();
      } else if (action === 'export-all-markdown') {
        closeMenu();
        void exportAllMarkdown();
      } else if (action === 'toggle-trash') {
        closeMenu();
        viewMode = 'trash';
        void refresh();
      } else if (action === 'back-notes') {
        closeMenu();
        viewMode = 'active';
        paintNotesList();
      }
    });
    return menu;
  }

  function positionMenu(anchor) {
    if (!menu || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const w = menu.offsetWidth || 240;
    const h = menu.offsetHeight || 180;
    let left = Math.min(Math.max(8, rect.right - w), window.innerWidth - w - 8);
    let top = rect.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function openSortMenu() {
    ensureMenu();
    closeMenu();
    menu.dataset.kind = 'sort';
    menu.replaceChildren();
    const label = el('div', 'notes-menu-label', '排序方式');
    menu.appendChild(label);
    for (const [key, spec] of Object.entries(SORTS)) {
      for (const [dir, info] of Object.entries(spec.dirs)) {
        const on = notesSort.key === key && notesSort.dir === dir;
        const btn = el('button', `notes-menu-item${on ? ' is-on' : ''}`);
        btn.type = 'button';
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', String(on));
        btn.dataset.sortkey = key;
        btn.dataset.sortdir = dir;
        btn.append(el('span', 'notes-menu-tx', info.full));
        if (on) btn.append(el('span', 'notes-menu-ck', '✓'));
        menu.appendChild(btn);
      }
    }
    const note = el('div', 'notes-menu-note', '只在本机记住');
    menu.appendChild(note);
    menu.hidden = false;
    positionMenu(libSort);
    menu.querySelector('.notes-menu-item')?.focus();
  }

  function openMoreMenu() {
    ensureMenu();
    closeMenu();
    menu.dataset.kind = 'more';
    menu.replaceChildren();
    const items = [];
    if (viewMode === 'trash') {
      items.push(['back-notes', '返回笔记库']);
    } else {
      items.push(['import-markdown', '导入 Markdown…']);
      items.push(['export-all', '导出全部笔记 JSON']);
      items.push(['export-all-markdown', '导出全部 Markdown（ZIP）']);
      const { trashed } = splitNotesByTrash(records);
      items.push(['toggle-trash', `回收站（${trashed.length}）`]);
    }
    for (const [action, label] of items) {
      const btn = el('button', 'notes-menu-item');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.notesact = action;
      btn.append(el('span', 'notes-menu-tx', label));
      menu.appendChild(btn);
    }
    const note = el('div', 'notes-menu-note',
      viewMode === 'trash' ? '回收站只保留在本机 30 天' : '导出不含回收站；置顶与回收站不随同步');
    menu.appendChild(note);
    menu.hidden = false;
    positionMenu(libMore);
    menu.querySelector('.notes-menu-item')?.focus();
  }

  function closeMenu() {
    if (!menu) return;
    menu.hidden = true;
    menu.dataset.kind = '';
  }

  document.addEventListener('pointerdown', (event) => {
    if (!menu || menu.hidden) return;
    const target = event.target;
    if (target && typeof target.closest === 'function' && (target.closest('#notes-menu') || target.closest('#libSort') || target.closest('#libMore'))) return;
    closeMenu();
  }, true);

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !menu || menu.hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeMenu();
    (menu.dataset.kind === 'sort' ? libSort : libMore)?.focus();
  }, true);

  // --- Data & rendering ---
  async function refresh() {
    if (!active) return;
    const token = ++refreshToken;
    refreshing = true;
    notesError = null;
    try {
      // Lazy expiry sweep: trashed notes past 30 days are purged on library open.
      try { await purgeExpiredTrash(store); } catch { /* retry next refresh */ }
      const list = await store.listNotes();
      let draftList = [];
      if (typeof store.listNoteDrafts === 'function') {
        try { draftList = await store.listNoteDrafts(); } catch { draftList = []; }
      }
      if (token !== refreshToken) return;
      records = Array.isArray(list) ? list : [];
      drafts = Array.isArray(draftList) ? draftList : [];
    } catch (error) {
      if (token !== refreshToken) return;
      records = [];
      drafts = [];
      notesError = (error && error.message) || '读取本地笔记失败';
    } finally {
      if (token === refreshToken) refreshing = false;
    }
    if (!active || token !== refreshToken) return;
    applyNotesChrome();
    paintNotesList();
    // Derived index rebuild runs after first paint so large libraries stay fast.
    void refreshIndex(token);
    if (viewMode === 'trash') {
      restorable = { loaded: false, loading: true, items: [], error: '' };
      paintNotesList();
      void loadRestorable(token);
    }
  }

  async function loadRestorable(token) {
    if (!host || typeof host.listRestorableTombstones !== 'function') {
      if (token === refreshToken) {
        restorable = { loaded: true, loading: false, items: [], error: '' };
        if (viewMode === 'trash') paintNotesList();
      }
      return;
    }
    let res = null;
    try { res = await host.listRestorableTombstones(); } catch { res = null; }
    if (token !== refreshToken) return;
    restorable = {
      loaded: true,
      loading: false,
      items: res && res.ok && Array.isArray(res.items) ? res.items : [],
      error: res && !res.ok ? (res.message || '') : '',
    };
    if (viewMode === 'trash') paintNotesList();
  }

  async function restoreFromTombstone(item) {
    if (!item || !item.noteId || !host || typeof host.restoreTombstone !== 'function') return;
    let ok = true;
    if (typeof host.confirm === 'function') {
      ok = await host.confirm({
        title: '从云端恢复笔记',
        message: `从云端恢复已删除的笔记（${String(item.noteId).slice(0, 8)}…）？不会覆盖本机现有笔记。`,
        confirmLabel: '恢复',
      });
    }
    if (!ok) return;
    let res = null;
    try { res = await host.restoreTombstone(item.noteId); } catch { res = null; }
    if (!res || !res.ok) {
      toast((res && res.message) || '无法从云端恢复笔记', { kind: 'error' });
      return;
    }
    toast(res.missingAssets
      ? `已从云端恢复笔记；${res.missingAssets} 张图片缺失`
      : '已从云端恢复笔记', { kind: 'info' });
    void refresh();
  }

  async function refreshIndex(token) {
    let next;
    try {
      next = await ensureNoteIndex(store, records);
    } catch {
      return;
    }
    if (!active || token !== refreshToken) return;
    entries = next && typeof next === 'object' ? next : {};
    if (notesSearch.trim()) paintNotesList();
  }

  function entryFor(rec) {
    const hit = rec && rec.id ? entries[rec.id] : null;
    if (hit && typeof hit.text === 'string') return hit;
    return buildNoteIndexEntry(rec, null, 0);
  }

  function activeRecords() {
    return splitNotesByTrash(records).active;
  }

  function projectFilterOptions() {
    const activeList = activeRecords();
    const map = new Map();
    for (const rec of activeList) {
      if (!rec || !Array.isArray(rec.refs)) continue;
      for (const ref of rec.refs) {
        if (!ref || typeof ref.projectId !== 'string' || !ref.projectId) continue;
        const label = typeof ref.labelSnapshot === 'string' ? ref.labelSnapshot.trim() : '';
        const info = map.get(ref.projectId) || { projectId: ref.projectId, label: '', count: 0 };
        if (!info.label && label) info.label = label;
        map.set(ref.projectId, info);
      }
    }
    const out = [];
    for (const info of map.values()) {
      const count = activeList.filter((rec) => rec && Array.isArray(rec.refs)
        && rec.refs.some((ref) => ref && ref.projectId === info.projectId)).length;
      out.push({ ...info, count, label: info.label || `工程 ${info.projectId.slice(0, 8)}` });
    }
    out.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
    return out;
  }

  function filteredSortedRecords() {
    const query = notesSearch.trim();
    const split = splitNotesByTrash(records);
    let list = (viewMode === 'trash' ? split.trashed : split.active).slice();
    if (viewFilterProjectId) {
      list = list.filter((rec) => Array.isArray(rec.refs) && rec.refs.some((ref) => ref && ref.projectId === viewFilterProjectId));
    }
    if (query) {
      list = list.filter((rec) => noteMatchesQuery(entryFor(rec), rec, query));
    }
    const { key, dir } = notesSort;
    const mul = dir === 'asc' ? 1 : -1;
    const bySort = (a, b) => {
      if (viewMode === 'trash') {
        const ta = Number(a.trashedAt) || 0;
        const tb = Number(b.trashedAt) || 0;
        if (ta !== tb) return tb - ta;
      }
      const pa = isPinnedRecord(a) ? 1 : 0;
      const pb = isPinnedRecord(b) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      if (key === 'title') {
        const cmp = displayTitle(a).text.localeCompare(displayTitle(b).text, 'zh-Hans-CN');
        if (cmp !== 0) return cmp * mul;
        return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      }
      const cmp = (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0);
      if (cmp !== 0) return cmp * mul;
      return displayTitle(a).text.localeCompare(displayTitle(b).text, 'zh-Hans-CN');
    };
    list.sort(bySort);
    return list;
  }

  let paintSeq = 0;

  function draftDisplay(rec) {
    let doc = null;
    try { doc = JSON.parse(rec.doc); } catch { doc = null; }
    const title = (doc && typeof doc.title === 'string' ? doc.title.trim() : '')
      || deriveFallbackTitle(doc)
      || '未命名草稿';
    return { title, excerpt: deriveExcerpt(doc) };
  }

  function buildDraftsBanner() {
    const wrap = el('div', 'notes-drafts');
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', '未完成的草稿');
    wrap.appendChild(el('div', 'notes-drafts-head', '未完成的草稿'));
    for (const rec of drafts) {
      if (!rec || !rec.id) continue;
      const info = draftDisplay(rec);
      const row = el('div', 'notes-draft-row');
      const main = el('div', 'notes-draft-main');
      main.appendChild(el('div', 'notes-draft-title', info.title));
      if (info.excerpt) main.appendChild(el('div', 'notes-draft-excerpt', info.excerpt));
      const actions = el('div', 'notes-draft-actions');
      const resume = el('button', 'notes-btn notes-draft-resume', '继续编辑');
      resume.type = 'button';
      resume.setAttribute('aria-label', `继续编辑草稿：${info.title}`);
      resume.addEventListener('click', () => {
        if (typeof onOpenDraft === 'function') onOpenDraft(rec.id);
      });
      const discard = el('button', 'notes-btn notes-draft-discard', '丢弃');
      discard.type = 'button';
      discard.setAttribute('aria-label', `丢弃草稿：${info.title}`);
      discard.addEventListener('click', () => { void discardDraft(rec.id, info.title); });
      actions.append(resume, discard);
      row.append(main, actions);
      wrap.appendChild(row);
    }
    return wrap;
  }

  async function discardDraft(draftId, title) {
    let ok = true;
    if (host && typeof host.confirm === 'function') {
      ok = await host.confirm({
        title: '丢弃草稿',
        message: `丢弃未完成的草稿「${title}」？`,
        confirmLabel: '丢弃',
        danger: true,
      });
    }
    if (!ok) return;
    try {
      await store.removeNoteDraft?.(draftId);
      await store.removeNoteSnapshotsByNote?.(draftId);
    } catch (error) {
      toast(`丢弃草稿失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    void refresh();
  }

  function buildSegBackBar() {
    const bar = el('div', 'notes-seg-back');
    const btn = el('button', 'notes-btn notes-seg-back-btn');
    btn.type = 'button';
    btn.setAttribute('aria-label', '返回工程库');
    btn.title = '返回工程库';
    btn.appendChild(svgIcon('chevronLeft', 16));
    btn.append(document.createTextNode('工程库'));
    btn.addEventListener('click', () => { setTab('projects'); });
    bar.appendChild(btn);
    return bar;
  }

  function buildProjectFilter() {
    const options = projectFilterOptions();
    if (!options.length && !viewFilterProjectId) return null;
    const wrap = el('div', 'notes-filter');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', '按工程筛选');
    const addChip = (projectId, label, on) => {
      const btn = el('button', `notes-filter-chip${on ? ' is-on' : ''}`, label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(on));
      btn.dataset.projectId = projectId || '';
      btn.addEventListener('click', () => {
        viewFilterProjectId = projectId || null;
        paintNotesList();
      });
      wrap.appendChild(btn);
    };
    addChip(null, '全部工程', !viewFilterProjectId);
    let found = false;
    for (const opt of options) {
      if (opt.projectId === viewFilterProjectId) found = true;
      addChip(opt.projectId, `${opt.label} · ${opt.count}`, viewFilterProjectId === opt.projectId);
    }
    if (viewFilterProjectId && !found) {
      addChip(viewFilterProjectId, `工程 ${viewFilterProjectId.slice(0, 8)} · 0`, true);
    }
    return wrap;
  }

  function buildTrashHeader() {
    const { trashed } = splitNotesByTrash(records);
    const head = el('div', 'notes-trash-head');
    const copy = el('div', 'notes-trash-copy');
    copy.appendChild(el('h3', 'notes-trash-title', '回收站'));
    copy.appendChild(el('p', 'notes-trash-note', '本机保留 30 天，到期自动清理；不随同步与备份。'));
    const actions = el('div', 'notes-trash-heading-actions');
    const back = el('button', 'notes-btn notes-trash-back', '返回笔记库');
    back.type = 'button';
    back.addEventListener('click', () => {
      viewMode = 'active';
      paintNotesList();
    });
    actions.appendChild(back);
    if (trashed.length) {
      const clear = el('button', 'notes-btn notes-trash-clear is-danger', '清空回收站');
      clear.type = 'button';
      clear.addEventListener('click', () => { void clearTrash(); });
      actions.appendChild(clear);
    }
    head.append(copy, actions);
    return head;
  }

  function buildRestorableSection() {
    if (!restorable.loading && !restorable.items.length && !restorable.error) return null;
    const box = el('section', 'notes-restorable');
    box.setAttribute('aria-label', '云端可恢复的已删除笔记');
    const title = el('h4', 'notes-restorable-title', '云端可恢复');
    box.appendChild(title);
    if (restorable.loading) {
      box.appendChild(el('p', 'notes-restorable-note', '正在检查云端…'));
      return box;
    }
    if (!restorable.items.length) {
      box.appendChild(el('p', 'notes-restorable-note', `检查云端可恢复笔记失败：${restorable.error || '请稍后重试'}`));
      return box;
    }
    box.appendChild(el('p', 'notes-restorable-note', '本机已删除但云端仍保留；恢复会拉取云端版本并清除本机墓碑。'));
    const list = el('ul', 'notes-restorable-list');
    for (const item of restorable.items) {
      const row = el('li', 'notes-restorable-item');
      const label = el('span', 'notes-restorable-label', `已删除笔记 ${String(item.noteId).slice(0, 8)}…`);
      row.appendChild(label);
      if (item.changedSinceBaseline) {
        row.appendChild(el('span', 'notes-card-badge notes-restorable-newer', '远端有更新'));
      }
      const btn = el('button', 'notes-btn notes-restorable-restore', '从云端恢复');
      btn.type = 'button';
      btn.setAttribute('aria-label', `从云端恢复笔记 ${String(item.noteId).slice(0, 8)}`);
      btn.addEventListener('click', () => { void restoreFromTombstone(item); });
      row.appendChild(btn);
      list.appendChild(row);
    }
    box.appendChild(list);
    return box;
  }

  function paintNotesList() {
    if (!notesView || !active) return;
    const my = ++paintSeq;
    notesView.replaceChildren();
    const query = notesSearch.trim();
    if (viewMode === 'trash') {
      notesView.appendChild(buildTrashHeader());
      const restorableSection = buildRestorableSection();
      if (restorableSection) notesView.appendChild(restorableSection);
      const list = filteredSortedRecords();
      if (countEl) countEl.textContent = String(list.length);
      if (notesError) {
        notesView.appendChild(buildErrorState());
        return;
      }
      if (!list.length) {
        const empty = el('div', 'notes-empty');
        empty.append(el('h3', '', '回收站是空的'));
        empty.append(el('p', '', '删除的笔记会在这里保留 30 天，可随时恢复。'));
        notesView.appendChild(empty);
        return;
      }
      const grid = el('ul', 'notes-grid notes-grid-trash');
      for (const rec of list) grid.appendChild(buildTrashCard(rec));
      notesView.appendChild(grid);
      return;
    }
    if (segHidden) notesView.appendChild(buildSegBackBar());
    if (drafts.length) notesView.appendChild(buildDraftsBanner());
    const filterBar = buildProjectFilter();
    if (filterBar) notesView.appendChild(filterBar);
    const list = filteredSortedRecords();
    if (countEl) countEl.textContent = String(list.length);
    if (notesError) {
      notesView.appendChild(buildErrorState());
      return;
    }
    if (!list.length) {
      const empty = el('div', 'notes-empty');
      if (!activeRecords().length) {
        empty.append(el('h3', '', '还没有笔记'));
        empty.append(el('p', '', '点击右上角「+ 新建」新建第一篇笔记。'));
      } else if (viewFilterProjectId) {
        empty.append(el('h3', '', '这个工程还没有关联笔记'));
        empty.append(el('p', '', '换个筛选，或清空工程筛选。'));
        const clear = el('button', 'notes-btn', '显示全部笔记');
        clear.type = 'button';
        clear.addEventListener('click', () => {
          viewFilterProjectId = null;
          paintNotesList();
        });
        empty.appendChild(clear);
      } else {
        empty.append(el('h3', '', '没有匹配的笔记'));
        empty.append(el('p', '', '换个关键词，或清空搜索。'));
        const clear = el('button', 'notes-btn', '清空搜索');
        clear.type = 'button';
        clear.addEventListener('click', () => {
          notesSearch = '';
          if (search) {
            search.value = '';
            search.focus();
          }
          if (searchLabel) searchLabel.classList.remove('has-val');
          paintNotesList();
        });
        empty.appendChild(clear);
      }
      notesView.appendChild(empty);
      return;
    }

    const grid = el('ul', 'notes-grid');
    for (const rec of list) grid.appendChild(buildCard(rec, query));
    notesView.appendChild(grid);
    void fillCardThumbnails(my, grid, list);
  }

  function buildErrorState() {
    const empty = el('div', 'notes-empty');
    empty.append(el('h3', '', '读取本地笔记失败'));
    empty.append(el('p', '', notesError));
    const retry = el('button', 'notes-btn', '重试');
    retry.type = 'button';
    retry.addEventListener('click', () => { void refresh(); });
    empty.appendChild(retry);
    return empty;
  }

  function excerptTextFor(rec, query) {
    const own = typeof rec.excerpt === 'string' ? rec.excerpt : '';
    if (!query) return { text: own, query: '' };
    if (own && findMatchRanges(own, query).length) return { text: own, query };
    const entry = entryFor(rec);
    if (entry && entry.text && findMatchRanges(entry.text, query).length) {
      return { text: buildSnippet(entry.text, query), query };
    }
    return { text: own, query: '' };
  }

  function buildCard(rec, query = '') {
    const card = el('li', 'notes-card');
    card.dataset.noteId = rec.id || '';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    const titleInfo = displayTitle(rec);
    const pinned = isPinnedRecord(rec);
    if (pinned) card.classList.add('is-pinned');
    card.setAttribute('aria-label', `${titleInfo.text}，引用 ${Array.isArray(rec.refs) ? rec.refs.length : 0}，更新于 ${agoText(rec.updatedAt)}${pinned ? '，已置顶' : ''}`);

    const head = el('div', 'notes-card-head');
    const title = el('div', 'notes-card-title');
    appendHighlighted(title, titleInfo.text, query);
    head.appendChild(title);
    if (rec.conflict) {
      card.classList.add('is-conflict');
      head.appendChild(el('span', 'notes-card-badge', '冲突副本'));
    }
    if (titleInfo.untitled) head.appendChild(el('span', 'notes-card-untitled', '未命名'));
    const pin = el('button', `notes-card-pin${pinned ? ' is-on' : ''}`);
    pin.type = 'button';
    pin.setAttribute('aria-pressed', String(pinned));
    pin.setAttribute('aria-label', pinned ? `取消置顶：${titleInfo.text}` : `置顶：${titleInfo.text}`);
    pin.title = pinned ? '取消置顶' : '置顶';
    pin.appendChild(svgIcon('pin', 16));
    pin.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void togglePin(rec, titleInfo.text);
    });
    pin.addEventListener('keydown', (event) => { event.stopPropagation(); });
    head.appendChild(pin);
    card.appendChild(head);

    const excerptInfo = excerptTextFor(rec, query);
    const excerpt = el('div', 'notes-card-excerpt');
    if (excerptInfo.text) appendHighlighted(excerpt, excerptInfo.text, excerptInfo.query);
    else excerpt.classList.add('is-empty');
    card.appendChild(excerpt);

    const refs = Array.isArray(rec.refs) ? rec.refs : [];
    if (refs.length) {
      const strip = el('div', 'notes-card-refs');
      for (const ref of refs.slice(0, 3)) {
        if (!ref || typeof ref.id !== 'string') continue;
        const mini = el('span', 'notes-card-thumb');
        mini.dataset.refId = ref.id;
        const img = document.createElement('img');
        img.alt = '';
        img.hidden = true;
        mini.appendChild(img);
        strip.appendChild(mini);
      }
      if (refs.length > 3) strip.appendChild(el('span', 'notes-card-refmore', `+${refs.length - 3}`));
      const meta = el('div', 'notes-card-meta', `引用 ${refs.length} · ${agoText(rec.updatedAt)}`);
      card.append(strip, meta);
    } else {
      card.appendChild(el('div', 'notes-card-meta', `引用 0 · ${agoText(rec.updatedAt)}`));
    }

    const open = () => {
      if (typeof onOpenNote === 'function') onOpenNote(rec.id);
    };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    return card;
  }

  function buildTrashCard(rec) {
    const query = notesSearch.trim();
    const card = el('li', 'notes-card is-trash');
    card.dataset.noteId = rec.id || '';
    const titleInfo = displayTitle(rec);
    const head = el('div', 'notes-card-head');
    const title = el('div', 'notes-card-title');
    appendHighlighted(title, titleInfo.text, query);
    head.appendChild(title);
    if (rec.conflict) head.appendChild(el('span', 'notes-card-badge', '冲突副本'));
    if (titleInfo.untitled) head.appendChild(el('span', 'notes-card-untitled', '未命名'));
    card.appendChild(head);

    const excerptInfo = excerptTextFor(rec, query);
    const excerpt = el('div', 'notes-card-excerpt');
    if (excerptInfo.text) appendHighlighted(excerpt, excerptInfo.text, excerptInfo.query);
    else excerpt.classList.add('is-empty');
    card.appendChild(excerpt);

    const days = trashRemainingDays(rec);
    const expires = days > 0 ? `剩余 ${days} 天` : '即将清理';
    card.appendChild(el('div', 'notes-card-meta', `移入回收站 ${agoText(rec.trashedAt)} · ${expires}`));

    const actions = el('div', 'notes-trash-actions');
    const restore = el('button', 'notes-btn notes-trash-restore', '恢复');
    restore.type = 'button';
    restore.setAttribute('aria-label', `恢复笔记：${titleInfo.text}`);
    restore.addEventListener('click', (event) => {
      event.stopPropagation();
      void restoreTrashed(rec, titleInfo.text);
    });
    const purge = el('button', 'notes-btn notes-trash-purge is-danger', '彻底删除');
    purge.type = 'button';
    purge.setAttribute('aria-label', `彻底删除：${titleInfo.text}`);
    purge.addEventListener('click', (event) => {
      event.stopPropagation();
      void purgeTrashed(rec, titleInfo.text);
    });
    actions.append(restore, purge);
    card.appendChild(actions);
    return card;
  }

  async function togglePin(rec, title) {
    const next = !isPinnedRecord(rec);
    try {
      await setNotePinned(store, rec.id, next);
    } catch (error) {
      toast(`置顶失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    toast(next ? `已置顶「${title}」` : `已取消置顶「${title}」`, { kind: 'info' });
    void refresh();
  }

  async function restoreTrashed(rec, title) {
    try {
      await restoreNoteFromTrash(store, rec.id);
    } catch (error) {
      toast(`恢复失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    toast(`已恢复「${title}」`, { kind: 'info' });
    void refresh();
  }

  async function sweepAssets() {
    try { await gcNoteAssets(store); } catch { /* best-effort cleanup */ }
  }

  async function purgeTrashed(rec, title) {
    let ok = true;
    if (host && typeof host.confirm === 'function') {
      ok = await host.confirm({
        title: '彻底删除笔记',
        message: `彻底删除「${title}」？此操作不可恢复，本机记录、缩略图缓存与索引会一并移除。`,
        confirmLabel: '彻底删除',
        danger: true,
      });
    }
    if (!ok) return;
    try {
      await store.removeNote(rec.id);
    } catch (error) {
      toast(`删除失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    void sweepAssets();
    toast('已彻底删除笔记', { kind: 'info' });
    void refresh();
  }

  async function clearTrash() {
    const { trashed } = splitNotesByTrash(records);
    if (!trashed.length) return;
    let ok = true;
    if (host && typeof host.confirm === 'function') {
      ok = await host.confirm({
        title: '清空回收站',
        message: `清空回收站中的 ${trashed.length} 篇笔记？此操作不可恢复。`,
        confirmLabel: '清空回收站',
        danger: true,
      });
    }
    if (!ok) return;
    try {
      await emptyTrash(store);
    } catch (error) {
      toast(`清空失败：${(error && error.message) || '无法写入本机存储'}`, { kind: 'error' });
      return;
    }
    void sweepAssets();
    toast('回收站已清空', { kind: 'info' });
    void refresh();
  }

  const assetThumbUrls = new Map();

  function paintMiniThumb(grid, refId, src) {
    const mini = grid.querySelector(`.notes-card-thumb[data-ref-id="${CSS.escape(refId)}"]`);
    if (!mini) return;
    const img = mini.querySelector('img');
    if (!img) return;
    img.src = src;
    img.hidden = false;
    mini.classList.add('has-thumb');
  }

  async function fillCardThumbnails(token, grid, list) {
    const ids = [];
    const assetRefs = [];
    for (const rec of list) {
      const refs = Array.isArray(rec.refs) ? rec.refs : [];
      for (const ref of refs.slice(0, 3)) {
        if (!ref || typeof ref.id !== 'string') continue;
        if (ref.kind === 'asset') assetRefs.push({ refId: ref.id, sha256: ref.sha256, mime: ref.mime });
        else ids.push(ref.id);
      }
    }
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      let map = {};
      try {
        map = await store.getNoteSnapshots(chunk);
      } catch {
        map = {};
      }
      if (token !== paintSeq) return;
      for (const refId of chunk) {
        const cached = map[refId];
        if (!cached || !cached.dataUrl) continue;
        paintMiniThumb(grid, refId, cached.dataUrl);
      }
    }
    if (!assetRefs.length || typeof store.getNoteAsset !== 'function') return;
    for (const { refId, sha256, mime } of assetRefs) {
      if (token !== paintSeq) return;
      const key = typeof sha256 === 'string' ? sha256.toLowerCase() : '';
      if (!key) continue;
      let url = assetThumbUrls.get(key);
      if (!url) {
        let rec = null;
        try {
          rec = await store.getNoteAsset(key);
        } catch {
          rec = null;
        }
        if (token !== paintSeq) return;
        if (!rec || !rec.data) continue;
        try {
          const blob = new Blob([rec.data], { type: mime || rec.mime || 'image/png' });
          url = URL.createObjectURL(blob);
          assetThumbUrls.set(key, url);
        } catch {
          continue;
        }
      }
      paintMiniThumb(grid, refId, url);
    }
  }

  // --- Markdown import / export (Markdown adapter is app-service) ---
  function ensureMarkdownInput() {
    if (mdInput) return mdInput;
    mdInput = document.createElement('input');
    mdInput.type = 'file';
    mdInput.hidden = true;
    mdInput.tabIndex = -1;
    mdInput.setAttribute('aria-hidden', 'true');
    mdInput.setAttribute('data-notes-import-markdown', '1');
    mdInput.accept = '.md,.markdown,.zip,text/markdown,application/zip';
    mdInput.addEventListener('change', () => {
      const file = mdInput.files && mdInput.files[0];
      mdInput.value = '';
      if (file) void importMarkdownFile(file);
    });
    document.body.appendChild(mdInput);
    return mdInput;
  }

  function pickMarkdownImport() {
    ensureMarkdownInput().click();
  }

  function lossNotice(losses) {
    const summary = summarizeMarkdownLosses(losses);
    if (!summary.total) return '';
    const tail = summary.messages.length ? `（${summary.messages.slice(0, 2).join('；')}）` : '';
    return `；${summary.total} 项内容已降级${tail}`;
  }

  async function saveImportedDoc(result, now) {
    if (result.assets && result.assets.length) {
      await persistImportedAssets(store, result.assets, { now });
    }
    const doc = result.doc;
    const record = {
      id: doc.id,
      title: typeof doc.title === 'string' ? doc.title : '',
      excerpt: deriveExcerpt(doc),
      fallbackTitle: deriveFallbackTitle(doc),
      createdAt: Number(doc.createdAt) || now,
      updatedAt: Number(doc.updatedAt) || now,
      refs: Array.isArray(doc.refs) ? doc.refs : [],
      doc: result.json,
    };
    await store.saveNote(record, null);
  }

  async function importMarkdownFile(file) {
    try {
      if (!file || typeof file.arrayBuffer !== 'function') {
        toast('无法读取文件', { kind: 'error' });
        return;
      }
      if (file.size > MARKDOWN_PACKAGE_MAX_BYTES) {
        toast('文件超过大小上限，无法导入', { kind: 'error' });
        return;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const imported = [];
      const allLosses = [];
      let failed = 0;
      if (isMarkdownPackage(bytes)) {
        if (!host || typeof host.readZip !== 'function') {
          toast('当前环境不支持读取 ZIP 压缩包', { kind: 'error' });
          return;
        }
        const pkg = parseMarkdownPackage(bytes, { readStoredZip: host.readZip });
        for (const entry of pkg.files) {
          try {
            const now = Date.now();
            const result = await importMarkdown(entry.text, {
              assets: pkg.assets,
              normalize,
              now,
              title: '',
            });
            await saveImportedDoc(result, now);
            imported.push(result);
            allLosses.push(...result.losses);
          } catch {
            failed += 1;
          }
        }
      } else {
        if (bytes.byteLength > MARKDOWN_IMPORT_MAX_BYTES) {
          toast('Markdown 文件超过 256 KiB，无法导入', { kind: 'error' });
          return;
        }
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          toast('Markdown 文件不是有效的 UTF-8 文本', { kind: 'error' });
          return;
        }
        const now = Date.now();
        const result = await importMarkdown(text, { assets: new Map(), normalize, now, title: '' });
        await saveImportedDoc(result, now);
        imported.push(result);
        allLosses.push(...result.losses);
      }
      if (!imported.length) {
        toast(failed ? `导入失败：${failed} 篇笔记无法解析` : '没有可导入的笔记', { kind: 'error' });
        return;
      }
      await refresh();
      const failedText = failed ? `，${failed} 篇失败` : '';
      toast(`已导入 ${imported.length} 篇笔记${failedText}${lossNotice(allLosses)}`, { kind: 'info' });
    } catch (error) {
      try { await gcNoteAssets(store); } catch { /* best-effort orphan cleanup */ }
      toast((error && error.message) || '导入 Markdown 失败', { kind: 'error' });
    }
  }

  async function exportAllMarkdown() {
    if (!active) return;
    let meta = [];
    try {
      meta = await store.listNotes();
    } catch {
      toast('读取本地笔记失败', { kind: 'error' });
      return;
    }
    meta = (Array.isArray(meta) ? meta : []).filter((rec) => rec && !rec.conflict && !isTrashedRecord(rec));
    if (!meta.length) {
      toast('还没有笔记可导出', { kind: 'info' });
      return;
    }
    const docs = [];
    for (const rec of meta) {
      try {
        const full = await store.loadNote(rec.id);
        if (!full || !full.doc) continue;
        docs.push(JSON.parse(full.doc));
      } catch {
        toast('有笔记数据无法解析，已取消导出', { kind: 'error' });
        return;
      }
    }
    if (!host || typeof host.zipStore !== 'function') {
      toast('当前环境不支持导出 ZIP 压缩包', { kind: 'error' });
      return;
    }
    let pkg;
    try {
      pkg = await buildMarkdownPackage(docs, { store, storeZip: host.zipStore });
    } catch (error) {
      toast((error && error.message) || '导出失败', { kind: 'error' });
      return;
    }
    let ok = false;
    try {
      ok = await host.saveBytes(pkg.bytes, `pixweft-notes-${todayStamp()}.zip`, 'application/zip');
    } catch {
      ok = false;
    }
    if (ok) toast(`已导出 ${docs.length} 篇笔记 Markdown${lossNotice(pkg.losses)}`, { kind: 'info' });
    else toast('导出失败或已取消', { kind: 'error' });
  }

  // --- Export all notes ---
  async function exportAllNotes() {
    if (!active) return;
    let meta = [];
    try {
      meta = await store.listNotes();
    } catch {
      toast('读取本地笔记失败', { kind: 'error' });
      return;
    }
    meta = (Array.isArray(meta) ? meta : []).filter((rec) => rec && !rec.conflict && !isTrashedRecord(rec));
    if (!meta.length) {
      toast('还没有笔记可导出', { kind: 'info' });
      return;
    }
    const notes = [];
    for (const rec of meta) {
      try {
        const full = await store.loadNote(rec.id);
        if (!full || !full.doc) continue;
        notes.push(JSON.parse(full.doc));
      } catch {
        toast('有笔记数据无法解析，已取消导出', { kind: 'error' });
        return;
      }
    }
    const payload = {
      format: 'pixweft-notes-export',
      version: 1,
      exportedAt: new Date().toISOString(),
      notes,
    };
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    let ok = false;
    try {
      ok = await host.saveBytes(bytes, `pixweft-notes-${todayStamp()}.json`, 'application/json');
    } catch {
      ok = false;
    }
    if (ok) toast(`已导出 ${notes.length} 篇笔记`, { kind: 'info' });
    else toast('导出失败或已取消', { kind: 'error' });
  }

  // --- Home dialog visibility observer ---
  const onMutation = () => {
    if (!dialog) return;
    const hidden = Boolean(dialog.hidden);
    if (hidden) {
      // With the notes segment hidden, closing home returns to projects next time.
      if (segHidden && active) leaveNotes({ persist: false });
      wasActiveWhenHidden = active;
      lastDialogHidden = true;
      closeMenu();
      return;
    }
    const becameVisible = lastDialogHidden;
    lastDialogHidden = false;
    const stored = readStoredTab();
    if (active) {
      applyNotesChrome();
      if (becameVisible && wasActiveWhenHidden) void refresh();
      wasActiveWhenHidden = false;
      return;
    }
    if (!segHidden && stored === 'notes') {
      if (becameVisible || !projectParked) enterNotes({ persist: false });
    } else {
      paintSeg('projects');
    }
  };

  let mutationScheduled = false;
  const scheduleMutationCheck = () => {
    if (mutationScheduled) return;
    mutationScheduled = true;
    queueMicrotask(() => {
      mutationScheduled = false;
      if (active && projectParked) applyNotesChrome();
      onMutation();
    });
  };

  // Host toolbar updates can re-show the segment while rendering the project
  // library; keep the local "hidden" preference authoritative.
  if (seg) {
    const segObserver = new MutationObserver(() => {
      if (segHidden && !seg.hidden) seg.hidden = true;
    });
    segObserver.observe(seg, { attributes: true, attributeFilter: ['hidden'] });
  }

  if (dialog) {
    const observer = new MutationObserver(scheduleMutationCheck);
    observer.observe(dialog, {
      attributes: true,
      attributeFilter: ['hidden'],
      childList: true,
      subtree: true,
    });
    if (search && searchClear) {
      const clearObserver = new MutationObserver(() => {
        if (!active) return;
        if (search.value !== notesSearch) search.value = notesSearch;
        if (searchLabel) searchLabel.classList.toggle('has-val', Boolean(notesSearch));
      });
      clearObserver.observe(search, { attributes: true, attributeFilter: ['value'] });
    }
  }

  function init() {
    segHidden = readSegHidden();
    if (seg && seg.hidden !== segHidden) seg.hidden = segHidden;
    paintSeg(active ? 'notes' : 'projects');
    if (!dialog) return;
    // Handle the already-visible home shell on startup (dialog may not toggle hidden).
    if (!dialog.hidden) {
      lastDialogHidden = false;
      if (!segHidden && readStoredTab() === 'notes') {
        enterNotes({ persist: false });
      } else {
        paintSeg('projects');
        if (dialog) delete dialog.dataset.notesActive;
        if (homeLib) homeLib.dataset.notesActive = '0';
      }
    } else {
      lastDialogHidden = true;
    }
  }

  /** Open the notes segment from outside the home library (command palette). */
  async function openNotesSection({ projectId = null } = {}) {
    viewFilterProjectId = projectId || null;
    viewMode = 'active';
    if (dialog) {
      dialog.hidden = false;
      dialog.classList.add('home');
    }
    if (!active) enterNotes({ persist: !segHidden });
    else {
      applyNotesChrome();
      await refresh();
    }
    if (dialog) {
      const shell = dialog.querySelector('.home-shell');
      if (shell) shell.scrollTop = 0;
    }
  }

  function setSegmentHidden(hidden) {
    const next = Boolean(hidden);
    segHidden = next;
    try { localStorage.setItem(SEG_HIDDEN_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    if (seg && seg.hidden !== segHidden) seg.hidden = segHidden;
    if (segHidden && active) {
      leaveNotes({ persist: false });
      return;
    }
    if (active) {
      applyNotesChrome();
      paintNotesList();
    }
  }

  function getSegmentHidden() {
    return segHidden;
  }

  return {
    init,
    setTab,
    openNotesSection,
    refresh,
    setSegmentHidden,
    getSegmentHidden,
    isNotesActive: () => active,
  };
}
