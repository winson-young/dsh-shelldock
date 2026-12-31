// Stage 01 SET-01 real-browser regression. Only the DSH slot harness is emulated.
// Uses real Chrome, a temporary SQLite store, production API/services and a real loopback ssh2 server.
// Scope is the persisted preferences and their UI / observable effects / failure recovery.
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'
import ssh2 from 'ssh2'
import { createApiHandler } from '../../src/host/api.js'
import { openShellDockStore } from '../../src/host/storage.js'
import { createConnectionService } from '../../src/host/connections.js'
import { createKeepalive, KEEPALIVE_FAILURE_LIMIT } from '../../src/host/keepalive.js'
import { createTerminalService } from '../../src/host/terminal.js'
import { createTransferService } from '../../src/host/transfers.js'
import { createMonitorService } from '../../src/host/monitor.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '..', '..')
const { Server: SshServer, Client: SshClient, utils: sshUtils } = ssh2
const { OPEN_MODE, STATUS_CODE } = sshUtils.sftp
const USERNAME = 'tester'
const PASSWORD = 'correct-horse-7'
const HOST_NAME = 'settings-fixture'
const HOME = '/home/' + USERNAME
const DISPLAY = {
  'terminal.fontFamily': '', 'terminal.fontSize': 13.5, 'terminal.lineHeight': 1, 'terminal.fontWeight': 400,
  'terminal.ligatures': false, 'terminal.theme': 'quiet-harbor-dark',
  'terminal.lightTheme': 'quiet-harbor-light', 'terminal.darkTheme': 'quiet-harbor-dark',
}
const PERFORMANCE = { 'transfer.mode': 'auto', 'transfer.downloadWindow': 16, 'transfer.uploadWindow': 8, 'transfer.downloadKiB': 0, 'transfer.uploadKiB': 0, 'transfer.prefetch': true }
const DEFAULTS = {
  ...DISPLAY, ...PERFORMANCE, 'general.language': 'system', 'general.appearance': 'system', 'terminal.followAppearance': false,
  'general.reduceMotion': false,
  'general.addressBarStyle': 'breadcrumb',
  'general.followCwd': true,
  'layout.autoSelectNewTab': true,
  'layout.confirmCloseWindow': true,
  'layout.confirmCloseSession': false,
  'layout.showGrid': true,
  'terminal.cursorStyle': 'block',
  'terminal.encoding': 'utf-8',
  'terminal.copyOnSelect': false,
  'terminal.rightClickAction': 'menu', 'terminal.openLinks': true, 'terminal.wheelLines': 3, 'terminal.backspaceSend': 'del', 'terminal.deleteSend': 'sequence', 'terminal.shortcuts': '', 'terminal.optionAsAlt': false, 'terminal.commandBar': true, 'terminal.showHistory': true,
  'terminal.keepaliveSeconds': 30,
  'transfer.confirmOverwrite': true,
  'transfer.concurrent': 2,
  'transfer.downloadDirectory': '',
  'transfer.askDownloadLocation': false,
  'editor.program': '',
  'editor.arguments': '{file}',
  'editor.debounceMs': 500,
  'monitor.refreshMs': 2000,
}
const APPLY = {
  'transfer.mode': 'next-transfer', 'transfer.downloadWindow': 'next-transfer', 'transfer.uploadWindow': 'next-transfer', 'transfer.downloadKiB': 'immediate', 'transfer.uploadKiB': 'immediate', 'transfer.prefetch': 'immediate',
  'general.language': 'immediate', 'general.appearance': 'immediate', 'terminal.followAppearance': 'immediate',
  'general.followCwd': 'immediate', 'general.reduceMotion': 'immediate', 'general.addressBarStyle': 'immediate', 'layout.autoSelectNewTab': 'immediate', 'layout.confirmCloseWindow': 'immediate',
  'layout.confirmCloseSession': 'immediate', 'layout.showGrid': 'immediate', 'terminal.cursorStyle': 'next-terminal',
  'terminal.encoding': 'next-connection', 'terminal.copyOnSelect': 'immediate', 'terminal.rightClickAction': 'next-terminal', 'terminal.openLinks': 'next-terminal', 'terminal.wheelLines': 'immediate', 'terminal.backspaceSend': 'next-connection', 'terminal.deleteSend': 'next-connection', 'terminal.commandBar': 'immediate', 'terminal.showHistory': 'immediate',
  'terminal.keepaliveSeconds': 'next-connection', 'transfer.confirmOverwrite': 'immediate', 'transfer.concurrent': 'immediate',
  'transfer.downloadDirectory': 'immediate', 'transfer.askDownloadLocation': 'immediate', 'editor.program': 'next-open', 'editor.arguments': 'next-open', 'editor.debounceMs': 'next-open',
  'monitor.refreshMs': 'immediate',
}
const LABELS = {
  'transfer.mode': '单文件加速模式', 'transfer.downloadWindow': '自定义下载并发', 'transfer.uploadWindow': '自定义上传并发', 'transfer.downloadKiB': '下载限速（KiB/s）', 'transfer.uploadKiB': '上传限速（KiB/s）', 'transfer.prefetch': '预加载目录',
  'general.language': '界面语言', 'general.appearance': '外观', 'terminal.followAppearance': '配色跟随界面外观',
  'general.followCwd': '文件面板跟随终端目录', 'general.reduceMotion': '减少动效', 'general.addressBarStyle': '地址栏样式', 'layout.autoSelectNewTab': '新会话自动选中标签', 'layout.confirmCloseWindow': '关闭主窗口前确认活动会话',
  'layout.confirmCloseSession': '关闭 SSH 会话标签前确认', 'layout.showGrid': '显示区域边界', 'terminal.cursorStyle': '光标形状',
  'terminal.encoding': '编码', 'terminal.copyOnSelect': '选中即复制', 'terminal.rightClickAction': '右键操作', 'terminal.openLinks': 'Ctrl / ⌘ 单击打开链接', 'terminal.wheelLines': '滚轮行数', 'terminal.backspaceSend': '退格键', 'terminal.deleteSend': 'Delete 键', 'terminal.commandBar': '显示命令输入框', 'terminal.showHistory': '显示命令历史入口', 'terminal.keepaliveSeconds': '保活间隔（秒）',
  'transfer.confirmOverwrite': '覆盖前确认', 'transfer.concurrent': '并发传输数', 'monitor.refreshMs': '监控刷新周期',
  'transfer.downloadDirectory': '默认下载目录', 'transfer.askDownloadLocation': '每次下载时询问保存位置',
  'editor.program': '外部编辑器程序', 'editor.arguments': '外部编辑器参数模板', 'editor.debounceMs': '自动回传防抖（毫秒）',
}
const GROUPS = {
  general: ['general.reduceMotion', 'general.addressBarStyle', 'general.followCwd', 'general.language', 'general.appearance'],
  layout: ['layout.autoSelectNewTab', 'layout.confirmCloseWindow', 'layout.confirmCloseSession', 'layout.showGrid'],
  terminal: ['terminal.cursorStyle', 'terminal.encoding', 'terminal.copyOnSelect', 'terminal.rightClickAction', 'terminal.openLinks', 'terminal.wheelLines', 'terminal.backspaceSend', 'terminal.deleteSend', 'terminal.commandBar', 'terminal.showHistory', 'terminal.keepaliveSeconds', 'terminal.followAppearance'],
  transfer: ['transfer.confirmOverwrite', 'transfer.concurrent', ...Object.keys(PERFORMANCE), 'transfer.downloadDirectory', 'transfer.askDownloadLocation', 'editor.program', 'editor.arguments', 'editor.debounceMs'],
  monitor: ['monitor.refreshMs'],
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label, limit = 250, every = 80) => {
  let last
  for (let i = 0; i < limit; i++) {
    try { last = await check(); if (last) return last } catch (error) { last = error }
    await sleep(every)
  }
  throw new Error('Timed out: ' + label + '; last=' + (last && last.stack ? last.stack : String(last)))
}

