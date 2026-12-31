/** Interactive SSH terminal panel: POST input + SSE output, reuses a lightweight VT emulator bundled by ext.js. */
import { createEmulator, encodeKey } from './terminal-core.js';
import { terminalDisplayStyle } from './terminal-display.js';
import { createTerminalSearch, highlightSpans } from './terminal-search.js';
import { hostMessage, t } from './i18n.js';
import { mapTerminalKey } from '../shared/terminal-keys.js';
import { matchesShortcut, shortcutPlatform } from '../shared/shortcuts.js';
import { terminalSelectionText, useTerminalMouse } from './terminal-mouse.js';
import { CommandBar, applyCommandInsert, insertPaneDraft } from './command-bar.js';
import { acceptsPathDrag, takePathDrop } from './terminal-path.js';
import { useInputReview } from './input-review.js';
import { runLoginOnce } from './login-command.js';

const ANSI_COLORS = {
  black: '#1b222a', red: '#ff6b6b', green: '#7ee787', yellow: '#f2cc60', blue: '#79c0ff', magenta: '#d2a8ff', cyan: '#56d4dd', white: '#d7e3ea',
  'bright-black': '#7f7f7f', 'bright-red': '#ff0000', 'bright-green': '#00ff00', 'bright-yellow': '#ffff00',
  'bright-blue': '#5c5cff', 'bright-magenta': '#ff00ff', 'bright-cyan': '#00ffff', 'bright-white': '#ffffff',
};
// Only the sixteen named ANSI colors follow the palette. Explicit RGB and indexed
// colors from the emulator must survive a theme switch and history replay intact.
function cssColor(value, role) {
  if (!value || !ANSI_COLORS[value]) return value;
  return `var(--xd-${role}-${value}, ${ANSI_COLORS[value]})`;
}
function spanStyle(span) {
  const style = {};
  let fg = cssColor(span.fg, 'fg'); let bg = cssColor(span.bg, 'bg');
  if (span.inverse) [fg, bg] = [bg || 'var(--xd-bg, #06131c)', fg || 'var(--xd-fg, #cfe3ec)'];
  if (fg) style.color = fg;
  if (bg) style.backgroundColor = bg;
  if (span.dim) style.opacity = 0.62;
  const decorations = [];
  if (span.underline) decorations.push('underline'); if (span.strike) decorations.push('line-through');
  if (decorations.length) style.textDecoration = decorations.join(' ');
  return style;
}

function normalizeCursorShape(value) { return value === 'bar' || value === 'underline' ? value : 'block'; }
// Keep the caret out of the text: a cursor is a cell coordinate, never a spacer.
function renderSpans(h, spans) {
  return spans.map((span, key) => {
    const style = spanStyle(span);
    // Keep ASCII runs intact for coding ligatures. Measure all advances in the
    // grid font, never the bold/italic fallback chosen to paint an individual run.
    style.width = (span.cellWidth || span.text.length) + 'ch';
    const text = span.bold || span.italic
      ? h('span', { style: { fontWeight: span.bold ? 'bolder' : undefined, fontStyle: span.italic ? 'italic' : undefined } }, span.text)
      : span.text;
    return h('span', { key, style, 'data-hit': span.highlight, className: span.cellWidth ? 'xd-term-cell' : undefined }, text);
  });
}

function fontKey(settings) {
  return JSON.stringify(['fontFamily', 'fontSize', 'lineHeight', 'fontWeight', 'ligatures']
    .map(key => settings?.['terminal.' + key]));
}

// A zoom belongs to a pane, not the connection or the settings dialog. A draft
// suppresses it temporarily; a committed font change invalidates even hidden panes.
function usePaneZoom(R, cache, settings) {
  const saved = fontKey(settings?.savedFont || settings);
  const preview = saved !== fontKey(settings);
  const revision = settings?.fontRevision;
  const [zoom, setZoom] = R.useState(() => cache.zoom);
  const current = zoom?.font === saved && zoom.revision === revision;
  const offset = current && !preview ? zoom.offset : 0;
  R.useLayoutEffect(() => {
    if (zoom && !current) { delete cache.zoom; setZoom(null); }
  }, [cache, current, zoom]);
  const change = event => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.ctrlKey && event.metaKey ||
        event.keyCode === 229 || event.isComposing || event.nativeEvent?.isComposing) return false;
    const delta = event.key === '+' || event.key === '=' ? 1 : event.key === '-' ? -1 : event.key === '0' ? 0 : null;
    if (delta === null) return false;
    event.preventDefault(); event.stopPropagation();
    if (preview) return true;
    const base = settings?.['terminal.fontSize'] ?? 13.5;
    const next = delta ? Math.max(6 - base, Math.min(48 - base, offset + delta)) : 0;
    cache.zoom = { font: saved, revision, offset: next };
    setZoom(cache.zoom);
    return true;
  };
  return { offset, change };
}

function terminalSize(grid, probe) {
  if (!grid || !probe || !grid.getClientRects().length) return null;
  // Read layout pixels, not transformed screen pixels, including after a font change.
  const box = getComputedStyle(grid); const cell = getComputedStyle(probe);
  const cols = Math.floor(parseFloat(box.width) / (parseFloat(cell.width) / 100));
  const rows = Math.floor(parseFloat(box.height) / parseFloat(cell.height));
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || !grid.clientWidth || !grid.clientHeight) return null;
  // The host accepts 2..500. Large fonts can leave a small split just one row.
  return { cols: Math.max(2, Math.min(500, cols)), rows: Math.max(2, Math.min(500, rows)) };
}

