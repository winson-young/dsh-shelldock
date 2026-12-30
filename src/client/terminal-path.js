// Paths are data: never expose a drag as text/plain or send a drop to the PTY.
const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
let dragType = '';
let drag = null;

export function quotePath(path) {
  if (typeof path !== 'string' || !path || path.length > 4096 || unsafe.test(path)) throw new TypeError('Invalid path');
  return "'" + path.replace(/'/g, "'\"'\"'") + "'";
}

export function beginPathDrag(event, sessionId, paneId, paths, source = null) {
  drag = null;
  if (!event?.dataTransfer || !sessionId || !paneId || !Array.isArray(paths) || !paths.length || paths.length > 128) return false;
  let text; try { text = paths.map(quotePath).join(' '); } catch { event.preventDefault?.(); return false; }
  let token;
  try {
    if (typeof globalThis.crypto?.randomUUID !== 'function') return false;
    token = globalThis.crypto.randomUUID();
    dragType ||= 'application/x-shelldock-path-' + globalThis.crypto.randomUUID();
    event.dataTransfer.clearData();
    event.dataTransfer.setData(dragType, token);
    event.dataTransfer.effectAllowed = source ? 'copyMove' : 'copy';
  } catch { return false; }
  drag = { token, sessionId, paneId, text, source, expires: Date.now() + 60000 };
  const end = () => { if (drag?.token === token) drag = null; };
  event.currentTarget?.addEventListener?.('dragend', end, { once: true });
  return true;
}

export function acceptsPathDrag(event, sessionId, paneId) {
  return Boolean(drag && drag.sessionId === sessionId && drag.paneId === paneId && Date.now() <= drag.expires &&
    Array.from(event?.dataTransfer?.types || []).includes(dragType));
}

function consumeDrop(event, sessionId, paneId) {
  // Always cancel the browser's default text insertion, including foreign drops.
  event.preventDefault(); event.stopPropagation();
  if (!acceptsPathDrag(event, sessionId, paneId)) return null;
  let token; try { token = event.dataTransfer.getData(dragType); } catch { return null; }
  if (token !== drag.token) return null;
  const data = drag; drag = null; return data;
}

export function takePathDrop(event, sessionId, paneId) {
  return consumeDrop(event, sessionId, paneId)?.text ?? null;
}

export function takeMoveDrop(event, sessionId, paneId) {
  return consumeDrop(event, sessionId, paneId)?.source ?? null;
}

// Keep both sides of a selection: path insertion must not destroy an existing draft.
export function insertDraftText(text, insertion, start = text.length, end = start) {
  start = Number.isInteger(start) ? Math.max(0, Math.min(start, text.length)) : text.length;
  end = Number.isInteger(end) ? Math.max(start, Math.min(end, text.length)) : start;
  const before = text.slice(0, start), after = text.slice(start);
  const prefix = before && !/\s$/.test(before) && !/^\s/.test(insertion) ? ' ' : '';
  const suffix = after && !/^\s/.test(after) && !/\s$/.test(insertion) ? ' ' : '';
  const value = prefix + insertion + suffix;
  return { text: before + value + after, start: start + value.length, end: end + value.length };
}