// Genuine SSH2 server: shell with prompt/command replies, exec monitor telemetry, SFTP filesystem and hold-able WRITE replies.
function startSshFixture() {
  const files = new Map([[HOME + '/notes.txt', Buffer.from('original-remote-notes\n')]])
  const dirs = new Set([HOME])
  const clients = new Set()
  const state = {
    shellInput: '', execCommands: [], monitorTick: 0, sftpReads: 0, sftpWrites: 0,
    pendingWrites: [], completedWrites: [], sftpOpened: 0, sftpClosed: 0, clients: [], holdUploads: false,
    releaseHeldWrites() {},
  }
  const attr = p => dirs.has(p)
    ? { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
    : files.has(p) ? { mode: 0o100644, uid: 1000, gid: 1000, size: files.get(p).length, atime: 1700000000, mtime: 1700000000 } : null
  const resolve = remote => {
    const raw = String(remote || '.')
    const absRaw = raw.startsWith('/') ? raw : path.posix.join(HOME, raw)
    return path.posix.resolve(absRaw).replace(/\/+$/, '') || '/'
  }
  function monitorOutput() {
    const t = ++state.monitorTick
    const statA = ['cpu  ' + (500 * t + 50) + ' 0 ' + (500 * t + 50) + ' ' + (1000 * t + 100) + ' 0 0 0 0', 'cpu0 1 0 1 2 0 0 0 0', 'cpu1 1 0 1 2 0 0 0 0'].join('\n')
    const statB = ['cpu  ' + (500 * t + 90) + ' 0 ' + (500 * t + 110) + ' ' + (1000 * t + 200) + ' 0 0 0 0', 'cpu0 2 0 2 4 0 0 0 0', 'cpu1 2 0 2 4 0 0 0 0'].join('\n')
    const mem = ['MemTotal:       1000000 kB', 'MemAvailable:    250000 kB', 'MemFree:          100000 kB', 'Buffers:           10000 kB', 'Cached:            50000 kB'].join('\n')
    const net = ['Inter-|   Receive                                                |  Transmit', ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed', '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0', '  eth0: ' + (2000000 + t * 10000) + ' 10 0 0 0 0 0 0 ' + (1000000 + t * 5000) + ' 10 0 0 0 0 0 0'].join('\n')
    return '\n__SHELLDOCK_MON_STAT_A__\n' + statA + '\n__SHELLDOCK_MON_MEM__\n' + mem + '\n__SHELLDOCK_MON_LOAD__\n0.15 0.20 0.10 1/120 4321\n' + '\n__SHELLDOCK_MON_UPTIME__\n86400.50 172000.00\n' + '\n__SHELLDOCK_MON_HOST__\ntester-box\n' + '\n__SHELLDOCK_MON_IPS__\n10.20.30.40 \n' + '\n__SHELLDOCK_MON_STAT_B__\n' + statB + '\n__SHELLDOCK_MON_NET__\n' + net + '\n__SHELLDOCK_MON_END__\n'
  }
  function execResult(command) {
    state.execCommands.push(command)
    if (command.includes('__SHELLDOCK_MON_STAT_A__')) return { code: 0, stdout: monitorOutput(), stderr: '' }
    return { code: 127, stdout: '', stderr: 'not found\n' }
  }
  function serveShell(stream) {
    const prompt = USERNAME + '@tester-box:~$ '
    let line = ''
    let last = ''
    stream.write(prompt)
    stream.on('data', chunk => {
      const text = chunk.toString('utf8')
      state.shellInput += text
      for (const ch of text) {
        if (ch === '\n' && last === '\r') { last = ch; continue }
        last = ch
        if (ch === '\r' || ch === '\n') {
          const command = line.trim()
          line = ''
          stream.write('\r\n')
          if (command === 'whoami') stream.write(USERNAME + '\r\n')
          else if (command === 'pwd') stream.write(HOME + '\r\n')
          else if (command === 'emit-gbk') stream.write(Buffer.concat([Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\r\n' + prompt)]))
          else if (command) stream.write('sh: ' + command + ': not found\r\n')
          stream.write(prompt)
        } else if (ch === '\u007f' || ch === '\b') {
          if (line.length) { line = line.slice(0, -1); stream.write('\b \b') }
        } else if (ch >= ' ') {
          line += ch
          stream.write(ch)
        }
      }
    })
    stream.on('error', () => {})
  }
  function attachSftp(sftp) {
    const handles = new Map()
    let next = 0
    const ctx = { held: [], closed: false, sftp }
    state.sftpOpened++
    const markChannelClosed = () => {
      if (ctx.closed) return
      ctx.closed = true
      state.sftpClosed++
      for (const entry of ctx.held) { entry.aborted = true; if (!entry.released) sftp.status(entry.reqid, STATUS_CODE.FAILURE) }
      state.pendingWrites = state.pendingWrites.filter(entry => entry.ctx !== ctx)
    }
    sftp.on('close', markChannelClosed)
    sftp.on('end', markChannelClosed)
    const mk = value => {
      const handle = Buffer.alloc(4)
      handle.writeUInt32BE(++next, 0)
      handles.set(handle.toString('hex'), value)
      return handle
    }
    const get = handle => handles.get(Buffer.from(handle).toString('hex'))
    const absent = reqid => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
    sftp.on('OPEN', (reqid, filename, flags) => {
      const remote = resolve(filename)
      const writing = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.EXCL))
      if (writing) {
        if (remote !== '/' && !remote.startsWith(HOME + '/')) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
        if ((flags & OPEN_MODE.TRUNC) || !files.has(remote)) files.set(remote, Buffer.alloc(0))
        return sftp.handle(reqid, mk({ kind: 'file', path: remote }))
      }
      if (!files.has(remote)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: 'file', path: remote }))
    })
    sftp.on('READ', (reqid, handle, offset, length) => {
      const h = get(handle)
      const data = h && h.kind === 'file' ? files.get(h.path) : null
      if (!data || offset >= data.length) return sftp.status(reqid, STATUS_CODE.EOF)
      state.sftpReads++
      sftp.data(reqid, data.subarray(offset, offset + length))
    })
    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const h = get(handle)
      if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE)
      state.sftpWrites++
      const name = path.posix.basename(h.path)
      if (state.holdUploads && name.startsWith('.shelldock-') && name.endsWith('.part')) {
        // Withhold STATUS on the kernel's hidden upload part so the production transfer stays running until cancelled.
        const entry = { reqid, name, path: h.path, size: data.length, ctx, aborted: false, released: false }
        state.pendingWrites.push(entry)
        ctx.held.push(entry)
        return
      }
      const old = files.get(h.path) || Buffer.alloc(0)
      const end = offset + data.length
      const next = end > old.length ? Buffer.concat([old, Buffer.alloc(end - old.length)]) : Buffer.from(old)
      data.copy(next, offset)
      files.set(h.path, next)
      state.completedWrites.push(name)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('FSTAT', (reqid, handle) => { const h = get(handle); const attrs = h && attr(h.path); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    for (const event of ['STAT', 'LSTAT']) sftp.on(event, (reqid, remote) => { const attrs = attr(resolve(remote)); if (attrs) sftp.attrs(reqid, attrs); else absent(reqid) })
    sftp.on('REALPATH', (reqid, remote) => { const abs = resolve(remote); sftp.name(reqid, [{ filename: abs, longname: abs, attrs: attr(abs) || undefined }]) })
    sftp.on('OPENDIR', (reqid, remote) => {
      const abs = resolve(remote)
      if (!dirs.has(abs)) return absent(reqid)
      sftp.handle(reqid, mk({ kind: 'dir', path: abs, done: false }))
    })
    sftp.on('READDIR', (reqid, handle) => {
      const h = get(handle)
      if (!h || h.kind !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE)
      if (h.done) return sftp.status(reqid, STATUS_CODE.EOF)
      h.done = true
      const base = h.path
      const children = [
        ...[...dirs].filter(d => d !== base && path.posix.dirname(d) === base).map(d => path.posix.basename(d)),
        ...[...files.keys()].filter(f => path.posix.dirname(f) === base).map(f => path.posix.basename(f)),
      ]
      const entries = ['.', '..', ...children].map(name => {
        const full = name === '.' ? base : name === '..' ? path.posix.dirname(base) : path.posix.join(base, name)
        const attrs = attr(full) || { mode: 0o040755, uid: 1000, gid: 1000, size: 0, atime: 1700000000, mtime: 1700000000 }
        return { filename: name, longname: name, attrs }
      })
      sftp.name(reqid, entries)
    })
    sftp.on('CLOSE', (reqid, handle) => { handles.delete(Buffer.from(handle).toString('hex')); sftp.status(reqid, STATUS_CODE.OK) })
    sftp.on('SETSTAT', reqid => sftp.status(reqid, STATUS_CODE.OK))
    // Production uploads publish a hidden same-directory part via standard SFTP RENAME; replacing an
    // existing target first moves it to a backup name, then unlinks that backup after publishing.
    sftp.on('RENAME', (reqid, oldPath, newPath) => {
      const from = resolve(oldPath), to = resolve(newPath)
      if (from === HOME || to === HOME || !from.startsWith(HOME + '/') || !to.startsWith(HOME + '/')) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
      if (!files.has(from)) return dirs.has(from) ? sftp.status(reqid, STATUS_CODE.FAILURE) : absent(reqid)
      if (!dirs.has(path.posix.dirname(to)) || files.has(to) || dirs.has(to)) return sftp.status(reqid, STATUS_CODE.FAILURE)
      const data = files.get(from); files.delete(from); files.set(to, data)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('REMOVE', (reqid, remote) => {
      const target = resolve(remote)
      if (target === HOME || !target.startsWith(HOME + '/')) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED)
      if (!files.has(target)) return dirs.has(target) ? sftp.status(reqid, STATUS_CODE.FAILURE) : absent(reqid)
      files.delete(target); sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('error', () => {})
    state.releaseHeldWrites = () => {
      for (const entry of [...state.pendingWrites]) {
        if (entry.aborted || entry.released) continue
        entry.released = true
        state.pendingWrites = state.pendingWrites.filter(item => item !== entry)
        entry.ctx.sftp.status(entry.reqid, STATUS_CODE.OK)
      }
    }
  }
  const hostKey = sshUtils.generateKeyPairSync('rsa', { bits: 2048 }).private
  const sshServer = new SshServer({ hostKeys: [hostKey] }, client => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    client.on('error', () => {})
    client.on('authentication', ctx => {
      if (ctx.method === 'password' && ctx.username === USERNAME && ctx.password === PASSWORD) return ctx.accept()
      ctx.reject(['password'])
    })
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept()
        session.on('pty', a => a && a())
        session.on('window-change', a => a && a())
        session.on('env', a => a && a())
        session.on('shell', a => serveShell(a()))
        session.on('exec', (a, reject, info) => {
          const stream = a()
          const result = execResult(String((info && info.command) || ''))
          if (result.stdout) stream.write(result.stdout)
          if (result.stderr) stream.stderr.write(result.stderr)
          stream.exit(result.code)
          stream.end()
        })
        session.on('sftp', a => attachSftp(a()))
      })
    })
  })
  sshServer.on('error', () => {})
  return new Promise((resolveReady, rejectReady) => {
    sshServer.once('error', rejectReady)
    sshServer.listen(0, '127.0.0.1', () => {
      sshServer.removeListener('error', rejectReady)
      resolveReady({
        port: sshServer.address().port, state, files, attr,
        remoteBytes(name) { return files.get(HOME + '/' + name) },
        close() {
          for (const client of [...clients]) { try { client.end() } catch {} try { client.destroy() } catch {} }
          clients.clear()
          return new Promise(resolve => { try { sshServer.close(() => resolve()) } catch { resolve() } })
        },
      })
    })
  })
}

const dataDir = await mkdtemp(path.join(tmpdir(), 'shelldock-browser-stage01-settings-'))
const dbPath = path.join(dataDir, 'shelldock.db')
let current = { browser: null, runtime: null, context: null, page: null, fixture: null, errors: [], store: null }
let blocker = null

async function startRuntime(store, fixture, baseDir, existingVault = null) {
  const observedClients = []
  const clientConfig = new WeakMap()
  const vaultRecords = existingVault || new Map()
  const vault = {
    async readRecord(key) { return vaultRecords.has(key) ? structuredClone(vaultRecords.get(key)) : undefined },
    async modifyRecord(key, update) { const next = await update(vaultRecords.has(key) ? structuredClone(vaultRecords.get(key)) : undefined); if (next !== undefined) vaultRecords.set(key, structuredClone(next)) },
    async deleteRecord(key) { vaultRecords.delete(key) },
  }
  const connections = createConnectionService({
    store, getCredentials: () => vault,
    sshClientFactory: () => {
      const client = new SshClient()
      const originalConnect = client.connect.bind(client)
      client.connect = config => {
        const selected = { host: config.host, port: config.port, username: config.username }
        if (config.keepaliveInterval !== undefined) selected.keepaliveInterval = config.keepaliveInterval
        if (config.keepaliveCountMax !== undefined) selected.keepaliveCountMax = config.keepaliveCountMax
        clientConfig.set(client, selected)
        observedClients.push(selected)
        return originalConnect(config)
      }
      return client
    },
    keepaliveFactory: options => {
      const observed = clientConfig.get(options.client)
      observed.intervalMs = options.intervalMs
      observed.failureLimit = options.maxFailures ?? KEEPALIVE_FAILURE_LIMIT
      observed.firstTimerMs = null
      return createKeepalive({ ...options, schedule(fn, delay) {
        observed.firstTimerMs ??= delay
        return setTimeout(fn, delay)
      } })
    },
  })
  const terminal = createTerminalService({ connections })
  const transfers = createTransferService({ connections })
  const monitor = createMonitorService({ connections })
  const api = createApiHandler({ store, connections, terminal, transfers, monitor })
  const assets = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/harness.js': ['harness.js', 'text/javascript; charset=utf-8'],
    '/client.js': [path.join(project, 'client.js'), 'text/javascript; charset=utf-8'],
  }
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      if (pathname.startsWith('/shelldock/api/')) return void api(req, res)
      const item = assets[pathname]
      if (!item) { res.writeHead(404); res.end('not found'); return }
      const [file, type] = item
      const body = await readFile(path.isAbsolute(file) ? file : path.join(here, file))
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      res.end(body)
    } catch (error) { res.writeHead(500); res.end(String(error)) }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const runtime = {
    store, connections, terminal, transfers, monitor, api, server, base, observedClients, vaultRecords, fixture, storeClosed: false,
    async close() {
      try { terminal.dispose() } catch {}
      try { monitor.dispose() } catch {}
      try { await transfers.dispose?.() } catch {}
      try { await connections.dispose?.() } catch {}
      try { api.dispose?.() } catch {}
      try { if (server.listening) { const closing = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await closing } } catch {}
    },
  }
  return runtime
}

async function stopBrowser() {
  try { await current.browser?.close() } catch {}
  current.browser = null
  current.context = null
  current.page = null
}

async function stopRuntime(rt) {
  if (!rt) return
  await rt.close()
  try { rt.store.close() } catch {}
  if (current.runtime === rt) current.runtime = null
}

async function rawRequest(rt, route, options = {}) {
  const response = await fetch(rt.base + '/shelldock/api' + route, {
    method: options.method || 'GET',
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  return { status: response.status, data, text }
}
async function getJson(route) {
  const out = await rawRequest(current.runtime, route)
  assert.equal(out.status, 200, 'GET ' + route + ' -> ' + out.text)
  assert.equal(out.data?.ok, true, 'GET ' + route + ' ok')
  return out.data
}
async function postJson(route, body) {
  const out = await rawRequest(current.runtime, route, { method: 'POST', body })
  assert.equal(out.status, 200, 'POST ' + route + ' -> ' + out.text)
  assert.equal(out.data?.ok, true, 'POST ' + route + ' ok')
  return out.data
}
const bootstrap = async () => (await getJson('/bootstrap')).settings
const openTerminals = async () => (await getJson('/terminal/list')).terminals.filter(t => t.state === 'open')
const liveTransfers = async () => (await getJson('/transfers/list')).transfers
const transferCounts = async (prefix) => {
  const items = (await liveTransfers()).filter(t => t.name.startsWith(prefix))
  return { running: items.filter(t => t.state === 'running').length, queued: items.filter(t => t.state === 'queued').length, items }
}

async function launchPage(context) {
  if (!context) {
    const executablePath = [process.env.SHELLDOCK_BROWSER_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(candidate => existsSync(candidate))
    if (!executablePath) throw new Error('Chrome/Chromium not found')
    const browser = await chromium.launch({ executablePath, headless: true })
    context = await browser.newContext({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1500, height: 1000 }, acceptDownloads: true })
    await context.addInitScript(() => {
      window.__clip = { reads: 0, writes: [], readValue: 'SD_RIGHT_PASTE_READ_TOKEN' }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: async () => { window.__clip.reads += 1; return window.__clip.readValue },
          writeText: async text => { window.__clip.writes.push(String(text)) },
        },
      })
    })
    current.browser = browser
    current.context = context
  }
  const page = await context.newPage()
  current.page = page
  page.on('pageerror', error => current.errors.push(error.stack || String(error)))
  page.on('dialog', async dialog => {
    current.lastDialogType = dialog.type()
    current.lastDialogMessage = dialog.message()
    if (current.dialogMode === 'accept') { try { await dialog.accept() } catch {} }
    else { try { await dialog.dismiss() } catch {} }
  })
  await page.goto(current.runtime.base)
  await page.evaluate(() => window.__harness.start())
  await page.locator('[data-testid=open-shelldock]').waitFor({ timeout: 20000 })
  await page.locator('[data-testid=open-shelldock]').click()
  await page.locator('[data-testid=workspace-grid]').waitFor({ timeout: 20000 })
  await page.locator('.sd-root').waitFor({ state: 'visible' })
  return page
}

