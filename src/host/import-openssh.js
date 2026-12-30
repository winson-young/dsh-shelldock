import { ImportError } from './connection-import.js'
import { decodeImportBytes } from './import-source.js'

const MAX_BYTES = 10 * 1024 * 1024
const MAX_LINES = 10000
const MAX_FILES = 256
const MAX_DEPTH = 16
const MAX_WORK = 4000000
const VALUES = new Set(['hostname', 'port', 'user', 'identityfile', 'proxyjump'])
const IGNORED = new Set(['proxycommand', 'localcommand', 'remotecommand', 'permitlocalcommand', 'localforward', 'remoteforward', 'dynamicforward', 'certificatefile', 'forwardagent'])
const WARN = {
  ignored: '已忽略代理命令、转发、证书及其他不支持的设置；不会执行任何命令',
  match: '已忽略 Match 条件段；不会执行条件命令',
  include: 'Include 未匹配上传文件，或路径无法在上传文件内解析；未访问本机文件',
  tokens: '含未识别或缺少上下文的令牌，已保留原记号；请核对后导入',
  key: '仅保留私钥路径；未读取私钥，导入后需要重新选择私钥文件',
  jump: 'ProxyJump 不是可直接关联的连接别名，未设置跳板',
  chain: 'ProxyJump 链仅保留最后一跳，需在预览中确认依赖',
}
const bad = (code, message, status = 422) => { throw new ImportError(code, message, status) }
const control = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u
const aliasOK = value => value.length <= 255 && /^[\p{L}\p{N}_.:\[\]-]+$/u.test(value)

// All paths are virtual uploaded paths. No filesystem, environment or network access.
function relativePath(value, base = '') {
  if (typeof value !== 'string' || !value || value.length > 1024 || control.test(value)) return null
  const raw = value.replace(/\\/g, '/')
  if (raw.startsWith('/') || /^[a-z]:/i.test(raw) || raw.startsWith('~')) return null
  const parts = base ? base.split('/') : []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (!parts.length) return null; parts.pop() } else parts.push(part)
  }
  return parts.join('/') || null
}
const directory = value => value.includes('/') ? value.slice(0, value.lastIndexOf('/')) : ''

