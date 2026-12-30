import { isSafeHistoryCommand } from '../shared/history.js'
import { openFreshSftp } from './directory-channel.js'
import { isMissingSftpError, kindFromAttrs, sftpCall } from './transfer-kernel.js'
import { scanSecrets } from './storage-secrets.js'

const LIMIT = 500
const MAX_FAVORITES = 100
const TAIL_BYTES = 128 * 1024
const safe = command => isSafeHistoryCommand(command) && scanSecrets(command).clean

// Optional v4 tables: old snapshots need no migration. A soft delete must also
// remove private rows, even when an SSH session outlives its catalog entry.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS history_config (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  recording INTEGER NOT NULL, remote_enabled INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS command_history (
  seq INTEGER PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  command TEXT NOT NULL, favorite INTEGER NOT NULL DEFAULT 0, UNIQUE(host_id,command)
);
CREATE INDEX IF NOT EXISTS history_recency ON command_history(host_id,favorite,seq);
CREATE TRIGGER IF NOT EXISTS history_delete AFTER UPDATE OF deleted_at ON hosts WHEN NEW.deleted_at IS NOT NULL BEGIN
  DELETE FROM command_history WHERE host_id=OLD.id;
  DELETE FROM history_config WHERE host_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS history_revoke AFTER UPDATE OF address,port,username ON hosts
WHEN NEW.address<>OLD.address OR NEW.port<>OLD.port OR NEW.username<>OLD.username BEGIN
  UPDATE history_config SET remote_enabled=0 WHERE host_id=OLD.id;