const termLines = async () => (await current.page.locator('.xd-term .xd-term-line').allInnerTexts()).map(line => line.replace(/\u00a0/g, ' ').trim())
async function typeInTerminal(command, expectedLine) {
  const page = current.page
  await page.locator('.xd-term .xd-term-screen').click()
  assert.ok((await page.evaluate(() => document.activeElement?.className || '')).includes('xd-term-capture'), 'terminal screen click focuses capture textarea')
  await page.keyboard.type(command, { delay: 12 })
  await page.keyboard.press('Enter')
  if (expectedLine) await until(async () => (await termLines()).some(line => line === expectedLine), 'terminal reply ' + JSON.stringify(expectedLine) + ' for ' + command)
}

const settingsDialog = () => current.page.getByRole('dialog', { name: '选项中心' })
async function openSettings(group = 'general') {
  const page = current.page
  if ((await settingsDialog().count()) === 0) await page.getByRole('button', { name: '选项中心', exact: true }).click()
  const dialog = settingsDialog()
  await dialog.waitFor({ state: 'visible', timeout: 5000 })
  if (group) await dialog.locator('#sd-tab-' + group).click()
  return dialog
}
async function closeSettings() {
  const dialog = settingsDialog()
  if ((await dialog.count()) === 0) return
  await dialog.getByRole('button', { name: '关闭选项中心', exact: true }).click()
  await until(async () => (await settingsDialog().count()) === 0, 'settings dialog closes')
}
async function saveDialog(dialog) {
  const button = dialog.getByRole('button', { name: '应用并保存', exact: true })
  assert.equal(await button.isEnabled(), true, 'Apply and save is enabled for dirty draft')
  await button.click()
  await until(async () => {
    const message = await dialog.locator('.sd-modal-message').innerText().catch(() => '')
    return message.includes('已保存并提交') || dialog.locator('.sd-modal-message.error').count().then(n => n > 0)
  }, 'settings save reaches success or error')
  const text = await dialog.locator('.sd-modal-message').innerText()
  assert.ok(text.includes('已保存并提交'), 'expected successful save, got: ' + text)
}
async function saveOne(group, key, value) {
  const dialog = await openSettings(group)
  const control = dialog.locator('[id="sd-control-' + key + '"]')
  assert.equal(await control.getAttribute('id'), 'sd-control-' + key)
  if (typeof value === 'boolean') await control.setChecked(value)
  else if (key === 'terminal.keepaliveSeconds' || key === 'editor.debounceMs' || key === 'terminal.wheelLines') await control.fill(String(value))
  else await control.selectOption(String(value))
  await saveDialog(dialog)
  await closeSettings()
}


async function countsUiRows() {
  const rows = await current.page.locator('#sd-tool-pane .xd-tool.xd-transfers tbody tr').allInnerTexts()
  return { running: rows.filter(r => r.includes('传输中')).length, queued: rows.filter(r => r.includes('排队中')).length, rows }
}

async function connectThroughUi() {
  const page = current.page
  const quickHost = page.locator('.sd-quick [role=option][data-kind=host]', { hasText: HOST_NAME })
  await until(async () => (await quickHost.count()) === 1, 'saved host in quick connect')
  await quickHost.first().dblclick()
  const confirm = page.getByRole('alertdialog', { name: '首次连接：核对主机指纹' })
  try {
    await confirm.waitFor({ state: 'visible', timeout: 2200 })
    await confirm.getByRole('button', { name: /核对无误，信任并连接/ }).click()
  } catch (error) {
    if (!String(error).includes('Timeout')) throw error
  }
  await page.locator('.xd-term .xd-term-screen').waitFor({ state: 'visible', timeout: 25000 })
  await until(async () => (await termLines()).some(line => line.includes('tester@tester-box')), 'terminal shell prompt')
}

