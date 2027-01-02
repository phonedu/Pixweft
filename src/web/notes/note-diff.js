// Pure block-level diff summary for conflict copies (no DOM, no storage).
// Used by the editor conflict bar to show how a read-only conflict copy
// differs from the current main note before the user keeps or discards it.

function blockPlain(block) {
  if (!block || typeof block !== 'object') return '';
  if (Array.isArray(block.runs)) {
    return block.runs.map((run) => (run && typeof run.text === 'string' ? run.text : '')).join('');
  }
  if (typeof block.text === 'string') return block.text;
  if (block.type === 'image') return '[图片]';
  if (block.type === 'snapshot') return '[快照引用]';
  if (block.type === 'divider') return '[分割线]';
  return `[${block.type || '未知块'}]`;
}

function blockKeys(doc) {
  const blocks = Array.isArray(doc && doc.blocks) ? doc.blocks : [];
  return blocks.map((block) => {
    const type = block && typeof block.type === 'string' ? block.type : 'unknown';
    return `${type}:${blockPlain(block)}`;
  });
}

function displayBlock(key) {
  const colon = key.indexOf(':');
  const type = colon >= 0 ? key.slice(0, colon) : '';
  const text = colon >= 0 ? key.slice(colon + 1) : key;
  if (type === 'heading' || type === 'list' || type === 'todo' || type === 'quote' || type === 'code') {
    return text.trim() || text;
  }
  return text.trim() || `[${type}]`;
}

function clip(text, limit = 48) {
  const chars = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : chars.join('');
}

function lcsOps(current, other) {
  const n = current.length;
  const m = other.length;
  // Contract cap is 500 blocks; the product stays <= 250k cells.
  if (n * m > 400000) {
    // Very large documents: fall back to a simple prefix/suffix comparison.
    let prefix = 0;
    while (prefix < n && prefix < m && current[prefix] === other[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < n - prefix && suffix < m - prefix
      && current[n - 1 - suffix] === other[m - 1 - suffix]
    ) suffix += 1;
    const ops = [];
    for (let i = prefix; i < n - suffix; i += 1) ops.push({ kind: 'removed', key: current[i] });
    for (let i = prefix; i < m - suffix; i += 1) ops.push({ kind: 'added', key: other[i] });
    return ops;
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const next = dp[i + 1];
    for (let j = m - 1; j >= 0; j -= 1) {
      row[j] = current[i] === other[j] ? next[j + 1] + 1 : Math.max(next[j], row[j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (current[i] === other[j]) {
      ops.push({ kind: 'same', key: current[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'removed', key: current[i] });
      i += 1;
    } else {
      ops.push({ kind: 'added', key: other[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ kind: 'removed', key: current[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: 'added', key: other[j] });
    j += 1;
  }
  return ops;
}

/**
 * Summarize how `otherDoc` (conflict copy) differs from `currentDoc` (main).
 * Returns counts plus a short human-readable summary and preview lines.
 */
export function summarizeNoteDiff(currentDoc, otherDoc) {
  const currentTitle = typeof currentDoc?.title === 'string' ? currentDoc.title : '';
  const otherTitle = typeof otherDoc?.title === 'string' ? otherDoc.title : '';
  const titleChanged = currentTitle !== otherTitle;
  const ops = lcsOps(blockKeys(currentDoc), blockKeys(otherDoc));
  let added = 0;
  let removed = 0;
  let changed = 0;
  const changedLines = [];
  for (let index = 0; index < ops.length; index += 1) {
    const op = ops[index];
    if (op.kind === 'added') {
      const next = ops[index + 1];
      if (next && next.kind === 'removed') {
        // One removed + one added pair = a modified block.
        changed += 1;
        changedLines.push({ kind: 'changed', current: displayBlock(next.key), other: displayBlock(op.key) });
        index += 1;
      } else {
        added += 1;
        changedLines.push({ kind: 'added', other: displayBlock(op.key) });
      }
    } else if (op.kind === 'removed') {
      const prev = ops[index - 1];
      const next = ops[index + 1];
      if (next && next.kind === 'added') {
        changed += 1;
        changedLines.push({ kind: 'changed', current: displayBlock(op.key), other: displayBlock(next.key) });
        index += 1;
      } else if (!prev || prev.kind !== 'added') {
        removed += 1;
        changedLines.push({ kind: 'removed', current: displayBlock(op.key) });
      }
    }
  }
  const identical = !titleChanged && added === 0 && removed === 0 && changed === 0;
  const parts = [];
  if (titleChanged) parts.push('标题不同');
  if (added) parts.push(`新增 ${added} 段`);
  if (removed) parts.push(`删除 ${removed} 段`);
  if (changed) parts.push(`修改 ${changed} 段`);
  return {
    identical,
    titleChanged,
    currentTitle,
    otherTitle,
    added,
    removed,
    changed,
    summaryText: identical ? '与当前版内容相同' : `与当前版差异：${parts.join('、')}`,
    lines: changedLines.slice(0, 4).map((line) => {
      if (line.kind === 'added') return { kind: 'added', text: `＋ ${clip(line.other)}` };
      if (line.kind === 'removed') return { kind: 'removed', text: `－ ${clip(line.current)}` };
      return { kind: 'changed', text: `～ ${clip(line.current)} → ${clip(line.other)}` };
    }),
  };
}

/** Short title-line summary used in lists (no block diff needed). */
export function summarizeTitleDiff(currentTitle, otherTitle) {
  return currentTitle === otherTitle ? '' : '标题不同';
}
