// Search physical VT rows, not ANSI input bytes. Positions are UTF-16 offsets
// into rendered text so highlights can cross styled runs without changing cell widths.
function matcher({ query, matchCase, whole }) {
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = '[\\p{L}\\p{M}\\p{N}_]';
  const re = new RegExp(whole ? `(?<!${word})${literal}(?!${word})` : literal, matchCase ? 'gu' : 'giu');
  return text => {
    const starts = [];
    let match;
    while ((match = re.exec(text))) starts.push(match.index);
    return starts;
  };
}

// Retained history rows are immutable. Re-scan only live rows and newly frozen rows.
export function createTerminalSearch() {
  let key, scan, frozen;
  return function search(em, find, direction = null) {
    if (!find.open || !find.query) {
      if (!em.scrollOffset && !em.alternate) em.scrollToBottom();
      frozen = key = scan = null;
      return { total: 0, current: 0, hit: null };
    }
    const next = JSON.stringify([find.query, find.matchCase, find.whole]);
    if (next !== key) {
      key = next; scan = matcher(find); frozen = new WeakMap();
    }
    const rows = [];
    let total = 0, selected = -1;
    const last = find.hit;
    em.forEachSearchRow((row, text, history, number) => {
      let starts = history && frozen.get(row);
      if (!starts) {
        starts = scan(text(row));
        if (history) frozen.set(row, starts);
      }
      if (!starts.length) return;
      if (last?.row === number && last.alternate === em.alternate) {
        const index = starts.indexOf(last.start);
        if (index >= 0) selected = total + index;
      }
      rows.push({ number, starts, first: total });
      total += starts.length;
    });
    if (!total) {
      if (!em.scrollOffset && !em.alternate) em.scrollToBottom();
      return { total, current: 0, hit: null };
    }
    // Start with the newest match. Enter moves backwards through the log.
    if (selected < 0) selected = total - 1;
    else if (direction) selected = (selected + direction + total) % total;
    const target = rows.findLast(row => row.first <= selected);
    const hit = { row: target.number, start: target.starts[selected - target.first], alternate: em.alternate };
    if (direction !== null) em.revealRow(hit.row);
    const visible = [];
    const top = em.firstVisibleRow;
    for (const { number, starts } of rows) {
      if (number < top || number >= top + em.rows) continue;
      visible[number - top] = starts.map(start => ({ start, end: start + find.query.length, active: number === hit.row && start === hit.start }));
    }
    return { total, current: selected + 1, hit, visible };
  };
}

export function highlightSpans(spans, ranges) {
  if (!ranges?.length) return spans;
  const output = [];
  let offset = 0, index = 0;
  for (const span of spans) {
    const end = offset + span.text.length;
    let pos = offset;
    while (pos < end) {
      while (ranges[index]?.end <= pos) index++;
      const range = ranges[index];
      const matched = range && range.start < end && range.end > pos && (span.cellWidth || range.start <= pos);
      const stop = span.cellWidth || !range ? end : Math.min(end, matched ? range.end : range.start);
      output.push({ ...span, text: span.text.slice(pos - offset, stop - offset),
        highlight: matched ? (range.active ? 'current' : 'match') : undefined });
      pos = stop;
    }
    offset = end;
  }
  return output;
}