try {
  current.store = openShellDockStore({ dataDir, busyTimeoutMs: 120, maxRetries: 0, retryBaseMs: 1 })
  current.fixture = await startSshFixture()
  current.runtime = await startRuntime(current.store, current.fixture, dataDir)

  // The catalog is the 45 live settings including Stage 04.6 download and Stage 04.7 external-editor preferences.
  const initial = await bootstrap()
  assert.deepEqual(Object.keys(initial.values).sort(), Object.keys(DEFAULTS).sort(), 'only the implemented settings are returned')
  assert.deepEqual(initial.warnings, [], 'fresh store has no settings warnings')
  for (const key of Object.keys(DEFAULTS)) assert.equal(initial.values[key], DEFAULTS[key], 'fresh default ' + key)
  const initialRevision = initial.revision
  await postJson('/hosts/save', {
    name: HOST_NAME, address: '127.0.0.1', port: current.fixture.port, username: USERNAME,
    folderId: null, authType: 'password', credential: { mode: 'set', value: PASSWORD }, options: { exec: { enabled: true } },
  })
  const page = await launchPage()
  const monitorRequests = []
  page.on('request', req => { try { if (new URL(req.url()).pathname.endsWith('/monitor/sample')) monitorRequests.push(Date.now()) } catch {} })
  await connectThroughUi()
  await until(async () => (await openTerminals()).length === 1, 'first terminal created')
  const t1 = (await openTerminals())[0]
  assert.equal(t1.encoding, 'utf-8')
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'block')
  const firstSession = (await getJson('/sessions')).sessions.find(session => session.sessionId === t1.sessionId)
  assert.deepEqual({ encoding: firstSession.terminal.encoding, keepaliveSeconds: firstSession.terminal.keepaliveSeconds }, { encoding: 'utf-8', keepaliveSeconds: 30 })
  assert.deepEqual(current.runtime.observedClients.at(-1), { host: '127.0.0.1', port: current.fixture.port, username: USERNAME, intervalMs: 30000, firstTimerMs: 30000, failureLimit: 3 })

  // Traverse the real options-center tabs: labels, control kinds, choices and apply-boundary tags.
  const dialog = await openSettings('general')
  assert.deepEqual(await dialog.locator('.sd-nav [role=tab]').evaluateAll(nodes => nodes.map(n => n.id)), ['sd-tab-general', 'sd-tab-layout', 'sd-tab-terminal', 'sd-tab-transfer', 'sd-tab-monitor'])
  const seenCatalog = []
  for (const [group, keys] of Object.entries(GROUPS)) {
    await dialog.locator('#sd-tab-' + group).click()
    assert.equal(await dialog.locator('#sd-tab-' + group).getAttribute('aria-selected'), 'true')
    const terminal = group === 'terminal'
    assert.equal(await dialog.locator('.sd-setting').count(), keys.length - Number(terminal), 'standard rows in ' + group)
    if (terminal) {
      const panel = dialog.locator('.sd-terminal-preferences')
      const selectedTheme = () => panel.locator('.sd-tp-cards input:checked').inputValue()
      const field = key => panel.locator('[id="sd-control-terminal.' + key + '"]')
      for (const key of ['fontFamily', 'fontSize', 'lineHeight', 'fontWeight']) {
        assert.equal(await field(key).inputValue(), String(DISPLAY['terminal.' + key]))
      }
      assert.equal(await field('ligatures').isChecked(), false)
      assert.equal(await panel.locator('.sd-tp-ansi > span').count(), 16)
      assert.equal(await selectedTheme(), DISPLAY['terminal.theme'])
      await field('followAppearance').click()
      for (const key of ['lightTheme', 'darkTheme']) {
        await field(key).click()
        assert.equal(await selectedTheme(), DISPLAY['terminal.' + key])
      }
      await field('followAppearance').click()
      assert.equal(await dialog.locator('.sd-shortcuts [data-shortcut]').count(), 23)
      assert.equal(await dialog.locator('[id="sd-control-terminal.optionAsAlt"]').count(), await page.evaluate(() => Number(/^mac/i.test(navigator.platform))))
      seenCatalog.push(...Object.keys(DISPLAY), 'terminal.shortcuts', 'terminal.optionAsAlt')
    }
    for (const key of keys) {
      const control = dialog.locator('[id="sd-control-' + key + '"]')
      await control.waitFor({ state: 'visible' })
      if (key === 'terminal.followAppearance') {
        assert.equal(await control.isChecked(), false)
        seenCatalog.push(key)
        continue
      }
      assert.equal(await control.getAttribute('aria-label'), LABELS[key], 'accessible label for ' + key)
      assert.equal(await control.evaluate(el => el.closest('.sd-setting').querySelector('.sd-setting-label').textContent), LABELS[key])
      const tag = await control.evaluate(el => el.closest('.sd-setting').querySelector('.sd-apply-tag').textContent)
      const expectedTag = APPLY[key] === 'immediate' ? '立即生效' : APPLY[key] === 'next-terminal' ? '下一个新终端生效' : APPLY[key] === 'next-transfer' ? '下次传输生效' : APPLY[key] === 'next-open' ? '下次打开文件生效' : '重连或新连接生效'
      assert.equal(tag, expectedTag, 'apply-boundary tag for ' + key)
      const kind = await control.evaluate(el => el.tagName === 'SELECT' ? 'select' : el.type)
      if (/^transfer\.(upload|download)(KiB|Window)$/.test(key)) {
        assert.equal(kind, 'number')
        assert.deepEqual(await control.evaluate(el => [el.min, el.max, el.step]), key.endsWith('KiB') ? ['0', '1048576', '1'] : ['1', '64', '1'])
        assert.equal(await control.inputValue(), String(DEFAULTS[key]))
      } else if (key === 'terminal.keepaliveSeconds' || key === 'editor.debounceMs' || key === 'terminal.wheelLines') {
        assert.equal(kind, 'number')
        assert.deepEqual(await control.evaluate(el => [el.min, el.max, el.step]), key === 'terminal.keepaliveSeconds' ? ['0', '3600', '1'] : key === 'terminal.wheelLines' ? ['1', '20', '1'] : ['100', '5000', '1'])
        assert.equal(await control.inputValue(), String(DEFAULTS[key]))
      } else if (kind === 'select') {
        const choices = await control.locator('option').evaluateAll(options => options.map(o => o.value))
        const expectedChoices = key === 'general.addressBarStyle' ? ['path', 'breadcrumb']
          : key === 'general.language' ? ['system', 'en', 'zh-CN']
          : key === 'general.appearance' ? ['system', 'light', 'dark']
          : key === 'terminal.cursorStyle' ? ['block', 'bar', 'underline']
          : key === 'terminal.encoding' ? ['utf-8', 'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-jp', 'euc-kr', 'iso-8859-1', 'windows-1252']
          : key === 'terminal.backspaceSend' ? ['del', 'ascii']
          : key === 'terminal.deleteSend' ? ['sequence', 'del', 'ascii']
          : key === 'terminal.rightClickAction' ? ['menu', 'paste', 'copy', 'smart', 'ignore']
          : key === 'transfer.mode' ? ['auto', 'compatible', 'conservative', 'fast', 'custom']
          : key === 'transfer.concurrent' ? ['1', '2', '3', '4']
          : key === 'monitor.refreshMs' ? ['1000', '2000', '5000'] : null
        assert.ok(expectedChoices, 'select control has declared choices in catalog: ' + key)
        assert.deepEqual(choices, expectedChoices, 'choices for ' + key)
        assert.equal(await control.inputValue(), String(DEFAULTS[key]))
      } else if (kind === 'text') {
        assert.equal(await control.inputValue(), String(DEFAULTS[key]), 'text default for ' + key)
      } else {
        assert.equal(kind, 'checkbox')
        assert.equal(await control.isChecked(), DEFAULTS[key])
      }
      seenCatalog.push(LABELS[key])
    }
  }
  assert.equal(seenCatalog.length, 45)
  console.log('PASS catalog: real options center renders the 45 settings in 5 groups, labels/choices/defaults/apply tags match; saved-value controls are SQLite-backed')

  const cssState = () => current.page.evaluate(() => {
    const root = document.querySelector('.sd-root')
    const btn = root.querySelector('.sd-top .sd-actions .sd-iconbtn')
    const zone = root.querySelector('.qh-grid .sd-zone.sd-terminal')
    const overlay = root.querySelector('.sd-overlay')
    const bs = getComputedStyle(btn)
    return {
      reduce: root.getAttribute('data-reduce-motion'), grid: root.getAttribute('data-grid'),
      durations: bs.transitionDuration.split(',').map(v => parseFloat(v)),
      overlayAnimation: overlay ? getComputedStyle(overlay).animationName : null,
      zoneHeadBorder: getComputedStyle(zone.querySelector('.sd-zone-head')).borderBottomColor,
    }
  })
  const alpha = color => { const m = String(color).match(/^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/); return m ? Number(m[1]) : String(color) === 'transparent' ? 0 : 1 }

  // general.reduceMotion: same open dialog/SFTP terminal, real computed styles change without reload or restart.
  await dialog.locator('#sd-tab-general').click()
  let css = await cssState()
  assert.equal(css.reduce, 'false'); assert.equal(css.grid, 'true')
  assert.ok(css.durations.some(v => v > 0), 'default buttons have transition: ' + css.durations)
  assert.equal(css.overlayAnimation, 'sd-fade')
  assert.ok(alpha(css.zoneHeadBorder) > 0.1, 'grid draws the terminal header separator')
  assert.equal(await dialog.locator('[id="sd-control-general.reduceMotion"]').isChecked(), false)
  await dialog.locator('[id="sd-control-general.reduceMotion"]').setChecked(true)
  await saveDialog(dialog)
  css = await cssState()
  assert.equal(css.reduce, 'true')
  assert.ok(css.durations.every(v => v === 0), 'reduceMotion immediately zeroes transitions: ' + css.durations)
  assert.equal(css.overlayAnimation, 'none', 'reduceMotion immediately disables overlay animation')
  assert.equal((await bootstrap()).values['general.reduceMotion'], true)
  assert.equal((await bootstrap()).revision, initialRevision + 1)
  await closeSettings()
  console.log('PASS general.reduceMotion: true persisted; same session immediately sets data-reduce-motion=true, transition durations ' + JSON.stringify(css.durations) + ', overlay animation=none')

  // In the flat workspace, showGrid controls separator visibility, not panel gradients.
  await saveOne('layout', 'layout.showGrid', false)
  css = await cssState()
  assert.equal(css.grid, 'false')
  assert.ok(alpha(css.zoneHeadBorder) < 0.12)
  assert.equal((await bootstrap()).values['layout.showGrid'], false)
  assert.equal((await openTerminals()).length, 1, 'immediate appearance changes do not rebuild terminals')
  assert.equal((await openTerminals())[0].terminalId, t1.terminalId)
  console.log('PASS layout.showGrid=false: header divider alpha=' + alpha(css.zoneHeadBorder) + '; SQLite-backed value false; terminal kept')

  // layout.confirmCloseWindow: real registered beforeunload handler both ways while the SSH session is active.
  const wouldPrompt = () => page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented })
  assert.equal(await wouldPrompt(), true, 'default true prevents unload with an active session')
  await saveOne('layout', 'layout.confirmCloseWindow', false)
  assert.equal(await wouldPrompt(), false, 'false lets the real handler return without preventDefault')
  await saveOne('layout', 'layout.confirmCloseWindow', true)
  assert.equal(await wouldPrompt(), true, 're-enabled guard works immediately')
  assert.equal((await bootstrap()).values['layout.confirmCloseWindow'], true)
  console.log('PASS layout.confirmCloseWindow: active session beforeunload handler defaultPrevented true -> false -> true on UI saves (native OS dialog itself is outside headless scope)')

  // Establish indisputable terminal history before clipboard/cursor/encoding tests.
  await typeInTerminal('whoami', 'tester')
  const t1History = await getJson('/terminal/snapshot?id=' + encodeURIComponent(t1.terminalId))
  assert.ok(t1History.buffer.includes('whoami') && t1History.buffer.includes('tester'))

  // Right-click actions belong to the PTY. A changed default must not repurpose the active screen.
  const screen = page.locator('.xd-term-screen')
  const reads = await page.evaluate(() => window.__clip.reads)
  const beforeMenu = current.fixture.state.shellInput
  for (const action of ['paste', 'menu']) {
    await saveOne('terminal', 'terminal.rightClickAction', action)
    await screen.click({ button: 'right' })
    await page.locator('.xd-mouse-menu').waitFor()
    assert.equal(await page.evaluate(() => window.__clip.reads), reads)
    assert.equal(current.fixture.state.shellInput, beforeMenu)
    await page.keyboard.press('Escape')
    assert.equal((await openTerminals())[0].terminalId, t1.terminalId)
  }

  const selectTerminalText = async needle => {
    const box = await screen.boundingBox()
    await page.mouse.move(box.x + Math.min(120, box.width - 10), box.y + Math.min(30, box.height - 10))
    await page.mouse.down()
    return page.evaluate(text => {
    const screen = document.querySelector('.xd-term-screen')
    const walker = document.createTreeWalker(screen, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      const index = node.nodeValue.indexOf(text)
      if (index >= 0) {
        const range = document.createRange()
        range.setStart(node, index); range.setEnd(node, index + text.length)
        const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range)
        return selection.toString()
      }
    }
    throw new Error('selection text not found: ' + text)
    }, needle)
  }
  const mouseUpOnScreen = async () => {
    const box = await screen.boundingBox()
    await page.mouse.move(box.x + Math.min(120, box.width - 10), box.y + Math.min(30, box.height - 10))
    await page.mouse.up()
  }
  // terminal.copyOnSelect: default false no write; true copies the exact real terminal selection; false stops again.
  let copied = await selectTerminalText('tester@tester-box')
  assert.equal(copied, 'tester@tester-box')
  let writes = await page.evaluate(() => window.__clip.writes.length)
  await mouseUpOnScreen()
  await sleep(260)
  assert.equal(await page.evaluate(() => window.__clip.writes.length), writes, 'copyOnSelect false must not write clipboard')
  await saveOne('terminal', 'terminal.copyOnSelect', true)
  copied = await selectTerminalText('tester@tester-box')
  await mouseUpOnScreen()
  await until(async () => (await page.evaluate(() => window.__clip.writes.length)) === writes + 1, 'copyOnSelect true writes clipboard after mouseup')
  assert.equal(await page.evaluate(() => window.__clip.writes.at(-1)), copied)
  await saveOne('terminal', 'terminal.copyOnSelect', false)
  copied = await selectTerminalText('tester@tester-box')
  writes = await page.evaluate(() => window.__clip.writes.length)
  await mouseUpOnScreen()
  await sleep(260)
  assert.equal(await page.evaluate(() => window.__clip.writes.length), writes, 'copyOnSelect off again must not write')
  assert.equal((await openTerminals())[0].terminalId, t1.terminalId)
  assert.equal((await bootstrap()).values['terminal.copyOnSelect'], false)
  console.log('PASS terminal.copyOnSelect: default false wrote nothing; true copied exact terminal selection ' + JSON.stringify(copied) + ' on real mouseup; false stopped immediately; same terminal id')

  // transfer.confirmOverwrite: the real custom conflict decision dialog on same-name SFTP upload. Cancel keeps remote bytes; overwrite and off both write bytes.
  if (await page.locator('#sd-tool-tab-files').getAttribute('aria-pressed') !== 'true') await page.locator('#sd-tool-tab-files').click()
  const filesPane = page.locator('#sd-tool-pane .xd-tool.xd-files')
  await filesPane.waitFor({ state: 'visible', timeout: 10000 })
  await until(async () => (await filesPane.locator('table').innerText()).includes('notes.txt'), 'remote file listing loaded')
  const remoteNotes = () => current.fixture.remoteBytes('notes.txt')
  const uploadRecords = async name => (await liveTransfers()).filter(t => t.name === name && (t.direction === 'upload' || t.kind === 'upload'))
  const conflictDialog = () => filesPane.locator('.xd-transfer-conflict-dialog[role="alertdialog"]')
  const originalNotes = Buffer.from(remoteNotes())
  assert.equal(originalNotes.toString(), 'original-remote-notes\n')
  const guardedBytes = Buffer.from('OVERWRITE_DISMISS_MUST_NOT_APPLY\n')
  current.dialogMode = 'dismiss'; current.lastDialogMessage = null
  const beforeGuardTasks = (await uploadRecords('notes.txt')).length
  const guardedPath = path.join(dataDir, 'upload-guard', 'notes.txt'); await mkdir(path.dirname(guardedPath), { recursive: true }); await writeFile(guardedPath, guardedBytes)
  await page.setInputFiles('.xd-file-input', guardedPath)
  await conflictDialog().waitFor({ state: 'visible', timeout: 10000 })
  await until(() => page.evaluate(() => document.activeElement?.classList.contains('xd-conflict-overwrite')), 'default focus on overwrite decision')
  const guardDialogText = await conflictDialog().innerText()
  assert.ok(guardDialogText.includes('远端目录「/home/tester」已有与本次上传同名的项目') && guardDialogText.includes('notes.txt') && guardDialogText.includes('覆盖同名文件'), 'conflict dialog names the remote directory, exact file and replace action: ' + guardDialogText.slice(0, 300))
  assert.ok(guardDialogText.includes('覆盖：替换同名文件') && guardDialogText.includes('取消：不写入、不入队、不重试。') && guardDialogText.includes('默认焦点在“覆盖并继续”'), 'conflict dialog discloses overwrite, skip, cancel and default-focus behavior')
  assert.equal(current.lastDialogMessage, null, 'conflict decision is the in-page alertdialog, not a native window.confirm')
  await page.keyboard.press('Escape')
  await conflictDialog().waitFor({ state: 'detached', timeout: 5000 })
  await sleep(450)
  assert.equal((await uploadRecords('notes.txt')).length, beforeGuardTasks, 'cancelled conflict decision must not enqueue an upload')
  assert.ok(remoteNotes().equals(originalNotes), 'cancelled conflict decision keeps remote bytes intact')
  assert.equal(await filesPane.locator('.sd-banner.error').count(), 0)

  const acceptedBytes = Buffer.from('OVERWRITE_ACCEPT_APPLIED_0123456789\n')
  current.dialogMode = 'accept'; current.lastDialogMessage = null
  const acceptedPath = path.join(dataDir, 'upload-accept', 'notes.txt'); await mkdir(path.dirname(acceptedPath), { recursive: true }); await writeFile(acceptedPath, acceptedBytes)
  await page.setInputFiles('.xd-file-input', acceptedPath)
  await conflictDialog().waitFor({ state: 'visible', timeout: 10000 })
  const acceptedDialogText = await conflictDialog().innerText()
  assert.ok(acceptedDialogText.includes('notes.txt') && acceptedDialogText.includes('覆盖同名文件'), 'accepted conflict dialog shows the exact conflicting file before replacing it')
  await conflictDialog().locator('.xd-conflict-overwrite').click()
  await conflictDialog().waitFor({ state: 'detached', timeout: 5000 })
  const acceptedRecord = await until(async () => {
    const records = await uploadRecords('notes.txt')
    return records.length === beforeGuardTasks + 1 && records.at(-1).state === 'done' ? records.at(-1) : false
  }, 'accepted overwrite real SFTP upload done')
  assert.equal(acceptedRecord.size, acceptedBytes.length)
  assert.equal(current.lastDialogMessage, null, 'confirmed overwrite used the explicit in-page decision, not window.confirm')
  assert.ok(remoteNotes().equals(acceptedBytes), 'accepted overwrite replaces real SFTP bytes')

  await saveOne('transfer', 'transfer.confirmOverwrite', false)
  const directBytes = Buffer.from('OVERWRITE_DISABLED_DIRECT_WRITE_ABCDEF\n')
  current.lastDialogMessage = null; current.dialogMode = 'dismiss'
  const tasksBeforeDirect = (await uploadRecords('notes.txt')).length
  const directPath = path.join(dataDir, 'upload-direct', 'notes.txt'); await mkdir(path.dirname(directPath), { recursive: true }); await writeFile(directPath, directBytes)
  await page.setInputFiles('.xd-file-input', directPath)
  await until(async () => {
    const records = await uploadRecords('notes.txt')
    return records.length === tasksBeforeDirect + 1 && records.at(-1).state === 'done'
  }, 'overwrite with confirmation off queues immediately and finishes')
  assert.equal(await conflictDialog().count(), 0, 'confirmOverwrite=false must not show the conflict decision dialog')
  assert.equal(current.lastDialogMessage, null, 'confirmOverwrite=false must not show a native confirm dialog')
  assert.ok(remoteNotes().equals(directBytes), 'disabled confirmation replaces remote bytes directly')
  assert.equal((await bootstrap()).values['transfer.confirmOverwrite'], false)
  assert.equal((await openTerminals())[0].terminalId, t1.terminalId)
  console.log('PASS transfer.confirmOverwrite: default true in-page alertdialog names remote dir/notes.txt, defaults focus to overwrite and Escape cancels with no enqueue; explicit overwrite replaced SFTP bytes; saved false replaced directly with zero dialog; terminal kept')

  // transfer.concurrent: actual production transfer service drives real SFTP fastPut tasks; hold WRITE replies to observe running slots.
  const enqueueHold = async (name, content) => postJson('/transfers/upload', { sessionId: t1.sessionId, name, remoteDir: '.', dataBase64: Buffer.from(content).toString('base64') })
  const activePendingWrites = () => current.fixture.state.pendingWrites.filter(entry => !entry.aborted).length
  // Production uploads first write to a hidden '.shelldock-*.part' and publish by RENAME; hold every such WRITE from here on.
  current.fixture.state.holdUploads = true
  for (const letter of ['A', 'B', 'C', 'D']) await enqueueHold('hold-cap-' + letter, 'capacity-' + letter + '-' + 'x'.repeat(1024))
  let count = await until(async () => { const n = await transferCounts('hold-cap-'); return n.running === 2 && n.queued === 2 ? n : false }, 'default concurrency=2 runs two hold writes and queues two')
  await until(() => activePendingWrites() === 2, 'two real SFTP WRITE packets are awaiting server STATUS')
  assert.equal(await transferCounts('hold-cap-').then(n => n.running), 2, 'only two fastPut writes were admitted while two are held')
  await page.locator('#sd-tool-tab-transfers').click()
  const transfersPane = page.locator('#sd-tool-pane .xd-tool.xd-transfers')
  await transfersPane.waitFor({ state: 'visible' })
  await until(async () => {
    const rows = await transfersPane.locator('tbody tr').allInnerTexts()
    return rows.filter(r => r.includes('传输中')).length === 2 && rows.filter(r => r.includes('排队中')).length === 2
  }, 'transfer UI shows two running and two queued with default concurrency')
  const totalAfterFour = (await liveTransfers()).length
  assert.equal(totalAfterFour, beforeGuardTasks + 6, 'accepted upload, direct upload and four held uploads persist as transfer records')
  await until(async () => (await transfersPane.innerText()).includes('全部会话 · 进行中 2 · 排队 2 · 共 ' + totalAfterFour + ' 个 · 并发上限 2'), 'transfer toolbar reports two running, two queued and the persisted total')

  await saveOne('transfer', 'transfer.concurrent', 4)
  count = await until(async () => { const n = await transferCounts('hold-cap-'); return n.running === 4 && n.queued === 0 ? n : false }, 'increasing concurrency to 4 immediately starts two queued transfers')
  await until(() => activePendingWrites() === 4, 'four real SFTP WRITE packets are now held simultaneously')
  await until(async () => { const rows = await countsUiRows(); return rows.running === 4 && rows.queued === 0 }, 'transfer UI reflects four running tasks after its next poll')
  assert.equal((await bootstrap()).values['transfer.concurrent'], 4)

  // Lowering the live bound must not abort already-running work.
  await saveOne('transfer', 'transfer.concurrent', 1)
  await sleep(350)
  count = await transferCounts('hold-cap-')
  assert.equal(count.running, 4, 'lowering to 1 leaves the four already-running real transfers alone')
  assert.equal(count.queued, 0); assert.equal(activePendingWrites(), 4)
  assert.equal((await bootstrap()).values['transfer.concurrent'], 1)

  const cancelActive = async prefix => {
    const active = (await liveTransfers()).filter(t => t.name.startsWith(prefix) && ['running', 'queued'].includes(t.state))
    for (const rec of active) await postJson('/transfers/cancel', { id: rec.id || rec.transferId })
    return active.length
  }
  assert.equal(await cancelActive('hold-cap-'), 4)
  const cancelledCap = (await liveTransfers()).filter(t => t.name.startsWith('hold-cap-'))
  assert.equal(cancelledCap.length, 4)
  assert.ok(cancelledCap.every(t => t.state === 'cancelled'), 'all four active jobs report cancelled while their in-flight WRITE is still owned')
  assert.equal(activePendingWrites(), 4, 'cooperative cancellation keeps the in-flight upload channels until the server acknowledges WRITE')
  current.fixture.state.releaseHeldWrites()
  await until(async () => {
    const items = (await liveTransfers()).filter(t => t.name.startsWith('hold-cap-') && ['running', 'queued'].includes(t.state))
    const residual = [...current.fixture.files.keys()].filter(p => path.posix.basename(p).startsWith('.shelldock-') || path.posix.basename(p).startsWith('hold-cap-'))
    return items.length === 0 && activePendingWrites() === 0 && residual.length === 0 && current.fixture.state.sftpClosed === current.fixture.state.sftpOpened
  }, 'cancelled uploads close handles/channels and remove hidden parts without publishing')
  const afterCancelCap = [...current.fixture.files.keys()]
  assert.equal(afterCancelCap.filter(p => path.posix.basename(p).startsWith('.shelldock-') || path.posix.basename(p).startsWith('hold-cap-')).length, 0, 'cancelled upload responses never publish a target or leave a hidden part')
  await until(async () => (await countsUiRows()).running === 0 && (await countsUiRows()).queued === 0, 'UI clears active rows after cancellation')

  for (const letter of ['A', 'B', 'C']) await enqueueHold('hold-limit-' + letter, 'limit-' + letter + '-' + 'x'.repeat(1024))
  await until(async () => { const n = await transferCounts('hold-limit-'); return n.running === 1 && n.queued === 2 ? n : false }, 'concurrency=1 runs only one and queues two')
  await until(() => activePendingWrites() === 1, 'one real SFTP WRITE held at concurrency 1')
  const totalAfterLimit = (await liveTransfers()).length
  assert.equal(totalAfterLimit, totalAfterFour + 3, 'three more held uploads extend the transfer record list')
  await until(async () => (await transfersPane.innerText()).includes('全部会话 · 进行中 1 · 排队 2 · 共 ' + totalAfterLimit + ' 个 · 并发上限 1'), 'toolbar counts one running, two queued and the persisted total')
  let rows = await countsUiRows(); assert.equal(rows.running, 1); assert.equal(rows.queued, 2)
  await saveOne('transfer', 'transfer.concurrent', 2)
  await until(async () => { const n = await transferCounts('hold-limit-'); return n.running === 2 && n.queued === 1 ? n : false }, 'raising to 2 starts one queued real transfer')
  await until(async () => { const n = await countsUiRows(); return n.running === 2 && n.queued === 1 }, 'UI reflects concurrency 2')
  await until(() => activePendingWrites() === 2, 'two real SFTP WRITEs held at concurrency 2')
  await saveOne('transfer', 'transfer.concurrent', 4)
  await until(async () => { const n = await transferCounts('hold-limit-'); return n.running === 3 && n.queued === 0 ? n : false }, 'raising to 4 starts all three real transfers')
  await until(async () => { const n = await countsUiRows(); return n.running === 3 && n.queued === 0 }, 'UI reflects concurrency 4')
  await until(() => activePendingWrites() === 3, 'three real SFTP WRITEs held after raising to 4')
  assert.equal(await cancelActive('hold-limit-'), 3)
  current.fixture.state.releaseHeldWrites()
  await until(async () => {
    const items = (await liveTransfers()).filter(t => t.name.startsWith('hold-limit-') && ['running', 'queued'].includes(t.state))
    const residual = [...current.fixture.files.keys()].filter(p => path.posix.basename(p).startsWith('.shelldock-') || path.posix.basename(p).startsWith('hold-limit-'))
    return items.length === 0 && activePendingWrites() === 0 && residual.length === 0 && current.fixture.state.sftpClosed === current.fixture.state.sftpOpened
  }, 'cleanup of cooperatively cancelled held transfers')
  current.fixture.state.holdUploads = false
  assert.equal((await bootstrap()).values['transfer.concurrent'], 4)
  console.log('PASS transfer.concurrent: real SFTP service/UI observed default 2 running+2 queued; UI save 4 -> 4 running immediately; save 1 kept 4 running; after cancel 3 new jobs gave 1+2 -> UI 2 gives 2+1 -> UI 4 gives 3+0; persisted 4')

  // monitor.refreshMs: measure real page requests sampled by the production monitor service; save each interval through options center.
  monitorRequests.length = 0
  await until(() => monitorRequests.length >= 4, 'at least four default monitor samples', 300, 40)
  let times = monitorRequests.slice(0, 4)
  let gaps = times.slice(1).map((t, i) => t - times[i])
  assert.ok(gaps.every(ms => ms >= 1550 && ms <= 2600), 'default 2000ms cadence real gaps: ' + JSON.stringify(gaps))

  let monitorDialog = await openSettings('monitor')
  await monitorDialog.locator('[id="sd-control-monitor.refreshMs"]').selectOption('5000')
  const beforeSave5k = Math.max(...monitorRequests)
  await saveDialog(monitorDialog)
  await closeSettings()
  await until(() => monitorRequests.some(t => t > beforeSave5k && t <= beforeSave5k + 1200), 'saving 5000ms immediately restarts the monitor timer and samples')
  await until(() => monitorRequests.filter(t => t > beforeSave5k + 1200).length >= 3, 'three post-save samples at five second cadence', 420, 50)
  const after5k = monitorRequests.filter(t => t > beforeSave5k + 1200).slice(0, 3)
  const gaps5k = after5k.slice(1).map((t, i) => t - after5k[i])
  assert.ok(gaps5k.every(ms => ms >= 4150 && ms <= 5900), 'saved 5000ms real gaps: ' + JSON.stringify(gaps5k))
  assert.equal((await bootstrap()).values['monitor.refreshMs'], 5000)

  monitorDialog = await openSettings('monitor')
  await monitorDialog.locator('[id="sd-control-monitor.refreshMs"]').selectOption('1000')
  const beforeSave1k = Math.max(...monitorRequests)
  await saveDialog(monitorDialog)
  await closeSettings()
  await until(() => monitorRequests.some(t => t > beforeSave1k && t <= beforeSave1k + 1200), 'saving 1000ms immediately restarts the monitor timer and samples')
  await until(() => monitorRequests.filter(t => t > beforeSave1k + 1200).length >= 3, 'three post-save samples at one second cadence', 180, 40)
  const after1k = monitorRequests.filter(t => t > beforeSave1k + 1200).slice(0, 3)
  const gaps1k = after1k.slice(1).map((t, i) => t - after1k[i])
  assert.ok(gaps1k.every(ms => ms >= 650 && ms <= 1550), 'saved 1000ms real gaps: ' + JSON.stringify(gaps1k))
  assert.equal((await bootstrap()).values['monitor.refreshMs'], 1000)
  assert.equal((await openTerminals())[0].terminalId, t1.terminalId)
  console.log('PASS monitor.refreshMs: real production monitor request gaps default(2000)=' + JSON.stringify(gaps) + ', saved(5000)=' + JSON.stringify(gaps5k) + ', saved(1000)=' + JSON.stringify(gaps1k) + '; immediate resample on each save; same terminal id')

  // Deferred terminal preferences: save while T1 is open; nothing about T1 changes until the next terminal/connection.
  const beforeDeferredSnapshot = await getJson('/terminal/snapshot?id=' + encodeURIComponent(t1.terminalId))
  await saveOne('terminal', 'terminal.cursorStyle', 'bar')
  await saveOne('terminal', 'terminal.encoding', 'gb18030')
  await saveOne('terminal', 'terminal.keepaliveSeconds', 60)
  let persisted = await bootstrap()
  assert.equal(persisted.values['terminal.cursorStyle'], 'bar')
  assert.equal(persisted.values['terminal.encoding'], 'gb18030')
  assert.equal(persisted.values['terminal.keepaliveSeconds'], 60)
  let opens = await openTerminals()
  assert.equal(opens.length, 1); assert.equal(opens[0].terminalId, t1.terminalId); assert.equal(opens[0].encoding, 'utf-8')
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'block')
  let snap = await getJson('/terminal/snapshot?id=' + encodeURIComponent(t1.terminalId))
  assert.equal(snap.state, 'open'); assert.equal(snap.seq, beforeDeferredSnapshot.seq); assert.equal(snap.buffer, beforeDeferredSnapshot.buffer)
  assert.deepEqual(current.runtime.observedClients.at(-1), { host: '127.0.0.1', port: current.fixture.port, username: USERNAME, intervalMs: 30000, firstTimerMs: 30000, failureLimit: 3 })
  let sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === t1.sessionId)
  assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'utf-8', keepaliveSeconds: 30 })
  console.log('PASS deferred-save boundary: SQLite/API now bar + gb18030 + keepalive 60, but live T1 stays terminalId=' + t1.terminalId + ', block cursor, encoding utf-8, keepalive 30000, identical buffer/seq; no new SSH client')

  // layout.confirmCloseSession=false (default): close T1 immediately, no confirmation. Its buffer survives on the closed terminal.
  current.lastDialogMessage = null
  await page.locator('.sd-session-tab .sd-tab-close').click()
  await until(async () => (await page.locator('.sd-session-tab').count()) === 0 && (await openTerminals()).length === 0, 'default close session directly disconnects and removes T1 tab')
  assert.equal(await page.getByRole('alertdialog', { name: '关闭活动会话？' }).count(), 0)
  assert.equal(current.lastDialogMessage, null)
  const closedSnapshot = await getJson('/terminal/snapshot?id=' + encodeURIComponent(t1.terminalId))
  assert.equal(closedSnapshot.state, 'closed')
  assert.equal(closedSnapshot.buffer, beforeDeferredSnapshot.buffer, 'closed terminal keeps all prior history bytes')
  assert.equal(closedSnapshot.seq, beforeDeferredSnapshot.seq)
  assert.ok(closedSnapshot.buffer.includes('whoami') && closedSnapshot.buffer.includes('tester'))
  console.log('PASS layout.confirmCloseSession=false + closed history: active T1 closed directly with no confirm and no window dialog; closed snapshot retained seq=' + closedSnapshot.seq + ' and original buffer')

  // Reconnect T2: the freshly created terminal and SSH session consume the latest deferred values.
  await connectThroughUi()
  let t2
  await until(async () => { const list = await openTerminals(); t2 = list.find(t => t.terminalId !== t1.terminalId); return Boolean(t2) }, 'reconnected terminal T2 created')
  assert.equal((await openTerminals()).length, 1)
  assert.equal(t2.encoding, 'gb18030'); assert.notEqual(t2.sessionId, t1.sessionId)
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'bar')
  sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === t2.sessionId)
  assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'gb18030', keepaliveSeconds: 60 })
  assert.deepEqual(current.runtime.observedClients.at(-1), { host: '127.0.0.1', port: current.fixture.port, username: USERNAME, intervalMs: 60000, firstTimerMs: 60000, failureLimit: 3 })
  await typeInTerminal('emit-gbk', '中文')
  assert.ok((await termLines()).includes('中文'), 'real GB18030 bytes decoded and rendered as 中文 by the new terminal')
  assert.equal((await getJson('/terminal/snapshot?id=' + encodeURIComponent(t1.terminalId))).state, 'closed')
  console.log('PASS reconnect applies deferred values: T2 terminalId=' + t2.terminalId + ' session=' + t2.sessionId + ' shape=bar encoding=gb18030 keepalive=60 (observed first timer=60000ms / failure limit=3); GBK bytes rendered 中文; T1 stayed closed with history')

  // layout.autoSelectNewTab default true: next new connection takes selection automatically and creates its terminal immediately.
  const tabInfo = () => page.locator('.sd-session-tab').evaluateAll(nodes => nodes.map(node => ({
    selected: node.getAttribute('data-selected'), text: node.querySelector('button[role=tab]').getAttribute('aria-label'), ariaSelected: node.querySelector('button[role=tab]').getAttribute('aria-selected'),
    unread: Boolean(node.querySelector('.sd-unread')), unreadLabel: node.querySelector('.sd-unread')?.getAttribute('aria-label') || '',
  })))
  let tabs = await tabInfo(); assert.equal(tabs.length, 1); assert.equal(tabs[0].selected, 'true')
  await page.locator('.sd-quick [role=option][data-kind=host]', { hasText: HOST_NAME }).first().dblclick()
  let t3
  await until(async () => { const list = await openTerminals(); t3 = list.find(t => ![t1.terminalId, t2.terminalId].includes(t.terminalId)); return Boolean(t3) }, 'auto-selected new connection T3 created its terminal immediately')
  assert.deepEqual((await openTerminals()).map(t => t.terminalId).sort(), [t2.terminalId, t3.terminalId].sort())
  assert.equal(t3.encoding, 'gb18030'); assert.equal(t3.sessionId !== t2.sessionId, true)
  tabs = await tabInfo(); assert.equal(tabs.length, 2); assert.equal(tabs[1].selected, 'true'); assert.equal(tabs[1].unread, false); assert.ok(tabs[1].text.includes('settings-fixture') && tabs[1].text.includes('已连接'))
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'bar')
  sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === t3.sessionId)
  assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'gb18030', keepaliveSeconds: 60 })
  assert.equal(current.runtime.observedClients.at(-1).firstTimerMs, 60000)
  console.log('PASS layout.autoSelectNewTab=true: new connection while T2 active becomes selected tab #2 (● unread cleared), creates T3 terminal immediately, receives encode=gb18030 / keepalive=60 / bar')

  // Off: saves are immediate, existing tabs/terminals/sessions keep their frozen settings, a new connection stays in background until clicked.
  await saveOne('layout', 'layout.autoSelectNewTab', false)
  await saveOne('terminal', 'terminal.cursorStyle', 'underline')
  await saveOne('terminal', 'terminal.encoding', 'utf-8')
  await saveOne('terminal', 'terminal.keepaliveSeconds', 0)
  persisted = await bootstrap()
  assert.deepEqual({ auto: persisted.values['layout.autoSelectNewTab'], cursor: persisted.values['terminal.cursorStyle'], encoding: persisted.values['terminal.encoding'], keepalive: persisted.values['terminal.keepaliveSeconds'] }, { auto: false, cursor: 'underline', encoding: 'utf-8', keepalive: 0 })
  opens = await openTerminals(); assert.deepEqual(opens.map(t => [t.terminalId, t.encoding, t.state]), [[t2.terminalId, 'gb18030', 'open'], [t3.terminalId, 'gb18030', 'open']])
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'bar')
  for (const id of [t2.sessionId, t3.sessionId]) {
    sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === id)
    assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'gb18030', keepaliveSeconds: 60 })
  }
  assert.equal(current.runtime.observedClients.at(-1).firstTimerMs, 60000)
  const observedClientsBeforeBackground = current.runtime.observedClients.length
  const connectedBeforeBackground = (await getJson('/sessions')).sessions.length
  await page.locator('.sd-quick [role=option][data-kind=host]', { hasText: HOST_NAME }).first().dblclick()
  await until(async () => {
    const info = await tabInfo()
    return info.length === 3 && info[2].text.includes('后台已连接') && info[2].unread
  }, 'background connection T4 completes with unread marker while selection stays on T3')
  tabs = await tabInfo()
  assert.equal(tabs[1].selected, 'true'); assert.equal(tabs[2].selected, 'false'); assert.equal(tabs[2].ariaSelected, 'false')
  assert.ok(tabs[2].text.includes('未读') && tabs[2].text.includes('后台已连接'))
  assert.ok(tabs[2].unreadLabel.includes('后台新标签') && tabs[2].unreadLabel.includes('已完成连接'))
  assert.equal((await getJson('/sessions')).sessions.length, connectedBeforeBackground + 1, '/sessions catalog includes only live connected sessions and gained the background one')
  assert.equal(current.runtime.observedClients.length, observedClientsBeforeBackground + 1)
  assert.equal(current.runtime.observedClients.at(-1).firstTimerMs, null, 'background SSH connection with keepalive=0 schedules no probe')
  await sleep(360)
  opens = await openTerminals(); assert.deepEqual(opens.map(t => t.terminalId), [t2.terminalId, t3.terminalId], 'background session has not created or selected a terminal before user clicks it')
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'bar')

  await page.locator('.sd-session-tab > button[role=tab]').nth(2).click()
  let t4
  await until(async () => { const list = await openTerminals(); t4 = list.find(t => ![t1.terminalId, t2.terminalId, t3.terminalId].includes(t.terminalId)); return Boolean(t4) }, 'clicking background T4 creates its new terminal')
  assert.equal((await openTerminals()).length, 3)
  assert.equal(t4.encoding, 'utf-8')
  await until(async () => await page.locator('.xd-term-screen').getAttribute('data-cursor-shape') === 'underline', 'activated T4 terminal renders with the newly saved underline cursor')
  tabs = await tabInfo(); assert.equal(tabs.length, 3); assert.equal(tabs[2].selected, 'true'); assert.equal(tabs[2].unread, false); assert.equal(tabs[2].unreadLabel, '')
  assert.ok(tabs[2].text.includes('settings-fixture') && tabs[2].text.includes('已连接'))
  sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === t4.sessionId)
  assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'utf-8', keepaliveSeconds: 0 })
  assert.deepEqual(current.runtime.observedClients.at(-1), { host: '127.0.0.1', port: current.fixture.port, username: USERNAME, intervalMs: 0, firstTimerMs: null, failureLimit: 3 })
  for (const id of [t2.sessionId, t3.sessionId]) {
    sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === id)
    assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'gb18030', keepaliveSeconds: 60 })
  }
  opens = await openTerminals(); assert.deepEqual(opens.find(t => t.terminalId === t2.terminalId).encoding, 'gb18030'); assert.deepEqual(opens.find(t => t.terminalId === t3.terminalId).encoding, 'gb18030')
  console.log('PASS layout.autoSelectNewTab=false + new connection boundary: save left T2/T3 untouched (bar, gb18030, keepalive 60); new T4 stayed unselected ● 后台已连接 with no terminal while T3 stayed active; clicking created T4 with underline / utf-8 / keepalive 0 (no scheduled probe, no immediate rebuild of older sessions)')

  // layout.confirmCloseSession=true: cancel keeps active T4/session/terminal; confirm disconnects only T4; old settings stay on others.
  await saveOne('layout', 'layout.confirmCloseSession', true)
  assert.equal((await bootstrap()).values['layout.confirmCloseSession'], true)
  current.lastDialogMessage = null
  await page.locator('.sd-session-tab[data-selected=true] .sd-tab-close').click()
  let alert = page.getByRole('alertdialog', { name: '关闭活动会话？' })
  await alert.waitFor({ state: 'visible', timeout: 5000 })
  let alertText = await alert.innerText()
  assert.ok(alertText.includes('确认后断开') && alertText.includes('settings-fixture') && alertText.includes('其它会话、标签和已保存连接不受影响'))
  await alert.getByRole('button', { name: '取消', exact: true }).click()
  await until(async () => (await page.getByRole('alertdialog', { name: '关闭活动会话？' }).count()) === 0, 'closing confirmation cancelled')
  await sleep(180)
  assert.equal((await openTerminals()).length, 3); assert.equal((await openTerminals()).find(t => t.terminalId === t4.terminalId).state, 'open')
  tabs = await tabInfo(); assert.equal(tabs.length, 3); assert.equal(tabs[2].selected, 'true')
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'underline')
  assert.ok((await page.locator('.sd-toast').innerText()).includes('已取消，会话保持连接'))
  tabs = await tabInfo()
  await page.locator('.sd-session-tab[data-selected=true] .sd-tab-close').click()
  alert = page.getByRole('alertdialog', { name: '关闭活动会话？' })
  await alert.waitFor({ state: 'visible', timeout: 5000 })
  await alert.getByRole('button', { name: '断开并关闭', exact: true }).click()
  await until(async () => (await page.getByRole('alertdialog', { name: '关闭活动会话？' }).count()) === 0 && (await tabInfo()).length === 2, 'confirmed close removes only T4 tab')
  opens = await openTerminals(); assert.deepEqual(opens.map(t => t.terminalId), [t2.terminalId, t3.terminalId])
  const t4closed = await getJson('/terminal/snapshot?id=' + encodeURIComponent(t4.terminalId))
  assert.equal(t4closed.state, 'closed'); assert.ok(t4closed.buffer.includes('tester@tester-box'))
  for (const id of [t2.sessionId, t3.sessionId]) {
    sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === id)
    assert.ok(sess, 'T2/T3 still present in the live connected-session catalog'); assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'gb18030', keepaliveSeconds: 60 })
  }
  console.log('PASS layout.confirmCloseSession=true: active-session close showed real confirm with transfer/session warning; cancel kept T4 open/selected; confirm disconnected only T4 and retained its closed history; T2/T3 stayed connected with old frozen settings')

  // Switch auto-select back on immediately: the next new connection is selected and gets its terminal without a manual tab click.
  await saveOne('layout', 'layout.autoSelectNewTab', true)
  await page.locator('.sd-quick [role=option][data-kind=host]', { hasText: HOST_NAME }).first().dblclick()
  let t5
  await until(async () => { const list = await openTerminals(); t5 = list.find(t => ![t1.terminalId, t2.terminalId, t3.terminalId, t4.terminalId].includes(t.terminalId)); return Boolean(t5) }, 'auto-select re-enabled: new T5 terminal created automatically')
  tabs = await tabInfo(); assert.equal(tabs.length, 3); assert.equal(tabs[2].selected, 'true'); assert.equal(tabs[2].unread, false)
  assert.equal(t5.encoding, 'utf-8'); assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'underline')
  sess = (await getJson('/sessions')).sessions.find(session => session.sessionId === t5.sessionId)
  assert.deepEqual({ encoding: sess.terminal.encoding, keepaliveSeconds: sess.terminal.keepaliveSeconds }, { encoding: 'utf-8', keepaliveSeconds: 0 })
  assert.equal(current.runtime.observedClients.at(-1).firstTimerMs, null)
  console.log('PASS layout.autoSelectNewTab re-enabled immediately: newest T5 selected with cleared unread and terminal already created (underline / utf-8 / keepalive 0); older T2/T3 still open')

  // Persist a complete known state baseline before simulating real SQLite write failure.
  const beforeFailure = await bootstrap()
  assert.deepEqual(beforeFailure.values, {
    ...DISPLAY, ...PERFORMANCE, 'general.language': 'system', 'general.appearance': 'system', 'terminal.followAppearance': false,
    'general.addressBarStyle': 'breadcrumb', 'general.followCwd': true, 'general.reduceMotion': true, 'layout.autoSelectNewTab': true, 'layout.confirmCloseWindow': true, 'layout.confirmCloseSession': true, 'layout.showGrid': false,
    'terminal.cursorStyle': 'underline', 'terminal.encoding': 'utf-8', 'terminal.copyOnSelect': false, 'terminal.rightClickAction': 'menu', 'terminal.openLinks': true, 'terminal.wheelLines': 3, 'terminal.backspaceSend': 'del', 'terminal.deleteSend': 'sequence', 'terminal.shortcuts': '', 'terminal.optionAsAlt': false, 'terminal.commandBar': true, 'terminal.showHistory': true, 'terminal.keepaliveSeconds': 0,
    'transfer.confirmOverwrite': false, 'transfer.concurrent': 4, 'transfer.downloadDirectory': '', 'transfer.askDownloadLocation': false,
    'editor.program': '', 'editor.arguments': '{file}', 'editor.debounceMs': 500, 'monitor.refreshMs': 1000,
  })
  const liveTerminalIdsBeforeFailure = (await openTerminals()).map(t => t.terminalId)

  // SET-01/2(A): invalid enum is rejected atomically with a structured 400; a valid sibling value in the same patch is not saved.
  const invalidEnumResponse = await rawRequest(current.runtime, '/settings', { method: 'POST', body: { values: { 'terminal.cursorStyle': 'sideways', 'monitor.refreshMs': 5000 }, baseRevision: beforeFailure.revision } })
  assert.equal(invalidEnumResponse.status, 400)
  assert.deepEqual(invalidEnumResponse.data, { ok: false, error: { code: 'INVALID_VALUE', message: '设置值无效：terminal.cursorStyle' } })
  const afterInvalidEnum = await bootstrap()
  assert.equal(afterInvalidEnum.revision, beforeFailure.revision, 'rejected enum does not advance revision')
  assert.deepEqual(afterInvalidEnum.values, beforeFailure.values, 'rejected patch leaves every valid preference, including sibling monitor.refreshMs, unchanged')
  assert.deepEqual(afterInvalidEnum.warnings, [])
  const cursorAfterInvalidEnum = await page.locator('.xd-term-screen').getAttribute('data-cursor-shape')
  assert.equal(cursorAfterInvalidEnum, 'underline', 'rejected enum does not alter the active terminal or its UI')
  console.log('PASS SET-01/2 invalid enum POST: terminal.cursorStyle=sideways with valid sibling monitor.refreshMs=5000 -> HTTP 400 {code:INVALID_VALUE,message:设置值无效：terminal.cursorStyle}; revision ' + afterInvalidEnum.revision + ' and all 44 values unchanged; live cursor/UI untouched')

  // SET-01/2(B): a real SQLite write-lock failure, not an injected store fault or a CAS conflict.
  // Hold RESERVED with a second native SQLite connection; production store has busyTimeout=120ms, maxRetries=0.
  blocker = new DatabaseSync(dbPath)
  blocker.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
  const revisionBeforeFailure = beforeFailure.revision
  const requestErrorsBefore = current.errors.length
  const failDialog = await openSettings('transfer')
  const overwriteDraft = failDialog.locator('[id="sd-control-transfer.confirmOverwrite"]')
  assert.equal(await overwriteDraft.isChecked(), false)
  await overwriteDraft.setChecked(true)
  await failDialog.locator('#sd-tab-layout').click()
  const gridDraft = failDialog.locator('[id="sd-control-layout.showGrid"]')
  assert.equal(await gridDraft.isChecked(), false)
  await gridDraft.setChecked(true)
  await failDialog.locator('#sd-tab-general').click()
  assert.equal(await failDialog.locator('[id="sd-control-general.reduceMotion"]').isChecked(), true, 'unrelated saved switch still reflects committed state')
  await failDialog.locator('#sd-tab-transfer').click()
  assert.equal(await overwriteDraft.isChecked(), true, 'dirty draft checkbox retained before save')
  const failButton = failDialog.getByRole('button', { name: '应用并保存', exact: true })
  const [failedResponse] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/settings'), { timeout: 5000 }),
    failButton.click(),
  ])
  assert.equal(failedResponse.status(), 503, 'busy SQLite is reported as HTTP 503')
  assert.deepEqual(await failedResponse.json(), { ok: false, error: { code: 'STORE_BUSY', message: '本地存档正忙，请稍后重试；本次修改未提交' } })
  await until(async () => {
    const message = await failDialog.locator('.sd-modal-message.error').innerText().catch(() => '')
    return message.includes('未保存：') && message.includes('本地存档正忙，请稍后重试；本次修改未提交') && message.includes('旧设置保持生效，可重试或取消')
  }, 'visible recoverable save error in real options center')
  assert.equal(await failDialog.locator('.sd-modal-message.error').getAttribute('role'), 'alert')
  assert.equal(await failButton.isEnabled(), true); assert.equal((await failButton.innerText()).trim(), '应用并保存')
  assert.equal(await failDialog.locator('[id="sd-control-transfer.confirmOverwrite"]').isChecked(), true, 'draft remains editable after failure')
  await failDialog.locator('#sd-tab-layout').click()
  assert.equal(await failDialog.locator('[id="sd-control-layout.showGrid"]').isChecked(), true, 'other dirty draft value also retained')
  // /bootstrap conservatively wraps catalog reads in store._tx (BEGIN IMMEDIATE), so while the external RESERVED lock is deliberately held it returns 503 too. Independently inspect rollback with production settingsSnapshot() using pure SELECTs.
  const rollbackBootstrap = current.store.settingsSnapshot()
  assert.deepEqual(rollbackBootstrap, beforeFailure, 'failed transaction leaves all persisted values and revision unchanged')
  assert.equal(rollbackBootstrap.revision, revisionBeforeFailure)
  assert.deepEqual(Object.keys(rollbackBootstrap.values), Object.keys(beforeFailure.values))
  // Old effects stay in force both in SQLite/API and in the live page while the failed draft says otherwise.
  const cssWhileFailed = await cssState()
  assert.equal(cssWhileFailed.grid, 'false'); assert.equal(cssWhileFailed.reduce, 'true')
  assert.ok(alpha(cssWhileFailed.zoneHeadBorder) < 0.12, 'failed draft cannot show header grid')
  assert.ok(cssWhileFailed.durations.every(v => v === 0), 'old reduceMotion=true style remains applied')
  assert.deepEqual((await openTerminals()).map(t => t.terminalId), liveTerminalIdsBeforeFailure, 'failed settings save does not reconnect/rebuild terminals')
  assert.equal(await page.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'underline')
  assert.equal(current.errors.length, requestErrorsBefore, 'failed save produces no uncaught page error')
  console.log('PASS SET-01/2 SQLite write failure: real BEGIN IMMEDIATE lock -> POST /settings 503 STORE_BUSY; UI shows visible role=alert 未保存/修改未提交, draft (confirmOverwrite + showGrid) retained and retry enabled; persisted revision=' + rollbackBootstrap.revision + ' and all 44 values unchanged, old CSS and all 3 live terminals untouched')

  // Release the real lock, then retry the SAME dirty dialog without reopening or redoing edits.
  blocker.exec('ROLLBACK'); blocker.close(); blocker = null
  const [retryResponse] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/settings'), { timeout: 5000 }),
    failButton.click(),
  ])
  assert.equal(retryResponse.status(), 200)
  const retryBody = await retryResponse.json(); assert.equal(retryBody.ok, true)
  await until(async () => (await failDialog.locator('.sd-modal-message.ok').innerText().catch(() => '')).includes('已保存并提交'), 'same dialog succeeds on retry after lock released')
  assert.ok((await failDialog.locator('.sd-modal-message').innerText()).includes('即时项立即生效'))
  await closeSettings()
  const afterRecovery = await bootstrap()
  assert.equal(afterRecovery.revision, revisionBeforeFailure + 1)
  assert.deepEqual(afterRecovery.warnings, [])
  const expectedAfterRecovery = { ...beforeFailure.values, 'transfer.confirmOverwrite': true, 'layout.showGrid': true }
  assert.deepEqual(afterRecovery.values, expectedAfterRecovery, 'retry commits only intended changed values; every other valid preference preserved')
  const cssAfterRecovery = await cssState()
  assert.equal(cssAfterRecovery.grid, 'true'); assert.equal(cssAfterRecovery.reduce, 'true')
  assert.ok(alpha(cssAfterRecovery.zoneHeadBorder) > 0.1, 'showGrid=true becomes immediately effective after retry')
  assert.ok(cssAfterRecovery.durations.every(v => v === 0), 'unrelated reduceMotion=true still effective')
  assert.deepEqual((await openTerminals()).map(t => t.terminalId), liveTerminalIdsBeforeFailure)
  console.log('PASS SET-01/2 lock released -> same draft retried: POST 200, revision ' + revisionBeforeFailure + '->' + afterRecovery.revision + ', confirmOverwrite=false->true and showGrid=false->true committed, all other 20 settings preserved; both immediate effects (header separator restored, reduceMotion still no transitions) live without rebuild')

  // Stop the runtime and damage persisted rows using native SQLite directly.
  assert.deepEqual(current.errors, [], 'original browser page had no uncaught errors')
  const retainedVault = current.runtime.vaultRecords
  await stopBrowser()
  await stopRuntime(current.runtime); current.runtime = null; current.store = null
  const mutator = new DatabaseSync(dbPath)
  try {
    mutator.exec('PRAGMA busy_timeout=5000')
    const setRaw = mutator.prepare('UPDATE settings SET value_json=? WHERE key=?')
    assert.equal(Number(setRaw.run('{broken', 'terminal.encoding').changes), 1)
    assert.equal(Number(setRaw.run('"sideways"', 'terminal.cursorStyle').changes), 1)
    assert.equal(Number(setRaw.run('"forever"', 'terminal.keepaliveSeconds').changes), 1)
    assert.equal(Number(setRaw.run('9999', 'monitor.refreshMs').changes), 1)
    assert.equal(Number(mutator.prepare("SELECT COUNT(*) AS n FROM settings WHERE value_json NOT IN ('null')").get().n), 45)
  } finally { mutator.close() }

  // Real cold reopen: store tolerates per-row damage, UI surfaces every warning, defaults are live, good rows survive.
  current.store = openShellDockStore({ dataDir, busyTimeoutMs: 120, maxRetries: 0, retryBaseMs: 1 })
  current.runtime = await startRuntime(current.store, current.fixture, dataDir, retainedVault)
  const page2 = await launchPage()
  const monitorRequestsAfterReopen = []
  page2.on('request', req => { try { if (new URL(req.url()).pathname.endsWith('/monitor/sample')) monitorRequestsAfterReopen.push(Date.now()) } catch {} })
  const recovered = await bootstrap()
  assert.equal(recovered.revision, afterRecovery.revision, 'damaged read does not advance revision')
  assert.deepEqual(recovered.values, {
    ...DISPLAY, ...PERFORMANCE, 'general.language': 'system', 'general.appearance': 'system', 'terminal.followAppearance': false,
    'general.addressBarStyle': 'breadcrumb', 'general.followCwd': true, 'general.reduceMotion': true, 'layout.autoSelectNewTab': true, 'layout.confirmCloseWindow': true, 'layout.confirmCloseSession': true, 'layout.showGrid': true,
    'terminal.cursorStyle': 'block', 'terminal.encoding': 'utf-8', 'terminal.copyOnSelect': false, 'terminal.rightClickAction': 'menu', 'terminal.openLinks': true, 'terminal.wheelLines': 3, 'terminal.backspaceSend': 'del', 'terminal.deleteSend': 'sequence', 'terminal.shortcuts': '', 'terminal.optionAsAlt': false, 'terminal.commandBar': true, 'terminal.showHistory': true, 'terminal.keepaliveSeconds': 30,
    'transfer.confirmOverwrite': true, 'transfer.concurrent': 4, 'transfer.downloadDirectory': '', 'transfer.askDownloadLocation': false,
    'editor.program': '', 'editor.arguments': '{file}', 'editor.debounceMs': 500, 'monitor.refreshMs': 2000,
  }, '4 corrupt rows independently fall back to their own defaults; 40 valid persisted values survive')
  assert.equal(recovered.warnings.filter(w => w.code === 'INVALID_SETTING').map(w => w.key).sort().join(','), ['monitor.refreshMs', 'terminal.cursorStyle', 'terminal.encoding', 'terminal.keepaliveSeconds'].sort().join(','))
  for (const key of ['monitor.refreshMs', 'terminal.cursorStyle', 'terminal.encoding', 'terminal.keepaliveSeconds']) {
    assert.ok(recovered.warnings.some(w => w.code === 'INVALID_SETTING' && w.key === key && w.message === '设置已损坏，' + key + ' 已回退默认值'), 'per-key warning for ' + key)
  }
  assert.equal(recovered.warnings.filter(w => w.code === 'SETTINGS_JSON_CORRUPT').length, 1)
  assert.equal(recovered.warnings.find(w => w.code === 'SETTINGS_JSON_CORRUPT').message, '部分设置 JSON 已损坏，已按各键默认值回退')
  assert.equal(recovered.warnings.length, 5)
  // Regression for the repaired startup normalization: the persistent recovery banner (not merely the transient first-warning toast) must show all five sanitized warnings.
  const warningBanner = page2.locator('.sd-root .sd-banner.sd-recovery-banner[role=status]')
  await warningBanner.waitFor({ state: 'visible', timeout: 5000 })
  const bannerText = await warningBanner.innerText()
  for (const warning of recovered.warnings) assert.ok(bannerText.includes(warning.message), 'visible persistent recovery banner includes: ' + warning.message)
  assert.ok(bannerText.includes('部分设置 JSON 已损坏') && bannerText.includes('monitor.refreshMs') && bannerText.includes('terminal.encoding') && bannerText.includes('terminal.cursorStyle') && bannerText.includes('terminal.keepaliveSeconds'))
  assert.equal(await page2.locator('.sd-root .sd-banner.sd-recovery-banner[role=status]').count(), 1)
  // read the values as displayed by the real controls across all five groups
  const actualDialog = await openSettings('general')
  const uiValues = {}
  for (const [group, keys] of Object.entries(GROUPS)) {
    await actualDialog.locator('#sd-tab-' + group).click()
    for (const key of keys) {
      const control = actualDialog.locator('[id="sd-control-' + key + '"]')
      const checkbox = await control.evaluate(el => el.type === 'checkbox')
      uiValues[key] = checkbox ? await control.isChecked() : await control.inputValue()
    }
  }
  const normalizedUi = Object.fromEntries(Object.entries(uiValues).map(([k, v]) => [k, typeof DEFAULTS[k] === 'number' ? Number(v) : v]))
  assert.deepEqual(normalizedUi, Object.fromEntries(Object.entries(recovered.values).filter(([key]) => !(key in DISPLAY) && !['terminal.shortcuts', 'terminal.optionAsAlt'].includes(key))),
    'existing dialog controls display sanitized values, not stale draft or false saved values')
  await closeSettings()
  const cssRecovered = await cssState()
  assert.equal(cssRecovered.grid, 'true'); assert.equal(cssRecovered.reduce, 'true')
  assert.ok(cssRecovered.durations.every(v => v === 0) && alpha(cssRecovered.zoneHeadBorder) > 0.1, 'valid surviving preferences still drive CSS')

  // A new connection after reopen uses the safe defaults for damaged connection-scoped rows and frozen valid values for others.
  await connectThroughUi()
  let recoveredTerminal
  await until(async () => { recoveredTerminal = (await openTerminals())[0]; return Boolean(recoveredTerminal) }, 'terminal opens after reopen')
  assert.equal(recoveredTerminal.encoding, 'utf-8')
  assert.equal(await page2.locator('.xd-term-screen').getAttribute('data-cursor-shape'), 'block')
  let recoveredSession = (await getJson('/sessions')).sessions.find(session => session.sessionId === recoveredTerminal.sessionId)
  assert.deepEqual({ encoding: recoveredSession.terminal.encoding, keepaliveSeconds: recoveredSession.terminal.keepaliveSeconds }, { encoding: 'utf-8', keepaliveSeconds: 30 })
  assert.deepEqual(current.runtime.observedClients.at(-1), { host: '127.0.0.1', port: current.fixture.port, username: USERNAME, intervalMs: 30000, firstTimerMs: 30000, failureLimit: 3 })
  // monitor.refreshMs fell back to 2000 (not prior valid 1000 or broken 9999): actual production requests arrive on that cadence.
  await until(() => monitorRequestsAfterReopen.length >= 3, 'monitor requests using recovered default period', 180, 100)
  const recoveredGaps = monitorRequestsAfterReopen.slice(1, 3).map((at, i) => at - monitorRequestsAfterReopen[i])
  assert.ok(recoveredGaps.every(gap => gap >= 1600 && gap <= 2800), 'recovered monitor default 2000ms actual request gaps=' + JSON.stringify(recoveredGaps))
  console.log('PASS SET-01/2 damaged native SQLite rows cold reopen: 4 invalid rows -> block/utf-8/keepalive30/refresh2000 independently with 4 INVALID_SETTING + 1 SETTINGS_JSON_CORRUPT warnings; revision still ' + recovered.revision + '; all other valid rows retained (incl. reduceMotion=true, concurrent=4, confirmOverwrite=true, confirmSession=true); persistent warning banner shows all 5 warnings; standard controls show sanitized values; recovered terminal=block/utf-8/keepalive30000 and actual monitor gaps=' + JSON.stringify(recoveredGaps))

  // Repair one setting via the real UI. Saving rewrites all 45 rows (clears corrupt JSON), preserves every valid value, and updates live monitor cadence immediately.
  const beforeRepair = await bootstrap()
  const repairCountBefore = monitorRequestsAfterReopen.length
  const repairStartedAt = Date.now()
  await saveOne('monitor', 'monitor.refreshMs', 5000)
  const afterSave = await bootstrap()
  assert.equal(afterSave.revision, beforeRepair.revision + 1)
  assert.deepEqual(afterSave.warnings, [], 'repairing via a valid save clears all sanitized read warnings')
  assert.deepEqual(afterSave.values, { ...recovered.values, 'monitor.refreshMs': 5000 }, 'only selected monitor interval changes; all fallback defaults and valid surviving values are preserved')
  // A repaired saved value clears the persistent recovery banner; the harmless transient first-warning toast is allowed to expire on its own.
  await page2.locator('.sd-root .sd-banner.sd-recovery-banner[role=status]').waitFor({ state: 'hidden', timeout: 5000 })
  await until(() => monitorRequestsAfterReopen.length > repairCountBefore && monitorRequestsAfterReopen[repairCountBefore] - repairStartedAt <= 1800, 'monitor resamples immediately when repaired refreshMs=5000 is saved', 80, 50)
  const immediateDelay = monitorRequestsAfterReopen[repairCountBefore] - repairStartedAt
  await until(() => monitorRequestsAfterReopen.length >= repairCountBefore + 3, 'two full repaired monitor periods observed', 150, 100)
  const repairedGaps = monitorRequestsAfterReopen.slice(repairCountBefore + 1, repairCountBefore + 3).map((at, i) => at - monitorRequestsAfterReopen[repairCountBefore + i])
  assert.ok(repairedGaps.every(gap => gap >= 4400 && gap <= 5700), 'saved monitor.refreshMs=5000 immediately drives actual request gaps=' + JSON.stringify(repairedGaps))
  assert.equal((await openTerminals()).length, 1); assert.equal((await openTerminals())[0].terminalId, recoveredTerminal.terminalId, 'saving repair does not rebuild the live terminal')
  const checkDb = new DatabaseSync(dbPath, { readOnly: true })
  let repairedRows
  try { repairedRows = checkDb.prepare('SELECT key,value_json FROM settings ORDER BY key').all() } finally { checkDb.close() }
  assert.equal(repairedRows.length, 45)
  for (const [key, expected] of Object.entries(afterSave.values)) {
    const row = repairedRows.find(item => item.key === key)
    assert.ok(row); assert.deepEqual(JSON.parse(row.value_json), expected, 'SQLite row '+key+' is valid JSON and equals API value after repair')
  }
  assert.equal(JSON.parse(repairedRows.find(item => item.key === 'terminal.encoding').value_json), 'utf-8')
  assert.equal(JSON.parse(repairedRows.find(item => item.key === 'monitor.refreshMs').value_json), 5000)
  assert.deepEqual(current.errors, [], 'no uncaught browser errors during recovery')
  console.log('PASS SET-01/2 UI repair: save monitor.refreshMs=5000 -> revision ' + beforeRepair.revision + '->' + afterSave.revision + ', warnings cleared, SQLite all 45 rows valid JSON, only monitor interval changed (other 37 incl. repaired fallbacks and valid reduceMotion/concurrent/confirmOverwrite retained); live monitor resampled after ' + immediateDelay + 'ms then periods ' + JSON.stringify(repairedGaps) + '; same terminal kept')

  // Unknown keys can be dismissed without hiding warnings for damaged values.
  const unknownKeys = ['general.unknown', 'custom.flag', 'custom.option', 'terminal.unknown']
  const seed = new DatabaseSync(dbPath)
  try {
    const insert = seed.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)')
    for (const key of unknownKeys) insert.run(key, 'true', new Date().toISOString())
    seed.prepare('UPDATE settings SET value_json=? WHERE key=?').run('9999', 'monitor.refreshMs')
  } finally { seed.close() }
  const unknownPage = await launchPage(current.context)
  const notice = unknownPage.locator('.sd-unknown-settings')
  await notice.waitFor({ state: 'visible' })
  for (const key of unknownKeys) assert.ok((await notice.innerText()).includes(key))
  const dismiss = notice.getByRole('button', { name: '关闭并不再提示这些未知设置' })
  await dismiss.press('Enter')
  await notice.waitFor({ state: 'hidden' })
  assert.equal(await unknownPage.locator('.sd-top button:focus').getAttribute('aria-label'), '选项中心')
  assert.ok((await unknownPage.locator('.sd-recovery-banner').innerText()).includes('monitor.refreshMs'))
  await unknownPage.close()
  const reopened = await launchPage(current.context)
  assert.equal(await reopened.locator('.sd-unknown-settings').count(), 0)
  assert.ok((await reopened.locator('.sd-recovery-banner').innerText()).includes('monitor.refreshMs'))
  assert.equal((await bootstrap()).warnings.filter(w => w.code === 'UNKNOWN_SETTING').length, unknownKeys.length)
  assert.deepEqual(current.errors, [])
  console.log('BROWSER_STAGE01_SETTINGS_OK: SET-01/1 + SET-01/2 — 45 settings UI-backed SQLite/production services/real Chrome')
} catch (error) {
  console.error('BROWSER_STAGE01_SETTINGS_FAILED:', error && error.stack ? error.stack : error)
  if (current.page && !current.page.isClosed()) { console.error('PAGE URL', current.page.url()); try { console.error('PAGE ROOT', await current.page.locator('.sd-root').innerText().catch(() => '')) } catch {} }
  console.error('BROWSER ERRORS', current.errors)
  process.exitCode = 1
} finally {
  try { if (blocker) { try { blocker.exec('ROLLBACK') } catch {} try { blocker.close() } catch {} blocker = null } } catch {}
  await stopBrowser()
  const rt = current.runtime
  if (rt) { try { await stopRuntime(rt) } catch (error) { console.error('cleanup runtime', error) } current.runtime = null; current.store = null }
  if (current.fixture) { try { await current.fixture.close() } catch {} current.fixture = null }
  try { await rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }) } catch (error) { console.error('cleanup temp', error) }
}
