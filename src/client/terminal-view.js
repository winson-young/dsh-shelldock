/** Interactive SSH terminal panel: POST input + SSE output, reuses a lightweight VT emulator bundled by ext.js. */
import { createEmulator, encodeKey } from './terminal-core.js';
import { createTerminalSearch, highlightSpans } from './terminal-search.js';
import { hostMessage, t } from './i18n.js';

const ANSI_COLORS = { black: '#1b222a', red: '#ff6b6b', green: '#7ee787', yellow: '#f2cc60', blue: '#79c0ff', magenta: '#d2a8ff', cyan: '#56d4dd', white: '#d7e3ea' };
// Only the eight named ANSI colors follow the palette. Explicit RGB and indexed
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
  if (span.bold) style.fontWeight = 600;
  if (span.dim) style.opacity = 0.62;
  if (span.italic) style.fontStyle = 'italic';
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
    if (span.cellWidth) style.width = span.cellWidth + 'ch';
    return h('span', { key, style, 'data-hit': span.highlight, className: span.cellWidth ? 'xd-term-cell' : undefined }, span.text);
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
export function terminalWriter(api, terminalId, isCurrent, onError) {
  let pending = Promise.resolve();
  return data => {
    if (!data || !isCurrent()) return;
    pending = pending.then(async () => {
      if (!isCurrent()) return;
      try { await api('/terminal/input', { method: 'POST', body: { terminalId, data } }); }
      catch (err) { if (isCurrent()) onError(err); }
    });
  };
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

export function TerminalPanel({ h, R, api, activeSession, secondary = false, settings, notify, onReconnect, commandInsert, commandEnabled = true, onShellExit, onCwd, screenCache, paneId = 'primary', commandIdSuffix = '', onTerminalReady, onInputReady }) {
  const sessionId = activeSession?.sessionId;
  const connected = Boolean(sessionId && activeSession.status === 'connected');
  const local = R.useRef({});
  const cache = screenCache || activeSession?.screenCache || local.current;
  const settingsRef = R.useRef(settings);
  settingsRef.current = settings;
  const [status, setStatus] = R.useState('idle');
  const [frame, setFrame] = R.useState(() => cache.screen?.snapshot({ fixedCells: true }));
  const [error, setError] = R.useState('');
  const [draft, setDraft] = R.useState('');
  const writer = R.useRef(null);
  const screenRef = R.useRef(null);
  const inputRef = R.useRef(null);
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
  const paint = R.useCallback((direction = null) => {
    const em = cache.screen;
    if (!em) { setFrame(null); return; }
    const find = cache.find ||= { open: false, query: '', matchCase: false, whole: false };
    const results = search(em, find, direction);
    find.hit = results.hit;
    setFrame({ ...em.snapshot({ fixedCells: true }), results,
      unread: em.unreadLines, offset: em.scrollOffset, top: em.firstVisibleRow });
  }, [cache, search]);

  R.useLayoutEffect(() => {
    setError(''); setDraft(''); paint(); setOpenFailed(false);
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
    const current = () => !disposed && cache.channel === channel;
    const stop = () => {
      disposed = true; writer.current = null;
      clearTimeout(resizeTimer); resizeObserver?.disconnect(); source?.close();
    };
    const finish = message => {
      if (!current()) return;
      stop();
      channel.ended = message;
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
        try { onTerminalReadyRef.current?.({ terminalId: id, paneId, sessionId }); } catch {}
        const em = channel.emulator ??= createEmulator({ cols: term.cols, rows: term.rows, scrollback: 4000, onCwd: path => { cache.cwd = path; try { onCwdRef.current?.(path); } catch {} } });
        em.resize(term.cols, term.rows);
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
            em.resize(size.cols, size.rows); paint();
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
        source.addEventListener('output', event => {
          if (!current()) return;
          try {
            const output = JSON.parse(event.data);
            if (output.terminalId !== id) return;
            const response = applyTerminalOutput(cache, channel, output);
            paint();
            if (!exited && !writer.current && source.readyState === EventSource.OPEN) {
              const send = terminalWriter(api, id, () => current() && writer.current === send && source.readyState === EventSource.OPEN, requestFailed);
              writer.current = send;
              setStatus('open'); setError(''); scheduleFit();
            }
            if (response) writer.current?.(response);
          } catch (err) { finish({ kind: 'render-failed', detail: err?.message || String(err) }); }
        });
        source.addEventListener('exit', event => {
          if (!current()) return;
          exited = true; writer.current = null;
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
          setStatus('reconnecting'); setError({ kind: 'reconnecting' });
        });
      } catch (err) { finish({ kind: 'open-failed', detail: err?.message || String(err) }); }
    };
    init();
    // The tab still owns its shell; only tear down this pane's subscriptions.
    return stop;
  }, [api, cache, connected, sessionId, paint, notify, retryNonce]);

  const sendInput = R.useCallback((data, paste = false) => {
    if (!writer.current || !data) return;
    const em = cache.channel.emulator;
    if (!em.alternate) {
      const scrolled = em.scrollOffset;
      em.scrollToBottom();
      if (scrolled) paint();
    }
    writer.current(paste && em.bracketedPasteMode ? '\x1b[200~' + data + '\x1b[201~' : data);
  }, [cache, paint]);

  const selectedText = () => {
    const sel = window.getSelection?.();
    const root = screenRef.current;
    return root?.contains(sel?.anchorNode) && root.contains(sel?.focusNode) ? sel.toString() : '';
  };
  const copySelection = async () => {
    const selection = selectedText();
    if (!selection) return;
    try { await navigator.clipboard.writeText(selection); notify?.(t("已复制终端选中的文本"), 'info'); }
    catch { notify?.(t("复制失败：浏览器未授予剪贴板权限"), 'error'); }
  };
  const pasteClipboard = async () => {
    const send = writer.current;
    if (!send) return;
    try {
      const text = await navigator.clipboard.readText();
      if (writer.current === send) sendInput(text, true);
    } catch { notify?.(t("粘贴失败：浏览器未授予剪贴板读取权限，请使用 Ctrl+V"), 'error'); }
  };

  const onKeyDown = event => {
    const key = event.key;
    const lower = typeof key === 'string' ? key.toLowerCase() : '';
    if (event.ctrlKey && event.shiftKey && !event.altKey && lower === 'c') { event.preventDefault(); copySelection(); return; }
    if (!writer.current) return;
    // F6 leaves terminal capture. Tab stays with the remote shell for completion.
    if (key === 'F6' && !event.ctrlKey && !event.altKey && !event.shiftKey) { event.preventDefault(); commandRef.current?.focus(); return; }
    if (event.ctrlKey && event.shiftKey && !event.altKey && lower === 'v') { event.preventDefault(); pasteClipboard(); return; }
    if (event.keyCode === 229 || event.isComposing || event.nativeEvent?.isComposing || event.metaKey) return;
    if (event.ctrlKey && !event.altKey && !event.shiftKey && lower === 'v') return; // native paste -> onPaste
    const sequence = key === 'Backspace' && !event.ctrlKey && !event.altKey && settingsRef.current?.['terminal.backspaceSend'] === 'ascii'
      ? '\b' : encodeKey(event, { applicationCursor: cache.channel.emulator.applicationCursor });
    if (sequence) { event.preventDefault(); sendInput(sequence); }
  };
  const onPaste = event => {
    event.preventDefault();
    sendInput(event.clipboardData?.getData('text'), true);
  };
  const onMouseUp = () => { if (settingsRef.current?.['terminal.copyOnSelect']) copySelection(); };
  const onContextMenu = event => {
    if (!writer.current || settingsRef.current?.['terminal.rightClickPaste'] === false) return;
    event.preventDefault(); pasteClipboard();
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
  R.useEffect(() => {
    const root = screenRef.current;
    if (!root) return;
    // React delegates wheel events passively. Keep terminal scroll local to this pane.
    const wheel = event => {
      const em = cache.screen;
      if (!em || !event.deltaY || event.ctrlKey) return;
      const grid = gridRef.current;
      if (!writer.current && grid && (event.deltaY < 0 ? grid.scrollTop > 0 : grid.scrollTop + grid.clientHeight < grid.scrollHeight - 1)) return;
      event.preventDefault();
      const before = em.scrollOffset;
      if (em.scroll(event.deltaY > 0 ? -3 : 3) !== before) paint();
    };
    root.addEventListener('wheel', wheel, { passive: false });
    return () => root.removeEventListener('wheel', wheel);
  }, [cache, hasScreen, paint]);

  R.useEffect(() => {
    if (secondary || !commandEnabled || !commandInsert || !commandInsert.text) return;
    setDraft(commandInsert.text);
    // Remounting a pane must not replay an old command insertion’s focus change.
    if (cache.lastInsertNonce === commandInsert.nonce) return;
    const timer = setTimeout(() => {
      cache.lastInsertNonce = commandInsert.nonce;
      commandRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(timer);
  }, [cache, secondary, commandEnabled, commandInsert?.nonce]);

  const submitCommand = event => {
    event.preventDefault();
    if (!writer.current || !active) return;
    sendInput(draft + '\r'); setDraft('');
  };
  const focusInput = () => { if (!selectedText()) inputRef.current?.focus({ preventScroll: true }); };
  const sessionStatus = activeSession?.status;
  const commandId = 'sd-command-input' + (secondary ? '-secondary' : '') + (commandIdSuffix ? '-' + commandIdSuffix : '');
  const name = activeSession?.customName || activeSession?.title || activeSession?.address || t('远端主机');
  const address = activeSession?.address;
  const port = activeSession?.port;
  const remote = port && Number(port) !== 22 && address
    ? (address.includes(':') && !address.startsWith('[') ? '[' + address + ']' : address) + ':' + port : address;
  const endpoint = remote && activeSession.username ? activeSession.username + '@' + remote : remote;
  const identity = endpoint && endpoint !== name ? name + ' · ' + endpoint : name;
  const destination = active ? t('发送至 {0}', identity) : t('终端未就绪，命令栏只读，无法发送');
  const targetId = commandId + '-target';
  const commandBar = show => show ? h('form', { className: 'sd-command-bar xd-term-command', onSubmit: submitCommand },
    h('label', { htmlFor: commandId, className: 'sd-command-prompt', 'aria-label': t("命令输入提示符") }, '❯'),
    h('input', { ref: commandRef, id: commandId, className: 'sd-command-input', type: 'text',
      placeholder: active ? t('输入命令，Enter 发送') : destination,
      'aria-label': t('命令输入'), 'aria-describedby': targetId, title: active ? t('Enter 发送命令；点击终端直接交互') : destination,
      value: draft, onChange: event => setDraft(event.target.value), readOnly: !active, autoComplete: 'off', spellCheck: false }),
    h('span', { className: 'xd-command-target', title: destination },
      h('span', { id: targetId }, destination),
      h('span', { className: 'xd-command-short', 'aria-hidden': true }, active ? name : t('只读'))),
    h('button', { type: 'submit', className: 'sd-btn', title: destination, disabled: !active || !draft }, t('发送'))) : null;
  if (!activeSession || sessionStatus === 'empty') {
    return h('div', { className: 'xd-term xd-term-idle' },
      h('div', { className: 'sd-screen', role: 'log', 'aria-label': t("终端状态"), tabIndex: 0 },
        h('div', { className: 'sd-screen-hint' }, h('span', { className: 'sd-screen-prompt' }, 'shelldock:~$ '), t("从服务器列表选择主机，或按 Ctrl+Shift+K 搜索。"))),
      commandBar(Boolean(commandInsert?.text) && commandEnabled));
  }
  const retry = connected ? (openFailed ? false : status === 'closed' || status === 'reconnecting') : ['failed', 'disconnected'].includes(sessionStatus);
  const message = connected ? terminalMessage(error) : sessionStatus === 'failed' ? t("连接失败：{0}", hostMessage(activeSession.rawError) || activeSession.error || t("请检查主机设置。"))
    : sessionStatus === 'disconnected' ? t("SSH 连接已断开。") : t("正在验证主机并建立 SSH 会话…");
  const cursorShape = cache.channel?.cursorShape || 'block';
  // Never show a previous shell's prompt as the input target of a new one.
  const visible = active && cache.screen !== cache.channel?.emulator ? null : frame;
  const cursor = visible?.cursor;
  const inView = cursor && cursor.y < visible.rows;
  const position = inView ? { left: cursor.x + 'ch', top: 'calc(' + cursor.y + ' * var(--xd-line-height))' } : undefined;
  return h('div', { className: 'xd-term' },
    h('div', { className: 'xd-compare-identity', title: identity },
      h('span', null, secondary ? t('对比终端') : t('主终端')),
      h('strong', null, name),
      endpoint && endpoint !== name ? h('span', null, endpoint) : null),
    hasScreen ? h('div', { className: 'xd-term-screen sd-screen', ref: screenRef, role: 'log', 'aria-label': t("交互式终端输出"), 'data-cursor-shape': cursorShape, 'data-follow-appearance': settings?.['terminal.followAppearance'] === true, tabIndex: active ? -1 : 0, onKeyDown, onMouseUp, onContextMenu, onClick: focusInput, style: { cursor: 'text', userSelect: 'text' } },
      h('div', { className: 'xd-term-lines', ref: gridRef, style: active ? undefined : { overflow: 'auto', overscrollBehavior: 'contain' } },
        h('span', { className: 'xd-term-probe', ref: probeRef, 'aria-hidden': true }),
        visible ? visible.lines.map((line, i) => h('div', { key: i, className: 'xd-term-line' }, renderSpans(h, highlightSpans(line.spans, results?.visible?.[i]))))
          : h('div', { className: 'xd-term-wait' }, active ? t("正在等待远端 Shell 输出…") : retry ? t("终端未打开。") : t("正在打开交互式终端…")),
        active && h('div', { className: 'xd-term-anchor', style: position },
          inView && cursor.visible ? h('span', { className: 'xd-term-cursor', 'aria-hidden': true }) : null,
          h('textarea', { ref: inputRef, className: 'xd-term-capture', 'aria-label': t("终端键盘输入，焦点在此处输入命令；按 F6 离开终端，下一项为命令输入框"), title: t("终端键盘捕获 · F6 移至命令输入框"), autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, onPaste, onCompositionEnd: event => sendInput(event.data), onChange: () => {}, rows: 1 }))))
      : h('div', { className: 'sd-screen' }, h('div', { className: 'xd-term-placeholder' }, h('div', { className: 'xd-term-title' }, activeSession.title), !retry && message)),
    message && (hasScreen || retry || openFailed) ? h('div', { className: 'xd-term-status', role: 'status' },
      h('span', null, message),
      retry && onReconnect && activeSession.hostId ? h('button', { type: 'button', className: 'sd-btn', onClick: () => onReconnect(activeSession) }, t("重新连接")) : null,
      openFailed && connected ? h('button', { type: 'button', className: 'sd-btn', 'data-action': 'retry-pane', onClick: () => { setOpenFailed(false); setError(''); setStatus('connecting'); paint(); setRetryNonce(n => n + 1); } }, t("重试打开分屏")) : null) : null,
    hasScreen && findBar,
    visible?.offset > 0 && h('button', { type: 'button', className: 'xd-follow', onClick: returnToLive,
      'aria-label': t('回到底部'), title: t('回到底部') },
      '↓ ', visible.unread ? t('{0} 行新输出', visible.unread) : t('回到底部')),
    commandBar((active || Boolean(commandInsert?.text)) && commandEnabled));
}
