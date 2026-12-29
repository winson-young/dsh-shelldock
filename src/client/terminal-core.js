// ShellDock terminal core: pure-JS VT/ANSI screen emulator and keyboard encoder.
// No DOM, React, Node built-ins or third-party dependencies; safe to bundle for the client.

const ESC = String.fromCharCode(0x1b);
const LF = String.fromCharCode(0x0a);

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_SCROLLBACK = 2000;
const MAX_DIM = 1000;
const MAX_SCROLLBACK = 100000;
const MAX_CSI_LENGTH = 512;
const MAX_OSC_LENGTH = 4096;
const MAX_TITLE_LENGTH = 1024;
const MAX_PARAM = 1000000;

// SGR 30-37 / 40-47 return these CSS colour names; brighter, 256-colour and truecolour values return #rrggbb.
const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const ANSI_HEX = [
  '#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff',
];
const CUBE_STEPS = [0, 95, 135, 175, 215, 255];

const DEFAULT_STYLE = Object.freeze({
  fg: null, bg: null, bold: false, dim: false, italic: false,
  underline: false, inverse: false, strike: false,
});
// Cells are treated as immutable: every write replaces the reference instead of mutating a cell.
// This lets every blank cell share one frozen object and every styled run share one frozen-ish pen object.
const BLANK_CELL = Object.freeze({ text: ' ', width: 1, style: DEFAULT_STYLE });

function parseDimension(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return n > MAX_DIM ? MAX_DIM : n;
}

function parseScrollback(value) {
  if (value === undefined || value === null) return DEFAULT_SCROLLBACK;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_SCROLLBACK;
  if (n < 0) return 0;
  return n > MAX_SCROLLBACK ? MAX_SCROLLBACK : n;
}

function rgbToHex(r, g, b) {
  const part = (v) => {
    const n = Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
    const s = n.toString(16);
    return s.length < 2 ? '0' + s : s;
  };
  return '#' + part(r) + part(g) + part(b);
}

function color256(n) {
  if (n < 16) return ANSI_HEX[n];
  if (n < 232) {
    const i = n - 16;
    const r = Math.floor(i / 36);
    const g = Math.floor((i % 36) / 6);
    const b = i % 6;
    return rgbToHex(CUBE_STEPS[r], CUBE_STEPS[g], CUBE_STEPS[b]);
  }
  const level = 8 + (n - 232) * 10;
  return rgbToHex(level, level, level);
}

// East Asian Wide / Fullwidth and common emoji blocks are double-width. Basic CJK (U+4E00..U+9FFF) is included.
function isWideCodePoint(cp) {
  if (cp < 0x1100) return false;
  return (
    cp <= 0x115f ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isCombiningCodePoint(cp) {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) ||
    (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) ||
    (cp >= 0x0e31 && cp <= 0x0e3a) ||
    (cp >= 0x0e47 && cp <= 0x0e4e) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff)
  );
}

function isZeroWidthCodePoint(cp) {
  return (
    cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2061 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x206f)
  );
}

function sameStyle(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim &&
    a.italic === b.italic && a.underline === b.underline && a.inverse === b.inverse && a.strike === b.strike
  );
}

// Parses CSI parameter bytes. Empty slots become null (use the command default),
// non-numeric slots (for example colon sub-parameters) become NaN (ignored).
function parseParams(text) {
  if (text === '') return [];
  const parts = text.split(';');
  const out = new Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '') { out[i] = null; continue; }
    let digitsOnly = true;
    for (let k = 0; k < part.length; k++) {
      const c = part.charCodeAt(k);
      if (c < 0x30 || c > 0x39) { digitsOnly = false; break; }
    }
    if (!digitsOnly) { out[i] = NaN; continue; }
    const n = Number(part);
    out[i] = Number.isFinite(n) ? Math.min(n, MAX_PARAM) : NaN;
  }
  return out;
}

