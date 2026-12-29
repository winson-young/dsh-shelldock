import assert from "node:assert/strict"
import http from "node:http"
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import ssh2 from "ssh2"
import { createApiHandler } from "../../src/host/api.js"
import { openShellDockStore } from "../../src/host/storage.js"
import { createConnectionService } from "../../src/host/connections.js"
import { createTerminalService } from "../../src/host/terminal.js"
import { createTransferService } from "../../src/host/transfers.js"
import { createMonitorService } from "../../src/host/monitor.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, "..", "..")
const { Server: SshServer, utils: sshUtils } = ssh2
const { OPEN_MODE, STATUS_CODE } = sshUtils.sftp
const USERNAME = "tester"
const PASSWORD = "correct-horse-7"
const HOST_NAME = "stage03-fixture"
const HOME = "/home/" + USERNAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, limit = 250, every = 80) => {
  let last
  for (let i = 0; i < limit; i++) {
    try { last = await check(); if (last) return last } catch (error) { last = error }
    await sleep(every)
  }
  throw new Error("Timed out: " + label + "; last=" + (last && last.stack ? last.stack : last))
}

// Minimal SFTP + shell + exec server. CPU/memory/net counters advance per monitor sample so parsed rates stay 50% CPU / 75% memory.
function startSshFixture() {
  const files = new Map([
    [HOME + "/notes.txt", Buffer.from("shelldock stage03 fixture\n")],
    [HOME + "/projects/readme.md", Buffer.from("# fixture project\n")],
  ])
  const dirs = new Set([HOME, HOME + "/projects"])
  const clients = new Set()
  const state = { shellInput: "", execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0 }
  const attr = p => dirs.has(p)
    ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
    : files.has(p) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(p).length, atime: 1700000000, mtime: 1700000000 } : null
  const resolve = remote => { const raw = String(remote || "."); const abs = raw.startsWith("/") ? raw : path.posix.join(HOME, raw); return path.posix.resolve(abs).replace(/\/+$/, "") || "/" }

  function monitorOutput() {
    const t = ++state.monitorTick
    const statA = ["cpu  " + (500 * t + 50) + " 0 " + (500 * t + 50) + " " + (1000 * t + 100) + " 0 0 0 0", "cpu0 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0", "cpu1 " + (250 * t + 25) + " 0 " + (250 * t + 25) + " " + (500 * t + 50) + " 0 0 0 0"].join("\n")
    const statB = ["cpu  " + (500 * t + 90) + " 0 " + (500 * t + 110) + " " + (1000 * t + 200) + " 0 0 0 0", "cpu0 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0", "cpu1 " + (250 * t + 45) + " 0 " + (250 * t + 55) + " " + (500 * t + 100) + " 0 0 0 0"].join("\n")
    const mem = ["MemTotal:       1000000 kB", "MemAvailable:    250000 kB", "MemFree:          100000 kB", "Buffers:           10000 kB", "Cached:            50000 kB"].join("\n")
    const net = ["Inter-|   Receive                                                |  Transmit", " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed", "    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0", "  eth0: " + (2000000 + t * 10000) + " 10 0 0 0 0 0 0 " + (1000000 + t * 5000) + " 10 0 0 0 0 0 0"].join("\n")
    return "\n__SHELLDOCK_MON_STAT_A__\n" + statA + "\n__SHELLDOCK_MON_MEM__\n" + mem + "\n__SHELLDOCK_MON_LOAD__\n0.15 0.20 0.10 1/120 4321\n" + "\n__SHELLDOCK_MON_UPTIME__\n86400.50 172000.00\n" + "\n__SHELLDOCK_MON_HOST__\ntester-box\n" + "\n__SHELLDOCK_MON_IPS__\n10.20.30.40 \n" + "\n__SHELLDOCK_MON_STAT_B__\n" + statB + "\n__SHELLDOCK_MON_NET__\n" + net + "\n__SHELLDOCK_MON_END__\n"
  }

  function execResult(command) {
    state.execCommands.push(command)
    if (command.includes("__SHELLDOCK_MON_STAT_A__")) return { code: 0, stdout: monitorOutput(), stderr: "" }
    if (command.includes("ps -eo pid=")) return { code: 0, stdout: "  PID USER     %CPU %MEM COMMAND\n    1 root      0.5  1.2 /sbin/init\n 4242 tester    7.5  3.4 node /home/tester/server.js\n 5151 tester    1.0  0.5 -bash\n", stderr: "" }
    if (command.includes("ss -tunap")) return { code: 0, stdout: "Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\ntcp   ESTAB  0      0      10.20.30.40:22    10.20.30.1:51234 users:((\"sshd\",pid=111,fd=3))\ntcp   ESTAB  0      0      10.20.30.40:443   10.20.30.9:60001 users:((\"nginx\",pid=222,fd=4))\n", stderr: "" }
    const cmd = command.trim()
    if (/^whoami\b/.test(cmd)) return { code: 0, stdout: USERNAME + "\n", stderr: "" }
    if (/^uname -a\b/.test(cmd)) return { code: 0, stdout: "Linux tester-box 6.8.0-mock #1 SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\n", stderr: "" }
    if (/^df\b/.test(cmd)) return { code: 0, stdout: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/mock        100G   20G   80G  20% /\n", stderr: "" }
    if (/^free\b/.test(cmd)) return { code: 0, stdout: "               total        used        free\nMem:         1000000      750000      250000\n", stderr: "" }
    return { code: 127, stdout: "", stderr: "sh: 1: " + cmd.split(/\s+/)[0] + ": not found\n" }
  }

  function serveShell(stream) {
    const prompt = USERNAME + "@tester-box:~$ "
    let line = ""; let last = ""
    stream.write(prompt)
    stream.on("data", chunk => {
      const text = chunk.toString("utf8")
      state.shellInput += text
      for (const ch of text) {
        if (ch === "\n" && last === "\r") { last = ch; continue }
        last = ch
        if (ch === "\r" || ch === "\n") {
          const command = line.trim(); line = ""
          stream.write("\r\n")
          if (command === "whoami") stream.write(USERNAME + "\r\n")
          else if (command === "pwd") stream.write(HOME + "\r\n")
          else if (command) stream.write("sh: " + command + ": not found\r\n")
          stream.write(prompt)
        } else if (ch === "\u007f" || ch === "\b") {
          if (line.length) { line = line.slice(0, -1); stream.write("\b \b") }
        } else if (ch >= " ") { line += ch; stream.write(ch) }
      }
    })
    stream.on("error", () => {})
  }

  function attachSftp(sftp) {
    const handles = new Map(); let next = 0
    const mk = value => { const handle = Buffer.alloc(4); handle.writeUInt32BE(++next, 0); handles.set(handle.toString("hex"), value); return handle }
    const get = handle => handles.get(Buffer.from(handle).toString("hex"))
    const absent = reqid => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    sftp.on("OPEN", (reqid, filename, flags) => {
      const remote = resolve(filename)
      const writing = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.EXCL))
      if (writing) {
        if (remote !== "/" && !remote.startsWith(HOME + "/")) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
        if ((flags & OPEN_MODE.TRUNC) || !files.has(remote)) files.set(remote, Buffer.alloc(0))
        return sftp.handle(reqid, mk({ kind: "file", path: remote }))
      }
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: "file", path: remote }))
    })
    sftp.on("READ", (reqid, handle, offset, length) => {
      const h = get(handle); const data = h && h.kind === "file" ? files.get(h.path) : null
      if (!data || offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      state.sftpReads++
      sftp.data(reqid, data.subarray(offset, offset + length))
    })
    sftp.on("WRITE", (reqid, handle, offset, data) => {
      const h = get(handle)
      if (!h || h.kind !== "file") return sftp.status(reqid, STATUS_CODE.FAILURE)
      const old = files.get(h.path) || Buffer.alloc(0); const end = offset + data.length
      const next = end > old.length ? Buffer.concat([old, Buffer.alloc(end - old.length)]) : Buffer.from(old)
      data.copy(next, offset); files.set(h.path, next); state.sftpWrites++
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on("FSTAT", (reqid, handle) => { const h = get(handle); const attrs = h && attr(h.path); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    for (const event of ["STAT", "LSTAT"]) sftp.on(event, (reqid, remote) => { const attrs = attr(resolve(remote)); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on("REALPATH", (reqid, remote) => { const abs = resolve(remote); sftp.name(reqid, [{ filename: abs, longname: abs, attrs: attr(abs) || undefined }]) })
    sftp.on("OPENDIR", (reqid, remote) => { const abs = resolve(remote); if (!dirs.has(abs)) return absent(reqid); sftp.handle(reqid, mk({ kind: "dir", path: abs, done: false })) })
    sftp.on("READDIR", (reqid, handle) => {
      const h = get(handle); if (!h || h.kind !== "dir") return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF)
      h.done = true
      const base = h.path
      const children = [...[...dirs].filter(d => d !== base && path.posix.dirname(d) === base).map(d => path.posix.basename(d)), ...[...files.keys()].filter(f => path.posix.dirname(f) === base).map(f => path.posix.basename(f))]
      const entries = [".", "..", ...children].map(name => {
        const full = name === "." ? base : name === ".." ? path.posix.dirname(base) : path.posix.join(base, name)
        const attrs = attr(full) || { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
        return { filename: name, longname: name, attrs }
      })
      sftp.name(reqid, entries)
    })
    sftp.on("CLOSE", (reqid, handle) => { handles.delete(Buffer.from(handle).toString("hex")); sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on("SETSTAT", reqid => sftp.status(reqid, STATUS_CODE.OK))
    sftp.on("error", () => {})
  }

  const hostKey = sshUtils.generateKeyPairSync("rsa", { bits: 2048 }).private
  const sshServer = new SshServer({ hostKeys: [hostKey] }, client => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === USERNAME && ctx.password === PASSWORD) return ctx.accept()
      ctx.reject(["password"])
    })
    client.on("ready", () => {
      client.on("session", accept => {
        const session = accept()
        session.on("pty", a => a && a())
        session.on("window-change", a => a && a())
        session.on("env", a => a && a())
        session.on("shell", a => serveShell(a()))
        session.on("exec", (a, reject, info) => {
          const stream = a(); const result = execResult(String((info && info.command) || ""))
          if (result.stdout) stream.write(result.stdout)
          if (result.stderr) stream.stderr.write(result.stderr)
          stream.exit(result.code); stream.end()
        })
        session.on("sftp", a => attachSftp(a()))
      })
    })
  })
  sshServer.on("error", () => {})
  return new Promise((resolveReady, rejectReady) => {
    sshServer.once("error", rejectReady)
    sshServer.listen(0, "127.0.0.1", () => {
      sshServer.removeListener("error", rejectReady)
      resolveReady({
        port: sshServer.address().port, state, files, attr,
        remoteBytes(name) { return files.get(HOME + "/" + name) },
        close() {
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}

// Stage 01 accessibility evidence: pure keyboard paths, focus visibility/contrast in real DSH light/dark tokens,
// ARIA names and selected-state separation, persisted keyboard settings, connected status names and storage dialog.
// Reuses the real loopback ssh2 fixture from verify-stage03-extensions.mjs (fields committed into this file for isolation).

const THEMES = {
  dark: { dark: true, vars: {
    "--dsw-alias-bg-base": "rgb(21, 21, 23)", "--dsw-alias-bg-layer-1": "rgb(35, 35, 36)", "--dsw-alias-bg-layer-2": "rgb(44, 44, 46)",
    "--dsw-alias-border-l3": "rgba(255, 255, 255, 0.16)", "--dsw-alias-label-primary": "rgb(249, 250, 251)", "--dsw-alias-label-secondary": "rgb(207, 211, 214)",
    "--dsw-alias-state-business-primary": "rgb(122, 170, 255)",
  } },
  light: { dark: false, vars: {
    "--dsw-alias-bg-base": "rgb(255, 255, 255)", "--dsw-alias-bg-layer-1": "rgb(255, 255, 255)", "--dsw-alias-bg-layer-2": "rgb(255, 255, 255)",
    "--dsw-alias-border-l3": "rgba(0, 0, 0, 0.12)", "--dsw-alias-label-primary": "rgb(15, 17, 21)", "--dsw-alias-label-secondary": "rgb(97, 102, 107)",
    "--dsw-alias-state-business-primary": "rgb(65, 118, 230)",
  } },
}
// Values above are the resolved DSH design-platform tokens (deepseek 400/500 and neutral-bluish palette) used by the
// installed app; dark mode is body[data-ds-dark-theme], light mode is its absence with the light token set.

function parseColor(input) {
  if (!input) throw new Error("missing computed color");
  const source = String(input).trim().toLowerCase();
  if (source === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (source === "white") return { r: 255, g: 255, b: 255, a: 1 };
  if (source === "black") return { r: 0, g: 0, b: 0, a: 1 };
  let m = source.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const raw = m[1].trim();
    const channel = value => value.trim().endsWith("%") ? parseFloat(value) * 2.55 : parseFloat(value.trim());
    const alphaOf = value => value.trim().endsWith("%") ? parseFloat(value) / 100 : parseFloat(value.trim());
    if (raw.includes(",")) {
      const nums = raw.split(",").map(channel);
      if (nums.length < 3 || nums.slice(0, 3).some(Number.isNaN)) throw new Error("unparsed rgb color: " + input);
      const alpha = nums.length > 3 ? nums[3] : 1;
      if (Number.isNaN(alpha)) throw new Error("unparsed rgb alpha: " + input);
      return { r: nums[0], g: nums[1], b: nums[2], a: alpha };
    }
    const parts = raw.split("/");
    const channels = parts[0].trim().split(/\s+/).map(channel);
    const alpha = parts.length > 1 ? alphaOf(parts[1]) : 1;
    if (channels.length < 3 || channels.some(Number.isNaN) || Number.isNaN(alpha)) throw new Error("unparsed rgb color: " + input);
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha };
  }
  m = source.match(/^color\(srgb\s+([^)]+)\)$/);
  if (m) {
    const parts = m[1].split("/");
    const channels = parts[0].trim().split(/\s+/).map(value => value.endsWith("%") ? parseFloat(value) / 100 : parseFloat(value));
    let alpha = parts.length > 1 ? parts[1].trim() : "1";
    alpha = alpha.endsWith("%") ? parseFloat(alpha) / 100 : parseFloat(alpha);
    if (channels.length < 3 || channels.some(Number.isNaN) || Number.isNaN(alpha)) throw new Error("unparsed color(srgb) color: " + input);
    return { r: channels[0] * 255, g: channels[1] * 255, b: channels[2] * 255, a: alpha };
  }
  m = source.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/);
  if (m) { const n = parseInt(m[1], 16); return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: m[2] ? parseInt(m[2], 16) / 255 : 1 }; }
  // CSS Color 4 allows Chrome to serialize color-mix() results as OKLab. Convert
  // the computed color back to sRGB before using the same WCAG contrast checks.
  m = source.match(/^oklab\(([^)]+)\)$/);
  if (m) {
    const parts = m[1].split("/"), lab = parts[0].trim().split(/\s+/).map(Number);
    const alpha = parts.length > 1 ? (parts[1].trim().endsWith("%") ? parseFloat(parts[1]) / 100 : parseFloat(parts[1])) : 1;
    if (lab.length < 3 || lab.some(Number.isNaN) || Number.isNaN(alpha)) throw new Error("unparsed oklab color: " + input);
    const [L, A, B] = lab, l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3, mm = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3, s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
    const linear = [4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s];
    const rgb = linear.map(v => Math.max(0, Math.min(1, v > 0.0031308 ? 1.055 * v ** (1 / 2.4) - 0.055 : 12.92 * v)) * 255);
    return { r: rgb[0], g: rgb[1], b: rgb[2], a: alpha };
  }
  throw new Error("unparsed color: " + input);
}
function compositeStack(layers) {
  let out = { r: 0, g: 0, b: 0, a: 0 };
  for (let i = layers.length - 1; i >= 0; i--) {
    const c = parseColor(layers[i]);
    const a = c.a + out.a * (1 - c.a);
    if (a <= 0) { out = { r: 0, g: 0, b: 0, a: 0 }; continue; }
    out = { r: (c.r * c.a + out.r * out.a * (1 - c.a)) / a, g: (c.g * c.a + out.g * out.a * (1 - c.a)) / a, b: (c.b * c.a + out.b * out.a * (1 - c.a)) / a, a };
  }
  return out;
}
function luminance(c) {
  const lin = value => { const v = value / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}
function contrast(fg, bg) {
  let top = fg;
  if (fg.a < 0.999) { const a = fg.a + bg.a * (1 - fg.a); top = { r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a, g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a, b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a, a }; }
  const l1 = luminance(top), l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function rgbText(c) { return "rgba(" + [c.r, c.g, c.b].map(v => Math.round(v)).join(",") + "," + Number(c.a.toFixed(3)) + ")"; }

let assertions = 0, groupsPassed = 0, groupsTotal = 0, tabPresses = 0, keyPresses = 0;
const failures = [], pageErrors = [], ringSamples = [], fieldSamples = [];
function expect(condition, message) { if (!condition) throw new Error(message); assertions++; }
function expectEqual(actual, expected, message) { if (actual !== expected) throw new Error(message + "; actual=" + JSON.stringify(actual) + " expected=" + JSON.stringify(expected)); assertions++; }
async function check(name, fn) {
  groupsTotal++;
  try { await fn(); groupsPassed++; console.log("PASS group: " + name); }
  catch (error) { failures.push({ name, message: error.message }); console.error("FAIL group: " + name + " -> " + error.message); }
}
async function key(page, name) { await page.keyboard.press(name); keyPresses++; }
async function setTheme(page, name) {
  const theme = THEMES[name];
  await page.evaluate(({ name, theme }) => {
    const body = document.body;
    if (theme.dark) body.setAttribute("data-ds-dark-theme", ""); else body.removeAttribute("data-ds-dark-theme");
    body.dataset.sdTestTheme = name;
    for (const [token, value] of Object.entries(theme.vars)) body.style.setProperty(token, value);
  }, { name, theme });
  await sleep(60);
}
async function snapshot(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return { tag: el ? el.tagName : "NONE", text: "", cls: "", ariaLabel: null };
    const cls = typeof el.className === "string" ? el.className : (el.getAttribute("class") || "");
    return {
      tag: el.tagName, id: el.id || "", cls, type: el.getAttribute("type") || "", testid: el.getAttribute("data-testid") || "",
      role: el.getAttribute("role") || "", ariaLabel: el.getAttribute("aria-label"), title: el.getAttribute("title"),
      ariaSelected: el.getAttribute("aria-selected"), ariaExpanded: el.getAttribute("aria-expanded"), ariaModal: el.getAttribute("aria-modal"), ariaControls: el.getAttribute("aria-controls"),
      tabIndex: el.tabIndex, disabled: Boolean(el.disabled), checked: typeof el.checked === "boolean" ? el.checked : null,
      value: typeof el.value === "string" ? el.value : null, text: String((el.innerText || el.textContent || "")).trim().slice(0, 200),
      insideDialog: Boolean(el.closest("[role=dialog]")), inAlertDialog: Boolean(el.closest("[role=alertdialog]")),
      inSessionTab: Boolean(el.closest(".sd-session-tab")), inToolTabs: Boolean(el.closest(".sd-tabs")), focusVisible: el.matches(":focus-visible"),
    };
  });
}
function shortFocus(s) { return [s.tag, s.id ? "#" + s.id : "", s.role ? "role=" + s.role : "", s.ariaLabel ? "aria=" + s.ariaLabel : "", s.text ? JSON.stringify(s.text.slice(0, 20)) : ""].filter(Boolean).join(" "); }
async function tabTo(page, label, match, options = {}) {
  const shift = Boolean(options.shift), max = options.max || 300;
  const trail = [];
  const current = await snapshot(page);
  if (match(current)) return current;
  for (let i = 0; i < max; i++) {
    await key(page, shift ? "Shift+Tab" : "Tab"); tabPresses++;
    const s = await snapshot(page);
    trail.push(shortFocus(s)); if (trail.length > 14) trail.shift();
    if (match(s)) return s;
  }
  throw new Error("Tab" + (shift ? "+Shift" : "") + " 无法到达 " + label + "；最近焦点: " + trail.join(" -> "));
}
async function focusEvidence(page) {
  const ev = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const capture = Boolean(el.classList && el.classList.contains("xd-term-capture"));
    const target = capture ? el.closest(".xd-term-screen") : el;
    if (!target) return { missingTarget: true };
    const cs = getComputedStyle(target);
    const layers = node => { const arr = []; for (let n = node; n; n = n.parentElement) { arr.push(getComputedStyle(n).backgroundColor); if (n.classList && n.classList.contains("sd-root")) break; } return arr; };
    return {
      activeTag: el.tagName, activeClass: typeof el.className === "string" ? el.className : "", capture, targetTag: target.tagName, targetId: target.id || "", targetClass: typeof target.className === "string" ? target.className : "",
      focusVisible: el.matches(":focus-visible"), targetFocusVisible: target.matches(":focus-visible"),
      outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor, outlineOffset: cs.outlineOffset, boxShadow: cs.boxShadow,
      targetLayers: layers(target), parentLayers: layers(target.parentElement),
    };
  });
  if (!ev || ev.missingTarget) throw new Error("no active element / focus target for ring evidence");
  return {
    ...ev, width: parseFloat(ev.outlineWidth) || 0, offset: parseFloat(ev.outlineOffset) || 0,
    targetBg: compositeStack(ev.targetLayers), parentBg: compositeStack(ev.parentLayers),
  };
}
async function expectRing(page, label) {
  let last = null;
  for (const theme of ["dark", "light"]) {
    await setTheme(page, theme);
    const ev = await focusEvidence(page);
    expect(ev.focusVisible, label + " [" + theme + "] 键盘焦点应匹配 :focus-visible；active=" + ev.activeClass);
    expect(ev.outlineStyle === "solid" && ev.width >= 2, label + " [" + theme + "] 应显示 >=2px 实线轮廓；实际 " + ev.outlineStyle + " " + ev.outlineWidth + " offset=" + ev.outlineOffset + " shadow=" + ev.boxShadow);
    const fg = parseColor(ev.outlineColor);
    expect(fg.a >= 0.99, label + " [" + theme + "] 焦点轮廓应不透明；实际 " + ev.outlineColor);
    let bg, ratio;
    if (ev.offset < 0) { bg = ev.targetBg; ratio = contrast(fg, bg); }
    else if (ev.offset > 0) { bg = ev.parentBg; ratio = contrast(fg, bg); }
    else { bg = ev.parentBg; ratio = Math.min(contrast(fg, ev.targetBg), contrast(fg, ev.parentBg)); }
    const record = { label, theme, ratio: Number(ratio.toFixed(2)), outline: ev.width + "px " + ev.outlineStyle + " offset " + ev.offset + "px", fg: ev.outlineColor, bg: rgbText(bg), target: ev.capture ? ".xd-term-screen(ancestor)" : ev.targetTag + (ev.targetId ? "#" + ev.targetId : "") };
    ringSamples.push(record);
    expect(ratio >= 3, label + " [" + theme + "] 焦点轮廓对比度应 >=3:1；实际 " + ratio.toFixed(2) + ":1 outline=" + ev.outlineColor + " surface=" + rgbText(bg) + " " + record.outline + " target=" + record.target);
    last = { ...ev, ratio, theme };
  }
  await setTheme(page, "dark");
  return last;
}
async function expectTextContrast(page, label, locator) {
  for (const theme of ["dark", "light"]) {
    await setTheme(page, theme);
    const colors = await locator.evaluate(el => { const layers = []; for (let n = el; n; n = n.parentElement) layers.push(getComputedStyle(n).backgroundColor); return { color: getComputedStyle(el).color, layers }; });
    const bg = compositeStack(colors.layers), fg = parseColor(colors.color);
    expect(bg.a >= 0.99, label + " [" + theme + "] 合成后的背景应为不透明主题底色；实际 " + rgbText(bg) + " layers=" + colors.layers.join(" | "));
    const ratio = contrast(fg, bg);
    fieldSamples.push({ label, theme, ratio: Number(ratio.toFixed(2)), fg: colors.color, bg: rgbText(bg) });
    expect(ratio >= 4.5, label + " [" + theme + "] 文本与合成背景对比度应 >=4.5:1；实际 " + ratio.toFixed(2) + ":1 fg=" + colors.color + " bg=" + rgbText(bg));
  }
  await setTheme(page, "dark");
}
async function emphasis(page, selector) {
  return page.evaluate(selector => {
    const el = document.querySelector(selector); if (!el) return null;
    const cs = getComputedStyle(el); const inner = el.matches("[role=tab]") ? el : el.querySelector("[role=tab]");
    return { background: cs.backgroundColor, borderColor: cs.borderColor, color: cs.color, boxShadow: cs.boxShadow, outlineStyle: cs.outlineStyle, ariaSelected: inner ? inner.getAttribute("aria-selected") : el.getAttribute("aria-selected") };
  }, selector);
}
function emphasisCore(value) { return value ? { background: value.background, borderColor: value.borderColor, color: value.color, boxShadow: value.boxShadow, ariaSelected: value.ariaSelected } : null; }
async function getJsonAt(base, route) { const response = await fetch(base + "/shelldock/api" + route); const text = await response.text(); expectEqual(response.status, 200, route + " HTTP"); return JSON.parse(text); }

const dataDir = await mkdtemp(path.join(tmpdir(), "shelldock-browser-a11y01-"))
let store, connections, terminal, transfers, monitor, api, server, browser, fixture
const A11Y_HOST_NAME = "stage01-fixture"
try {
  store = openShellDockStore({ dataDir })
  const records = new Map()
  const vault = {
    async readRecord(key) { return records.has(key) ? structuredClone(records.get(key)) : undefined },
    async modifyRecord(key, update) { const next = await update(records.has(key) ? structuredClone(records.get(key)) : undefined); if (next !== undefined) records.set(key, structuredClone(next)) },
    async deleteRecord(key) { records.delete(key) },
  }
  connections = createConnectionService({ store, getCredentials: () => vault })
  terminal = createTerminalService({ connections })
  transfers = createTransferService({ connections })
  monitor = createMonitorService({ connections })
  api = createApiHandler({ store, connections, terminal, transfers, monitor })
  fixture = await startSshFixture()

  const assets = { "/": ["index.html", "text/html; charset=utf-8"], "/harness.js": ["harness.js", "text/javascript; charset=utf-8"], "/client.js": [path.join(project, "client.js"), "text/javascript; charset=utf-8"] }
  server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://localhost").pathname
      if (pathname.startsWith("/shelldock/api/")) return void api(req, res)
      const item = assets[pathname]
      if (!item) { res.writeHead(404); res.end("not found"); return }
      const [file, type] = item
      const payload = await readFile(path.isAbsolute(file) ? file : path.join(here, file))
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" }); res.end(payload)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const base = "http://127.0.0.1:" + server.address().port
  const post = async (route, body) => { const response = await fetch(base + "/shelldock/api" + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const text = await response.text(); expectEqual(response.status, 200, route + " HTTP"); return JSON.parse(text) }
  const getJson = route => getJsonAt(base, route)
  await post("/hosts/save", { name: A11Y_HOST_NAME, address: "127.0.0.1", port: fixture.port, username: USERNAME, folderId: null, authType: "password", credential: { mode: "set", value: PASSWORD }, options: { exec: { enabled: true } } })

  const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean).find(candidate => existsSync(candidate))
  if (!executablePath) throw new Error("Chrome/Chromium not found")
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 } })
  const page = await context.newPage()
  page.on("pageerror", error => pageErrors.push(error.stack || String(error)))
  await page.goto(base)
  await page.evaluate(() => window.__harness.start())
  await until(async () => await page.locator("[data-testid=open-shelldock]").isVisible(), "isolated DSH slot harness exposes the ShellDock sidebar entry")
  // Pure keyboard enters the product for the first time: Tab to the host slot button, Enter selects the main panel.
  await key(page, "Tab")
  let focused = await snapshot(page)
  expectEqual(focused.testid, "open-shelldock", "首次 Tab 应聚焦模拟 DSH 侧栏中的 ShellDock 入口")
  await key(page, "Enter")
  await page.locator("[data-testid=workspace-grid]").waitFor({ state: "visible", timeout: 20000 })
  await setTheme(page, "dark")
  const termLines = async () => (await page.locator(".xd-term .xd-term-line").allInnerTexts()).map(line => line.replace(/\u00a0/g, " ").trim())
  let settingsReturned = false
  let storageReturned = false

  await check("WS-02.2/WS-11 壳层角色、帮助可发现性与未连接状态点名称", async () => {
    expectEqual((await page.locator(".sd-root h1").innerText()).trim(), "远港 · ShellDock", "工作台标题")
    expectEqual(await page.getByRole("region", { name: "左上：当前会话监控", exact: true }).count(), 1, "监控区应有区域名称")
    expectEqual(await page.locator("#sd-keyboard-help").count(), 0, "键盘帮助默认折叠")
    const top = page.locator(".sd-top .sd-dot[role=img]")
    expectEqual(await top.count(), 1, "页头状态点 role=img")
    expectEqual(await top.getAttribute("aria-label"), "尚未连接任何会话", "未连接页头状态名称")
    expectEqual(await top.getAttribute("title"), "尚未连接任何会话", "状态点 title 与名称一致")
    const monitorDot = page.locator('.sd-zone[aria-label="左上：当前会话监控"] .sd-dot[role=img]')
    expectEqual(await monitorDot.getAttribute("aria-label"), "监控未连接，无遥测数据", "监控状态点未连接名称")
    expectEqual(await monitorDot.getAttribute("title"), "监控未连接，无遥测数据", "监控状态点 title")
    const terminalDot = page.locator('.sd-zone[aria-label="中央：终端与命令输入"] .sd-dot[role=img]')
    expectEqual(await terminalDot.count(), 1, "终端状态点 role=img")
    expectEqual(await terminalDot.getAttribute("aria-label"), "快速连接（空白）", "终端状态点未连接名称")
    expectEqual(await terminalDot.getAttribute("title"), "快速连接（空白）", "终端状态点 title")
    expectEqual(await page.getByRole("img", { name: "尚未连接任何会话", exact: true }).count(), 1, "状态点可按 role=img 名称定位")
    let s = await tabTo(page, "布局与尺寸", x => x.tag === "BUTTON" && x.text === "布局与尺寸")
    expectEqual(s.ariaExpanded, "false", "布局触发器初始 aria-expanded=false")
    expectEqual(s.ariaControls, "sd-layout-panel", "布局触发器 aria-controls")
    await expectRing(page, "页头 布局与尺寸 触发器")
    await key(page, "Enter")
    await until(async () => await page.locator("#sd-layout-panel").isVisible(), "Enter 打开布局与尺寸面板")
    expectEqual((await snapshot(page)).ariaExpanded, "true", "Enter 后布局触发器 aria-expanded=true")
    expectEqual(await page.getByRole("region", { name: "布局尺寸非拖拽调整", exact: true }).count(), 1, "布局面板应有可访问区域名称")
    s = await tabTo(page, "键盘帮助", x => x.tag === "BUTTON" && x.text === "键盘帮助")
    expectEqual(s.ariaExpanded, "false", "帮助触发器初始 aria-expanded=false")
    expectEqual(s.ariaControls, "sd-keyboard-help", "帮助触发器 aria-controls")
    await expectRing(page, "页头 键盘帮助 触发器")
    await key(page, "Enter")
    const help = page.locator('#sd-keyboard-help[role=region][aria-label="键盘操作帮助"]')
    await help.waitFor({ state: "visible" })
    expectEqual((await snapshot(page)).ariaExpanded, "true", "Enter 后帮助 aria-expanded=true")
    const helpText = await help.innerText()
    expect(helpText.includes("Tab / Shift+Tab") && helpText.includes("Enter 或空格") && helpText.includes("方向键") && helpText.includes("Esc"), "键盘帮助文本应说明 Tab/Enter/方向键/Esc 路径；实际: " + helpText.slice(0, 180))
    expect(helpText.includes("按 F6 释放键盘捕获") && helpText.includes("不向远端发送输入"), "可发现键盘帮助应说明终端 F6 脱离键盘捕获且不发送远端输入；实际: " + helpText.slice(-220))
    await key(page, "Escape")
    await help.waitFor({ state: "detached" })
    await key(page, "Shift+Tab")
    await key(page, "Enter")
    await page.locator("#sd-layout-panel").waitFor()
  })

  await check("WS-11.1-3 布局与尺寸面板：滑块只读标签、纯键盘调整/恢复默认并提交", async () => {
    const optionsButton = await tabTo(page, "页头 选项中心", x => x.tag === "BUTTON" && x.text === "选项中心")
    expectEqual(optionsButton.ariaLabel, null, "页头选项中心以可见文字命名")
    await tabTo(page, "页头 存储管理", x => x.tag === "BUTTON" && x.text === "存储管理")
    const names = ["调整左栏宽度", "调整右栏宽度", "调整会话监控高度", "调整底部布局的终端高度"]
    const ranges = await page.locator(".sd-layout-field input[type=range]").evaluateAll(els => els.map(el => ({ name: el.getAttribute("aria-label"), min: el.min, max: el.max, value: el.value })))
    expectEqual(ranges.length, 4, "布局面板有四个可键盘调整的范围控件")
    for (let i = 0; i < names.length; i++) {
      expectEqual(ranges[i].name, names[i], "滑块 " + i + " aria-label")
      expectEqual(await page.getByRole("slider", { name: names[i], exact: true }).count(), 1, "原生 range 应有 role=slider 名称 " + names[i])
    }
    let s = await tabTo(page, "调整左栏宽度滑块", x => x.tag === "INPUT" && x.ariaLabel === "调整左栏宽度")
    expectEqual(s.type, "range", "左栏宽度是原生 range")
    await expectRing(page, "布局面板 调整左栏宽度 滑块")
    await key(page, "Home")
    await until(async () => (await page.getByRole("slider", { name: "调整左栏宽度" }).inputValue()) === "240", "Home 将左栏宽度移到最小值 240")
    await key(page, "ArrowRight")
    await until(async () => (await page.getByRole("slider", { name: "调整左栏宽度" }).inputValue()) === "250", "ArrowRight 将左栏宽度递增到 250")
    await until(async () => (await getJson("/bootstrap")).layout.value.leftWidth === 250, "左栏宽度 250 通过布局 API 持久化")
    expect((await page.locator(".sd-layout-field output").first().innerText()).includes("250 DIP"), "滑块 output 同步显示 250 DIP")
    s = await tabTo(page, "调整会话监控高度滑块", x => x.tag === "INPUT" && x.ariaLabel === "调整会话监控高度")
    expectEqual(s.type, "range", "会话监控高度是原生 range")
    await key(page, "Home")
    await until(async () => (await page.getByRole("slider", { name: "调整会话监控高度" }).inputValue()) === "110", "Home 将会话监控高度移到最小值 110")
    await key(page, "ArrowRight")
    await until(async () => (await page.getByRole("slider", { name: "调整会话监控高度" }).inputValue()) === "120", "方向键将会话监控高度递增到 120")
    await until(async () => (await getJson("/bootstrap")).layout.value.monitorHeight === 120, "会话监控高度 120 持久化")
    s = await tabTo(page, "调整底部布局的终端高度滑块", x => x.tag === "INPUT" && x.ariaLabel === "调整底部布局的终端高度")
    expectEqual(s.type, "range", "终端高度是原生 range")
    await key(page, "Home")
    await until(async () => (await page.getByRole("slider", { name: "调整底部布局的终端高度" }).inputValue()) === "300", "Home 将终端高度移到最小值 300")
    await key(page, "ArrowRight")
    await until(async () => (await page.getByRole("slider", { name: "调整底部布局的终端高度" }).inputValue()) === "310", "方向键将终端高度递增到 310")
    await until(async () => (await getJson("/bootstrap")).layout.value.terminalHeight === 310, "终端高度 310 持久化")
    s = await tabTo(page, "全部恢复默认按钮", x => x.tag === "BUTTON" && x.text === "全部恢复默认")
    await expectRing(page, "布局面板 全部恢复默认 按钮")
    await key(page, "Enter")
    await until(async () => { const l = (await getJson("/bootstrap")).layout.value; return l.leftWidth === 280 && l.monitorHeight === 190 && l.terminalHeight === 380 }, "Enter 激活全部恢复默认并提交默认尺寸")
    expectEqual(await page.getByRole("slider", { name: "调整左栏宽度" }).inputValue(), "280", "恢复默认后左栏宽度回到 280")
  })

  await check("SET-01/WS-02.2 选项中心：键盘导航、焦点陷阱、深/浅焦点可见、选中强调保持与保存", async () => {
    let s = await tabTo(page, "页头 选项中心", x => x.tag === "BUTTON" && x.text === "选项中心", { shift: true, max: 20 })
    await expectRing(page, "页头 选项中心 触发器")
    await key(page, "Enter")
    const dialog = page.locator('.sd-modal[role=dialog][aria-labelledby="sd-settings-title"]')
    await dialog.waitFor({ state: "visible", timeout: 5000 })
    await until(async () => (await page.locator("#sd-tab-general").getAttribute("aria-selected")) === "true", "首次打开选项中心时通用分组为选中分组")
    expectEqual(await dialog.getAttribute("aria-modal"), "true", "选项中心 aria-modal=true")
    expectEqual(await page.getByRole("dialog", { name: "选项中心", exact: true }).count(), 1, "选项中心可访问名称")
    await until(async () => (await snapshot(page)).ariaLabel === "关闭选项中心", "打开选项中心后初始焦点在关闭按钮")
    await expectRing(page, "选项中心 关闭按钮")
    await key(page, "Shift+Tab")
    s = await snapshot(page)
    expect(s.insideDialog, "从首个控件 Shift+Tab 应被焦点陷阱留在对话框内；实际焦点 " + shortFocus(s))
    expectEqual(s.text, "取消", "关闭按钮 Shift+Tab 回绕到最后一个可操作按钮 取消")
    await key(page, "Tab")
    s = await snapshot(page)
    expectEqual(s.ariaLabel, "关闭选项中心", "Tab 从末尾回绕到首个控件 关闭选项中心")
    await tabTo(page, "设置分组 通用 标签", x => x.id === "sd-tab-general", { max: 5 })
    s = await snapshot(page)
    expectEqual(s.role, "tab", "设置分组标签 role=tab")
    expectEqual(s.ariaSelected, "true", "当前分组 通用 aria-selected=true")
    expectEqual(s.ariaControls, "sd-settings-pane", "分组标签 aria-controls")
    expectEqual(await page.getByRole("tablist", { name: "设置分组", exact: true }).count(), 1, "设置分组 tablist 名称")
    await expectRing(page, "选项中心 当前选中分组标签 通用")
    const focusedGroup = await emphasis(page, "#sd-tab-general")
    expect(focusedGroup && parseColor(focusedGroup.background).a > 0, "当前选中分组应有非透明强调背景；实际 " + JSON.stringify(focusedGroup))
    await tabTo(page, "设置内容面板", x => x.id === "sd-settings-pane", { max: 4 })
    s = await snapshot(page)
    expectEqual(s.role, "tabpanel", "设置内容 role=tabpanel")
    s = await tabTo(page, "减少动效 switch", x => x.tag === "INPUT" && x.ariaLabel === "减少动效", { max: 6 })
    expectEqual(s.ariaLabel, "减少动效", "设置控件由 label 关联并有可访问名称")
    await expectTextContrast(page, "选项中心 减少动效 label", dialog.locator('label[for="sd-control-general.reduceMotion"]'))
    await expectRing(page, "选项中心 减少动效 switch")
    const awayGroup = await emphasis(page, "#sd-tab-general")
    expectEqual(JSON.stringify(emphasisCore(awayGroup)), JSON.stringify(emphasisCore(focusedGroup)), "焦点从选中分组移到控件后，aria-selected 强调背景/边框/阴影/颜色不应改变")
    await tabTo(page, "设置分组 通用 标签", x => x.id === "sd-tab-general", { shift: true, max: 6 })
    await key(page, "ArrowDown")
    await until(async () => (await snapshot(page)).id === "sd-tab-layout", "ArrowDown 将分组焦点移到 布局与关闭")
    s = await snapshot(page)
    expectEqual(s.ariaSelected, "true", "ArrowDown 后布局与关闭 aria-selected=true")
    expectEqual(await dialog.locator("#sd-settings-pane").getAttribute("aria-labelledby"), "sd-tab-layout", "tabpanel aria-labelledby 跟随选中分组")
    s = await tabTo(page, "新会话自动选中标签 switch", x => x.role === "switch" && x.ariaLabel === "新会话自动选中标签", { max: 8 })
    expectEqual(s.checked, true, "新会话自动选中标签默认 checked")
    await expectRing(page, "选项中心 新会话自动选中标签 switch")
    await key(page, "Space")
    s = await snapshot(page)
    expectEqual(s.checked, false, "Space 切换 switch 为关闭")
    s = await tabTo(page, "应用并保存按钮", x => x.tag === "BUTTON" && x.text === "应用并保存", { max: 30 })
    expectEqual(s.disabled, false, "修改后 应用并保存 可用")
    await expectRing(page, "选项中心 主按钮 应用并保存")
    await key(page, "Enter")
    await until(async () => (await dialog.locator(".sd-modal-message").innerText()).includes("已保存并提交"), "Enter 激活应用并保存并显示成功状态")
    await until(async () => (await getJson("/bootstrap")).settings.values["layout.autoSelectNewTab"] === false, "设置通过真实 API 提交到 SQLite")
    expect((await snapshot(page)).insideDialog, "保存完成后焦点仍在选项中心内")
    await key(page, "Escape")
    await until(async () => (await dialog.count()) === 0, "Escape 关闭选项中心")
    await until(async () => { const s2 = await snapshot(page); return s2.tag === "BUTTON" && s2.text === "选项中心" && !s2.insideDialog }, "Escape 关闭后焦点归还页头 选项中心 触发器")
    settingsReturned = true
    await expectRing(page, "Escape 归还焦点后的 选项中心 触发器")
    await key(page, "Enter")
    await dialog.waitFor({ state: "visible" })
    await until(async () => (await snapshot(page)).ariaLabel === "关闭选项中心", "重开后初始焦点在关闭按钮")
    await until(async () => (await page.locator("#sd-tab-general").getAttribute("aria-selected")) === "true", "重开后界面分组状态同步回通用")
    await tabTo(page, "设置分组 通用 标签", x => x.id === "sd-tab-general", { max: 5 })
    await key(page, "ArrowDown")
    await until(async () => (await snapshot(page)).id === "sd-tab-layout", "重开后 ArrowDown 到布局分组")
    s = await tabTo(page, "新会话自动选中标签 switch", x => x.role === "switch" && x.ariaLabel === "新会话自动选中标签", { max: 8 })
    expectEqual(s.checked, false, "仅键盘关闭重开后 switch 仍为 false")
    await key(page, "Escape")
    await until(async () => (await dialog.count()) === 0, "再次 Escape 关闭选项中心")
    await until(async () => { const s2 = await snapshot(page); return s2.tag === "BUTTON" && s2.text === "选项中心" && !s2.insideDialog }, "再次关闭后焦点归还触发器")
  })

  await check("SET-01 重载页面后：纯键盘重新打开选项中心确认设置已持久化", async () => {
    await page.reload()
    await page.evaluate(() => window.__harness.start())
    await until(async () => await page.locator("[data-testid=open-shelldock]").isVisible(), "reload 后 harness 重新渲染")
    const restored = await page.locator("[data-testid=workspace-grid]").isVisible().catch(() => false)
    if (!restored) { await tabTo(page, "重载后的 ShellDock 侧栏入口", x => x.testid === "open-shelldock"); await key(page, "Enter") }
    await page.locator("[data-testid=workspace-grid]").waitFor({ state: "visible", timeout: 20000 })
    await setTheme(page, "dark")
    await tabTo(page, "重载后的页头 选项中心", x => x.tag === "BUTTON" && x.text === "选项中心" + "" && !x.insideDialog, { max: 80 })
    await key(page, "Enter")
    const dialog = page.locator('.sd-modal[role=dialog][aria-labelledby="sd-settings-title"]')
    await dialog.waitFor({ state: "visible", timeout: 5000 })
    await until(async () => (await snapshot(page)).ariaLabel === "关闭选项中心", "重载后打开对话框焦点在关闭按钮")
    await tabTo(page, "重载后设置分组 通用 标签", x => x.id === "sd-tab-general", { max: 5 })
    await key(page, "ArrowDown")
    await until(async () => (await snapshot(page)).id === "sd-tab-layout", "重载后 ArrowDown 到布局分组")
    const s = await tabTo(page, "重载后 新会话自动选中标签 switch", x => x.role === "switch" && x.ariaLabel === "新会话自动选中标签", { max: 8 })
    expectEqual(s.checked, false, "重载后界面中 switch 仍为 false")
    expectEqual((await getJson("/bootstrap")).settings.values["layout.autoSelectNewTab"], false, "重载后服务端仍保存 layout.autoSelectNewTab=false")
    await key(page, "Escape")
    await until(async () => (await dialog.count()) === 0, "重载后 Escape 关闭选项中心")
    await until(async () => { const s2 = await snapshot(page); return s2.tag === "BUTTON" && s2.text === "选项中心" && !s2.insideDialog }, "重载后关闭焦点归还触发器")
  })

  await check("WS-11/WS-02 SET-01 连接链路：搜索框 Enter 发起真实 SSH、核对指纹并报告已连接状态点", async () => {
    let s = await tabTo(page, "搜索连接 searchbox", x => x.tag === "INPUT" && x.type === "search" && x.ariaLabel === "搜索连接", { max: 120 })
    expectEqual(s.ariaLabel, "搜索连接", "搜索框具有可访问名称")
    await expectRing(page, "快速连接 搜索连接 输入框")
    const afterSearchRing = await snapshot(page)
    expectEqual(afterSearchRing.ariaLabel, "搜索连接", "检查焦点环后焦点仍在搜索框")
    await expectTextContrast(page, "快速连接 搜索连接 输入框", page.locator('.sd-quick input[type=search][aria-label="搜索连接"]'))
    const afterSearchContrast = await snapshot(page)
    expectEqual(afterSearchContrast.ariaLabel, "搜索连接", "检查字段对比度后焦点仍在搜索框")
    expectEqual(await page.getByRole("listbox", { name: "快速连接主机", exact: true }).count(), 1, "快速连接 listbox 名称")
    const row = page.locator('.sd-quick [role=option][data-kind=host]', { hasText: A11Y_HOST_NAME }).first()
    await until(async () => (await row.count()) === 1 && (await row.getAttribute("aria-selected")) === "true", "唯一保存主机在搜索框聚焦时为选中 option")
    const rowStyle = await row.evaluate(el => ({ bg: getComputedStyle(el).backgroundColor, shadow: getComputedStyle(el).boxShadow }))
    expect(parseColor(rowStyle.bg).a > 0, "聚焦搜索框时选中主机行仍保留强调背景；实际 " + rowStyle.bg)
    await page.keyboard.type(A11Y_HOST_NAME, { delay: 10 })
    await until(async () => (await row.count()) === 1 && (await row.getAttribute("aria-selected")) === "true", "实时搜索过滤后仍选中唯一主机")
    const beforeConnectEnter = await snapshot(page)
    expect(beforeConnectEnter.ariaLabel === "搜索连接" && beforeConnectEnter.value === A11Y_HOST_NAME, "输入主机名后焦点与搜索值保持在搜索框")
    await key(page, "Enter")
    const confirm = page.getByRole("alertdialog", { name: "首次连接：核对主机指纹", exact: true })
    await until(async () => await confirm.isVisible(), "搜索框 Enter 触发首次连接指纹核对 alertdialog")
    await until(async () => (await snapshot(page)).inAlertDialog, "指纹核对对话框应接管焦点")
    await tabTo(page, "核对无误，信任并连接按钮", x => x.tag === "BUTTON" && x.text.includes("核对无误"), { max: 8 })
    await key(page, "Enter")
    await page.locator(".xd-term-screen").waitFor({ state: "visible", timeout: 25000 })
    await until(async () => (await termLines()).some(line => line.includes("tester@tester-box")), "真实 ssh2 shell 提示符在终端渲染")
    const top = page.locator(".sd-top .sd-dot[role=img]")
    expectEqual(await top.getAttribute("aria-label"), "1 个 SSH 会话已连接", "已连接页头状态名称")
    expectEqual(await top.getAttribute("title"), "1 个 SSH 会话已连接", "已连接页头 title")
    expect((await top.getAttribute("class")).includes("ok"), "已连接页头状态点使用 ok 样式")
    const terminalDot = page.locator('.sd-zone[aria-label="中央：终端与命令输入"] .sd-dot[role=img]')
    expectEqual(await terminalDot.getAttribute("aria-label"), "SSH 会话已连接", "已连接终端状态名称")
    expectEqual(await terminalDot.getAttribute("title"), "SSH 会话已连接", "已连接终端状态 title")
    expect((await terminalDot.getAttribute("class")).includes("ok"), "已连接终端状态点使用 ok 样式")
    expectEqual(await page.getByRole("img", { name: "1 个 SSH 会话已连接", exact: true }).count(), 1, "已连接页头状态可按 role=img 定位")
    expectEqual(await page.getByRole("img", { name: "SSH 会话已连接", exact: true }).count(), 1, "已连接终端状态可按 role=img 定位")
    const monitorDot = page.locator('.sd-zone[aria-label="左上：当前会话监控"] .sd-dot[role=img]')
    const monitorLabel = await monitorDot.getAttribute("aria-label")
    expect(Boolean(monitorLabel) && monitorLabel !== "监控未连接，无遥测数据", "连接后监控状态名应更新实际采样状态；实际 " + monitorLabel)
    expectEqual(await monitorDot.getAttribute("title"), monitorLabel, "连接后监控状态 title 与 aria-label 一致")
  })

  await check("WS-02.2 会话标签选中强调与键盘焦点分离；搜索框/终端焦点可见；终端纯键盘执行 whoami", async () => {
    let s = await tabTo(page, "已连接会话标签 role=tab", x => x.inSessionTab && x.role === "tab", { max: 300 })
    expectEqual(s.ariaSelected, "true", "活动会话标签 aria-selected=true")
    expect(s.text.includes(A11Y_HOST_NAME), "会话标签名称包含主机名 " + A11Y_HOST_NAME + "；实际 " + s.text)
    await expectRing(page, "已选中的会话标签 role=tab")
    const before = await emphasis(page, '.sd-session-tab[data-selected="true"]')
    expect(before && parseColor(before.background).a > 0, "选中会话标签外层应有强调背景；实际 " + JSON.stringify(before))
    expect(before.boxShadow !== "none", "选中会话标签外层应有强调阴影/内边界")
    expectEqual(await page.locator('.sd-session-tab[data-selected="true"] > button[role=tab]').getAttribute("aria-selected"), "true", "会话标签保留 role=tab 与 aria-selected")
    s = await tabTo(page, "会话连接的搜索框", x => x.tag === "INPUT" && x.type === "search" && x.ariaLabel === "搜索连接", { max: 60 })
    const after = await emphasis(page, '.sd-session-tab[data-selected="true"]')
    expectEqual(JSON.stringify(emphasisCore(after)), JSON.stringify(emphasisCore(before)), "焦点移到搜索框后，选中会话标签背景/边框/阴影/颜色及 aria-selected 保持")
    expectEqual(await page.locator('.sd-session-tab[data-selected="true"] > button[role=tab]').getAttribute("aria-selected"), "true", "焦点移开后会话标签仍为选中")
    const selectedRow = page.locator('.sd-quick [role=option][data-kind=host][aria-selected="true"]')
    await until(async () => (await selectedRow.count()) === 1, "焦点在搜索框时主机 option 保持 aria-selected")
    const rowBg = await selectedRow.first().evaluate(el => getComputedStyle(el).backgroundColor)
    expect(parseColor(rowBg).a > 0, "选中主机 option 在搜索框聚焦时保留强调背景；实际 " + rowBg)
    s = await tabTo(page, "终端键盘输入 textarea.xd-term-capture", x => x.cls.includes("xd-term-capture"), { max: 160 })
    expectEqual(s.tag, "TEXTAREA", "终端键盘捕获控件为 textarea")
    expectEqual(s.tabIndex, 0, "已连接终端的输入 textarea 可由 Tab 聚焦")
    await expectRing(page, "终端键盘输入 textarea（屏幕外轮廓）")
    await page.keyboard.type("whoami", { delay: 15 })
    await key(page, "Enter")
    await until(async () => (await termLines()).some(line => line === "tester"), "纯键盘在终端执行 whoami 并显示 tester")
    expect((await termLines()).some(line => line.includes("whoami")), "whoami 命令在终端回显")
    expect(fixture.state.shellInput.includes("whoami\r"), "真实 ssh2 fixture 收到键盘输入字节 whoami\\r")
    s = await snapshot(page)
    expect((s.ariaLabel || "").includes("F6") && (s.title || "").includes("F6"), "终端键盘捕获控件应以 aria-label/title 可发现地注明 F6 出口；实际 label=" + s.ariaLabel + " title=" + s.title)
    const beforeTabBytes = fixture.state.shellInput.length
    await key(page, "Tab")
    await until(async () => fixture.state.shellInput.length > beforeTabBytes, "普通 Tab 应作为输入字节发送给远端 Shell")
    expectEqual(fixture.state.shellInput.slice(beforeTabBytes), "\t", "普通 Tab 仍向真实 Shell 发送补全字节 \\t")
    s = await snapshot(page)
    expect(s.cls.includes("xd-term-capture"), "普通 Tab 发送补全后焦点应留在终端 textarea；实际 " + shortFocus(s))
    const beforeF6 = fixture.state.shellInput
    await key(page, "F6")
    await until(async () => (await snapshot(page)).id === "sd-command-input", "F6 释放终端键盘捕获并将焦点移到命令输入框")
    await sleep(180)
    s = await snapshot(page)
    expectEqual(s.tag, "INPUT", "F6 后活动控件是原生 input")
    expectEqual(s.ariaLabel, "命令输入", "F6 后焦点从终端捕获转到命令输入框")
    expectEqual(fixture.state.shellInput, beforeF6, "F6 只移动焦点，不向远端 Shell 发送任何输入字节")
  })

  await check("WS-02.2/WS-11 工具页：六页 tablist 不变、方向键切换、选中强调保持与返回终端", async () => {
    let s = await tabTo(page, "当前选中的工具页标签", x => x.inToolTabs && x.role === "tab" && x.ariaSelected === "true", { max: 30 })
    expectEqual(s.id, "sd-tool-tab-files", "初始活动工具页为 文件")
    const details = await page.locator('.sd-tabs [role=tab]').evaluateAll(els => els.map(el => ({ id: el.id, name: (el.innerText || "").trim(), selected: el.getAttribute("aria-selected"), tabIndex: el.tabIndex, controls: el.getAttribute("aria-controls") })))
    expectEqual(details.length, 6, "右下工具页始终是六页")
    expectEqual(JSON.stringify(details.map(x => x.name)), JSON.stringify(["文件", "传输", "隧道", "进程", "网络", "命令"]), "工具页标签可见名称")
    expectEqual(JSON.stringify(details.map(x => x.selected)), JSON.stringify(["true", "false", "false", "false", "false", "false"]), "只有活动工具页 aria-selected=true")
    expect(details.every(x => x.controls === "sd-tool-pane"), "每个工具页标签 aria-controls=sd-tool-pane")
    expectEqual(details.filter(x => x.tabIndex === 0).length, 1, "工具页 tablist 只有一个 roving tabindex=0")
    expectEqual(await page.getByRole("tablist", { name: "工具页", exact: true }).count(), 1, "工具页 tablist 可访问名称")
    expectEqual(await page.locator('.sd-body[role=tabpanel]#sd-tool-pane').getAttribute("aria-labelledby"), "sd-tool-tab-files", "初始 tabpanel aria-labelledby")
    await expectRing(page, "当前选中工具页标签 文件")
    const focusedTab = await emphasis(page, "#sd-tool-tab-files")
    expect(parseColor(focusedTab.background).a > 0, "选中工具页标签应有强调背景；实际 " + JSON.stringify(focusedTab))
    await key(page, "ArrowRight")
    await until(async () => (await snapshot(page)).id === "sd-tool-tab-transfers", "ArrowRight 将工具页焦点移到 传输")
    s = await snapshot(page)
    expectEqual(s.ariaSelected, "true", "方向键切换后 传输 aria-selected=true")
    expectEqual(await page.locator('#sd-tool-pane[role=tabpanel]').getAttribute("aria-labelledby"), "sd-tool-tab-transfers", "ArrowRight 后 tabpanel 关联传输页")
    await until(async () => (await getJson("/bootstrap")).layout.value.activeTool === "transfers", "方向键切换 activeTool=transfers 提交持久化")
    await page.locator("#sd-tool-pane .xd-tool.xd-transfers").waitFor({ state: "visible", timeout: 10000 })
    await expectRing(page, "当前选中工具页标签 传输")
    const beforeLeave = await emphasis(page, "#sd-tool-tab-transfers")
    await tabTo(page, "右下工具内容面板", x => x.id === "sd-tool-pane" && x.role === "tabpanel", { max: 4 })
    await expectRing(page, "右下工具内容面板 role=tabpanel")
    const afterLeave = await emphasis(page, "#sd-tool-tab-transfers")
    expectEqual(JSON.stringify(emphasisCore(afterLeave)), JSON.stringify(emphasisCore(beforeLeave)), "焦点从选中工具页移到 tabpanel 后，aria-selected 强调背景/边框/阴影/颜色不应改变")
    const filesNow = await page.locator('#sd-tool-tab-files').evaluate(el => ({ selected: el.getAttribute("aria-selected"), tabIndex: el.tabIndex }))
    expectEqual(filesNow.selected, "false", "旧工具页 aria-selected 更新为 false")
    expectEqual(filesNow.tabIndex, -1, "非活动工具页退出 Tab 顺序")
    s = await tabTo(page, "返回终端 textarea.xd-term-capture", x => x.cls.includes("xd-term-capture"), { shift: true, max: 12 })
    await page.keyboard.type("pwd", { delay: 15 })
    await key(page, "Enter")
    await until(async () => (await termLines()).some(line => line === "/home/tester"), "从工具区纯键盘返回终端后执行 pwd 输出 /home/tester")
    expect(fixture.state.shellInput.includes("pwd\r"), "真实 ssh2 fixture 收到返回终端后的输入字节 pwd\\r")
    await expectTextContrast(page, "选项中心样式外的工作台终态界面语言", page.locator(".sd-root .sd-actions .sd-btn").first())
  })

  await check("SET-10 存储管理入口：Tab/Enter 打开 role=dialog、Esc/关闭按钮关闭并归还焦点、不新增工具页", async () => {
    expect((await snapshot(page)).cls.includes("xd-term-capture"), "返回终端执行 pwd 后焦点仍在终端捕获控件，准备纯键盘 F6 离开")
    await key(page, "F6")
    await until(async () => (await snapshot(page)).id === "sd-command-input", "pwd 后 F6 将焦点释放到命令输入框")
    let s = await tabTo(page, "页头 存储管理 入口", x => x.tag === "BUTTON" && x.text === "存储管理", { max: 300 })
    await expectRing(page, "页头 存储管理 入口")
    await key(page, "Enter")
    const dialog = page.locator('.sd-dialog[role=dialog][aria-label="存储管理"]')
    await dialog.waitFor({ state: "visible", timeout: 5000 })
    expectEqual(await dialog.getAttribute("aria-modal"), "true", "存储管理 aria-modal=true")
    expectEqual(await page.getByRole("dialog", { name: "存储管理", exact: true }).count(), 1, "存储管理对话框可访问名称")
    await until(async () => (await snapshot(page)).ariaLabel === "关闭存储管理", "打开存储管理后初始焦点在关闭按钮")
    s = await snapshot(page)
    expect(s.insideDialog, "存储管理初始焦点位于对话框内")
    await until(async () => { const text = await dialog.innerText().catch(() => ""); return text.includes("用量与配额") && text.includes("备份、校验与恢复") && text.includes("审计导出") && text.includes("同步载荷加密") }, "已挂载扩展 StoragePanel 并渲染配额/备份/审计/加密区域")
    expectEqual(await dialog.locator(".sd-banner.error").count(), 0, "存储管理面板加载不应显示错误横幅")
    await expectRing(page, "存储管理 关闭按钮")
    await expectTextContrast(page, "存储管理 工作台主题文本（标题）", dialog.locator(".sd-dialog-head"))
    await key(page, "Shift+Tab")
    s = await snapshot(page)
    expect(s.insideDialog, "存储管理首个控件 Shift+Tab 应回绕并在对话框内；实际 " + shortFocus(s))
    s = await tabTo(page, "存储管理 关闭按钮回绕", x => x.ariaLabel === "关闭存储管理", { max: 60 })
    await key(page, "Escape")
    await until(async () => (await dialog.count()) === 0, "Escape 关闭存储管理")
    await until(async () => { const x = await snapshot(page); return x.tag === "BUTTON" && x.text === "存储管理" && !x.insideDialog }, "Escape 关闭存储管理后焦点归还页头入口")
    storageReturned = true
    await expectRing(page, "Escape 归还焦点后的 存储管理 入口")
    expectEqual(await page.locator(".sd-tabs [role=tab]").count(), 6, "打开并关闭存储管理不增加第七个工具页")
    await key(page, "Enter")
    await dialog.waitFor({ state: "visible" })
    await until(async () => (await snapshot(page)).ariaLabel === "关闭存储管理", "重新打开存储管理初始焦点在关闭按钮")
    await key(page, "Enter")
    await until(async () => (await dialog.count()) === 0, "Enter 激活关闭按钮关闭存储管理")
    await until(async () => { const x = await snapshot(page); return x.tag === "BUTTON" && x.text === "存储管理" && !x.insideDialog }, "关闭按钮路径也归还焦点到页头入口")
    expectEqual(await page.locator(".sd-tabs [role=tab]").count(), 6, "关闭按钮路径同样保持六个工具页")
  })

  await check("页面运行期无未捕获异常", async () => { expectEqual(pageErrors.length, 0, "pageerror 列表应为空；实际 " + pageErrors.join(" | ")) })
  if (failures.length) { console.error("FAILURES " + failures.length); for (const f of failures) console.error(" - " + f.name + ": " + f.message) }
  if (pageErrors.length) { console.error("PAGE ERRORS:"); for (const e of pageErrors) console.error(" - " + e) }
  console.log("FOCUS_RING_SAMPLES " + ringSamples.length + " (minimum required 3:1)")
  for (const r of ringSamples) console.log("  " + r.theme.padEnd(5) + " " + r.ratio.toFixed(2).padStart(5) + ":1  " + r.label + "  [" + r.outline + "; " + r.fg + " on " + r.bg + "; target " + r.target + "]")
  console.log("FIELD_CONTRAST_SAMPLES " + fieldSamples.length + " (minimum required 4.5:1)")
  for (const r of fieldSamples) console.log("  " + r.theme.padEnd(5) + " " + r.ratio.toFixed(2).padStart(5) + ":1  " + r.label + "  [" + r.fg + " on " + r.bg + "]")
  console.log("EVIDENCE groupsPassed=" + groupsPassed + "/" + groupsTotal + " assertions=" + assertions + " focusRingSamples=" + ringSamples.length + " fieldContrastSamples=" + fieldSamples.length + " keyboardPresses=" + (keyPresses + tabPresses) + " settingsReturned=" + settingsReturned + " storageReturned=" + storageReturned)
  if (failures.length || pageErrors.length) { console.error("BROWSER_STAGE01_ACCESSIBILITY_FAILED groupsPassed=" + groupsPassed + " assertions=" + assertions); process.exitCode = 1 }
  else console.log("BROWSER_STAGE01_ACCESSIBILITY_OK")
} finally {
  try { await browser?.close() } catch {}
  try { terminal?.dispose() } catch {}
  try { monitor?.dispose() } catch {}
  try { await transfers?.dispose?.() } catch {}
  try { await connections?.dispose?.() } catch {}
  try { api?.dispose?.() } catch {}
  try { await fixture?.close() } catch {}
  try { if (server) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
  try { store?.close() } catch {}
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
}