// The tab owns the shell, not the mounted pane. A split or rapid tab switch can
// remount the pane while /create is still pending. Never create a second shell
// or let an old response overwrite the replacement session's channel.
export function terminalChannel(cache, sessionId, create) {
  const sameSession = cache.channel?.sessionId === sessionId;
  if (!sameSession || cache.channel?.openFailed) {
    // Keep only the old main-screen history for the next shell. A previous alternate
    // screen belongs to the dead full-screen program and is never shown as new output.
    if (cache.channel?.emulator) cache.carry = cache.channel.emulator.exportMain();
    else if (cache.channel?.carry) cache.carry = cache.channel.carry;
    // Keep history across repeated reconnect attempts even when the previous channel
    // never produced output (or was rejected before its emulator was created).
    if (!sameSession) cache.cwd = '';
    cache.channel = { sessionId, pending: create(), carry: cache.carry || null, historySeeded: false };
    cache.carry = null;
  }
  return cache.channel;
}

// One writer per uninterrupted stream. Serialize keystrokes, and check ownership
// *after* earlier requests or clipboard reads finish, not just at keydown.
export function terminalWriter(api, terminalId, isCurrent, onError, lane = {}) {
  const write = (data, guard = () => true, rawMouse = false, verify = null) => {
    if (!data || !isCurrent() || !guard()) return Promise.resolve(false);
    lane.inputSequence = (lane.inputSequence || 0) + 1;
    lane.pendingWrite = (lane.pendingWrite || Promise.resolve()).then(async () => {
      if (!isCurrent() || !guard()) return false;
      if (verify) {
        // A lost command-library read must not poison later keyboard writes.
        try { if (!await verify() || !isCurrent() || !guard()) return false; }
        catch { return false; }
      }
      try { await api('/terminal/input', { method: 'POST', body: { terminalId, data, ...(rawMouse ? { rawMouse: true } : {}) } }); return true; }
      catch (err) { if (isCurrent()) onError(err); return false; }
    });
    return lane.pendingWrite;
  };
  Object.defineProperty(write, 'sequence', { get:() => lane.inputSequence || 0 });
  return write;
}

export function applyTerminalOutput(cache, channel, output) {
  if (cache.channel !== channel || output.terminalId !== channel.terminalId) return;
  const em = channel.emulator;
  // A replay is the entire retained buffer, not an append. With no new
  // output, preserve the exact viewport and the original PTY resize history.
  if (output.replay && channel.seq === output.seq) return;
  // The carried history is frozen provenance of the previous shell; a later replay
  // (for example after a PTY resize) resets the emulator and must re-import it,
  // otherwise the retained history would silently disappear.
  if (!channel.historySeeded) {
    if (channel.carry) channel.history = channel.carry;
    channel.carry = null;
    channel.historySeeded = true;
  }
  if (output.replay) {
    em.reset();
    if (channel.history) em.importHistory(channel.history);
  }
  channel.seq = output.seq;
  if (!output.data) return;
  em.write(output.data);
  cache.screen = em; // Empty replay or failed shell open must not erase the last screen.
  const responses = em.takeResponses();
  if (!output.replay && responses.length) return responses.join('');
}