class TerminalEmulator {
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this._cols = parseDimension(opts.cols, DEFAULT_COLS);
    this._rows = parseDimension(opts.rows, DEFAULT_ROWS);
    this._scrollbackLimit = parseScrollback(opts.scrollback);
    this._onTitle = typeof opts.onTitle === 'function' ? opts.onTitle : null;
    this._onResponse = typeof opts.onResponse === 'function' ? opts.onResponse : null;
    this._onBell = typeof opts.onBell === 'function' ? opts.onBell : null;
    this._onCwd = typeof opts.onCwd === 'function' ? opts.onCwd : null;
    this._cwd = '';
    this._title = '';
    this.reset();
  }

  // ---- public getters -------------------------------------------------

  get cols() { return this._cols; }
  get rows() { return this._rows; }
  get title() { return this._title; }
  get alternate() { return this._alternate; }
  get applicationCursor() { return this._applicationCursor; }
  get applicationCursorMode() { return this._applicationCursor; }
  get cursorVisible() { return this._cursorVisible; }
  get cursorShape() { return this._cursorShape; }
  get mouseMode() { return this._mouseMode; }
  get mouseEncoding() { return this._mouseEncoding; }
  get scrollOffset() { return this._scrollOffset; }
  get scrollbackLength() { return this._scrollback.length; }
  get bracketedPasteMode() { return this._bracketedPaste; }
  get cwd() { return this._cwd; }

  // Convenience lookup for frontends; returns undefined for unknown names.
  getMode(name) {
    switch (name) {
      case 'applicationCursor': case 'applicationCursorMode': case 'decckm': return this._applicationCursor;
      case 'cursorVisible': return this._cursorVisible;
      case 'cursorShape': return this._cursorShape;
      case 'mouseMode': return this._mouseMode;
      case 'mouseEncoding': return this._mouseEncoding;
      case 'origin': case 'originMode': return this._originMode;
      case 'autoWrap': return this._autoWrap;
      case 'insert': case 'insertMode': return this._insertMode;
      case 'bracketedPaste': case 'bracketedPasteMode': return this._bracketedPaste;
      case 'alternate': return this._alternate;
      case 'scrollOffset': return this._scrollOffset;
      case 'scrollbackLength': return this._scrollback.length;
      default: return undefined;
    }
  }

  takeResponses() {
    const out = this._responses;
    this._responses = [];
    return out;
  }

  // ---- lifecycle -------------------------------------------------------

  reset() {
    const hadTitle = typeof this._title === 'string' && this._title.length > 0;
    this._title = '';
    this._cwd = '';
    this._scrollback = [];
    this._resizeWraps = new WeakMap();
    this._softWraps = new WeakMap();
    this._historyHead = 0;
    this._unread = 0;
    this._reading = false;
    this._scrollOffset = 0;
    this._alternate = false;
    this._cursorVisible = true;
    this._applicationCursor = false;
    this._savedBeforeRedraw = false;
    this._originMode = false;
    this._autoWrap = true;
    this._insertMode = false;
    this._bracketedPaste = false;
    this._resetPointerModes();
    this._savedMain = null;
    this._alt = null;
    this._state = 'ground';
    this._csiBuf = '';
    this._csiOverflow = false;
    this._oscBuf = '';
    this._oscOverflow = false;
    this._pendingHigh = '';
    this._responses = [];
    this._main = this._makeScreen();
    this._screen = this._main;
    if (hadTitle) this._emitTitle('');
  }

  resize(cols, rows, { reflow = false } = {}) {
    const newCols = parseDimension(cols, this._cols);
    const newRows = parseDimension(rows, this._rows);
    if (newCols === this._cols && newRows === this._rows) return;
    const wrap = reflow && newCols >= 2;
    this._cols = newCols;
    this._rows = newRows;
    if (wrap) this._reflowMain();
    else {
      for (let i = 0; i < this._scrollback.length; i++) {
        this._scrollback[i] = this._adjustRowWidth(this._scrollback[i], newCols);
      }
      this._adjustScreen(this._main, newCols, newRows);
    }
    if (this._alt) this._adjustScreen(this._alt, newCols, newRows);
    if (this._scrollOffset > this._scrollback.length) this._scrollOffset = this._scrollback.length;
  }

  // Only join breaks we introduced ourselves. A hard VT line break (or a row
  // replaced by an application redraw) must never merge into its predecessor.
  _reflowMain() {
    const main = this._main;
    const history = this._scrollback.length;
    const source = this._scrollback.concat(main.lines);
    const offset = this._savedMain?.scrollOffset ?? this._scrollOffset;
    const rows = [];
    let top = 0, dest, x = 0, wrap, dropped = 0;
    const points = [main, main.saved].filter(Boolean).map(state => ({
      state, row: history + state.cursor.y, col: state.cursor.x + Number(state.pendingWrap),
    }));
    for (let i = 0; i < source.length; i++) {
      // Narrowing long logs must not materialize millions of throwaway rows.
      if (i < history && rows.length > 2 * (this._scrollbackLimit + 1)) {
        const trim = rows.length - this._scrollbackLimit - 1;
        rows.splice(0, trim); dropped += trim; top -= trim;
      }
      const row = source[i];
      if (wrap?.next !== row) {
        dest = this._blankRow(); rows.push(dest); x = 0;
      }
      if (i === history - offset) top = rows.length - 1;
      wrap = this._resizeWraps.get(row);
      const markers = points.filter(p => p.row === i);
      let end = row.length;
      while (end && row[end - 1] === BLANK_CELL) end--;
      if (wrap && wrap.next === source[i + 1]) end = Math.max(end, wrap.used);
      for (const p of markers) end = Math.max(end, p.col);
      for (let col = 0; col <= end; col++) {
        // Move a wide pair as a unit. Its unused edge cell is not output.
        if (col < end && x + row[col].width > this._cols) {
          const next = this._blankRow();
          this._resizeWraps.set(dest, { used: x, next });
          dest = next; rows.push(dest); x = 0;
        }
        for (const p of markers) if (p.col === col) {
          p.state.cursor = { x: Math.min(x, this._cols - 1), y: rows.length - 1 };
          p.state.pendingWrap = x === this._cols;
        }
        if (col < end) dest[x++] = row[col];
      }
    }
    // Consume unused rows below the prompt before moving content to history.
    let end = rows.length;
    while (end > main.cursor.y + 1 && rows[end - 1].every(cell => cell === BLANK_CELL)) end--;
    const start = Math.max(0, end - this._rows);
    this._scrollback = rows.slice(Math.max(0, start - this._scrollbackLimit), start);
    this._historyHead += dropped + start - history;
    const nextOffset = offset ? Math.min(this._scrollback.length, Math.max(0, start - top)) : 0;
    if (this._savedMain) this._savedMain.scrollOffset = nextOffset;
    else this._scrollOffset = nextOffset;
    for (const { state } of points) {
      if (state.cursor.y < start) state.pendingWrap = false;
      state.cursor.y = Math.max(0, Math.min(this._rows - 1, state.cursor.y - start));
    }
    main.lines = rows.slice(start, start + this._rows);
    while (main.lines.length < this._rows) main.lines.push(this._blankRow());
    main.scrollTop = 0; main.scrollBottom = this._rows - 1;
  }

  _adjustRowWidth(row, newCols) {
    if (!row) return this._blankRow();
    if (row.length === newCols) return row;
    if (row.length > newCols) {
      const next = row.slice(0, newCols);
      this._normalizeRow(next);
      return next;
    }
    const next = row.slice();
    while (next.length < newCols) next.push(BLANK_CELL);
    return next;
  }

  _adjustScreen(screen, newCols, newRows) {
    const lines = screen.lines;
    for (let y = 0; y < lines.length; y++) lines[y] = this._adjustRowWidth(lines[y], newCols);
    // When a shorter PTY would clip the prompt, scroll only enough rows to
    // keep the cursor line. A full-screen application redraws its own grid.
    if (screen === this._main && screen.cursor.y >= newRows) {
      const count = screen.cursor.y - newRows + 1;
      for (const row of lines.splice(0, count)) this._pushScrollbackRow(row, false);
      screen.cursor.y -= count;
      if (screen.saved) screen.saved.cursor.y = Math.max(0, screen.saved.cursor.y - count);
    }
    if (newRows < lines.length) lines.length = newRows;
    else { while (lines.length < newRows) lines.push(this._blankRow()); }
    screen.cursor.x = Math.max(0, Math.min(newCols - 1, screen.cursor.x));
    screen.cursor.y = Math.max(0, Math.min(newRows - 1, screen.cursor.y));
    screen.scrollTop = 0;
    screen.scrollBottom = newRows - 1;
    screen.pendingWrap = false;
    if (screen.saved) {
      screen.saved.cursor.x = Math.max(0, Math.min(newCols - 1, screen.saved.cursor.x));
      screen.saved.cursor.y = Math.max(0, Math.min(newRows - 1, screen.saved.cursor.y));
    }
  }

  // ---- screen helpers --------------------------------------------------

  _blankRow() { return new Array(this._cols).fill(BLANK_CELL); }

  _makeScreen() {
    const lines = [];
    for (let y = 0; y < this._rows; y++) lines.push(this._blankRow());
    return {
      lines,
      cursor: { x: 0, y: 0 },
      pendingWrap: false,
      scrollTop: 0,
      scrollBottom: this._rows - 1,
      pen: DEFAULT_STYLE,
      saved: null,
    };
  }

  _emitTitle(title) {
    if (!this._onTitle) return;
    try { this._onTitle(title); } catch (_err) { /* 回调异常不影响模拟器 */ }
  }

  _emitResponse(text) {
    this._responses.push(text);
    if (!this._onResponse) return;
    try { this._onResponse(text); } catch (_err) { /* 回调异常不影响模拟器 */ }
  }

  // ---- parser ----------------------------------------------------------

  // Incremental parser. State survives across write() calls, so escape sequences,
  // OSC strings and surrogate pairs may be split at any UTF-16 boundary.
  write(data) {
    if (typeof data !== 'string' || data.length === 0) return;
    for (let i = 0; i < data.length; i++) {
      const code = data.charCodeAt(i);
      switch (this._state) {
        case 'ground': {
          if (this._pendingHigh) {
            if (code >= 0xdc00 && code <= 0xdfff) {
              const pair = this._pendingHigh + data[i];
              this._pendingHigh = '';
              this._putChar(pair);
              break;
            }
            this._pendingHigh = '';
          }
          if (code === 0x1b) { this._state = 'esc'; break; }
          if (code < 0x20 || code === 0x7f) { this._handleC0(code); break; }
          if (code >= 0x80 && code <= 0x9f) break;
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < data.length ? data.charCodeAt(i + 1) : 0;
            if (next >= 0xdc00 && next <= 0xdfff) {
              this._putChar(data.slice(i, i + 2));
              i++;
            } else if (i + 1 >= data.length) {
              this._pendingHigh = data[i];
            }
            break;
          }
          if (code >= 0xdc00 && code <= 0xdfff) break;
          this._putChar(data[i]);
          break;
        }
        case 'esc':
          this._handleEsc(code);
          break;
        case 'escIntermediate':
          // ESC ( B, ESC ) 0, ESC # 8 ... : skip intermediates until one final byte.
          if (code === 0x1b) this._state = 'esc';
          else if (code >= 0x20 && code <= 0x2f) { /* wait */ }
          else if (code >= 0x30 && code <= 0x7e) this._state = 'ground';
          else if (code === 0x07 || code === 0x18 || code === 0x1a) this._state = 'ground';
          break;
        case 'csi':
          this._consumeCsi(code);
          break;
        case 'osc':
          if (code === 0x07) { this._state = 'ground'; this._finishOsc(); }
          else if (code === 0x1b) this._state = 'oscEsc';
          else if (code === 0x18 || code === 0x1a) { this._state = 'ground'; this._oscBuf = ''; this._oscOverflow = false; }
          else if (code === 0x9c) { this._state = 'ground'; this._finishOsc(); }
          else if (this._oscBuf.length < MAX_OSC_LENGTH) this._oscBuf += String.fromCharCode(code);
          else this._oscOverflow = true;
          break;
        case 'oscEsc':
          if (code === 0x5c) { this._state = 'ground'; this._finishOsc(); }
          else if (code === 0x1b) { /* wait for the next byte */ }
          else {
            // ESC followed by something other than ST: abandon OSC and treat it as a new escape sequence.
            this._oscBuf = '';
            this._oscOverflow = false;
            this._state = 'esc';
            this._handleEsc(code);
          }
          break;
        case 'string':
          // DCS / SOS / PM / APC payloads are skipped until ST (ESC \) or a cancel byte.
          if (code === 0x1b) this._state = 'stringEsc';
          else if (code === 0x18 || code === 0x1a || code === 0x9c) this._state = 'ground';
          break;
        case 'stringEsc':
          if (code === 0x5c) this._state = 'ground';
          else if (code === 0x1b) { /* wait */ }
          else { this._state = 'esc'; this._handleEsc(code); }
          break;
        default:
          this._state = 'ground';
      }
    }
  }

  _consumeCsi(code) {
    if (code === 0x1b) { this._state = 'esc'; this._csiBuf = ''; this._csiOverflow = false; return; }
    if (code === 0x18 || code === 0x1a) { this._state = 'ground'; this._csiBuf = ''; this._csiOverflow = false; return; }
    if (code >= 0x40 && code <= 0x7e) {
      const buf = this._csiBuf;
      const overflow = this._csiOverflow;
      this._csiBuf = '';
      this._csiOverflow = false;
      this._state = 'ground';
      if (!overflow) this._handleCsi(buf, String.fromCharCode(code));
      return;
    }
    if (code >= 0x20 && code <= 0x3f) {
      if (this._csiBuf.length < MAX_CSI_LENGTH) this._csiBuf += String.fromCharCode(code);
      else this._csiOverflow = true;
      return;
    }
    if (code < 0x20) this._handleC0(code);
  }

  _finishOsc() {
    const buf = this._oscBuf;
    const overflow = this._oscOverflow;
    this._oscBuf = '';
    this._oscOverflow = false;
    if (overflow) return;
    const semi = buf.indexOf(';');
    if (semi < 0) return;
    const kind = buf.slice(0, semi);
    if (kind === '7') { const raw = buf.slice(semi + 1).trim(); const m = /^file:\/\/[^/]*(\/.*)$/.exec(raw); if (!m) return; let path = m[1]; try { path = decodeURIComponent(path); } catch {} if (!path || path.length > 4096 || /[\r\n]/.test(path)) return; this._cwd = path; if (this._onCwd) { try { this._onCwd(path); } catch {} } return; }
    if (kind !== '0' && kind !== '2') return;
    const raw = buf.slice(semi + 1);
    let title = '';
    for (const ch of raw) {
      const cp = ch.codePointAt(0);
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
      title += ch;
      if (title.length >= MAX_TITLE_LENGTH) break;
    }
    if (title.length > MAX_TITLE_LENGTH) title = title.slice(0, MAX_TITLE_LENGTH);
    this._title = title;
    this._emitTitle(title);
  }

  _handleEsc(code) {
    switch (code) {
      case 0x5b: this._state = 'csi'; this._csiBuf = ''; this._csiOverflow = false; break; // [
      case 0x5d: this._state = 'osc'; this._oscBuf = ''; this._oscOverflow = false; break; // ]
      case 0x50: case 0x58: case 0x5e: case 0x5f: this._state = 'string'; break; // P X ^ _
      case 0x37: this._saveCursor(); this._state = 'ground'; break; // 7 DECSC
      case 0x38: this._restoreCursor(); this._state = 'ground'; break; // 8 DECRC
      case 0x44: this._index(); this._state = 'ground'; break; // D IND
      case 0x4d: this._reverseIndex(); this._state = 'ground'; break; // M RI
      case 0x45: this._screen.cursor.x = 0; this._screen.pendingWrap = false; this._index(); this._state = 'ground'; break; // E NEL
      case 0x63: this.reset(); break; // c RIS
      case 0x3d: this._applicationCursor = true; this._state = 'ground'; break; // = DECPAM
      case 0x3e: this._applicationCursor = false; this._savedBeforeRedraw = false; this._state = 'ground'; break; // > DECPNM
      case 0x5c: this._state = 'ground'; break; // stray ST
      case 0x1b: break; // ESC ESC: keep waiting for the byte after the latest ESC
      case 0x07: this._state = 'ground'; break;
      default:
        if (code >= 0x20 && code <= 0x2f) this._state = 'escIntermediate';
        else this._state = 'ground';
    }
  }

  _handleC0(code) {
    const s = this._screen;
    switch (code) {
      case 0x07:
        if (this._onBell) { try { this._onBell(); } catch (_err) { /* ignore */ } }
        break;
      case 0x08:
        s.cursor.x = Math.max(0, s.cursor.x - 1);
        s.pendingWrap = false;
        break;
      case 0x09:
        s.cursor.x = Math.min(this._cols - 1, (Math.floor(s.cursor.x / 8) + 1) * 8);
        s.pendingWrap = false;
        break;
      case 0x0a: case 0x0b: case 0x0c:
        s.pendingWrap = false;
        this._index();
        break;
      case 0x0d:
        s.cursor.x = 0;
        s.pendingWrap = false;
        break;
      default:
        break;
    }
  }

  // ---- CSI dispatch ----------------------------------------------------

  _resetPointerModes() {
    this._cursorShape = ''; // Empty means the pane default, not necessarily a block.
    this._mouseMode = 0;
    this._mouseEncoding = 0;
  }

  _handleCsi(buf, final) {
    if (final === 'q' && /^[0-6]? $/.test(buf)) { // DECSCUSR: Ps SP q
      this._cursorShape = ['', 'block', 'block', 'underline', 'underline', 'bar', 'bar'][Number(buf)];
      return;
    }
    if (final === 'p' && buf === '!') { this._resetPointerModes(); return; } // DECSTR
    let prefix = '';
    let rest = buf;
    if (rest.length > 0) {
      const c = rest.charCodeAt(0);
      if (c >= 0x3c && c <= 0x3f) { prefix = rest[0]; rest = rest.slice(1); }
    }
    for (let k = 0; k < rest.length; k++) {
      const c = rest.charCodeAt(k);
      if (c < 0x30 || c > 0x3b) return; // only digits, ':' and ';' are parameter bytes; intermediates make it unsupported
    }
    const params = parseParams(rest);
    if (prefix === '?') {
      if (final === 'h' || final === 'l') this._handlePrivateModes(params, final === 'h');
      else if (final === 'n') this._handleDsr(params, true);
      return;
    }
    if (prefix !== '') return;
    // Commands with multiple parameters: use the validated parameter bytes.
    const count = (index, fallback) => {
      const v = params[index];
      if (v === undefined || v === null || Number.isNaN(v)) return fallback;
      return v >= 1 ? Math.min(Math.floor(v), 100000) : fallback;
    };
    const modeOf = (fallback) => {
      const v = params[0];
      return v === undefined || v === null || Number.isNaN(v) ? fallback : v;
    };
    switch (final) {
      case 'A': this._moveVertical(count(0, 1), true); break;
      case 'B': this._moveVertical(count(0, 1), false); break;
      case 'C': {
        const s = this._screen;
        s.cursor.x = Math.min(this._cols - 1, s.cursor.x + count(0, 1));
        s.pendingWrap = false;
        break;
      }
      case 'D': {
        const s = this._screen;
        s.cursor.x = Math.max(0, s.cursor.x - count(0, 1));
        s.pendingWrap = false;
        break;
      }
      case 'E': {
        this._screen.cursor.x = 0;
        this._moveVertical(count(0, 1), false);
        break;
      }
      case 'F': {
        this._screen.cursor.x = 0;
        this._moveVertical(count(0, 1), true);
        break;
      }
      case 'G': this._moveColumn(count(0, 1)); break;
      case 'H':
      case 'f': this._moveCursorTo(count(0, 1), count(1, 1)); break;
      case 'd': this._moveRow(count(0, 1)); break;
      case 'J': this._eraseDisplay(modeOf(0)); break;
      case 'K': this._eraseLine(modeOf(0)); break;
      case 'L': this._insertLines(count(0, 1)); break;
      case 'M': this._deleteLines(count(0, 1)); break;
      case 'P': this._deleteChars(count(0, 1)); break;
      case '@': this._insertChars(count(0, 1)); break;
      case 'X': this._eraseChars(count(0, 1)); break;
      case 'S': this._scrollUp(this._screen.scrollTop, this._screen.scrollBottom, count(0, 1)); break;
      case 'T': this._scrollDown(this._screen.scrollTop, this._screen.scrollBottom, count(0, 1)); break;
      case 'r': this._setScrollRegion(count(0, 1), count(1, this._rows)); break;
      case 's':
        if (params.length === 0 || params.every((p) => p === null)) this._saveCursor();
        break;
      case 'u': this._restoreCursor(); break;
      case 'm': this._handleSgr(params); break;
      case 'n': this._handleDsr(params, false); break;
      case 'h': this._handlePublicModes(params, true); break;
      case 'l': this._handlePublicModes(params, false); break;
      default: break;
    }
  }

  _moveVertical(n, up) {
    const s = this._screen;
    const y = s.cursor.y;
    if (up) {
      let minY = 0;
      if (y >= s.scrollTop && y <= s.scrollBottom) minY = s.scrollTop;
      s.cursor.y = Math.max(minY, y - n);
    } else {
      let maxY;
      if (y < s.scrollTop) maxY = s.scrollTop - 1;
      else if (y <= s.scrollBottom) maxY = s.scrollBottom;
      else maxY = this._rows - 1;
      s.cursor.y = Math.min(maxY, y + n);
    }
    s.pendingWrap = false;
  }

  _moveColumn(col) {
    const s = this._screen;
    s.cursor.x = Math.max(0, Math.min(this._cols - 1, col - 1));
    s.pendingWrap = false;
  }

  _moveRow(row) {
    const s = this._screen;
    const base = this._originMode ? s.scrollTop : 0;
    const height = this._originMode ? s.scrollBottom - s.scrollTop + 1 : this._rows;
    const r = Math.max(1, Math.min(height, row));
    s.cursor.y = base + r - 1;
    s.pendingWrap = false;
  }

  _moveCursorTo(row, col) {
    this._moveRow(row);
    this._moveColumn(col);
  }

  _setScrollRegion(top, bottom) {
    const s = this._screen;
    const topIndex = Math.max(1, Math.min(this._rows, Math.floor(top) || 1)) - 1;
    const bottomIndex = Math.max(1, Math.min(this._rows, Math.floor(bottom) || this._rows)) - 1;
    if (topIndex >= bottomIndex) return; // DECSTBM needs at least two rows
    s.scrollTop = topIndex;
    s.scrollBottom = bottomIndex;
    s.cursor.x = 0;
    s.cursor.y = this._originMode ? topIndex : 0;
    s.pendingWrap = false;
  }

  // ---- erasing / editing -----------------------------------------------

  _clearLineRange(y, start, end) {
    const s = this._screen;
    const row = s.lines[y];
    if (!row) return;
    const cols = this._cols;
    let a = Math.max(0, Math.min(cols - 1, start));
    let b = Math.max(0, Math.min(cols - 1, end));
    if (a > b) return;
    if (b + 1 < cols && row[b + 1].width === 0) b++;
    if (a > 0 && row[a].width === 0) a--;
    for (let x = a; x <= b; x++) row[x] = BLANK_CELL;
  }

  _eraseDisplay(mode) {
    const s = this._screen;
    const cols = this._cols;
    if (mode === 3) {
      if (!this._alternate) { this._scrollback = []; this.scrollToBottom(); }
      return;
    }
    if (mode === 0) {
      this._clearLineRange(s.cursor.y, s.cursor.x, cols - 1);
      for (let y = s.cursor.y + 1; y < this._rows; y++) s.lines[y] = this._blankRow();
    } else if (mode === 1) {
      for (let y = 0; y < s.cursor.y; y++) s.lines[y] = this._blankRow();
      this._clearLineRange(s.cursor.y, 0, s.cursor.x);
    } else if (mode === 2) {
      // Some TUIs (notably procps top) use application keys, hide the cursor
      // and clear the main screen instead of entering the alternate buffer.
      // Keep the old shell once, never every refresh of the process list.
      if (!this._alternate && this._applicationCursor && !this._cursorVisible &&
          !this._savedBeforeRedraw && s.cursor.x === 0 && s.cursor.y === 0) {
        this._savedBeforeRedraw = true;
        let end = s.lines.length;
        while (end && !this._rowToText(s.lines[end - 1])) end--;
        for (let y = 0; y < end; y++) this._pushScrollbackRow(s.lines[y]);
      }
      for (let y = 0; y < this._rows; y++) s.lines[y] = this._blankRow();
    } else {
      return;
    }
    s.pendingWrap = false;
  }

  _eraseLine(mode) {
    const s = this._screen;
    const cols = this._cols;
    if (mode === 0) this._clearLineRange(s.cursor.y, s.cursor.x, cols - 1);
    else if (mode === 1) this._clearLineRange(s.cursor.y, 0, s.cursor.x);
    else if (mode === 2) s.lines[s.cursor.y] = this._blankRow();
    else return;
    s.pendingWrap = false;
  }

  _insertLines(n) {
    const s = this._screen;
    if (s.cursor.y < s.scrollTop || s.cursor.y > s.scrollBottom) return;
    const count = Math.min(n, s.scrollBottom - s.cursor.y + 1);
    const lines = s.lines;
    for (let y = s.scrollBottom; y >= s.cursor.y + count; y--) lines[y] = lines[y - count];
    for (let y = s.cursor.y; y < s.cursor.y + count; y++) lines[y] = this._blankRow();
    s.pendingWrap = false;
  }

  _deleteLines(n) {
    const s = this._screen;
    if (s.cursor.y < s.scrollTop || s.cursor.y > s.scrollBottom) return;
    const count = Math.min(n, s.scrollBottom - s.cursor.y + 1);
    const lines = s.lines;
    for (let y = s.cursor.y; y <= s.scrollBottom - count; y++) lines[y] = lines[y + count];
    for (let y = s.scrollBottom - count + 1; y <= s.scrollBottom; y++) lines[y] = this._blankRow();
    s.pendingWrap = false;
  }

  _deleteChars(n) {
    const s = this._screen;
    const cols = this._cols;
    const x = s.cursor.x;
    const row = s.lines[s.cursor.y];
    const del = Math.min(n, cols - x);
    if (del <= 0) return;
    const next = row.slice(0, x).concat(row.slice(x + del));
    while (next.length < cols) next.push(BLANK_CELL);
    this._normalizeRow(next);
    s.lines[s.cursor.y] = next;
    s.pendingWrap = false;
  }

  _insertChars(n) {
    const s = this._screen;
    const cols = this._cols;
    const x = s.cursor.x;
    const row = s.lines[s.cursor.y];
    const add = Math.min(n, cols - x);
    if (add <= 0) return;
    const next = row.slice(0, x).concat(new Array(add).fill(BLANK_CELL), row.slice(x, cols - add));
    this._normalizeRow(next);
    s.lines[s.cursor.y] = next;
    s.pendingWrap = false;
  }

  _eraseChars(n) {
    const s = this._screen;
    const end = Math.min(this._cols - 1, s.cursor.x + n - 1);
    this._clearLineRange(s.cursor.y, s.cursor.x, end);
    s.pendingWrap = false;
  }

  // Repairs wide-character pairs after rows are sliced/shifted: orphaned halves become blanks.
  _normalizeRow(row) {
    for (let x = 0; x < row.length; x++) {
      const cell = row[x];
      if (!cell) { row[x] = BLANK_CELL; continue; }
      if (cell.width === 2) {
        const next = row[x + 1];
        if (next && next.width === 0 && next.text === '') x++;
        else row[x] = BLANK_CELL;
      } else if (cell.width === 0) {
        const prev = x > 0 ? row[x - 1] : null;
        if (!(prev && prev.width === 2 && prev.text !== '')) row[x] = BLANK_CELL;
      }
    }
  }

  // ---- scrolling and scrollback ----------------------------------------

  _pushScrollbackRow(row, output = true) {
    const limit = this._scrollbackLimit;
    if (limit <= 0) return;
    this._historyHead++;
    this._scrollback.push(row);
    if (this._scrollback.length > limit) this._scrollback.splice(0, this._scrollback.length - limit);
    // Even at capacity, one new row moves the viewport one row farther from live.
    if (this._reading) {
      if (output) this._unread++;
      const state = this._alternate ? this._savedMain : null;
      const offset = Math.min(this._scrollback.length, (state ? state.scrollOffset : this._scrollOffset) + 1);
      if (state) state.scrollOffset = offset;
      else this._scrollOffset = offset;
    }
  }

  _scrollUp(top, bottom, n) {
    const s = this._screen;
    const height = bottom - top + 1;
    const count = Math.min(Math.max(0, Math.floor(n)), height);
    if (count <= 0) return;
    const lines = s.lines;
    const removed = lines.splice(top, count);
    const blanks = [];
    for (let k = 0; k < count; k++) blanks.push(this._blankRow());
    lines.splice(bottom - count + 1, 0, ...blanks);
    if (s === this._main && !this._alternate && top === 0 && bottom === this._rows - 1) {
      for (let k = 0; k < removed.length; k++) this._pushScrollbackRow(removed[k]);
    }
  }

  _scrollDown(top, bottom, n) {
    const s = this._screen;
    const height = bottom - top + 1;
    const count = Math.min(Math.max(0, Math.floor(n)), height);
    if (count <= 0) return;
    const lines = s.lines;
    lines.splice(bottom - count + 1, count);
    const blanks = [];
    for (let k = 0; k < count; k++) blanks.push(this._blankRow());
    lines.splice(top, 0, ...blanks);
  }

  _index() {
    const s = this._screen;
    if (s.cursor.y === s.scrollBottom) this._scrollUp(s.scrollTop, s.scrollBottom, 1);
    else if (s.cursor.y < this._rows - 1) {
      if (!this._alternate && this._reading && this._scrollOffset) this._unread++;
      s.cursor.y++;
    }
  }

  _reverseIndex() {
    const s = this._screen;
    if (s.cursor.y === s.scrollTop) this._scrollDown(s.scrollTop, s.scrollBottom, 1);
    else if (s.cursor.y > 0) s.cursor.y--;
  }

  // delta > 0 looks up into scrollback, delta < 0 moves back toward the live screen. Only the main screen scrolls.
  scroll(delta = 1) {
    if (this._alternate) return 0;
    const n = Number(delta);
    if (!Number.isFinite(n)) return this._scrollOffset;
    const next = this._scrollOffset + Math.trunc(n);
    this._scrollOffset = Math.max(0, Math.min(this._scrollback.length, next));
    this._reading = this._scrollOffset > 0;
    if (!this._reading) this._unread = 0;
    return this._scrollOffset;
  }

  // Monotonic row numbers keep the selected match attached to the same output
  // even after the scrollback ring has reached its limit.
  get firstVisibleRow() { return this._alternate ? 0 : this._historyHead - this._scrollOffset; }
  get unreadLines() { return this._alternate ? 0 : this._unread; }

  // Resolve a visible cell to a UTF-16 offset. Only follow actual adjacent
  // soft breaks, never infer a continuation just because the row is full.
  textAtCell(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
    if (x < 0 || x >= this._cols || y < 0 || y >= this._rows) return null;
    const history = this._alternate ? 0 : this._scrollback.length;
    const at = i => i < history ? this._scrollback[i] : this._screen.lines[i - history];
    const wrap = i => {
      const row = at(i);
      const link = this._softWraps.get(row) || this._resizeWraps.get(row);
      return link && link.next === at(i + 1) ? link : null;
    };
    const target = history - this._scrollOffset + y;
    let start = target;
    while (start > 0 && wrap(start - 1)) {
      start--;
      if ((target - start) * this._cols > 8192) return null;
    }
    let text = '', offset = -1;
    for (let i = start; ; i++) {
      const row = at(i), link = wrap(i);
      for (let col = 0; col < (link?.used ?? row.length); col++) {
        const cell = row[col];
        if (!cell.width) continue;
        if (i === target && x >= col && x < col + cell.width) offset = text.length;
        text += cell.text;
        if (text.length > 8192) return null; // Never open a truncated URL.
      }
      if (!link) break;
    }
    return offset < 0 ? null : { text, offset };
  }

  forEachSearchRow(visit) {
    const text = row => this._rowToText(row);
    if (!this._alternate) {
      const base = this._historyHead - this._scrollback.length;
      for (let i = 0; i < this._scrollback.length; i++) {
        const row = this._scrollback[i];
        visit(row, text, true, base + i);
      }
    }
    const live = this._alternate ? 0 : this._historyHead;
    this._screen.lines.forEach((row, i) => visit(row, text, false, live + i));
  }

  revealRow(number) {
    if (this._alternate) return;
    const y = number - this.firstVisibleRow;
    if (y < 0 || y >= this._rows) this.scroll(Math.floor(this._rows / 2) - y);
    // The top of a live screen can be a search target too. Pin it on the
    // next incoming line, even when the current offset is still zero.
    this._reading = true;
  }

  scrollToBottom() {
    this._scrollOffset = 0;
    if (!this._alternate) { this._reading = false; this._unread = 0; }
  }

  // ---- characters ------------------------------------------------------

  _clearForOverwrite(row, x, w) {
    for (let i = x; i < x + w && i < row.length; i++) {
      const cell = row[i];
      if (!cell) continue;
      if (cell.width === 0) {
        const prev = row[i - 1];
        if (prev && prev.width === 2) row[i - 1] = BLANK_CELL;
      } else if (cell.width === 2) {
        const next = row[i + 1];
        if (next && next.width === 0) row[i + 1] = BLANK_CELL;
      }
    }
  }

  _shiftRightForInsert(n) {
    const s = this._screen;
    const cols = this._cols;
    const x = s.cursor.x;
    const row = s.lines[s.cursor.y];
    const add = Math.min(n, cols - x);
    if (add <= 0) return;
    const next = row.slice(0, x).concat(new Array(add).fill(BLANK_CELL), row.slice(x, cols - add));
    this._normalizeRow(next);
    s.lines[s.cursor.y] = next;
  }

  // A split write may continue a glyph already on screen (combining accent,
  // flag, skin tone, emoji variation selector or a ZWJ sequence).
  _extendGlyph(ch, cp) {
    const s = this._screen;
    let x = s.pendingWrap ? this._cols - 1 : s.cursor.x - 1;
    if (x < 0) return;
    const row = s.lines[s.cursor.y];
    if (row[x] && row[x].width === 0) x--;
    if (x < 0) return;
    const cell = row[x];
    if (!cell) return;
    const base = cell.text;
    const join = cp === 0x200d && /^\p{Extended_Pictographic}/u.test(base) ||
      base.endsWith('\u200d') && /\p{Extended_Pictographic}/u.test(ch) ||
      /^\p{Regional_Indicator}$/u.test(base) && /\p{Regional_Indicator}/u.test(ch);
    if (!join && !isCombiningCodePoint(cp)) return false;
    const text = base + ch;
    if (cell.width === 1 && (cp === 0xfe0f || cp === 0x20e3) && /^\p{Emoji}/u.test(base)) {
      // VS16 can widen a text glyph after it has already reached the edge.
      row[x] = BLANK_CELL; s.cursor.x = x; s.pendingWrap = false;
      this._printGlyph(text, 2, cell.style);
    } else row[x] = { ...cell, text };
    return true;
  }

  _putChar(ch) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return;
    if (cp >= 0x300) {
      const combining = isCombiningCodePoint(cp);
      if ((combining || cp === 0x200d || /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(ch)) &&
          this._extendGlyph(ch, cp)) return;
      if (combining || isZeroWidthCodePoint(cp)) return;
    }
    const wide = isWideCodePoint(cp) || (cp >= 0x2300 && /\p{Emoji_Presentation}/u.test(ch));
    this._printGlyph(ch, wide ? 2 : 1, this._screen.pen);
  }

  _softWrap(used) {
    const s = this._screen, row = s.lines[s.cursor.y];
    s.cursor.x = 0; this._index();
    this._softWraps.set(row, { used, next: s.lines[s.cursor.y] });
  }

  _printGlyph(ch, width, style) {
    const cols = this._cols;
    if (width === 2 && cols < 2) width = 1;
    const s = this._screen;
    // Delayed wrap: a character written to the last column sets pendingWrap; only the NEXT printable character wraps.
    if (s.pendingWrap) {
      if (this._autoWrap) this._softWrap(cols);
      s.pendingWrap = false;
    }
    // A double-width character never straddles the right edge: move to the next line first.
    if (width === 2 && s.cursor.x + width > cols) {
      if (this._autoWrap) this._softWrap(s.cursor.x);
      else width = 1;
    }
    if (this._insertMode) this._shiftRightForInsert(width);
    const x = s.cursor.x;
    const row = s.lines[s.cursor.y];
    this._clearForOverwrite(row, x, width);
    row[x] = { text: ch, width, style };
    if (width === 2) row[x + 1] = { text: '', width: 0, style };
    const end = x + width;
    if (end >= cols) {
      s.cursor.x = cols - 1;
      s.pendingWrap = this._autoWrap;
    } else {
      s.cursor.x = end;
      s.pendingWrap = false;
    }
  }

  // ---- cursor save/restore and modes -----------------------------------

  _saveCursor() {
    const s = this._screen;
    s.saved = { cursor: { x: s.cursor.x, y: s.cursor.y }, pen: s.pen, pendingWrap: s.pendingWrap };
  }

  _restoreCursor() {
    const s = this._screen;
    if (!s.saved) {
      s.cursor.x = 0; s.cursor.y = 0; s.pen = DEFAULT_STYLE; s.pendingWrap = false;
      return;
    }
    s.cursor.x = Math.max(0, Math.min(this._cols - 1, s.saved.cursor.x));
    s.cursor.y = Math.max(0, Math.min(this._rows - 1, s.saved.cursor.y));
    s.pen = s.saved.pen || DEFAULT_STYLE;
    s.pendingWrap = false;
  }

  _handlePublicModes(params, set) {
    for (let i = 0; i < params.length; i++) {
      if (params[i] === 4) this._insertMode = set;
    }
  }

  _handlePrivateModes(params, set) {
    for (let i = 0; i < params.length; i++) {
      const raw = params[i];
      if (raw === null || raw === undefined || Number.isNaN(raw)) continue;
      switch (raw) {
        case 1: // DECCKM
          this._applicationCursor = set;
          if (!set) this._savedBeforeRedraw = false;
          break;
        case 6: // DECOM; changing origin mode homes the cursor
          this._originMode = set;
          this._screen.cursor.x = 0;
          this._screen.cursor.y = set ? this._screen.scrollTop : 0;
          this._screen.pendingWrap = false;
          break;
        case 7: // DECAWM
          this._autoWrap = set;
          if (!set) this._screen.pendingWrap = false;
          break;
        case 25: this._cursorVisible = set; break; // DECTCEM
        case 9: case 1000: case 1002: case 1003: // press only, normal, drag, any motion
          if (set || this._mouseMode === raw) this._mouseMode = set ? raw : 0;
          break;
        case 1005: case 1006: case 1015: // UTF-8, SGR, urxvt
          if (set || this._mouseEncoding === raw) this._mouseEncoding = set ? raw : 0;
          break;
        case 47:
        case 1047:
        case 1049: // alternate screen buffer (1049 also saves/restores cursor and modes via _savedMain)
          if (set) this._enterAlt(); else this._leaveAlt();
          break;
        case 1048:
          if (set) this._saveCursor(); else this._restoreCursor();
          break;
        case 2004: this._bracketedPaste = set; break; // recorded for frontends; no paste behaviour here
        default: break; // unknown private modes are ignored safely
      }
    }
  }

  _enterAlt() {
    if (this._alternate) return;
    this._savedMain = {
      screen: this._screen,
      cursorVisible: this._cursorVisible,
      applicationCursor: this._applicationCursor,
      originMode: this._originMode,
      autoWrap: this._autoWrap,
      insertMode: this._insertMode,
      bracketedPaste: this._bracketedPaste,
      cursorShape: this._cursorShape,
      mouseMode: this._mouseMode,
      mouseEncoding: this._mouseEncoding,
      scrollOffset: this._scrollOffset,
    };
    const alt = this._makeScreen();
    alt.pen = this._screen.pen;
    this._alt = alt;
    this._screen = alt;
    this._alternate = true;
    this._scrollOffset = 0;
  }

  _leaveAlt() {
    if (!this._alternate) return;
    const saved = this._savedMain;
    this._alternate = false;
    this._alt = null;
    if (!saved) { this._screen = this._main; this._scrollOffset = 0; return; }
    this._screen = saved.screen;
    this._cursorVisible = saved.cursorVisible;
    this._applicationCursor = saved.applicationCursor;
    this._originMode = saved.originMode;
    this._autoWrap = saved.autoWrap;
    this._insertMode = saved.insertMode;
    this._bracketedPaste = saved.bracketedPaste;
    this._cursorShape = saved.cursorShape;
    this._mouseMode = saved.mouseMode;
    this._mouseEncoding = saved.mouseEncoding;
    this._scrollOffset = Math.max(0, Math.min(this._scrollback.length, saved.scrollOffset));
    this._savedMain = null;
  }

  // ---- SGR -------------------------------------------------------------

  _handleSgr(params) {
    const list = params.length === 0 ? [0] : params;
    let pen = this._screen.pen;
    for (let i = 0; i < list.length; i++) {
      let p = list[i];
      if (p === null || p === undefined) p = 0;
      if (!Number.isFinite(p)) continue;
      p = Math.floor(p);
      if (p === 0) { pen = DEFAULT_STYLE; continue; }
      if (p === 1) { pen = { ...pen, bold: true }; continue; }
      if (p === 2) { pen = { ...pen, dim: true }; continue; }
      if (p === 3) { pen = { ...pen, italic: true }; continue; }
      if (p === 4) { pen = { ...pen, underline: true }; continue; }
      if (p === 7) { pen = { ...pen, inverse: true }; continue; }
      if (p === 9) { pen = { ...pen, strike: true }; continue; }
      if (p === 22) { pen = { ...pen, bold: false, dim: false }; continue; }
      if (p === 23) { pen = { ...pen, italic: false }; continue; }
      if (p === 24) { pen = { ...pen, underline: false }; continue; }
      if (p === 27) { pen = { ...pen, inverse: false }; continue; }
      if (p === 29) { pen = { ...pen, strike: false }; continue; }
      if (p === 39) { pen = { ...pen, fg: null }; continue; }
      if (p === 49) { pen = { ...pen, bg: null }; continue; }
      if (p >= 30 && p <= 37) { pen = { ...pen, fg: ANSI_NAMES[p - 30] }; continue; }
      if (p >= 40 && p <= 47) { pen = { ...pen, bg: ANSI_NAMES[p - 40] }; continue; }
      if (p >= 90 && p <= 97) { pen = { ...pen, fg: 'bright-' + ANSI_NAMES[p - 90] }; continue; }
      if (p >= 100 && p <= 107) { pen = { ...pen, bg: 'bright-' + ANSI_NAMES[p - 100] }; continue; }
      if (p === 38 || p === 48) {
        const mode = list[i + 1];
        const target = p === 38 ? 'fg' : 'bg';
        const valid = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 255 && Math.floor(v) === v;
        if (mode === 5) {
          const n = list[i + 2];
          if (valid(n)) {
            pen = { ...pen, [target]: color256(n) };
            i += 2;
          } else {
            i = list.length; // malformed extended colour: ignore the rest rather than misreading it as SGR codes
          }
        } else if (mode === 2) {
          const r = list[i + 2];
          const g = list[i + 3];
          const b = list[i + 4];
          if (valid(r) && valid(g) && valid(b)) {
            pen = { ...pen, [target]: rgbToHex(r, g, b) };
            i += 4;
          } else {
            i = list.length;
          }
        } else {
          i = list.length;
        }
        continue;
      }
      // SGR 5 (blink), 6, 8, 21 and all other unknown codes are ignored without touching the pen.
    }
    this._screen.pen = pen;
  }

  // ---- device status ---------------------------------------------------

  _handleDsr(params, isPrivate) {
    const p = params[0];
    if (p === 5 && !isPrivate) { this._emitResponse(ESC + '[0n'); return; }
    if (p === 6) {
      const s = this._screen;
      const row = this._originMode ? s.cursor.y - s.scrollTop + 1 : s.cursor.y + 1;
      const col = s.cursor.x + 1;
      this._emitResponse(ESC + '[' + (isPrivate ? '?' : '') + row + ';' + col + 'R');
    }
  }

  // ---- snapshots -------------------------------------------------------

  _rowToSpans(row, fixedCells) {
    const spans = [];
    let current = null;
    let currentStyle = null;
    const cols = this._cols;
    for (let x = 0; x < cols; x++) {
      const cell = row ? row[x] : BLANK_CELL;
      if (!cell || cell.width === 0) continue; // wide-character continuation cells emit no text
      const style = cell.style || DEFAULT_STYLE;
      // Preserve actual VT cell widths for fallback glyphs without splitting ordinary ASCII runs.
      const fixed = fixedCells && (cell.width !== 1 || cell.text.length !== 1 || cell.text.charCodeAt(0) > 127);
      if (current && !fixed && !current.cellWidth && sameStyle(currentStyle, style)) {
        current.text += cell.text;
      } else {
        currentStyle = style;
        current = {
          text: cell.text, fg: style.fg, bg: style.bg, bold: style.bold, dim: style.dim,
          italic: style.italic, underline: style.underline, inverse: style.inverse, strike: style.strike,
        };
        if (fixed) current.cellWidth = cell.width;
        spans.push(current);
      }
    }
    if (spans.length === 0) {
      spans.push({
        text: ' '.repeat(cols), fg: null, bg: null, bold: false, dim: false, italic: false,
        underline: false, inverse: false, strike: false,
      });
    }
    return spans;
  }

  _rowToText(row) {
    let text = '';
    if (row) {
      for (let x = 0; x < this._cols && x < row.length; x++) {
        const cell = row[x];
        if (!cell || cell.width === 0) continue;
        text += cell.text;
      }
    } else {
      text = ' '.repeat(this._cols);
    }
    let end = text.length;
    while (end > 0 && text.charCodeAt(end - 1) === 0x20) end--;
    return text.slice(0, end);
  }

  // Viewport snapshot used by React. When scrolled up, lines are the visible history window and
  // cursor.y is reported in viewport coordinates (screen y + scroll offset; may be >= rows).
  // cursor.visible is the DECTCEM (?25) flag; callers should draw only when visible && cursor.y < rows.
  snapshot({ fixedCells = false } = {}) {
    const offset = Math.min(this._scrollOffset, this._scrollback.length);
    const sbLen = this._scrollback.length;
    const start = sbLen - offset;
    const lines = new Array(this._rows);
    for (let y = 0; y < this._rows; y++) {
      const index = start + y;
      const row = index < sbLen ? this._scrollback[index] : (this._screen.lines[index - sbLen] || null);
      lines[y] = { spans: this._rowToSpans(row, fixedCells) };
    }
    const s = this._screen;
    return {
      cols: this._cols,
      rows: this._rows,
      cursor: { x: s.cursor.x, y: s.cursor.y + offset, visible: this._cursorVisible },
      alternate: this._alternate,
      applicationCursor: this._applicationCursor,
      title: this._title,
      lines,
    };
  }

  // Pure text of the current viewport, one line per row, trailing spaces trimmed, joined by LF.
  snapshotText() {
    const offset = Math.min(this._scrollOffset, this._scrollback.length);
    const sbLen = this._scrollback.length;
    const start = sbLen - offset;
    const out = [];
    for (let y = 0; y < this._rows; y++) {
      const index = start + y;
      const row = index < sbLen ? this._scrollback[index] : this._screen.lines[index - sbLen];
      out.push(this._rowToText(row));
    }
    return out.join(LF);
  }

  // Main-screen history only (scrollback + the live main screen), never the alternate screen.
  // Lines are stored as cell rows so colors and wide characters survive a reconnect.
  exportMain() {
    const main = this._main;
    return { cols:this._cols, rows:this._rows, scrollback:this._scrollback.map(row => row.slice()), screen:main ? main.lines.map(row => row.slice()) : [], cursorY:main ? main.cursor.y : 0 };
  }

  // Import a previously captured main screen as frozen scrollback rows. The live main screen is
  // cleared and ready for the new shell; history can never exceed the configured scrollback limit.
  importHistory(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.scrollback) || !Array.isArray(snapshot.screen)) return;
    const limit = this._scrollbackLimit;
    if (limit <= 0) return;
    const cols = this._cols;
    const fit = row => { const out = new Array(cols).fill(BLANK_CELL); for (let x = 0; x < cols && x < row.length; x++) out[x] = row[x] || BLANK_CELL; return out; };
    const cutoff = snapshot.cursorY == null ? snapshot.screen.length : snapshot.cursorY + 1;
    const rows = snapshot.scrollback.map(fit).concat(snapshot.screen.slice(0, Math.max(0, Math.min(snapshot.screen.length, cutoff))).map(fit));
    // The tail of the old main screen stays on the live main screen so the new
    // shell's prompt begins below it; rows that no longer fit stay reachable
    // in scrollback, capped by the configured limit.
    const onScreen = Math.min(this._rows - 1, rows.length);
    const older = rows.slice(0, rows.length - onScreen);
    this._scrollback = older.slice(Math.max(0, older.length - limit));
    this._historyHead = this._scrollback.length;
    this._reading = false; this._unread = 0;
    this._scrollOffset = 0;
    this._alternate = false;
    this._screen = this._main;
    const main = this._main;
    for (let y = 0; y < this._rows; y++) main.lines[y] = y < onScreen ? rows[rows.length - onScreen + y].slice() : this._blankRow();
    main.cursor.x = 0;
    main.cursor.y = Math.min(onScreen, this._rows - 1);
    main.pendingWrap = false;
    main.scrollTop = 0;
    main.scrollBottom = this._rows - 1;
    main.saved = null;
    main.pen = DEFAULT_STYLE;
  }

  // Capture and restore the main-screen history in DOM-free text form for small caches.
  mainHistoryRows() {
    const main = this._main;
    if (!main) return [];
    const rows = this._scrollback.concat(main.lines.slice(0, main.cursor.y + 1));
    return rows.map(row => this._rowToText(row));
  }

  // Whole buffer (scrollback + live screen), independent of the current viewport scroll offset.
  historyText() {
    const rows = this._scrollback.concat(this._screen.lines);
    const out = [];
    for (let y = 0; y < rows.length; y++) out.push(this._rowToText(rows[y]));
    return out.join(LF);
  }
}

