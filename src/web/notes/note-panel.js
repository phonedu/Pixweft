// Interaction layer: the right-panel "笔记" tab. Content is a filtered view
// of notes that reference the current project (each note stays unowned; the
// filter is derived from listNotes() refs, never a stored ledger).

import { el, svgIcon } from './notes-ui.js';
import { deriveFallbackTitle, notesReferencingProject } from './note-store.js';

function displayTitle(rec) {
  const title = typeof rec.title === 'string' ? rec.title.trim() : '';
  if (title) return { text: title, untitled: false };
  const fallback = typeof rec.fallbackTitle === 'string' ? rec.fallbackTitle.trim() : '';
  if (fallback) return { text: fallback, untitled: true };
  return { text: '未命名笔记', untitled: true };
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
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(new Date(now), d)) return `今天 ${hm}`;
  if (diff < day) return `昨天 ${hm}`;
  if (diff < 7 * day) return `周${'日一二三四五六'[d.getDay()]} ${hm}`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/**
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.host
 * @param {(noteId: string) => void} deps.onOpenNote
 * @param {(projectId: string|null) => void} deps.onOpenAll
 * @param {(options: { title: string, snapshot: string }) => void} deps.onNewNote
 */
export function createNotePanel({ store, host, onOpenNote, onOpenAll, onNewNote }) {
  const container = document.getElementById('panel-notes');
  let mounted = false;
  let seq = 0;
  let project = null;
  let records = [];

  function readProject() {
    if (host && typeof host.currentProject === 'function') {
      try { return host.currentProject() || null; } catch { return null; }
    }
    return null;
  }

  function startNew(name) {
    if (typeof onNewNote === 'function') onNewNote({ title: name, snapshot: 'frame' });
  }

  function paint() {
    if (!container) return;
    container.replaceChildren();
    const projectId = project && project.projectId ? project.projectId : '';
    const name = project && project.name ? project.name : '未命名工程';
    const list = projectId ? notesReferencingProject(records, projectId) : [];

    const head = el('div', 'notes-panel-head');
    const sub = el('span', 'notes-panel-sub', projectId ? `引用了「${name}」· ${list.length} 篇` : '笔记库');
    const all = el('button', 'notes-panel-link', '全部笔记 ›');
    all.type = 'button';
    all.setAttribute('aria-label', '全部笔记');
    all.addEventListener('click', () => { if (typeof onOpenAll === 'function') onOpenAll(projectId || null); });
    head.append(sub);
    if (projectId) {
      const newBtn = el('button', 'notes-panel-new');
      newBtn.type = 'button';
      newBtn.setAttribute('aria-label', '新建引用笔记');
      newBtn.title = '新建引用笔记（引用当前工程）';
      newBtn.appendChild(svgIcon('plus', 16));
      newBtn.addEventListener('click', () => startNew(name));
      head.append(newBtn);
    }
    head.append(all);
    container.appendChild(head);

    if (!projectId) {
      const empty = el('div', 'notes-panel-empty');
      empty.append(el('p', '', '打开一个工程后，这里显示引用了它的笔记。'));
      container.appendChild(empty);
      return;
    }

    if (!list.length) {
      const empty = el('div', 'notes-panel-empty');
      empty.append(el('p', '', `还没有笔记引用「${name}」`));
      const first = el('button', 'notes-btn notes-panel-first', '新建第一篇笔记');
      first.type = 'button';
      first.addEventListener('click', () => startNew(name));
      empty.appendChild(first);
      container.appendChild(empty);
    } else {
      const ul = el('ul', 'notes-panel-list');
      ul.setAttribute('aria-label', '引用了当前工程的笔记');
      for (const rec of list) {
        if (!rec || !rec.id) continue;
        const item = el('li', 'notes-panel-item-wrap');
        const btn = el('button', 'notes-panel-item');
        btn.type = 'button';
        btn.dataset.noteId = rec.id;
        const title = displayTitle(rec);
        const row = el('div', 'notes-panel-item-head');
        row.append(el('b', 'notes-panel-item-title', title.text));
        if (rec.conflict) row.append(el('span', 'notes-card-badge', '冲突副本'));
        else if (title.untitled) row.append(el('span', 'notes-card-untitled', '未命名'));
        btn.appendChild(row);
        if (rec.excerpt) btn.append(el('span', 'notes-panel-item-excerpt', rec.excerpt));
        btn.append(el('em', 'notes-panel-item-ago', agoText(rec.updatedAt)));
        btn.addEventListener('click', () => { if (typeof onOpenNote === 'function') onOpenNote(rec.id); });
        item.appendChild(btn);
        ul.appendChild(item);
      }
      container.appendChild(ul);
    }
    container.append(el('p', 'notes-panel-hint', '笔记不绑定工程 · 只是引用了它'));
  }

  async function refresh() {
    if (!container) return;
    const my = ++seq;
    project = readProject();
    try {
      records = await store.listNotes();
    } catch {
      records = [];
    }
    if (my !== seq) return;
    paint();
  }

  function mount() {
    if (!container || mounted) return;
    mounted = true;
    document.addEventListener('panelchange', (event) => {
      if (event && event.detail && event.detail.id === 'notes') void refresh();
    });
    document.addEventListener('pixeltool:docchange', () => { void refresh(); });
    void refresh();
  }

  return { mount, refresh };
}
