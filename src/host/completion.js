import { openFreshSftp } from './directory-channel.js'
import { kindFromAttrs, sftpCall } from './transfer-kernel.js'

const LIMIT = 2000
const invalid = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ufffd]/u
const bins = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin']
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

// Only this literal may reach exec. Never pass a prefix, draft, path or pane identifier.
// compgen only supplies builtins: its newline-delimited output cannot safely encode
// arbitrary executable names. Walk PATH in both shells and use NUL framing instead.
const COMMANDS = [
  "if command -v bash >/dev/null 2>&1; then",
  "  bash --noprofile --norc -c 'compgen -b' | while IFS= read -r n; do printf '%s\\0' \"$n\"; done",
  "fi",
  'set -f; IFS=:; set -- $PATH; set +f',
  'for d do case "$d" in /*) ;; *) continue ;; esac',
  '  for f in "$d"/*; do',
  "    if [ -f \"$f\" ] && [ -x \"$f\" ]; then printf '%s\\0' \"${f##*/}\"; fi",
  '  done',
  'done',
].join('\n')

function fail(status, code, message) { throw Object.assign(new Error(message), { status, code }) }

function validate(body) {
  const { sessionId, kind, directory, prefix } = body || {}
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ||
      !['path', 'command'].includes(kind) || typeof prefix !== 'string' || prefix.length > 4096 ||
      invalid.test(prefix) || prefix.includes('/') || typeof directory !== 'string' || directory.length > 4096 ||
      invalid.test(directory) || (kind === 'command' && directory) ||
      Object.keys(body).some(k => !['sessionId', 'kind', 'directory', 'prefix'].includes(k))) {
    fail(400, 'INVALID_COMPLETION', '补全请求无效')
  }
}

// A missing or stalled SFTP subsystem must not hold up input. Close even late channels.
function withSftp(client, read) {
  return new Promise((resolve, reject) => {
    let done = false, channel
    function finish(error, result) {
      if (done) return
      done = true
      clearTimeout(timer)
      try { channel?.end() } catch {}
      if (error) reject(error)
      else resolve(result)
    }
    const stop = () => finish(new Error('SFTP unavailable'))
    const timer = setTimeout(stop, 5000)
    try {
      openFreshSftp(client, (error, sftp) => {
        if (done) { try { sftp?.end() } catch {}; return }
        channel = sftp
        if (error || !sftp) return stop()
        sftp.once?.('error', stop)
        sftp.once?.('close', stop)
        read(async path => {
          if (done) throw new Error('Closed')
          return sftpCall(sftp, 'readdir', path)
        }).then(result => finish(null, result), stop)
      })
    } catch { stop() }
  })
}

async function commands(client, exec, sessionId) {
  const names = new Set()
  if (exec) {
    try {
      const { stdout, timedOut, truncated, code } = await exec(client, COMMANDS, sessionId)
      if (!timedOut && !truncated && !code && stdout.endsWith('\0')) {
        for (const name of stdout.split('\0')) if (name) names.add(name)
      }
    } catch { /* Some servers only grant SFTP. */ }
  }
  if (!names.size) {
    await withSftp(client, async list => {
      let readable = false
      for (const dir of bins) {
        try {
          const entries = await list(dir)
          for (const { filename, attrs } of entries) {
            const type = kindFromAttrs(attrs)
            if (type === 'symlink' || (type === 'file' && (attrs?.mode & 0o111))) names.add(filename)
          }
          readable = true
        } catch { /* A single bin directory may be absent. */ }
      }
      if (!readable) throw new Error('No readable bin directory')
    })
  }
  return Array.from(names, name => ({ name, type: 'command' }))
}

function rank(item) {
  return (item.name.startsWith('.') ? 2 : 0) + (item.type === 'directory' ? 0 : 1)
}

function page(rows, prefix) {
  const needle = prefix.toLowerCase()
  const matches = rows.filter(({ name }) => typeof name === 'string' && name && name !== '.' && name !== '..' &&
    !name.includes('/') && name.toLowerCase().startsWith(needle))
  matches.sort((a, b) => rank(a) - rank(b) || collator.compare(a.name, b.name))
  const items = matches.slice(0, LIMIT).map(item => ({ ...item, disabled: invalid.test(item.name) }))
  return { items, remaining: matches.length - items.length }
}

export function createCompletionService(connections, execRemote) {
  const cache = new WeakMap()
  return async body => {
    validate(body)
    const { sessionId, kind, directory, prefix } = body
    const client = connections.getSessionClient(sessionId)
    if (!client) fail(409, 'NOT_CONNECTED', '会话未连接')
    let rows
    try {
      if (kind === 'command') {
        const exec = connections.isExecEnabled?.(sessionId) === true ? execRemote : null
        if (!cache.has(client)) cache.set(client, commands(client, exec, sessionId))
        rows = await cache.get(client)
      } else {
        // SFTP starts in the login directory, not the foreground shell directory.
        const path = directory.startsWith('~/') ? './' + directory.slice(2) : directory || '.'
        rows = await withSftp(client, async list => (await list(path)).map(entry => ({
          name: entry.filename, type: kindFromAttrs(entry.attrs),
        })))
      }
    } catch {
      fail(502, 'COMPLETION_UNAVAILABLE', '补全不可用，请直接输入')
    }
    if (connections.getSessionClient(sessionId) !== client) fail(409, 'NOT_CONNECTED', '会话未连接')
    return page(rows, prefix)
  }
}
