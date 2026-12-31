import { t } from './i18n.js';

// No OSC actions or file handlers. Even a syntactically valid path is copy-only.
export function terminalTarget({ text, offset } = {}) {
  if (!text || offset < 0 || offset >= text.length) return null;
  for (const token of text.matchAll(/"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'\x60<>\x00-\x1f]+/gu)) {
    if (offset < token.index || offset >= token.index + token[0].length) continue;
    const raw = token[0].replace(/^["'(\[{（【]+/u, '');
    const start = token.index + token[0].length - raw.length;
    let value = raw.replace(/["'.,;:!?。，；：！？）】]+$/u, '');
    for (const [open, close] of ['()', '[]', '{}']) {
      let extra = value.split(close).length - value.split(open).length;
      while (extra-- > 0 && value.endsWith(close)) value = value.slice(0, -1);
    }
    if (offset < start || offset >= start + value.length || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)) return null;
    if (/^https?:\/\/[^/\\\s]/i.test(value) && !/[\s\\]/u.test(value)) {
      try {
        const url = new URL(value);
        if (url.hostname && !url.username && !url.password) return { kind: 'url', value, href: url.href };
      } catch { /* Invalid host or port. */ }
      return null;
    }
    if (/^(?:\/(?!\/)|~\/|\.{1,2}[\\/]|[a-z]:[\\/]|\\\\|[\p{L}\p{N}_.-]+[\\/]).+/iu.test(value)) {
      return { kind: 'path', value };
    }
    return null;
  }
  return null;
}

// Coordinates are one-based. A legacy packet is bytes, not a Unicode string:
// mark it for the guarded raw-mouse writer rather than the shell text codec.
export function encodeMouse({ mode, encoding, charset, kind, button, x, y, altKey, ctrlKey }) {
  const release = kind === 'up', motion = kind === 'move';
  if (!mode || (mode === 9 && kind !== 'down')) return null;
  if (motion && mode !== 1003 && !(mode === 1002 && button !== 3)) return null;
  const modifiers = mode === 9 ? 0 : (altKey ? 8 : 0) + (ctrlKey ? 16 : 0);
  const code = (release && encoding !== 1006 ? 3 : button) + modifiers + (motion ? 32 : 0);
  if (encoding === 1006) return { data: `\x1b[<${code};${x};${y}${release ? 'm' : 'M'}` };
  if (encoding === 1015) return { data: `\x1b[${code + 32};${x};${y}M` };
  const utf8 = encoding === 1005;
  const limit = utf8 ? (charset === 'gb18030' ? 95 : 2015) : 223;
  if (x > limit || y > limit) return null;
  return { data: '\x1b[M' + String.fromCharCode(code + 32, x + 32, y + 32), raw: !utf8 };
}

function cellAt(event, em, grid, probe, clamp) {
  if (!grid || !probe || !em) return null;
  const box = grid.getBoundingClientRect(), cell = probe.getBoundingClientRect();
  if (!cell.width || !cell.height) return null;
  const x = Math.floor((event.clientX - box.left + grid.scrollLeft) * 100 / cell.width);
  const y = Math.floor((event.clientY - box.top + grid.scrollTop) / cell.height);
  if (!clamp && (x < 0 || x >= em.cols || y < 0 || y >= em.rows)) return null;
  return { x: Math.max(0, Math.min(x, em.cols - 1)), y: Math.max(0, Math.min(y, em.rows - 1)) };
}

function selectVisible(grid) {
  const lines = grid.querySelectorAll('.xd-term-line');
  const selection = window.getSelection();
  if (!selection || !lines.length) return;
  const range = document.createRange();
  range.setStartBefore(lines[0]); range.setEndAfter(lines[lines.length - 1]);
  selection.removeAllRanges(); selection.addRange(range);
}


// Clip an outside release to the pane where selection started.
export function terminalSelectionText(root, selection = globalThis.window?.getSelection?.()) {
  if (!root || !selection?.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode)) return '';
  if (root.contains(selection.focusNode)) return selection.toString();
  const source = selection.getRangeAt(0), parts = [];
  for (const line of root.querySelectorAll('.xd-term-line')) {
    if (!source.intersectsNode(line)) continue;
    const range = source.cloneRange(), bounds = line.ownerDocument.createRange();
    bounds.selectNodeContents(line);
    if (range.compareBoundaryPoints(0, bounds) < 0) range.setStart(bounds.startContainer, bounds.startOffset);
    if (range.compareBoundaryPoints(2, bounds) > 0) range.setEnd(bounds.endContainer, bounds.endOffset);
    parts.push(range.toString());
  }
  return parts.join('\n');
}

function MouseMenu({ h, R, state, close, items }) {
  const ref = R.useRef(null);
  R.useLayoutEffect(() => {
    const el = ref.current, pane = el.offsetParent;
    const box = pane.getBoundingClientRect();
    // Bound the menu to this pane, including when the workbench is scaled.
    const x = (state.x - box.left) * pane.offsetWidth / box.width;
    const y = (state.y - box.top) * pane.offsetHeight / box.height;
    el.style.left = Math.max(0, Math.min(x, pane.clientWidth - el.offsetWidth)) + 'px';
    el.style.top = Math.max(0, Math.min(y, pane.clientHeight - el.offsetHeight)) + 'px';
    (el.querySelector('button:enabled') || el).focus({ preventScroll: true });
    const outside = e => { if (!el.contains(e.target)) close(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('resize', close);
    };
  }, [state]);
  const keyDown = e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
    const buttons = [...ref.current.querySelectorAll('button:enabled')];
    const index = buttons.indexOf(e.target), n = buttons.length;
    if (!n) return;
    const next = { ArrowUp: (index + n - 1) % n, ArrowDown: (index + 1) % n, Home: 0, End: n - 1 }[e.key];
    if (next !== undefined) { e.preventDefault(); buttons[next].focus(); }
  };
  return h('div', { ref, tabIndex: -1, role: 'menu', className: 'xd-mouse-menu', 'aria-label': t('终端操作'),
    onKeyDown: keyDown, onMouseDown: e => e.preventDefault(), onContextMenu: e => e.preventDefault() },
  items.map(([label, action, disabled, title]) => h('button', { type: 'button', role: 'menuitem', key: label, disabled, title,
    onClick: () => { close(); action(); } }, label)));
}

export function useTerminalMouse({ h, R, cache, settings = {}, screenRef, gridRef, probeRef, writer, paint,
  sendInput, copySelection, pasteClipboard, selectedText, focusInput, active, hasScreen, notify, openFind, onLocatePath, onSaveSelection, onSelectionDrag, canHitTest = () => true, onBeforeScroll }) {
  const [popup, setPopup] = R.useState(null);
  const gesture = R.useRef({});
  const clearLink = () => {
    const root = screenRef.current;
    if (root?.dataset.link) { delete root.dataset.link; root.removeAttribute('title'); }
  };
  const channel = cache.channel;
  const copyOnSelect = settings['terminal.copyOnSelect'] === true;
  const links = settings['terminal.openLinks'] !== false;
  const lines = Math.max(1, Math.min(20, Math.trunc(Number(settings['terminal.wheelLines'] ?? 3)) || 3));
  const tracking = event => active && writer.current && !event.shiftKey && cache.channel === channel &&
    channel?.emulator === cache.screen && channel?.emulator?.mouseMode;
  const targetAt = event => {
    if (!canHitTest()) return null;
    const em = cache.screen;
    const cell = cellAt(event, em, gridRef.current, probeRef.current, false);
    const hit = cell && em.textAtCell(cell.x, cell.y);
    return hit && terminalTarget(hit);
  };
  const report = (event, kind, button) => {
    const em = channel.emulator;
    const cell = cellAt(event, em, gridRef.current, probeRef.current, true);
    if (!cell) return;
    const mode = em.mouseMode, encoding = em.mouseEncoding;
    const packet = encodeMouse({ mode, encoding, charset: channel.encoding, kind, button,
      x: cell.x + 1, y: cell.y + 1, altKey: event.altKey, ctrlKey: event.ctrlKey });
    if (!packet) return;
    const drag = gesture.current;
    if (kind === 'move' && drag.last === packet.data) return;
    drag.last = kind === 'move' ? packet.data : null;
    // Drop queued motion on mode changes; never type stale packets at the prompt.
    const guard = () => cache.channel === channel && em.mouseMode === mode && em.mouseEncoding === encoding;
    if (packet.raw) writer.current(packet.data, guard, true);
    else sendInput(packet.data, false, guard);
  };

  const endLocal = () => {
    if (!gesture.current.local) return;
    gesture.current.local = false;
    onSelectionDrag?.(false);
  };
  const mouseUp = event => {
    const drag = gesture.current;
    if (drag.owner) {
      if (drag.owner === writer.current && tracking(event)) report(event, 'up', event.button);
      drag.owner = null;
    } else if (event.button === 0 && drag.local) {
      drag.local = false;
      const selection = selectedText();
      if (copyOnSelect && selection) copySelection(selection);
      onSelectionDrag?.(false);
    }
  };
  const wheel = event => {
    const em = cache.screen, grid = gridRef.current;
    if (!em || !event.deltaY || event.ctrlKey) return;
    const up = event.deltaY < 0;
    if (!writer.current && grid && (up ? grid.scrollTop > 0 : grid.scrollTop + grid.clientHeight < grid.scrollHeight - 1)) return;
    event.preventDefault();
    if (tracking(event)) { report(event, 'wheel', up ? 64 : 65); return; }
    endLocal(); onBeforeScroll?.();
    const before = em.scrollOffset;
    if (em.scroll(up ? lines : -lines) !== before) paint();
  };
  // Wheel must be non-passive. Listen for releases outside this pane only for
  // a drag we started, without redirecting another pane’s click or selection.
  const handlers = R.useRef(null);
  handlers.current = { wheel, mouseUp, endLocal };
  R.useLayoutEffect(() => {
    const root = screenRef.current;
    if (!root) return;
    const scroll = e => handlers.current.wheel(e);
    const release = e => { if ((gesture.current.owner || gesture.current.local) && !root.contains(e.target)) handlers.current.mouseUp(e); };
    const cancel = () => { handlers.current.endLocal(); gesture.current = {}; };
    window.addEventListener('blur', cancel);
    root.addEventListener('wheel', scroll, { passive: false });
    document.addEventListener('mouseup', release, true);
    return () => {
      window.removeEventListener('blur', cancel);
      handlers.current.endLocal();
      root.removeEventListener('wheel', scroll);
      document.removeEventListener('mouseup', release, true);
      gesture.current = {};
    };
  }, [channel, hasScreen, active]);

  const screenProps = {
    onMouseDown(event) {
      endLocal();
      const app = Boolean(tracking(event));
      const local = !app && event.button === 0;
      gesture.current = { app, local, owner: app ? writer.current : null,
        context: !app && event.button === 2 ? { selection: selectedText(), channel, owner: writer.current } : null };
      if (local) {
        onSelectionDrag?.(true);
        // Shift-click otherwise extends the textarea caret instead of starting
        // a selection in the terminal output. Seed the browser drag at its hit.
        if (event.shiftKey) {
          const grid = gridRef.current, doc = grid?.ownerDocument;
          const range = doc?.caretRangeFromPoint?.(event.clientX, event.clientY);
          const selection = doc?.getSelection?.();
          if (range && selection && grid.contains(range.startContainer)) {
            range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
          }
        }
      }
      if (app || event.button === 2) event.preventDefault();
      if (!app || event.button > 2) return;
      if (selectedText()) window.getSelection()?.removeAllRanges();
      focusInput();
      report(event, 'down', event.button);
    },
    onMouseMove(event) {
      const drag = gesture.current;
      if (drag.local) { if (!event.buttons) endLocal(); else return; }
      const app = tracking(event);
      const root = screenRef.current;
      const target = !app && !event.buttons && (event.metaKey || event.ctrlKey) && links && targetAt(event);
      if (target?.href) { root.dataset.link = target.href; root.title = target.href; }
      else clearLink();
      if (!app || (event.buttons && drag.owner !== writer.current)) return;
      const button = event.buttons & 1 ? 0 : event.buttons & 4 ? 1 : event.buttons & 2 ? 2 : 3;
      if (app === 1003 || (app === 1002 && button !== 3)) report(event, 'move', button);
    },
    onMouseLeave: clearLink,
    onKeyUp(event) { if (!event.ctrlKey && !event.metaKey) clearLink(); },
    onMouseUp: mouseUp,
    onClick(event) {
      if (gesture.current.app || tracking(event)) return;
      if (links && (event.ctrlKey || event.metaKey) && !event.altKey && !selectedText()) {
        const target = targetAt(event);
        if (target?.href) {
          event.preventDefault();
          window.open(target.href, '_blank', 'noopener,noreferrer');
          return;
        }
      }
      focusInput();
    },
    onContextMenu(event) {
      event.preventDefault();
      if (tracking(event) || (gesture.current.app && !event.shiftKey)) return;
      const captured = gesture.current.context;
      gesture.current.context = null;
      if (captured && (captured.channel !== cache.channel || captured.owner !== writer.current)) return;
      const action = settings['terminal.rightClickAction'];
      if (action === 'ignore') return;
      const selection = captured?.selection || selectedText();
      if (action === 'copy' || (action === 'smart' && selection)) { if (selection) copySelection(selection); return; }
      // A saved paste policy must not turn a copy gesture into terminal input.
      if ((action === 'paste' && !selection) || action === 'smart') { if (active && writer.current) pasteClipboard(); return; }
      setPopup({ x: event.clientX, y: event.clientY, channel, owner: writer.current, selection, target: targetAt(event) });
    },
  };

  const close = restore => {
    setPopup(null);
    if (restore === true) { if (active && !selectedText()) focusInput(); else screenRef.current?.focus({ preventScroll: true }); }
  };
  let menu = null;
  if (popup && hasScreen && popup.channel === channel && popup.owner === writer.current) {
    const { selection, target } = popup;
    const copy = async value => {
      try { await navigator.clipboard.writeText(value); notify?.(t('已复制到剪贴板'), 'info'); }
      catch { notify?.(t('复制失败：浏览器未授予剪贴板权限'), 'error'); }
    };
    const all = () => {
      selectVisible(gridRef.current);
      if (copyOnSelect) copySelection();
    };
    const items = [
      [t('复制'), () => copy(selection), !selection],
      [t('粘贴'), () => { if (popup.owner === writer.current) pasteClipboard(); }, !active || !writer.current],
      [t('全选'), all, !cache.screen],
      [t('查找终端输出'), openFind, !cache.screen],
    ];
    if (target) items.push([target.href ? t('复制链接') : t('复制路径'), () => copy(target.value), false, target.value]);
    if (selection && onLocatePath) items.push([t('在文件中定位'), () => onLocatePath(selection)]);
    if (selection && onSaveSelection) items.push([t('转存到命令草稿'), () => onSaveSelection(selection)]);
    menu = h(MouseMenu, { h, R, state: popup, close, items });
  }
  return { screenProps, menu, cursorShape: active ? channel?.emulator?.cursorShape || '' : '' };
}