export function createEmulator(options = {}) {
  return new TerminalEmulator(options);
}

// ---- keyboard encoding --------------------------------------------------

const KEY_SEQUENCES = {
  Enter: String.fromCharCode(0x0d),
  Backspace: String.fromCharCode(0x7f),
  Tab: String.fromCharCode(0x09),
  Escape: ESC,
  Insert: ESC + '[2~',
  Delete: ESC + '[3~',
  PageUp: ESC + '[5~',
  PageDown: ESC + '[6~',
  F1: ESC + 'OP', F2: ESC + 'OQ', F3: ESC + 'OR', F4: ESC + 'OS',
  F5: ESC + '[15~', F6: ESC + '[17~', F7: ESC + '[18~', F8: ESC + '[19~',
  F9: ESC + '[20~', F10: ESC + '[21~', F11: ESC + '[23~', F12: ESC + '[24~',
};

const CTRL_SYMBOLS = {
  ' ': 0x00, '@': 0x00, '[': 0x1b, '\\': 0x1c, ']': 0x1d, '^': 0x1e, '_': 0x1f, '?': 0x7f,
};

// encodeKey(event, { applicationCursor = false } = {}) -> string | null
// event is only read, never modified. The caller passes the current snapshot().applicationCursor.
// Ctrl+Shift+C / Ctrl+Shift+V return null so the frontend can perform copy/paste itself.
// metaKey combinations are not encoded (null). applicationCursor affects arrows and Home/End only.
export function encodeKey(event, options = {}) {
  if (!event || typeof event !== 'object') return null;
  let key = event.key;
  if (typeof key !== 'string' || key.length === 0) return null;
  if (key === 'Spacebar') key = ' ';
  const ctrl = !!event.ctrlKey;
  const alt = !!event.altKey;
  const shift = !!event.shiftKey;
  const meta = !!event.metaKey;
  if (meta) return null;
  const applicationCursor = !!(options && typeof options === 'object' && options.applicationCursor);
  const lower = key.length === 1 ? key.toLowerCase() : key;
  if (ctrl && shift && (lower === 'c' || lower === 'v')) return null;
  const codepoints = Array.from(key);
  if (codepoints.length === 1) {
    const ch = codepoints[0];
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return null;
    let out;
    if (ctrl) {
      if (cp >= 0x41 && cp <= 0x5a) out = String.fromCharCode(cp - 0x40);
      else if (cp >= 0x61 && cp <= 0x7a) out = String.fromCharCode(cp - 0x60);
      else if (Object.prototype.hasOwnProperty.call(CTRL_SYMBOLS, ch)) out = String.fromCharCode(CTRL_SYMBOLS[ch]);
      else return null;
    } else {
      out = ch;
    }
    return alt ? ESC + out : out;
  }
  let seq;
  if (Object.prototype.hasOwnProperty.call(KEY_SEQUENCES, key)) {
    seq = KEY_SEQUENCES[key];
    if (key === 'Tab' && shift) seq = ESC + '[Z';
  } else if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowRight' || key === 'ArrowLeft') {
    const letter = key === 'ArrowUp' ? 'A' : key === 'ArrowDown' ? 'B' : key === 'ArrowRight' ? 'C' : 'D';
    seq = (applicationCursor ? ESC + 'O' : ESC + '[') + letter;
  } else if (key === 'Home' || key === 'End') {
    if (applicationCursor) seq = ESC + 'O' + (key === 'Home' ? 'H' : 'F');
    else seq = ESC + '[' + (key === 'Home' ? 'H' : 'F');
  } else {
    return null;
  }
  return alt ? ESC + seq : seq;
}