// Greedy wildcard matching avoids dynamically generated, backtracking regular expressions.
function globMatch(pattern, value, pathMode, spend) {
  let p = 0, v = 0, star = -1, restart = 0
  while (v < value.length) {
    spend(1)
    let next = p + 1
    let matched = p < pattern.length && (pattern[p] === value[v] || (pattern[p] === '?' && (!pathMode || value[v] !== '/')))
    if (pathMode && pattern[p] === '[' && value[v] !== '/') {
      const end = pattern.indexOf(']', p + 1)
      if (end > p + 1) {
        const negated = pattern[p + 1] === '!' || pattern[p + 1] === '^'
        let member = false
        for (let i = p + (negated ? 2 : 1); i < end; i++) {
          spend(1)
          if (pattern[i + 1] === '-' && i + 2 < end) { member ||= value[v] >= pattern[i] && value[v] <= pattern[i + 2]; i += 2 }
          else member ||= pattern[i] === value[v]
        }
        matched = negated ? !member : member; next = end + 1
      }
    }
    if (matched) { p = next; v++; continue }
    if (pattern[p] === '*') { star = p++; restart = v; continue }
    if (star >= 0 && (!pathMode || value[restart] !== '/')) { p = star + 1; v = ++restart; continue }
    return false
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}

function words(text) {
  const out = []; let word = '', quote = '', touched = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length && /[\s\\"'#]/.test(text[i + 1])) { word += text[++i]; touched = true; continue }
    if (quote) { if (ch === quote) quote = ''; else word += ch; touched = true; continue }
    if (ch === '"' || ch === "'") { quote = ch; touched = true; continue }
    if (ch === '#') break
    if (/\s/.test(ch)) { if (touched) { out.push(word); word = ''; touched = false } } else { word += ch; touched = true }
  }
  if (quote) return null
  if (touched) out.push(word)
  return out
}

function expand(value, context, warnings, tilde = false) {
  // Bound substitutions before a later directive can repeat a previously expanded value.
  let length = value.length
  let result = value.replace(/%([\s\S])/g, (original, key) => {
    if (key === '%') return '%'
    if (Object.hasOwn(context, key) && context[key] !== '') {
      const replacement = String(context[key])
      length += replacement.length - 2
      if (length > 8192) bad('IMPORT_COMPLEXITY_LIMIT', 'OpenSSH 配置匹配过于复杂；请拆分文件后导入', 413)
      return replacement
    }
    warnings.add(WARN.tokens); return original
  })
  if (/%$/.test(value)) warnings.add(WARN.tokens)
  if (tilde && (result === '~' || /^~[/\\]/.test(result))) {
    if (context.d) result = context.d.replace(/[/\\]$/, '') + result.slice(1)
    else warnings.add(WARN.tokens)
  } else if (tilde && result.startsWith('~')) warnings.add(WARN.tokens)
  return result
}

/** Parse only explicit uploaded buffers; never read config, keys, environment or run directives. */
export function parseOpenSSH(files, { username = '', home = '', entry } = {}) {
  if (!Array.isArray(files) || !files.length) bad('IMPORT_EMPTY', '请选择 OpenSSH 配置文件', 400)
  if (files.length > MAX_LINES) bad('IMPORT_TOO_MANY_FILES', 'OpenSSH 上传文件超过 10000 个上限', 413)
  if (typeof username !== 'string' || typeof home !== 'string' || username.length > 255 || home.length > 1024 || control.test(username) || control.test(home)) bad('INVALID_IMPORT', '本机用户或主目录上下文无效', 400)
  const uploaded = new Map(); let totalBytes = 0
  for (const file of files) {
    const path = relativePath(file?.path)
    if (!path || !Buffer.isBuffer(file?.bytes) || uploaded.has(path)) bad('INVALID_IMPORT', '上传文件路径无效、重复或内容不是字节数据', 400)
    totalBytes += file.bytes.length
    if (totalBytes > MAX_BYTES) bad('IMPORT_TOO_LARGE', 'OpenSSH 导入内容超过 10 MiB 上限', 413)
    uploaded.set(path, file.bytes)
  }
  const root = entry === undefined ? (uploaded.has('config') ? 'config' : uploaded.keys().next().value) : relativePath(entry)
  if (!root || !uploaded.has(root)) bad('INVALID_IMPORT', '所选 OpenSSH 入口不在上传文件中', 400)
  const failures = [], globalWarnings = new Set(), candidates = new Map(), cache = new Map()
  let lineCount = 0, visits = 0, work = 0, stopped = false
  const fail = (source, line, invalid) => { failures.push({ source, line, invalid }) }
  const spend = amount => { work += amount; if (work > MAX_WORK) bad('IMPORT_COMPLEXITY_LIMIT', 'OpenSSH 配置匹配过于复杂；请拆分文件后导入', 413) }
  function parseFile(path) {
    if (cache.has(path)) return cache.get(path)
    const text = decodeImportBytes(uploaded.get(path)), nodes = []
    const linePattern = /[^\r\n]*(?:\r\n|\r|\n|$)/g
    for (let item, index = 0; (item = linePattern.exec(text)) && item[0] !== ''; index++) {
      if (index >= MAX_LINES) { nodes.push({ source: path, line: index + 1, key: 'limit' }); break }
      const source = path, line = index + 1, textLine = item[0].replace(/[\r\n]+$/, '')
      if (textLine.length > 8192) { nodes.push({ source, line, key: 'error', invalid: 'OpenSSH 配置行过长；该行未解析' }); continue }
      const match = /^\s*([^\s=#]+)(?:\s*=\s*|\s+|$)(.*)$/.exec(textLine)
      if (!match) {
        nodes.push(textLine.trim() && !textLine.trimStart().startsWith('#') ? { source, line, key: 'error', invalid: 'OpenSSH 指令语法无效' } : { source, line, key: 'empty' }); continue
      }
      const key = match[1].toLowerCase()
      if (!VALUES.has(key) && !['host', 'include', 'match'].includes(key)) { nodes.push({ source, line, key: IGNORED.has(key) ? 'ignored' : 'empty' }); continue }
      if (key === 'match') { nodes.push({ source, line, key }); continue }
      const args = words(match[2])
      if (!args || !args.length || (VALUES.has(key) && args.length !== 1) || args.some(value => control.test(value))) {
        nodes.push({ source, line, key: 'error', reset: key === 'host', invalid: !args ? 'OpenSSH 配置存在未闭合引号' : 'OpenSSH 指令参数无效' }); continue
      }
      nodes.push({ source, line, key, args })
    }
    cache.set(path, nodes); return nodes
  }
  function includePaths(node) {
    const paths = []
    for (const value of node.args) {
      const notes = new Set(), expanded = expand(value, { d: home, u: username }, notes, true)
      for (const warning of notes) globalWarnings.add(warning)
      let mapped = expanded.replace(/\\/g, '/')
      const homePath = home.replace(/\\/g, '/').replace(/\/$/, '')
      let base = directory(node.source)
      if (homePath && mapped.startsWith(homePath + '/.ssh/')) { mapped = mapped.slice(homePath.length + 6); base = directory(root) }
      else if (value.startsWith('~/.ssh/') && !home) { mapped = value.slice(7); base = directory(root) }
      const pattern = relativePath(mapped, base)
      if (!pattern) { globalWarnings.add(WARN.include); continue }
      spend(uploaded.size)
      const found = [...uploaded.keys()].filter(path => globMatch(pattern, path, true, spend)).sort()
      if (!found.length) globalWarnings.add(WARN.include)
      paths.push(...found)
    }
    return paths
  }
  function load(path, depth = 1, stack = []) {
    if (depth > MAX_DEPTH) { fail(path, 1, 'OpenSSH Include 超过 16 层上限；该文件未读取'); return [] }
    if (++visits > MAX_FILES) { fail(path, 1, 'OpenSSH Include 超过 256 文件上限；后续包含未读取'); stopped = true; return [] }
    if (stack.includes(path)) { fail(path, 1, 'OpenSSH Include 存在循环；该包含未读取'); return [] }
    if (stopped) return []
    const result = []; let inMatch = false
    for (const original of parseFile(path)) {
      if (++lineCount > MAX_LINES) { fail(original.source, original.line, 'OpenSSH 配置或包含展开超过 10000 行上限；后续内容未读取'); stopped = true; break }
      const node = { ...original }; result.push(node)
      if (node.key === 'host') {
        inMatch = false
        for (const name of node.args) {
          if (/[*?!]/.test(name)) continue
          if (!aliasOK(name)) { fail(node.source, node.line, 'OpenSSH 主机别名无效'); continue }
          const key = name.toLowerCase()
          if (!candidates.has(key)) {
            if (candidates.size >= MAX_LINES) { fail(node.source, node.line, 'OpenSSH 连接超过 10000 条上限；后续连接未读取'); stopped = true; break }
            candidates.set(key, { name, source: node.source, line: node.line, values: Object.create(null), warnings: new Set(), seen: false })
          }
        }
      } else if (node.key === 'match') { inMatch = true; globalWarnings.add(WARN.match) }
      else if (node.key === 'include' && !inMatch) {
        node.children = []
        for (const included of includePaths(node)) { node.children.push(load(included, depth + 1, [...stack, path])); if (stopped) break }
      }
      if (stopped) break
    }
    return result
  }
  const tree = load(root), all = [...candidates.values()], encountered = []
  function matches(patterns, host) {
    let positive = false
    for (const raw of patterns) {
      const negative = raw.startsWith('!'), pattern = (negative ? raw.slice(1) : raw).toLowerCase()
      spend(1)
      if (globMatch(pattern, host, false, spend)) { if (negative) return false; positive = true }
    }
    return positive
  }
  function apply(nodes, allowed, initial) {
    let active = initial
    const allowedSet = new Set(allowed)
    for (const node of nodes) {
      if (node.key === 'host') {
        const positives = node.args.filter(value => !value.startsWith('!'))
        const base = positives.some(value => /[*?]/.test(value)) ? allowed : [...new Set(positives.map(value => candidates.get(value.toLowerCase())).filter(value => value && allowedSet.has(value)))]
        active = base.filter(row => matches(node.args, row.name.toLowerCase()))
        const explicit = new Set(positives.map(name => name.toLowerCase()))
        for (const row of active) if (!row.seen && explicit.has(row.name.toLowerCase())) {
          row.seen = true; row.source = node.source; row.line = node.line; encountered.push(row)
        }
      } else if (node.key === 'match') { active = [] }
      else if (node.key === 'include') { for (const child of node.children || []) if (active.length) apply(child, active, active) }
      else if (node.key === 'error') {
        fail(node.source, node.line, node.invalid)
        spend(active.length)
        for (const row of active) row.invalid = 'OpenSSH 适用配置包含语法错误；请修正后导入'
        if (node.reset) active = []
      } else if (node.key === 'ignored') { spend(active.length); for (const row of active) row.warnings.add(WARN.ignored) }
      else if (VALUES.has(node.key)) {
        spend(active.length)
        for (const row of active) if (!Object.hasOwn(row.values, node.key)) row.values[node.key] = node.args[0]
      }
    }
  }
  apply(tree, all, all)
  const rows = []
  for (const row of encountered) {
    const { values, warnings } = row
    for (const value of Object.values(values)) spend(value.length)
    const port = values.port === undefined ? 22 : Number(values.port)
    if (row.invalid || !/^[0-9]+$/.test(String(values.port ?? 22)) || !Number.isInteger(port) || port < 1 || port > 65535) { rows.push({ source: row.source, line: row.line, invalid: row.invalid || 'OpenSSH 端口必须是 1 到 65535 的整数' }); continue }
    const context = { d: home, u: username, n: row.name, h: row.name, r: username, p: port }
    const remoteUser = expand(values.user ?? username, context, warnings)
    context.r = remoteUser
    const address = expand(values.hostname ?? row.name, context, warnings)
    context.h = address
    const fields = { name: row.name, address, port, username: remoteUser, folder: directory(row.source), note: '', authType: 'password' }
    const result = { source: row.source, line: row.line, fields }
    if (values.identityfile && values.identityfile.toLowerCase() !== 'none') {
      fields.authType = 'privateKey'; fields.privateKeyPath = expand(values.identityfile, context, warnings, true)
      result.needsKey = true; warnings.add(WARN.key)
    }
    if (values.proxyjump && values.proxyjump.toLowerCase() !== 'none') {
      const chain = expand(values.proxyjump, context, warnings).split(','), last = chain[chain.length - 1]
      if (chain.length > 1) warnings.add(WARN.chain)
      if (/^[\p{L}\p{N}_.-]+$/u.test(last) && last.length <= 255) result.jumpAlias = last
      else warnings.add(WARN.jump)
    }
    if (!address || !remoteUser && values.user !== undefined || address.length > 1024 || remoteUser.length > 255 || control.test(address) || control.test(remoteUser)) { rows.push({ source: row.source, line: row.line, invalid: 'OpenSSH 地址或用户字段无效' }); continue }
    if (warnings.size) result.warnings = [...warnings]
    rows.push(result)
  }
  return { format: 'openssh', rows: [...rows, ...failures], ignoredColumnCount: 0, secretColumnCount: 0, warnings: [...globalWarnings] }
}
