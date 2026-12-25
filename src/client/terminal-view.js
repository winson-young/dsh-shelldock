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
// Keep the caret out of the text: a cursor is a cell coordinate, never a spacer.
function renderSpans(h, spans) {
  return spans.map((span, key) => {
    const style = spanStyle(span);
    if (span.cellWidth) style.width = span.cellWidth + 'ch';
    return h('span', { key, style, className: span.cellWidth ? 'xd-term-cell' : undefined }, span.text);
  });
}

function terminalSize(grid, probe) {
  if (!grid || !probe) return null;
  // Read layout pixels, not transformed screen pixels, including after a font change.
  const box = getComputedStyle(grid); const cell = getComputedStyle(probe);
  const cols = Math.floor(parseFloat(box.width) / (parseFloat(cell.width) / 100));
  const rows = Math.floor(parseFloat(box.height) / parseFloat(cell.height));
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return null;
  return { cols: Math.min(500, cols), rows: Math.min(500, rows) };
}

export function TerminalPanel({ h, R, api, activeSession, secondary = false, settings, notify }) {
  const sessionId = activeSession && activeSession.sessionId;
  const connected = Boolean(sessionId && activeSession.status === 'connected');
  const settingsRef = R.useRef(settings);
  settingsRef.current = settings;
  const [state, setState] = R.useState({ status: 'idle', title: '', cols: 80, rows: 24 });
  const [frame, setFrame] = R.useState(null);
  const [error, setError] = R.useState('');
  const [draft, setDraft] = R.useState('');
  const [connectedFlag, setConnectedFlag] = R.useState(false);
  const [cursorShape, setCursorShape] = R.useState('block');
  const emulatorRef = R.useRef(null);
  const terminalIdRef = R.useRef(null);
  const statusRef = R.useRef('idle');
  const screenRef = R.useRef(null);
  const inputRef = R.useRef(null);
  const gridRef = R.useRef(null);
  const probeRef = R.useRef(null);
  const commandRef = R.useRef(null);
  const sendInput = R.useCallback(async data => {
    const id = terminalIdRef.current;
    if (!id || !data) return;
    try { await api('/terminal/input', { method: 'POST', body: { terminalId: id, data } }); }
    catch (err) { setError(err?.message || String(err)); }
  }, [api]);
  const paint = R.useCallback(() => {
    const em = emulatorRef.current;
    if (!em) return;
    setFrame(em.snapshot({ fixedCells: true }));
  }, []);

  R.useEffect(() => {
    let disposed = false;
    let source = null;
    let resizeObserver = null;
    let resizeTimer = null;
    let lastSize = '';
    let em = null;
    setFrame(null); setError(''); setDraft('');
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
          const size = terminalSize(gridRef.current, probeRef.current) || { cols: 80, rows: 24 };
          const created = await api('/terminal/create', { method: 'POST', body: { sessionId, ...size, encoding: values['terminal.encoding'] || 'utf-8', term: 'xterm-256color', backspace: values['terminal.backspaceSend'] === 'ascii' ? 'ascii' : 'del' } });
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
        if (gridRef.current && probeRef.current && typeof ResizeObserver !== 'undefined') {
          lastSize = term.cols + 'x' + term.rows;
          resizeObserver = new ResizeObserver(() => {
            if (disposed || statusRef.current !== 'open') return;
            const size = terminalSize(gridRef.current, probeRef.current);
            if (!size) return;
            const { cols, rows } = size;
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
          resizeObserver.observe(gridRef.current);
          resizeObserver.observe(probeRef.current);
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
    if (event.key === 'F6' && !event.ctrlKey && !event.altKey && !event.shiftKey) { event.preventDefault(); try { commandRef.current?.focus(); } catch {} return; }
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
  const commandId = 'sd-command-input' + (secondary ? '-secondary' : '');
  const cursor = frame?.cursor;
  const inView = cursor && cursor.y < frame.rows;
  const position = inView ? { left: cursor.x + 'ch', top: 'calc(' + cursor.y + ' * var(--xd-line-height))' } : undefined;
  return h('div', { className: 'xd-term' },
    h('div', { className: 'xd-term-screen sd-screen', ref: screenRef, role: 'log', 'aria-label': '交互式终端输出', 'data-cursor-shape': cursorShape, tabIndex: -1, onMouseUp, onContextMenu, onWheel, onClick: focusInput, style: { cursor: cursorShape === 'bar' ? 'text' : 'default', outline: 'none' } },
      h('div', { className: 'xd-term-lines', ref: gridRef },
        h('span', { className: 'xd-term-probe', ref: probeRef, 'aria-hidden': true }),
        frame ? frame.lines.map((line, i) => h('div', { key: i, className: 'xd-term-line' }, renderSpans(h, line.spans)))
          : h('div', { className: 'xd-term-wait' }, active ? '正在等待远端 Shell 输出…' : status === 'error' ? '终端未打开。' : '正在打开交互式终端…'),
        h('div', { className: 'xd-term-anchor', style: position },
          active && inView && cursor.visible ? h('span', { className: 'xd-term-cursor', 'aria-hidden': true }) : null,
          h('textarea', { ref: inputRef, className: 'xd-term-capture', 'aria-label': '终端键盘输入，焦点在此处输入命令；按 F6 离开终端，下一项为命令输入框', title: '终端键盘捕获 · F6 移至命令输入框', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, onKeyDown, onPaste, onCompositionEnd, onChange: () => {}, rows: 1, tabIndex: active ? 0 : -1 })))),
    error ? h('div', { className: 'xd-term-status', role: 'status' }, error) : null,
    h('form', { className: 'sd-command-bar xd-term-command', onSubmit: submitCommand }, h('label', { htmlFor: commandId, className: 'sd-command-prompt', 'aria-label': '命令输入提示符' }, '❯'), h('input', { ref: commandRef, id: commandId, className: 'sd-command-input', type: 'text', placeholder: active ? '输入命令，Enter 发送' : '终端未开启', 'aria-label': '命令输入', title: 'Enter 发送命令；点击终端直接交互', value: draft, onChange: event => setDraft(event.target.value), autoComplete: 'off', spellCheck: false, disabled: !active }), h('button', { type: 'submit', className: 'sd-btn', disabled: !active || !draft }, '发送')));
}