END;`

function fail(status, code, message) { throw Object.assign(new Error(message), { status, code }) }

const fields = new Map([
  ['list', []], ['clear', []], ['config', ['recording', 'remoteEnabled']],
  ['record', ['command']], ['favorite', ['command', 'favorite']],
])

function validate(action, body) {
  const allowed = fields.get(action)
  if (!allowed) fail(404, 'NOT_FOUND', '未知的历史操作')
  const invalid = () => fail(400, 'INVALID_HISTORY', '历史请求无效')
  if (typeof body.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.sessionId)) invalid()
  if (Object.keys(body).some(key => key !== 'sessionId' && !allowed.includes(key))) invalid()
  if (action === 'config' && !allowed.some(key => key in body)) invalid()
  for (const key of allowed) {
    if (action === 'config' && !(key in body)) continue
    if (key === 'command' ? !safe(body.command) : typeof body[key] !== 'boolean') invalid()
  }
}

function record(db, host, commands) {
  // One ordered upsert per host. A conflict advances the rowid without changing the star.
  // Older non-stars beyond the recency window would be deleted immediately; skip those writes.
  db.prepare(`INSERT INTO command_history(host_id,command)
    SELECT ?,value FROM json_each(?) WHERE key>=? OR value IN (
      SELECT command FROM command_history WHERE host_id=? AND favorite=1) ORDER BY key
    ON CONFLICT(host_id,command) DO UPDATE SET seq=excluded.seq`).run(host, JSON.stringify(commands), commands.length - LIMIT, host)
  db.prepare(`DELETE FROM command_history WHERE seq IN (
    SELECT seq FROM (SELECT seq, row_number() OVER recent AS n, sum(length(CAST(command AS BLOB))) OVER recent AS bytes
      FROM command_history WHERE host_id=? WINDOW recent AS (ORDER BY favorite DESC,seq DESC))
    WHERE n>? OR bytes>?)`).run(host, LIMIT, 2 * 1024 * 1024)
}

function favorite(db, host, command, enabled) {
  const row = db.prepare('SELECT seq,favorite FROM command_history WHERE host_id=? AND command=?').get(host, command)
  if (!row) fail(404, 'HISTORY_NOT_FOUND', '本机历史中没有此命令')
  if (enabled && !row.favorite && db.prepare('SELECT count(*) AS n FROM command_history WHERE host_id=? AND favorite=1').get(host).n >= MAX_FAVORITES) {
    fail(409, 'HISTORY_FAVORITES_FULL', `每台主机最多收藏 ${MAX_FAVORITES} 条命令`)
  }
  db.prepare('UPDATE command_history SET favorite=? WHERE seq=?').run(Number(enabled), row.seq)
}

async function readTail(call, file, commands) {
  const attrs = await call('lstat', file)
  if (kindFromAttrs(attrs) !== 'file' || !Number.isSafeInteger(attrs.size) || attrs.size < 0) throw new Error('Invalid history file')
  if (!attrs.size) return
  const bytes = Buffer.alloc(Math.min(attrs.size, TAIL_BYTES))
  const start = attrs.size - bytes.length
  const handle = await call('open', file, 'r')
  try {
    for (let offset = 0; offset < bytes.length;) {
      const want = Math.min(32768, bytes.length - offset)
      const count = await call('read', handle, bytes, offset, want, start + offset)
      if (!Number.isInteger(count) || count <= 0 || count > want) throw new Error('Short history read')
      offset += count
    }
  } finally { await call('close', handle) }

  // Never offer a truncated first line or individual parts of a continued shell command.
  let skip = start > 0
  for (const line of bytes.toString('utf8').split(/\r?\n/)) {
    const continued = line.endsWith('\\')
    if (!skip && !continued && !line.startsWith('#')) {
      const command = line.replace(/^: \d+:\d+;/, '')
      if (!command.startsWith(': ') && safe(command)) {
        commands.delete(command)
        commands.add(command)
        if (commands.size > LIMIT) commands.delete(commands.values().next().value)
      }
    }
    skip = continued
  }
}

// Bound a stalled subsystem too; never expose a server error or history contents to logs.
function readRemote(client, permitted) {
  return new Promise(resolve => {
    let channel, done = false
    const commands = new Set()
    const finish = (remoteError = true) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { channel?.end() } catch {}
      resolve({ remote: [...commands], remoteError })
    }
    const timer = setTimeout(finish, 5000)
    try {
      openFreshSftp(client, async (error, sftp) => {
        if (done) { try { sftp?.end() } catch {}; return }
        if (error) return finish()
        channel = sftp
        sftp.once?.('error', () => finish())
        const call = (method, ...args) => {
          if (done || !permitted()) throw new Error('History read cancelled')
          return sftpCall(sftp, method, ...args)
        }
        let failed = false
        for (const file of ['.bash_history', '.zsh_history']) {
          if (done) return
          try { await readTail(call, file, commands) } catch (err) { if (!isMissingSftpError(err)) failed = true }
        }
        finish(failed)
      })
    } catch { finish() }
  })
}

export function createHistoryService(store, connections) {
  const cache = new WeakMap() // one shared attempt per live SSH client, including failures
  let ready = false

  function settings(sessionId, host, client) {
    const row = store.db.prepare(`SELECT h.address,h.port,h.username,c.recording,c.remote_enabled FROM hosts h
      LEFT JOIN history_config c ON c.host_id=h.id WHERE h.id=? AND h.deleted_at IS NULL`).get(host)
    const session = connections.getSessions?.().find(item => item.sessionId === sessionId)
    if (!row || connections.getSessionClient(sessionId) !== client || connections.getSessionHostId(sessionId) !== host ||
      (session && (row.address !== session.address || row.port !== session.port || row.username !== session.username))) {
      fail(409, 'NOT_CONNECTED', '连接已失效或主机资料已变更，请重新连接')
    }
    return { recording: row.recording !== 0, remoteEnabled: row.remote_enabled === 1 }
  }

  function init() {
    if (!ready) { store._tx(() => store.db.exec(SCHEMA), 'history-init'); ready = true }
  }

  // This is deliberately not an HTTP history action. Only the sender knows which writes succeeded.
  function recordSent(sessions, text, appendReturn) {
    const failed = new Set()
    const lines = text.split('\n')
    // Check the entire draft, including a non-submitted tail. Never save the other half of
    // a credential, private key, or hidden/continued command as a standalone history entry.
    if (!sessions.size || !scanSecrets(text).clean || lines.some(line => line && (!isSafeHistoryCommand(line) || line.endsWith('\\')))) return failed
    if (!appendReturn) lines.pop()
    // Keep only the final occurrence, in submission order.
    const commands = [...new Set(lines.filter(Boolean).reverse())].reverse()
    if (!commands.length) return failed
    const recorded = new Set()
    for (const sessionId of sessions) {
      try {
        const host = connections.getSessionHostId(sessionId)
        if (!host || recorded.has(host) || connections.getSessions?.().some(s => s.sessionId === sessionId && s.temporary)) continue
        const client = connections.getSessionClient(sessionId)
        if (!client) { failed.add(sessionId); continue }
        init()
        store._tx(() => {
          if (settings(sessionId, host, client).recording) record(store.db, host, commands)
        }, 'history-record')
        recorded.add(host)
      } catch { failed.add(sessionId) }
    }
    return failed
  }

  async function history(action, body) {
    validate(action, body)
    const { sessionId, command } = body
    const host = connections.getSessionHostId(sessionId)
    const client = connections.getSessionClient(sessionId)
    if (!host || !client) fail(409, 'NOT_CONNECTED', '会话未连接')
    init()
    const db = store.db
    const current = () => settings(sessionId, host, client)
    let options = action === 'list' ? current() : store._tx(() => {
      const state = current()
      if (action === 'record' && state.recording) record(db, host, [command])
      if (action === 'favorite') favorite(db, host, command, body.favorite)
      if (action === 'clear') db.prepare('DELETE FROM command_history WHERE host_id=?').run(host)
      if (action === 'config') {
        state.recording = body.recording ?? state.recording
        state.remoteEnabled = body.remoteEnabled ?? state.remoteEnabled
        db.prepare('INSERT OR REPLACE INTO history_config(host_id,recording,remote_enabled) VALUES(?,?,?)')
          .run(host, Number(state.recording), Number(state.remoteEnabled))
      }
      return state
    }, `history-${action}`)
    if (action === 'record') return { recorded: options.recording, recording: options.recording }

    let result = { remote: [] }
    if (options.remoteEnabled) {
      if (!cache.has(client) && (action === 'list' || body.remoteEnabled)) {
        cache.set(client, readRemote(client, () => current().remoteEnabled))
      }
      if (cache.has(client)) {
        const remote = await cache.get(client)
        options = current() // consent, connection or local rows may have changed during the read
        if (options.remoteEnabled) result = remote
      }
    }
    const local = [], favorites = []
    // Reject embedded NUL before SQLite text conversion can truncate it to a safe-looking prefix.
    const rows = db.prepare(`SELECT command,favorite FROM command_history WHERE host_id=? AND instr(command,char(0))=0
      ORDER BY seq DESC LIMIT ?`).all(host, LIMIT)
    for (const row of rows.reverse()) {
      if (!safe(row.command)) continue
      local.push(row.command)
      if (row.favorite) favorites.push(row.command)
    }
    return { local, favorites, ...options, ...result }
  }
  return Object.assign(history, { recordSent })
}