// At most one bounded request; every response checks the current pane generation.
export function createCwdProbe({ api, sessionId, terminalId, cache, channel, enabled, onCwd,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null, request = null, stopped = false, generation = 0, queued = null;
  const allowed = () => !stopped && cache.channel === channel && !channel.oscCwd && enabled();
  function cancel() {
    generation++; clearTimer(timer); timer = null; queued = null;
    if (request) { request.controller.abort(); clearTimer(request.timeout); request = null; }
  }
  function trigger(reason = 'focus') {
    if (!allowed()) return;
    if (request) { queued = reason; return; }
    clearTimer(timer);
    const pause = reason === 'output' ? 450 : reason === 'submit' ? 150 : 0;
    const throttle = channel.cwdLastProbe == null ? 0 : Math.max(0, 2000 - (now() - channel.cwdLastProbe));
    timer = setTimer(check, Math.max(pause, throttle));
  }
  const drain = () => { const reason = queued; queued = null; if (reason) trigger(reason); };
  async function check() {
    timer = null;
    if (!allowed() || request) return;
    const token = generation, controller = new AbortController();
    const pending = { controller, timeout: null }; request = pending;
    channel.cwdLastProbe = now();
    pending.timeout = setTimer(() => {
      if (request === pending) { controller.abort(); generation++; request = null; drain(); }
    }, 3000);
    try {
      const result = await api('/terminal/cwd', { method: 'POST', body: { sessionId, terminalId }, signal: controller.signal });
      if (!allowed() || token !== generation || controller.signal.aborted || request !== pending) return;
      const cwd = result?.ok === true && typeof result.cwd === 'string' ? result.cwd : '';
      if (!cwd.startsWith('/') || cwd.length > 4096 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(cwd) || cwd === cache.cwd) return;
      cache.cwd = cwd; onCwd(cwd);
    } catch { /* Cwd is an optional capability; terminal I/O remains independent. */ }
    finally { clearTimer(pending.timeout); if (request === pending) { request = null; drain(); } }
  }
  return {
    trigger,
    cancel,
    stop() { stopped = true; cancel(); },
  };
}

// A closed channel can outlive its pane. Resolve UI messages when rendering,
// not when the event arrives, so changing the language needs no new stream.
function terminalMessage(error) {
  switch (error?.kind) {
    case 'channel-open-failed': return error.detail ? hostMessage(error.detail) : t("无法打开新的终端分屏，SSH 服务器拒绝了通道。");
    case 'disconnected': return t("SSH 连接已断开。");
    case 'ended': return t("终端会话已结束。");
    case 'render-failed': return t("终端渲染失败：{0}", error.detail);
    case 'exited': return t("远程 Shell 已退出。");
    case 'interrupted': return t("终端事件流已中断。");
    case 'reconnecting': return t("终端输出流重连中…");
    case 'open-failed': return t("打开交互式终端失败：{0}", error.detail);
    default: return error;
  }
}

export function TerminalPanel({ h, R, api, activeSession, secondary = false, settings, notify, onReconnect, commandInsert, commandEnabled = true, paneNumber = 1, focused = true, environment = '', environmentKey = '', onSplit, onShellExit, onCwd, onLocatePath, onSaveSelection, followCwd = true, screenCache, paneId = 'primary', commandIdSuffix = '', onTerminalReady, onInputReady }) {
  const sessionId = activeSession?.sessionId;
  const connected = Boolean(sessionId && activeSession.status === 'connected');
  const local = R.useRef({});
  const cache = screenCache || activeSession?.screenCache || local.current;
  const zoom = usePaneZoom(R, cache, settings);
  const display = R.useMemo(() => terminalDisplayStyle(settings || {}, zoom.offset), [settings, zoom.offset]);
  const settingsRef = R.useRef(settings);
  settingsRef.current = settings;
  const [status, setStatus] = R.useState('idle');
  const cwdProbe = R.useRef(null);
  const canProbe = followCwd && focused && connected && status === 'open' && activeSession?.execEnabled === true && Boolean(activeSession?.hostId) && !activeSession?.temporary;
  const probeEnabled = R.useRef(false); probeEnabled.current = canProbe;
  const [frame, setFrame] = R.useState(() => cache.screen?.snapshot({ fixedCells: true }));
  const [error, setError] = R.useState('');
  const writer = R.useRef(null);
  const screenRef = R.useRef(null);
  const inputRef = R.useRef(null);
  const composing = R.useRef(false);
  const compositionCancel = R.useRef(false);
  const committed = R.useRef('');
  const pendingCommit = R.useRef(null);
  const [preedit, setPreedit] = R.useState('');
  const cancelPendingCommit = () => {
    if (pendingCommit.current) { clearTimeout(pendingCommit.current); pendingCommit.current = null; }
  };
  R.useEffect(() => () => {
    if (pendingCommit.current) { clearTimeout(pendingCommit.current); pendingCommit.current = null; }
  }, []);
  const gridRef = R.useRef(null);
  const probeRef = R.useRef(null);
  const commandRef = R.useRef(null);
  const onShellExitRef = R.useRef(onShellExit); onShellExitRef.current = onShellExit;
  const onCwdRef = R.useRef(onCwd); onCwdRef.current = onCwd;
  const onTerminalReadyRef = R.useRef(onTerminalReady); onTerminalReadyRef.current = onTerminalReady;
  const [openFailed, setOpenFailed] = R.useState(false);
  const [retryNonce, setRetryNonce] = R.useState(0);
  const findRef = R.useRef(null);
  const focusFind = R.useRef(false);
  const search = R.useMemo(createTerminalSearch, [cache]);
  const selectionHold = R.useRef({ screen: cache.screen, dragging: false, dirty: false });
  const paint = R.useCallback((direction = null) => {
    const em = cache.screen;
    if (!em) { setFrame(null); return; }
    const hold = selectionHold.current;
    if (hold.screen === em && direction === null && (hold.dragging || terminalSelectionText(gridRef.current))) {
      hold.dirty = true; return;
    }
    selectionHold.current = { screen: em, dragging: false, dirty: false };
    const find = cache.find ||= { open: false, query: '', matchCase: false, whole: false };
    const results = search(em, find, direction);
    find.hit = results.hit;
    setFrame({ ...em.snapshot({ fixedCells: true }), results,
      unread: em.unreadLines, offset: em.scrollOffset, top: em.firstVisibleRow });
  }, [cache, search]);

  R.useLayoutEffect(() => {
    setError(''); paint(); setOpenFailed(false);
    if (!connected) { setStatus('idle'); return; }
    setStatus('connecting');
    let disposed = false;
    let source;
    let resizeObserver;
    let resizeTimer;
    const values = settingsRef.current || {};
    const channel = terminalChannel(cache, sessionId, () => {
      const size = terminalSize(gridRef.current, probeRef.current) || { cols: 80, rows: 24 };
      return api('/terminal/create', { method: 'POST', body: { sessionId, ...size, encoding: values['terminal.encoding'] || 'utf-8', term: values['terminal.term'] || 'xterm-256color', backspace: values['terminal.backspaceSend'] === 'ascii' ? 'ascii' : 'del' } });
    });
    channel.cursorShape ??= normalizeCursorShape(values['terminal.cursorStyle']);
    // Reuse this profile when a pane remounts; only a new PTY adopts updated bindings.
    channel.inputSettings ??= Object.fromEntries([
      'terminal.rightClickAction', 'terminal.openLinks', 'terminal.shortcuts', 'terminal.optionAsAlt',
      'terminal.backspaceSend', 'terminal.deleteSend',
    ].map(key => [key, values[key]]));
    const current = () => !disposed && cache.channel === channel;
    const stateChanged = () => onTerminalReadyRef.current?.({ terminalId:channel.terminalId, paneId, sessionId });
    const interrupt = () => {
      channel.shellReady = false;
      channel.commandEpoch = (channel.commandEpoch || 0) + 1;
      stateChanged();
    };
    const stop = () => {
      disposed = true; writer.current = null;
      cwdProbe.current?.stop(); cwdProbe.current = null;
      channel.notifyCwd = null;
      clearTimeout(resizeTimer); resizeObserver?.disconnect(); source?.close();
    };
    const finish = message => {
      if (!current()) return;
      stop();
      channel.ended = message;
      interrupt();
      setStatus('closed'); setError(message); paint();
    };
    const closeWithReason = (reason, data) => {
      if (reason === 'channel-open-failed') {
        // The SSH server refused this pane's extra channel (for example MaxSessions).
        // Keep the pane and the original shells; only this new channel failed.
        channel.openFailed = true;
        setOpenFailed(true);
        finish({ kind: 'channel-open-failed', detail: data?.message });
      } else finish({ kind: reason === 'connection-lost' || reason === 'keepalive-timeout' ? 'disconnected' : 'ended' });
    };
    const requestFailed = err => {
      if (['TERMINAL_CLOSED', 'TERMINAL_NOT_FOUND', 'NOT_CONNECTED'].includes(err?.code)) finish({ kind: 'ended' });
      else setError(err?.message || String(err));
    };
    const init = async () => {
      try {
        if (channel.ended) return finish(channel.ended);
        const term = channel.terminalId
          ? await api('/terminal/snapshot?id=' + encodeURIComponent(channel.terminalId))
          : (await channel.pending).terminal;
        if (!current()) return;
        if (term.sessionId !== sessionId) return finish({ kind: 'ended' });
        if (term.state !== 'open') return closeWithReason(term.reason || 'closed', { message: term.message });
        const id = term.terminalId;
        channel.terminalId = id;
        channel.encoding = term.encoding || values['terminal.encoding'] || 'utf-8';
        channel.notifyCwd = path => {
          if (!current() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return;
          channel.oscCwd = true; cwdProbe.current?.cancel(); cache.cwd = path;
          try { onCwdRef.current?.(path); } catch {}
        };
        const em = channel.emulator ??= createEmulator({ cols: term.cols, rows: term.rows, scrollback: 4000, onCwd: path => channel.notifyCwd?.(path) });
        cwdProbe.current = createCwdProbe({ api, sessionId, terminalId: id, cache, channel,
          enabled: () => current() && probeEnabled.current && Boolean(writer.current),
          onCwd: path => { try { onCwdRef.current?.(path); } catch {} } });
        em.resize(term.cols, term.rows, { reflow: true });
        const url = '/shelldock/api/terminal/stream?id=' + encodeURIComponent(id);
        source = new EventSource(url, { withCredentials: true });
        let resizing = false;
        const fit = async () => {
          if (!current() || !writer.current || resizing) return;
          const size = terminalSize(gridRef.current, probeRef.current);
          if (!size || (size.cols === em.cols && size.rows === em.rows)) return;
          resizing = true;
          try {
            await api('/terminal/resize', { method: 'POST', body: { terminalId: id, ...size } });
            if (!current()) return;
            em.resize(size.cols, size.rows, { reflow: true }); paint();
          } catch (err) { if (current()) requestFailed(err); return; }
          finally { resizing = false; }
          // Another drag may have finished while this request was in flight.
          fit();
        };
        const scheduleFit = () => {
          clearTimeout(resizeTimer); resizeTimer = setTimeout(fit, 160);
        };
        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(scheduleFit);
          resizeObserver.observe(gridRef.current);
          resizeObserver.observe(probeRef.current);
        }
        let exited = false;
        const activateWriter = () => {
          if (exited || writer.current || source.readyState !== EventSource.OPEN) return;
          const send = terminalWriter(api, id, () => current() && writer.current === send && source.readyState === EventSource.OPEN, requestFailed, channel);
          writer.current = send;
          setStatus('open'); setError(''); scheduleFit();
        };
        const startLogin = () => {
          if (!channel.shellReady || !writer.current || exited || !current()) return;
          const send = writer.current;
          void runLoginOnce({ api, state:activeSession.loginState || (channel.loginState ||= {}), sessionId, paneId,
            loginPaneId:activeSession.loginPaneId || 'primary', commandId:activeSession.loginCommandId, write:send,
            isCurrent:() => current() && writer.current === send && source.readyState === EventSource.OPEN, notify });
        };
        source.addEventListener('ready', event => {
          if (!current()) return;
          let detail; try { detail = JSON.parse(event.data); } catch { return; }
          if (detail.terminalId !== id) return;
          channel.shellReady = true;
          activateWriter(); startLogin();
          stateChanged();
        });
        // Includes application commands routed to this PTY even with echo off.
        source.addEventListener('submitted', () => { if (current()) cwdProbe.current?.trigger('submit'); });
        source.addEventListener('output', event => {
          if (!current()) return;
          try {
            const output = JSON.parse(event.data);
            if (output.terminalId !== id) return;
            const response = applyTerminalOutput(cache, channel, output);
            paint();
            activateWriter();
            if (response) writer.current?.(response);
            startLogin();
            if (!output.replay && output.data) cwdProbe.current?.trigger('output');
          } catch (err) { finish({ kind: 'render-failed', detail: err?.message || String(err) }); }
        });
        source.addEventListener('exit', event => {
          if (!current()) return;
          exited = true; writer.current = null;
          interrupt();
          let code; try { code = JSON.parse(event.data).code; } catch {}
          notify?.(code == null ? t("远程 Shell 已退出") : t("远程 Shell 已退出（退出码 {0}）", code), 'info');
          setStatus('closed'); setError({ kind: 'exited' });
          try { onShellExitRef.current?.({ terminalId: id, code }); } catch {}
        });
        source.addEventListener('closed', event => {
          let frame; try { frame = JSON.parse(event.data) || {}; } catch (ignored) { frame = {}; }
          closeWithReason(frame.reason, frame);
        });
        source.addEventListener('error', () => {
          if (!current()) return;
          writer.current = null;
          if (source.readyState === EventSource.CLOSED || exited) return finish({ kind: 'interrupted' });
          interrupt();
          setStatus('reconnecting'); setError({ kind: 'reconnecting' });
        });
      } catch (err) { finish({ kind: 'open-failed', detail: err?.message || String(err) }); }
    };
    init();
    // The tab still owns its shell; only tear down this pane's subscriptions.
    return stop;
  }, [api, cache, connected, sessionId, paint, notify, retryNonce]);

  R.useLayoutEffect(() => {
    if (canProbe) cwdProbe.current?.trigger('focus');
    else cwdProbe.current?.cancel();
    return () => cwdProbe.current?.cancel();
  }, [canProbe, sessionId, cache]);

  const sendInput = R.useCallback((data, paste = false, guard) => {
    if (!writer.current || !data) return;
    const em = cache.channel.emulator;
    if (!em.alternate) {
      const scrolled = em.scrollOffset;
      em.scrollToBottom();
      if (scrolled) paint();
    }
    return writer.current(paste && em.bracketedPasteMode ? '\x1b[200~' + data + '\x1b[201~' : data, guard);
  }, [cache, paint]);

  const selectedText = () => terminalSelectionText(gridRef.current);
  const clearSelection = () => {
    if (selectedText()) window.getSelection()?.removeAllRanges();
    selectionHold.current.dragging = false;
    paint(); focusTerminal();
  };
  const copySelection = async (selection = selectedText()) => {
    if (!selection) return;
    try { await navigator.clipboard.writeText(selection); notify?.(t("已复制终端选中的文本"), 'info'); }
    catch { notify?.(t("复制失败：浏览器未授予剪贴板权限"), 'error'); }
  };
  const pasteClipboard = async () => {
    const send = writer.current;
    if (!send) return;
    try {
      const text = await navigator.clipboard.readText();
      if (writer.current === send) pasteToShell(text);
    } catch { notify?.(t("粘贴失败：浏览器未授予剪贴板读取权限，请使用 Ctrl+V"), 'error'); }
  };

  const onKeyDown = event => {
    if (event.keyCode === 229 || event.isComposing || event.nativeEvent?.isComposing) {
      // The IME owns Escape while composing. Remember the cancel so a browser that
      // reports the abandoned preedit as compositionend data cannot commit it.
      if (event.key === 'Escape') compositionCancel.current = true;
      return;
    }
    if (composing.current) {
      // A composition that vanished without compositionend (IME switch, focus
      // loss) must neither swallow later keys nor leave its text in capture.
      composing.current = false; compositionCancel.current = false; committed.current = '';
      cancelPendingCommit();
      if (inputRef.current) inputRef.current.value = '';
      setPreedit('');
    }
    const input = cache.channel?.inputSettings || {};
    const bindings = input['terminal.shortcuts'];
    const key = event.key;
    if (matchesShortcut('copy', event, bindings)) { event.preventDefault(); copySelection(); return; }
    if (matchesShortcut('paste', event, bindings)) { event.preventDefault(); if (writer.current) pasteClipboard(); return; }
    if (key === 'Escape' && selectedText()) { event.preventDefault(); clearSelection(); return; }
    if (zoom.change(event)) return;
    if (!writer.current) return;
    // With no command bar F6 moves to the log, where Tab must be able to leave capture.
    if (event.target === screenRef.current && key === 'Tab') return;
    if (key === 'F6' && !event.ctrlKey && !event.altKey && !event.shiftKey) { event.preventDefault(); (commandRef.current || screenRef.current)?.focus(); return; }
    if (event.metaKey) return;
    if (event.ctrlKey && !event.altKey && !event.shiftKey && key?.toLowerCase() === 'v') return; // native paste -> onPaste
    const mapped = mapTerminalKey(event, input);
    let stroke = event;
    if (mapped === null && event.altKey && !event.ctrlKey && shortcutPlatform() === 'mac') {
      if (input['terminal.optionAsAlt'] && /^Key[A-Z]$/.test(event.code)) {
        const letter = event.code.slice(-1);
        stroke = { key: event.shiftKey ? letter : letter.toLowerCase(), altKey: true };
      } else if (!input['terminal.optionAsAlt'] && Array.from(key || '').length === 1) stroke = { key };
    }
    const sequence = mapped ?? encodeKey(stroke, { applicationCursor: cache.channel.emulator.applicationCursor });
    if (sequence) { event.preventDefault(); if (selectedText()) clearSelection(); sendInput(sequence); }
  };
  const onPaste = event => {
    event.preventDefault();
    pasteToShell(event.clipboardData?.getData('text'));
  };
  const clearCapture = event => { if (event.currentTarget) event.currentTarget.value = ''; };
  const onCompositionStart = event => {
    cancelPendingCommit();
    composing.current = true; compositionCancel.current = false; committed.current = '';
    clearCapture(event); setPreedit(event.data || '');
  };
  const onCompositionUpdate = event => {
    // A candidate window closed with Escape may still continue composing.
    if (event.data) compositionCancel.current = false;
    setPreedit(event.data || '');
  };
  const onCompositionEnd = event => {
    const cancelled = compositionCancel.current; const data = event.data || '';
    composing.current = false; compositionCancel.current = false;
    clearCapture(event); setPreedit('');
    if (cancelled || !data) return;
    committed.current = data;
    // Blur while composing reports the draft as compositionend data BEFORE the
    // blur event. Defer one task so a focus loss can still cancel that draft;
    // a real commit (Enter, candidate, insertText) stays in the same field.
    cancelPendingCommit();
    pendingCommit.current = setTimeout(() => {
      pendingCommit.current = null;
      if (committed.current === data) committed.current = '';
      sendInput(data);
    }, 0);
  };
  const onInput = event => {
    const native = event.nativeEvent;
    if (native?.inputType === 'insertFromDrop') { clearCapture(event); return; }
    if (composing.current || native?.isComposing) return;
    const value = event.currentTarget.value;
    if (!value) return;
    clearCapture(event);
    // Browsers that fire input after compositionend must not commit twice;
    // a fallback insert without composition (voice input, etc.) still sends.
    if (committed.current === value) { committed.current = ''; return; }
    sendInput(value);
  };
  const onBlur = () => {
    cancelPendingCommit();
    composing.current = false; compositionCancel.current = false; committed.current = '';
    if (inputRef.current) inputRef.current.value = '';
    setPreedit('');
  };
  const hasScreen = Boolean(connected || frame);
  const active = connected && status === 'open';
  R.useLayoutEffect(() => {
    if (active && inputRef.current) onInputReady?.(inputRef.current);
  }, [active, onInputReady]);
  const find = cache.find;
  const changeFind = patch => {
    Object.assign(cache.find, patch, { hit: null });
    paint(0);
  };
  const focusTerminal = () => (inputRef.current || screenRef.current)?.focus({ preventScroll: true });
  const closeFind = () => {
    cache.find.open = false;
    paint(); focusTerminal();
  };
  const openFind = () => {
    if (!cache.screen || !cache.find) return;
    focusFind.current = true;
    const selected = !cache.find.open && selectedText();
    if (selected) changeFind({ open: true, query: selected.split(/\r?\n/)[0].slice(0, 512) });
    else {
      const reopen = !cache.find.open;
      cache.find.open = true;
      paint(reopen ? 0 : null);
    }
  };
  R.useLayoutEffect(() => {
    // Registered on this pane only, and removed when switching tabs or reconnecting.
    cache.controls = { openFind, closeFind, step: paint, active, escape: () => sendInput('\x1b') };
    if (focusFind.current && findRef.current) {
      focusFind.current = false;
      findRef.current.focus({ preventScroll: true }); findRef.current.select();
    }
    return () => { delete cache.controls; };
  });
  R.useLayoutEffect(() => {
    // A disconnected grid may have native overflow in addition to VT scrollback.
    if (active || !frame?.results?.hit) return;
    const cell = gridRef.current?.querySelector('[data-hit=current]');
    cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active, frame?.results?.hit?.row, frame?.results?.hit?.start]);
  const returnToLive = () => {
    cache.screen?.scrollToBottom(); paint(); focusTerminal();
  };
  const findButton = (label, symbol, onClick, options) => h('button', {
    type: 'button', title: label, 'aria-label': label, onClick, ...options,
  }, symbol);
  const results = frame?.results;
  const findBar = find?.open && results && h('div', {
    className: 'xd-find', role: 'search', 'aria-label': t('查找终端输出'),
    'data-low': results.hit && results.hit.row >= frame.top && results.hit.row < frame.top + 3 ? 'true' : undefined,
    onKeyDown: event => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.target !== findRef.current) return;
      event.preventDefault(); event.stopPropagation(); paint(event.shiftKey ? 1 : -1);
    },
  },
  h('input', { ref: findRef, type: 'text', autoComplete: 'off', spellCheck: false, maxLength: 512,
    placeholder: t('查找终端输出'), 'aria-label': t('查找终端输出'), value: find.query,
    onChange: event => changeFind({ query: event.target.value }) }),
  h('span', { className: 'xd-find-count', role: 'status', 'aria-live': 'polite' }, results.current + ' / ' + results.total),
  findButton(t('区分大小写'), 'Aa', () => changeFind({ matchCase: !find.matchCase }), { 'aria-pressed': find.matchCase }),
  findButton(t('全词匹配'), t('全词'), () => changeFind({ whole: !find.whole }), { 'aria-pressed': find.whole }),
  findButton(t('更早的匹配 (Enter / F3)'), '↑', () => paint(-1), { disabled: !results.total }),
  findButton(t('更新的匹配 (Shift+Enter / Shift+F3)'), '↓', () => paint(1), { disabled: !results.total }),
  findButton(t('完成查找 (Esc)'), '×', closeFind));
  // A read-only screen can be taller/wider than the pane after a split or a
  // resize. Keep its last lines reachable without resizing a dead PTY.
  R.useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!active && grid) grid.scrollTop = grid.scrollHeight;
  }, [active, hasScreen]);
  const focusInput = () => { if (!selectedText()) inputRef.current?.focus({ preventScroll: true }); };
  const [selection, setSelection] = R.useState('');
  R.useEffect(() => {
    setSelection('');
    const change = () => {
      const text = selectedText();
      setSelection(text);
      if (!text && !selectionHold.current.dragging && selectionHold.current.dirty) paint();
    };
    document.addEventListener('selectionchange', change);
    return () => document.removeEventListener('selectionchange', change);
  }, [cache, sessionId, paint]);
  const onSelectionDrag = dragging => {
    selectionHold.current.dragging = dragging;
    if (!dragging && !selectedText() && selectionHold.current.dirty) paint();
  };
  const locateSelection = text => { if (text && onLocatePath) onLocatePath(text); };
  const mouse = useTerminalMouse({ h, R, cache, settings: { ...settings, ...cache.channel?.inputSettings },
    screenRef, gridRef, probeRef, writer, paint, sendInput, copySelection, pasteClipboard, selectedText,
    focusInput, active, hasScreen, notify, openFind, onLocatePath, onSaveSelection, onSelectionDrag,
    canHitTest: () => !selectionHold.current.dirty,
    onBeforeScroll: () => { if (selectedText()) clearSelection(); },
  });
  const sessionStatus = activeSession?.status;
  const commandId = 'sd-command-input' + (secondary ? '-secondary' : '') + (commandIdSuffix ? '-' + commandIdSuffix : '');
  const name = activeSession?.customName || activeSession?.title || activeSession?.address || t('远端主机');
  const address = activeSession?.address;
  const port = activeSession?.port;
  const remote = port && Number(port) !== 22 && address
    ? (address.includes(':') && !address.startsWith('[') ? '[' + address + ']' : address) + ':' + port : address;
  const endpoint = activeSession?.quickTarget || (remote && activeSession.username ? activeSession.username + '@' + remote : remote);
  const identity = endpoint && endpoint !== name ? name + ' · ' + endpoint : name;
  const role = secondary ? 'secondary' : 'primary';
  const paneLabel = secondary ? t('对比终端') : t('分屏 {0}', paneNumber);
  const destination = t('发送至 {0}', [identity, environment || t('未标记环境'), paneLabel].join(' · '));
  const target = active && focused ? { writer: writer.current, terminalId: cache.channel?.terminalId,
    sessionId, hostId: activeSession?.hostId, paneId, destination, role } : null;
  const { preview, review } = useInputReview({ h, R, target, writer, notify });
  const pasteToShell = text => review(text, 'shell', (value, guard) => {
    if (selectedText()) clearSelection();
    sendInput(cache.channel.emulator.bracketedPasteMode ? value : value.replace(/\n/g, '\r'), true, guard);
    focusTerminal();
  }, focusTerminal);
  const showCommandBar = commandEnabled && settings?.['terminal.commandBar'] !== false;
  R.useLayoutEffect(() => {
    if (!showCommandBar && !secondary) applyCommandInsert(cache, commandInsert, commandRef.current);
  }, [cache, showCommandBar, secondary, commandInsert?.nonce]);
  const commandBar = show => show && showCommandBar && h(CommandBar, {
    h, R, api, cache, commandId, commandRef, active, destination, review, focusTerminal, sendInput,
    onSensitiveChange:() => onTerminalReadyRef.current?.({ terminalId:cache.channel?.terminalId, paneId, sessionId }),
    sessionId, paneId, hostId: activeSession?.hostId, notify, split: onSplit, commandInsert: secondary ? null : commandInsert,
    historyEnabled: settings?.['terminal.showHistory'] !== false,
  });
  if (!activeSession || sessionStatus === 'empty') {
    return h('div', { className: 'xd-term xd-term-idle' },
      h('div', { className: 'sd-screen', role: 'log', 'aria-label': t("终端状态"), tabIndex: 0 },
        h('div', { className: 'sd-screen-hint' }, h('span', { className: 'sd-screen-prompt' }, 'shelldock:~$ '), t("从服务器列表选择主机，或打开命令面板搜索。"))),
      commandBar(Boolean(commandInsert?.text) && commandEnabled));
  }
  const retry = connected ? (openFailed ? false : status === 'closed' || status === 'reconnecting') : ['failed', 'disconnected'].includes(sessionStatus);
  const message = connected ? terminalMessage(error) : sessionStatus === 'failed' ? t("连接失败：{0}", hostMessage(activeSession.rawError) || activeSession.error || t("请检查主机设置。"))
    : sessionStatus === 'disconnected' ? t("SSH 连接已断开。") : t("正在验证主机并建立 SSH 会话…");
  const cursorShape = mouse.cursorShape || cache.channel?.cursorShape || 'block';
  // Never show a previous shell's prompt as the input target of a new one.
  const visible = active && cache.screen !== cache.channel?.emulator ? null : frame;
  const cursor = visible?.cursor;
  const inView = cursor && cursor.y < visible.rows;
  const position = inView ? { left: cursor.x + 'ch', top: 'calc(' + cursor.y + ' * var(--xd-line-height))' } : undefined;
  return h('div', { className: 'xd-term',
    onDragOver: event => { event.preventDefault(); event.stopPropagation(); if (event.dataTransfer) event.dataTransfer.dropEffect = active && acceptsPathDrag(event, sessionId, paneId) ? 'copy' : 'none'; },
    onDrop: event => {
      const text = takePathDrop(event, sessionId, paneId);
      if (!active || !text) return;
      insertPaneDraft(cache, text, commandRef.current);
      if (!showCommandBar) notify?.(t('路径已放入此分屏草稿；打开命令栏可查看。'), 'info');
    } },
    h('div', { className: 'xd-compare-identity', title: identity },
      h('span', null, secondary ? t('对比终端') : t('主终端')),
      environment && h('span', { className: 'qh-env', 'data-env': environmentKey }, environment),
      h('strong', null, name),
      endpoint && endpoint !== name ? h('span', null, endpoint) : null),
    hasScreen ? h('div', { className: 'xd-term-screen sd-screen', ref: screenRef, role: 'log', 'aria-label': t("交互式终端输出"), 'data-cursor-shape': cursorShape, 'data-follow-appearance': settings?.['terminal.followAppearance'] === true, tabIndex: active ? -1 : 0, onKeyDown, ...mouse.screenProps, style: { ...display, cursor: 'text', userSelect: 'text' } },
      h('div', { className: 'xd-term-lines', ref: gridRef, style: active ? undefined : { overflow: 'auto', overscrollBehavior: 'contain' } },
        h('span', { className: 'xd-term-probe', ref: probeRef, 'aria-hidden': true }),
        visible ? visible.lines.map((line, i) => h('div', { key: i, className: 'xd-term-line' }, renderSpans(h, highlightSpans(line.spans, results?.visible?.[i]))))
          : h('div', { className: 'xd-term-wait' }, active ? t("正在等待远端 Shell 输出…") : retry ? t("终端未打开。") : t("正在打开交互式终端…")),
        active && h('div', { className: 'xd-term-anchor', style: position },
          inView && cursor.visible ? h('span', { className: 'xd-term-cursor', 'aria-hidden': true }) : null,
          preedit ? h('span', { className: 'xd-term-preedit', 'aria-hidden': true, 'data-testid': 'terminal-preedit' }, preedit) : null,
          h('textarea', { ref: inputRef, className: 'xd-term-capture', 'aria-label': t("终端键盘输入，焦点在此处输入命令；按 F6 离开终端，下一项为命令输入框"), title: t("终端键盘捕获 · F6 移至命令输入框"), autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, onPaste, onCompositionStart, onCompositionUpdate, onCompositionEnd, onChange: onInput, onBlur, rows: 1 }))))
      : h('div', { className: 'sd-screen', style: sessionStatus === 'connecting' ? display : undefined },
        h('div', { className: 'xd-term-placeholder', style: sessionStatus === 'connecting' ? { font: 'inherit', color: 'inherit' } : undefined },
          h('div', { className: 'xd-term-title' }, activeSession.title), !retry && message)),
    mouse.menu,
    selection && h('div', { className: 'xd-selection-tools', role: 'group', 'aria-label': t('终端选区'),
      onMouseDown:event => event.preventDefault() },
      h('span', { className: 'xd-selection-hint' }, t('选区已固定，后台继续接收输出')),
      h('button', { type:'button', className:'sd-btn', onClick:() => copySelection(selection) }, t('复制')),
      h('button', { type:'button', className:'sd-btn', onClick:clearSelection, title:t('清除选区并继续显示（Esc）') }, t('继续显示')),
      onLocatePath && h('button', { type:'button', className:'sd-btn', onClick:() => locateSelection(selection) }, t('在文件中定位')),
      onSaveSelection && h('button', { type:'button', className:'sd-btn', title:t('追加到本机共享草稿，不发送。请勿转存凭据。'), onClick:() => onSaveSelection(selection) }, t('转存到命令草稿'))),
    message && (hasScreen || retry || openFailed) ? h('div', { className: 'xd-term-status', role: 'status' },
      h('span', null, message),
      retry && onReconnect && (activeSession.hostId || activeSession.quickTarget) ? h('button', { type: 'button', className: 'sd-btn', onClick: () => onReconnect(activeSession) }, t("重新连接")) : null,
      openFailed && connected ? h('button', { type: 'button', className: 'sd-btn', 'data-action': 'retry-pane', onClick: () => { setOpenFailed(false); setError(''); setStatus('connecting'); paint(); setRetryNonce(n => n + 1); } }, t("重试打开分屏")) : null) : null,
    hasScreen && findBar,
    visible?.offset > 0 && h('button', { type: 'button', className: 'xd-follow', onClick: returnToLive,
      'aria-label': t('回到底部'), title: t('回到底部') },
      '↓ ', visible.unread ? t('{0} 行新输出', visible.unread) : t('回到底部')),
    commandBar(true), preview);
}
