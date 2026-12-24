/** Interactive SSH terminal panel: POST input + SSE output, reuses a lightweight VT emulator bundled by ext.js. */
import { createEmulator, encodeKey } from './terminal-core.js';

const ANSI_COLORS = { black: '#1b222a', red: '#ff6b6b', green: '#7ee787', yellow: '#f2cc60', blue: '#79c0ff', magenta: '#d2a8ff', cyan: '#56d4dd', white: '#d7e3ea' };
function cssColor(value, fallback) { if (!value) return fallback; return ANSI_COLORS[value] || value; }
function spanStyle(span) {
  const style = {};
  let fg = cssColor(span.fg, null); let bg = cssColor(span.bg, null);
  if (span.inverse) { const nextFg = bg || '#06131c'; const nextBg = fg || '#cfe3ec'; fg = nextFg; bg = nextBg; }
  if (fg) style.color = fg;
  if (bg) style.backgroundColor = bg;
  if (span.bold) style.fontWeight = 600;
  if (span.dim) style.opacity = 0.62;
  if (span.italic) style.fontStyle = 'italic';
  const decorations = [];
  if (span.underline) decorations.push('underline'); if (span.strike) decorations.push('line-through');
  if (decorations.length) style.textDecoration = decorations.join(' ');
  return style;
}

const terminalsBySession = new Map();
const cursorShapeByTerminal = new Map();
function normalizeCursorShape(value) { return value === 'bar' || value === 'underline' ? value : 'block'; }
function snapshotLines(snap) {
  if (!snap) return [];
  let rows = snap.lines || snap.rows || snap.viewport || snap.screen || [];
  if (!Array.isArray(rows)) return [];
  return rows.map(row => {
    if (typeof row === 'string') return [{ text: row }];
    if (!row) return [{ text: '' }];
    if (Array.isArray(row.spans)) return row.spans.map(span => ({ text: String(span && span.text !== undefined ? span.text : ''), ...span }));
    if (typeof row.text === 'string') return [{ text: row.text }];
    if (Array.isArray(row.cells)) return [{ text: row.cells.map(cell => typeof cell === 'string' ? cell : (cell && (cell.ch ?? cell.char ?? cell.text ?? ' ')) || ' ').join('') }];
    if (Array.isArray(row)) return [{ text: row.map(cell => typeof cell === 'string' ? cell : (cell && (cell.ch ?? cell.char ?? cell.text ?? ' ')) || ' ').join('') }];
    return [{ text: '' }];
  });
}

function cursorOf(snap) {
  const c = snap && (snap.cursor || snap.cursorPosition);
  if (Array.isArray(c)) return { row: c[0] || 0, col: c[1] || 0 };
  if (c && typeof c === 'object') return { row: c.row ?? c.y ?? 0, col: c.col ?? c.x ?? 0 };
  return null;
}

function isWideCodePoint(cp) { return cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd)); }
function renderSpans(h, row, cursor, cursorRow) {
  const nodes = []; let col = 0; let placed = false; let key = 0;
  const insertCursor = () => { if (placed) return; placed = true; nodes.push(h('span', { key: 'cursor-' + (key++), className: 'xd-term-cursor', 'aria-hidden': true }, '\u00a0')); col += 1; };
  for (const span of row) {
    let chunk = ''; let chunkStyle = null;
    const flush = () => { if (!chunk) return; nodes.push(h('span', { key: 'span-' + (key++), style: chunkStyle }, chunk)); chunk = ''; chunkStyle = null; };
    for (const ch of Array.from(span.text || '')) {
      if (cursor && cursor.visible !== false && cursor.row === cursorRow && !placed && col >= cursor.col) insertCursor();
      const style = spanStyle(span);
      if (chunkStyle && (chunkStyle.color !== style.color || chunkStyle.backgroundColor !== style.backgroundColor || chunkStyle.fontWeight !== style.fontWeight || chunkStyle.fontStyle !== style.fontStyle || chunkStyle.textDecoration !== style.textDecoration || chunkStyle.opacity !== style.opacity)) flush();
      chunkStyle = style; chunk += ch; col += isWideCodePoint(ch.codePointAt(0)) ? 2 : 1;
    }
    flush();
  }
  if (cursor && cursor.visible !== false && cursor.row === cursorRow && !placed) insertCursor();
  if (!nodes.length) return ['\u00a0'];
  return nodes;
}

