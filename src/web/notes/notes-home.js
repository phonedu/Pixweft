// Interaction layer: the notes segment of the home library. Shares the host's
// home header/list DOM without importing host shell modules; persistence's
// project view is parked (hidden) while the notes segment is active.

import { el } from './notes-ui.js';
import { deriveExcerpt, deriveFallbackTitle } from './note-store.js';

const TAB_KEY = 'pixweft:notes:tab';
const SORT_KEY = 'pixweft:notes:sort';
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

/**
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.host
 * @param {(noteId: string) => void} deps.onOpenNote
 * @param {(draftId: string) => void} deps.onOpenDraft
 * @param {() => void} deps.onNewNote
 */
export function createNotesHome({ store, host, onOpenNote, onOpenDraft, onNewNote }) {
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
  let notesError = null;
  let viewFilterProjectId = null;
  let projectParked = null;
  let refreshToken = 0;
  let refreshing = false;
  let lastDialogHidden = dialog ? dialog.hidden : true;
  let menu = null;
  let wasActiveWhenHidden = false;

  if (libTitle) libTitle.hidden = true;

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
    if (seg) seg.hidden = false;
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
    if (persist) writeStoredTab('notes');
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

  // --- Notes menu (sort / export all) ---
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
      if (act && act.dataset.notesact === 'export-all') {
        closeMenu();
        void exportAllNotes();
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
    const btn = el('button', 'notes-menu-item');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.notesact = 'export-all';
    btn.append(el('span', 'notes-menu-tx', '导出全部笔记 JSON'));
    menu.appendChild(btn);
    const note = el('div', 'notes-menu-note', '包含全部笔记与元数据');
    menu.appendChild(note);
    menu.hidden = false;
    positionMenu(libMore);
    btn.focus();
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
  }

  function filteredSortedRecords() {
    const q = notesSearch.trim().toLowerCase();
    const qCompact = q.replace(/\s+/g, '');
    let list = records.slice();
    if (viewFilterProjectId) {
      list = list.filter((rec) => Array.isArray(rec.refs) && rec.refs.some((ref) => ref && ref.projectId === viewFilterProjectId));
    }
    if (q) {
      list = list.filter((rec) => {
        const { text } = displayTitle(rec);
        const haystack = `${text} ${rec.title || ''} ${rec.fallbackTitle || ''} ${rec.excerpt || ''}`.toLowerCase();
        if (haystack.includes(q)) return true;
        return qCompact ? haystack.replace(/\s+/g, '').includes(qCompact) : false;
      });
    }
    const { key, dir } = notesSort;
    const mul = dir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      if (key === 'title') {
        const cmp = displayTitle(a).text.localeCompare(displayTitle(b).text, 'zh-Hans-CN');
        if (cmp !== 0) return cmp * mul;
        return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      }
      const cmp = (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0);
      if (cmp !== 0) return cmp * mul;
      return displayTitle(a).text.localeCompare(displayTitle(b).text, 'zh-Hans-CN');
    });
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

  function paintNotesList() {
    if (!notesView || !active) return;
    const my = ++paintSeq;
    notesView.replaceChildren();
    if (drafts.length) notesView.appendChild(buildDraftsBanner());
    const list = filteredSortedRecords();
    if (countEl) countEl.textContent = String(list.length);
    if (notesError) {
      const empty = el('div', 'notes-empty');
      empty.append(el('h3', '', '读取本地笔记失败'));
      empty.append(el('p', '', notesError));
      const retry = el('button', 'notes-btn', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => { void refresh(); });
      empty.appendChild(retry);
      notesView.appendChild(empty);
      return;
    }
    if (!list.length) {
      const empty = el('div', 'notes-empty');
      if (records.length === 0) {
        empty.append(el('h3', '', '还没有笔记'));
        empty.append(el('p', '', '点击右上角「+ 新建」新建第一篇笔记。'));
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
    for (const rec of list) grid.appendChild(buildCard(rec));
    notesView.appendChild(grid);
    void fillCardThumbnails(my, grid, list);
  }

  function buildCard(rec) {
    const card = el('li', 'notes-card');
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    const titleInfo = displayTitle(rec);
    card.setAttribute('aria-label', `${titleInfo.text}，引用 ${Array.isArray(rec.refs) ? rec.refs.length : 0}，更新于 ${agoText(rec.updatedAt)}`);

    const head = el('div', 'notes-card-head');
    const title = el('div', 'notes-card-title', titleInfo.text);
    head.appendChild(title);
    if (rec.conflict) {
      card.classList.add('is-conflict');
      head.appendChild(el('span', 'notes-card-badge', '冲突副本'));
    }
    if (titleInfo.untitled) head.appendChild(el('span', 'notes-card-untitled', '未命名'));
    card.appendChild(head);

    const excerpt = el('div', 'notes-card-excerpt', rec.excerpt || '');
    if (!rec.excerpt) excerpt.classList.add('is-empty');
    card.appendChild(excerpt);

    const refs = Array.isArray(rec.refs) ? rec.refs : [];
    if (refs.length) {
      const strip = el('div', 'notes-card-refs');
      const miniIds = [];
      for (const ref of refs.slice(0, 3)) {
        if (!ref || typeof ref.id !== 'string') continue;
        const mini = el('span', 'notes-card-thumb');
        mini.dataset.refId = ref.id;
        const img = document.createElement('img');
        img.alt = '';
        img.hidden = true;
        mini.appendChild(img);
        strip.appendChild(mini);
        miniIds.push(ref.id);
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
    meta = (Array.isArray(meta) ? meta : []).filter((rec) => rec && !rec.conflict);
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
    if (stored === 'notes') {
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
    paintSeg(active ? 'notes' : 'projects');
    if (!dialog) return;
    // Handle the already-visible home shell on startup (dialog may not toggle hidden).
    if (!dialog.hidden) {
      lastDialogHidden = false;
      if (readStoredTab() === 'notes') {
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
    if (dialog) {
      dialog.hidden = false;
      dialog.classList.add('home');
    }
    if (!active) enterNotes({ persist: true });
    else {
      applyNotesChrome();
      await refresh();
    }
    if (dialog) {
      const shell = dialog.querySelector('.home-shell');
      if (shell) shell.scrollTop = 0;
    }
  }

  return {
    init,
    setTab,
    openNotesSection,
    refresh,
    isNotesActive: () => active,
  };
}