export function TerminalPanel({ h, R, api, activeSession, settings, notify }) {
  const sessionId = activeSession && activeSession.sessionId;
  const connected = Boolean(sessionId && activeSession.status === 'connected');
  const settingsRef = R.useRef(settings);
  settingsRef.current = settings;
  const [state, setState] = R.useState({ status: 'idle', title: '', cols: 80, rows: 24 });
  const [lines, setLines] = R.useState([]);
  const [cursor, setCursor] = R.useState(null);
  const [error, setError] = R.useState('');
  const [draft, setDraft] = R.useState('');
  const [connectedFlag, setConnectedFlag] = R.useState(false);
  const [cursorShape, setCursorShape] = R.useState('block');
  const emulatorRef = R.useRef(null);
  const terminalIdRef = R.useRef(null);
  const statusRef = R.useRef('idle');
  const screenRef = R.useRef(null);
  const inputRef = R.useRef(null);
  const sendInput = R.useCallback(async data => {
    const id = terminalIdRef.current;
    if (!id || !data) return;
    try { await api('/terminal/input', { method: 'POST', body: { terminalId: id, data } }); }
    catch (err) { setError(err?.message || String(err)); }
  }, [api]);
  const paint = R.useCallback(() => {
    const em = emulatorRef.current;
    if (!em) return;
    try { const snap = em.snapshot(); setLines(snapshotLines(snap)); setCursor(cursorOf(snap)); } catch {}
  }, []);

  R.useEffect(() => {
    let disposed = false;
    let source = null;
    let resizeObserver = null;
    let resizeTimer = null;
    let lastSize = '';
    let em = null;
    setLines([]); setCursor(null); setError(''); setDraft('');
    if (!connected || !sessionId) { statusRef.current = 'idle'; setState({ status: 'idle', title: activeSession?.title || '', cols: 80, rows: 24 }); setConnectedFlag(false); return () => {}; }
    statusRef.current = 'connecting'; setState({ status: 'connecting', title: activeSession.title || '', cols: 80, rows: 24 });
    const init = async () => {
      try {
        let term = null;
        const cached = terminalsBySession.get(sessionId);
        if (cached) {
          try {
            const snap = await api('/terminal/snapshot?id=' + encodeURIComponent(cached));
            if (snap.state === 'open') term = { terminalId: snap.terminalId, cols: snap.cols, rows: snap.rows, state: snap.state };
            else terminalsBySession.delete(sessionId);
          } catch { terminalsBySession.delete(sessionId); }
        }
        if (!term) {
          const values = settingsRef.current || {};
          const created = await api('/terminal/create', { method: 'POST', body: { sessionId, cols: 80, rows: 24, encoding: values['terminal.encoding'] || 'utf-8', term: 'xterm-256color', backspace: values['terminal.backspaceSend'] === 'ascii' ? 'ascii' : 'del' } });
          term = created.terminal;
          terminalsBySession.set(sessionId, term.terminalId);
        }
        if (disposed) return;
        terminalIdRef.current = term.terminalId;
        em = createEmulator({ cols: term.cols || 80, rows: term.rows || 24, scrollback: 4000, onTitle: next => { if (!disposed) setState(prev => ({ ...prev, title: next || prev.title })); } });
        emulatorRef.current = em;
        const shape = cursorShapeByTerminal.get(term.terminalId) || normalizeCursorShape((settingsRef.current || {})['terminal.cursorStyle']);
        cursorShapeByTerminal.set(term.terminalId, shape); setCursorShape(shape);
        statusRef.current = 'open'; setConnectedFlag(true);
        setState({ status: 'open', title: activeSession.title || '', cols: term.cols || 80, rows: term.rows || 24 });
        const url = '/shelldock/api/terminal/stream?id=' + encodeURIComponent(term.terminalId);
        source = new EventSource(url, { withCredentials: true });
        source.addEventListener('output', event => {
          if (disposed || !emulatorRef.current) return;
          let frame; try { frame = JSON.parse(event.data); } catch { return; }
          try {
            if (frame.replay) { emulatorRef.current.reset?.(); }
            if (frame.data) emulatorRef.current.write(frame.data);
            paint();
          } catch (err) { setError('终端渲染失败：' + (err?.message || err)); }
        });
        source.addEventListener('exit', event => {
          if (disposed) return;
          try { const frame = JSON.parse(event.data); notify?.('远程 Shell 已退出' + (frame?.code !== undefined && frame?.code !== null ? '（退出码 ' + frame.code + '）' : ''), 'info'); } catch {}
        });
        source.addEventListener('closed', event => {
          if (disposed) return;
          let reason = 'closed'; try { reason = JSON.parse(event.data).reason || 'closed'; } catch {}
          statusRef.current = 'closed'; setConnectedFlag(false);
          setState(prev => ({ ...prev, status: 'closed' }));
          if (terminalsBySession.get(sessionId) === term.terminalId) terminalsBySession.delete(sessionId);
          cursorShapeByTerminal.delete(term.terminalId);
          setError(reason === 'connection-lost' ? 'SSH 连接已断开，终端会话结束。重新连接后将打开新终端。' : '终端会话已结束；历史输出仍保留供查看。重新连接可打开新终端。');
          try { source?.close(); } catch {}
          paint();
        });
        source.addEventListener('error', () => {
          if (disposed) return;
          if (source.readyState === EventSource.CLOSED) { setError('终端事件流已中断；请重新连接。'); statusRef.current = 'closed'; setConnectedFlag(false); setState(prev => ({ ...prev, status: 'closed' })); }
          else if (statusRef.current === 'open') { setState(prev => ({ ...prev, status: 'reconnecting' })); setError('终端输出流重连中…'); statusRef.current = 'connecting'; }
        });
        source.addEventListener('open', () => { if (!disposed && statusRef.current === 'connecting') { statusRef.current = 'open'; setConnectedFlag(true); setState(prev => ({ ...prev, status: 'open' })); setError(''); } });
        if (screenRef.current && typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            const el = screenRef.current; if (!el || disposed || statusRef.current !== 'open') return;
            const cols = Math.max(20, Math.min(500, Math.floor((el.clientWidth - 38) / 7.23)));
            const rows = Math.max(4, Math.min(500, Math.floor((el.clientHeight - 20) / 18)));
            const key = cols + 'x' + rows; if (key === lastSize) return; lastSize = key;
            clearTimeout(resizeTimer); resizeTimer = setTimeout(async () => {
              if (disposed || statusRef.current !== 'open') return;
              try {
                await api('/terminal/resize', { method: 'POST', body: { terminalId: term.terminalId, cols, rows } });
                if (disposed) return;
                emulatorRef.current?.resize?.(cols, rows); setState(prev => ({ ...prev, cols, rows })); paint();
              } catch (err) { if (!disposed) setError('调整终端窗口尺寸失败：' + (err?.message || err)); }
            }, 160);
          });
          resizeObserver.observe(screenRef.current);
        }
      } catch (err) {
        if (disposed) return;
        statusRef.current = 'error'; setConnectedFlag(false); setState(prev => ({ ...prev, status: 'error' }));
        setError('打开交互式终端失败：' + (err?.message || String(err)));
      }
    };
    init();
    return () => {
      disposed = true;
      clearTimeout(resizeTimer);
      try { resizeObserver?.disconnect(); } catch {}
      try { source?.close(); } catch {}
      // The remote shell stays alive when switching tabs; closing the tab or disconnecting cleans it up server-side.
      emulatorRef.current = null; terminalIdRef.current = null;
    };
  }, [api, connected, sessionId]);

  const copySelection = R.useCallback(async () => {
    try { const sel = window.getSelection?.(); const node = sel?.anchorNode; const selection = sel?.toString() || ''; if (!selection || !node) return false; const root = screenRef.current; if (root && !(root === node || root.contains(node))) return false; await navigator.clipboard.writeText(selection); notify?.('已复制终端选中的文本', 'info'); return true; } catch (err) { notify?.('复制失败：浏览器未授予剪贴板权限', 'error'); return false; }
  }, [notify]);

  const pasteClipboard = R.useCallback(async () => {
    try { const text = await navigator.clipboard.readText(); if (text) await sendInput(text); } catch (err) { notify?.('粘贴失败：浏览器未授予剪贴板读取权限，请使用 Ctrl+V', 'error'); }
  }, [notify, sendInput]);

  const onKeyDown = R.useCallback(event => {
    if (statusRef.current !== 'open') return;
    // F6 is the documented keyboard exit from terminal capture. Tab stays with the shell for completion.
    if (event.key === 'F6' && !event.ctrlKey && !event.altKey && !event.shiftKey) { event.preventDefault(); try { document.getElementById('sd-command-input')?.focus(); } catch {} return; }
    const values = settingsRef.current || {};
    const key = event.key;
    const lower = typeof key === 'string' ? key.toLowerCase() : '';
    if (event.ctrlKey && event.shiftKey && !event.altKey && lower === 'c') { event.preventDefault(); copySelection(); return; }
    if (event.ctrlKey && event.shiftKey && !event.altKey && lower === 'v') { event.preventDefault(); pasteClipboard(); return; }
    if (event.keyCode === 229 || event.isComposing) return; // IME composition produces text via compositionend.
    if (event.metaKey) return;
    if (event.ctrlKey && !event.altKey && !event.shiftKey && lower === 'v') return; // native paste -> onPaste
    if (key === 'Backspace' && !event.ctrlKey && !event.altKey && values['terminal.backspaceSend'] === 'ascii') { event.preventDefault(); sendInput(''); return; }
    const em = emulatorRef.current;
    let sequence = null;
    try { sequence = encodeKey(event, { applicationCursor: Boolean(em && em.applicationCursor) }); } catch {}
    if (sequence !== null && sequence !== undefined) { event.preventDefault(); if (sequence) sendInput(sequence); }
  }, [copySelection, pasteClipboard, sendInput]);

  const onPaste = R.useCallback(event => {
    if (statusRef.current !== 'open') return;
    const text = event.clipboardData?.getData('text') || '';
    event.preventDefault();
    if (text) sendInput(text);
  }, [sendInput]);

  const onCompositionEnd = R.useCallback(event => {
    if (statusRef.current === 'open' && event.data) sendInput(event.data);
  }, [sendInput]);

  const onMouseUp = R.useCallback(() => {
    if ((settingsRef.current || {})['terminal.copyOnSelect']) copySelection();
  }, [copySelection]);

  const onContextMenu = R.useCallback(event => {
    if ((settingsRef.current || {})['terminal.rightClickPaste'] === false) return;
    event.preventDefault(); pasteClipboard();
  }, [pasteClipboard]);

  const onWheel = R.useCallback(event => {
    const em = emulatorRef.current; if (!em || typeof em.scroll !== 'function') return;
    event.preventDefault();
    const delta = event.deltaY > 0 ? -3 : 3;
    try { em.scroll(delta, typeof event.deltaMode === 'number' ? event.deltaMode : undefined); paint(); } catch {}
  }, [paint]);

  const submitCommand = R.useCallback(async event => {
    event.preventDefault();
    if (statusRef.current !== 'open') return;
    await sendInput(draft + '\r'); setDraft('');
  }, [draft, sendInput]);

  const focusInput = () => { try { inputRef.current?.focus(); } catch {} };
  const status = state.status;
  if (!connected) {
    return h('div', { className: 'sd-screen', role: 'log', 'aria-label': '终端状态', tabIndex: 0 },
      activeSession && activeSession.sessionId ? h('div', { className: 'xd-term-placeholder' }, h('div', { className: 'xd-term-title' }, activeSession.status === 'connected' ? 'SSH 会话已连接' : activeSession.status === 'connecting' ? '正在验证主机并建立 SSH 会话…' : 'SSH 会话未连接'), h('div', null, activeSession.username + '@' + activeSession.address + ':' + activeSession.port), h('div', { style: { marginTop: '12px', color: 'var(--sd-muted)' } }, activeSession.status === 'connected' ? '正在准备交互式终端。' : '连接建立后自动打开交互式终端。')) : h('div', { className: 'sd-screen-hint' }, h('span', { className: 'sd-screen-prompt' }, 'shelldock:~$ '), '等待第一个连接。请在左下快速连接选择主机。'));
  }
  const active = status === 'open';
  return h('div', { className: 'xd-term' },
    h('div', { className: 'xd-term-screen sd-screen', ref: screenRef, role: 'log', 'aria-label': '交互式终端输出', 'data-cursor-shape': cursorShape, tabIndex: -1, onMouseUp, onContextMenu, onWheel, onClick: focusInput, style: { cursor: cursorShape === 'bar' ? 'text' : 'default', outline: 'none' } },
      h('div', { className: 'xd-term-lines', style: { fontFamily: 'var(--dsh-font-family-code,"Cascadia Code",Consolas,monospace)', fontSize: '12.5px', lineHeight: '18px', whiteSpace: 'pre', minHeight: '100%' } }, lines.length ? lines.map((line, i) => h('div', { key: i, className: 'xd-term-line' }, renderSpans(h, Array.isArray(line) ? line : [{ text: String(line || '') }], cursor, i))) : (active ? h('div', { className: 'xd-term-wait' }, '正在等待远端 Shell 输出…') : h('div', { className: 'xd-term-wait' }, status === 'error' ? '终端未打开。' : '正在打开交互式终端…'))),
      h('textarea', { ref: inputRef, className: 'xd-term-capture', 'aria-label': '终端键盘输入，焦点在此处输入命令；按 F6 离开终端，下一项为命令输入框', title: '终端键盘捕获 · F6 移至命令输入框', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, onKeyDown, onPaste, onCompositionEnd, onChange: () => {}, rows: 1, tabIndex: active ? 0 : -1 })),
    error ? h('div', { className: 'xd-term-status', role: 'status' }, error) : null,
    h('form', { className: 'sd-command-bar xd-term-command', onSubmit: submitCommand }, h('label', { htmlFor: 'sd-command-input', className: 'sd-command-prompt', 'aria-label': '命令输入提示符' }, '❯'), h('input', { id: 'sd-command-input', className: 'sd-command-input', type: 'text', placeholder: active ? '输入命令并按 Enter 发送；完整交互请点击终端区域' : '终端未开启', 'aria-label': '命令输入', value: draft, onChange: event => setDraft(event.target.value), autoComplete: 'off', spellCheck: false, disabled: !active }), h('button', { type: 'submit', className: 'sd-btn', disabled: !active || !draft }, '发送')));
}
