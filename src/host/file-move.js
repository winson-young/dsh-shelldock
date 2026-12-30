/** SFTP-only moves. Never unlink an occupied target or traverse a symlink.
 * SFTP v3 has no renameat/no-follow or conditional rename: checks narrow races,
 * but are not a snapshot guarantee against an independently mutating server. */
import { createHash } from 'node:crypto'
import { posix as path } from 'node:path'

export const FILE_MOVE_LIMITS = Object.freeze({ items: 10000, depth: 32, pathBytes: 4 * 1024 * 1024 })
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
const changed = p => fail(409, 'FILE_MOVE_CHANGED', '远端项目或目录已变化，请重新预览：' + p)
const cancelled = () => fail(499, 'FILE_MOVE_CANCELLED', '移动已取消')
const controls = /[\u0000-\u001f\u007f]/
const missing = e => [2, 'ENOENT', 'NO_SUCH_FILE', 'SFTP_NO_SUCH_FILE'].includes(e?.code)
const kind = a => ({ [0o040000]: 'directory', [0o100000]: 'file', [0o120000]: 'symlink' })[a?.mode & 0o170000] || 'other'
const beneath = (p, base) => p === base || p.startsWith(base === '/' ? '/' : base + '/')
const stamp = a => a ? [a.mode, a.size, a.mtime, a.uid, a.gid, a.ctime, a.ino, a.dev, a.birthtime] : null
// Directory size/mtime/ctime change during our own moves. Identity fields do not.
const identity = a => [a?.mode, a?.uid, a?.gid, a?.ino, a?.dev, a?.birthtime]
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const validName = n => typeof n === 'string' && !!n && n.isWellFormed() && n !== '.' && n !== '..' && !n.includes('/') && !n.includes('\\') && !controls.test(n) && Buffer.byteLength(n) <= 255
function absolute(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 4096 || p.includes(String.fromCharCode(92)) || controls.test(p) || (p !== '/' && p.split('/').slice(1).some(n => !validName(n)))) throw fail(400, 'INVALID_PATH', '移动路径必须是规范的远端绝对路径')
  return p
}
function reason(e, p) {
  if (e?.status) return e.message.includes(p) ? e.message : e.message + '：' + p
  if ([3, 'EACCES', 'EPERM'].includes(e?.code)) return '无权限移动：' + p
  if (missing(e)) return '远端项目不存在：' + p
  if (e?.code === 'EXDEV') return '无法跨文件系统重命名，请保留原文件：' + p
  return '移动失败（权限、跨文件系统或连接异常），请检查源与目标：' + p
}

export async function moveRemote(sftp, input, signal) {
  if (!input || typeof input !== 'object') throw fail(400, 'INVALID_MOVE', '移动请求无效')
  const { dir, destination, names, policy = 'preview', revision } = input
  absolute(dir); absolute(destination)
  if (!Array.isArray(names) || !names.length || names.length > 128 || Array.from(names).some(n => !validName(n)) || new Set(names).size !== names.length) throw fail(400, 'INVALID_MOVE_NAMES', '移动项目必须是互不重复的有效文件名，最多 128 项')
  if (!['preview', 'skip', 'overwrite'].includes(policy)) throw fail(400, 'INVALID_MOVE_POLICY', '移动策略无效')
  if (policy !== 'preview' && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) throw fail(400, 'FILE_MOVE_REVISION_REQUIRED', '移动前必须先预览并提供版本')
  const active = () => { if (signal?.aborted) throw cancelled() }
  // Do not release a write lock while a dispatched write is still outstanding.
  const call = (method, ...args) => new Promise((resolve, reject) => {
    try { active() } catch (e) { reject(e); return }
    const writing = ['rename', 'ext_openssh_rename', 'rmdir'].includes(method)
    const abort = () => reject(cancelled())
    if (!writing) signal?.addEventListener('abort', abort, { once: true })
    const done = (e, value) => {
      signal?.removeEventListener('abort', abort)
      if (method === 'opendir' && signal?.aborted && value) { try { sftp.close(value, () => {}) } catch {} }
      e ? reject(e) : resolve(value)
    }
    try { sftp[method](...args, done) } catch (e) { done(e) }
  })
  const lstat = async p => { try { return await call('lstat', p) } catch (e) { if (missing(e)) return null; throw e } }
  const directory = async p => { const a = await lstat(p); if (kind(a) !== 'directory') throw changed(p); return a }
  const guards = new Map()
  const guardChain = async p => {
    const parts = p.split('/').filter(Boolean); let current = '/'
    for (let i = 0; i <= parts.length; i++) {
      if (i) current = path.join(current, parts[i - 1])
      const a = await directory(current)
      if (guards.has(current) && !same(guards.get(current), identity(a))) throw changed(current)
      guards.set(current, identity(a))
    }
  }
  let sourceRoot, targetRoot
  try {
    sourceRoot = absolute(await call('realpath', dir)); targetRoot = absolute(await call('realpath', destination))
    await guardChain(sourceRoot); await guardChain(targetRoot)
  } catch (e) { if (e?.status) throw e; throw fail(502, 'FILE_MOVE_DIRECTORY', reason(e, destination)) }
  const roots = names.map(n => path.join(sourceRoot, n))
  let count = 0, pathBytes = 0
  const snapshots = []
  const readNames = async p => {
    if (typeof sftp.opendir !== 'function' || typeof sftp.close !== 'function') throw fail(502, 'FILE_MOVE_DIRECTORY', '服务器无法进行有界目录预览：' + p)
    const handle = await call('opendir', p), list = []; let packets = 0
    try {
      for (;;) {
        if (++packets > FILE_MOVE_LIMITS.items + 1) throw fail(413, 'FILE_MOVE_LIMIT', '目录超过安全扫描上限：' + p)
        let entries
        try { entries = await call('readdir', handle, ...(sftp.readdir.length >= 3 ? [{ full: true }] : [])) } catch (e) { if ([1, 'EOF'].includes(e?.code)) break; throw e }
        if (entries === false || (Array.isArray(entries) && !entries.length)) break
        if (!Array.isArray(entries) || entries.length + list.length > FILE_MOVE_LIMITS.items) throw fail(413, 'FILE_MOVE_LIMIT', '目录超过安全扫描上限：' + p)
        for (const e of entries) if (e?.filename !== '.' && e?.filename !== '..') list.push(e?.filename)
      }
    } finally {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 250)
        const done = () => { clearTimeout(timer); resolve() }
        try { sftp.close(handle, done) } catch { done() }
      })
    }
    if (list.some(n => !validName(n)) || new Set(list).size !== list.length) throw fail(502, 'FILE_MOVE_DIRECTORY', '目录包含不安全或重复的项目名：' + p)
    return list.sort()
  }
  const scan = async (src, dst, depth, targetAbsent = false) => {
    active(); pathBytes += Buffer.byteLength(src) + Buffer.byteLength(dst)
    if (++count > FILE_MOVE_LIMITS.items || depth > FILE_MOVE_LIMITS.depth || pathBytes > FILE_MOVE_LIMITS.pathBytes || src.length > 4096 || dst.length > 4096) throw fail(413, 'FILE_MOVE_LIMIT', '移动超过安全扫描数量、深度或路径上限：' + src)
    const a = await lstat(src), b = targetAbsent ? null : await lstat(dst)
    const node = { src, dst, a, b, type: kind(a), targetType: b ? kind(b) : undefined, children: [] }
    snapshots.push([src, dst, stamp(a), stamp(b)])
    if (!a) { node.status = 'blocked'; node.reason = '源项目不存在：' + src }
    else if (node.type === 'other' || node.targetType === 'other') { node.status = 'blocked'; node.reason = '不支持移动或替换特殊文件：' + src }
    else if (b && node.type !== node.targetType) { node.status = 'blocked'; node.reason = '源和目标类型不匹配，保留双方：' + dst }
    else if (b && node.type === 'symlink') { node.status = 'blocked'; node.reason = '同名符号链接不覆盖，已保留双方：' + dst }
    else if (b && node.type !== 'directory') { node.status = 'conflict'; node.reason = '目标已有同名项目：' + dst }
    else node.status = b ? 'merge' : 'ready'
    if (node.type === 'directory' && node.status !== 'blocked') {
      await guardChain(src)
      if (b) await guardChain(dst)
      const list = await readNames(src)
      snapshots.push([src, list])
      for (const n of list) node.children.push(await scan(path.join(src, n), path.join(dst, n), depth + 1, !b))
      if (!same(stamp(a), stamp(await directory(src)))) throw changed(src)
      if (!b && node.children.some(n => n.status === 'blocked')) { node.status = 'blocked'; node.reason = node.children.find(n => n.status === 'blocked').reason }
    }
    return node
  }
  const plans = []
  for (const name of names) {
    const src = path.join(sourceRoot, name), dst = path.join(targetRoot, name)
    if (sourceRoot === targetRoot || beneath(targetRoot, src) || roots.some(root => beneath(dst, root) || beneath(root, dst))) {
      let type = 'other'
      try { type = kind(await lstat(src)) } catch (e) { if (e?.code === 'FILE_MOVE_CANCELLED') throw e }
      plans.push({ src, dst, type, status: 'blocked', reason: '不能移到原目录、自身、后代或重叠的选中路径：' + dst, children: [] }); continue
    }
    try { plans.push(await scan(src, dst, 0)) } catch (e) {
      if (['FILE_MOVE_CANCELLED', 'FILE_MOVE_LIMIT', 'FILE_MOVE_CHANGED'].includes(e?.code)) throw e
      plans.push({ src, dst, type: 'other', status: 'blocked', reason: reason(e, src), children: [] })
    }
  }
  const checkRoots = async () => {
    try {
      if (await call('realpath', dir) !== sourceRoot) throw changed(dir)
      if (await call('realpath', destination) !== targetRoot) throw changed(destination)
      await guardChain(sourceRoot); await guardChain(targetRoot)
    } catch (e) { if (e?.status) throw e; throw fail(409, 'FILE_MOVE_CHANGED', '远端目录不可再验证，请重新预览：' + sourceRoot + ' → ' + targetRoot) }
  }
  await checkRoots()
  const version = createHash('sha256').update(JSON.stringify([input.sessionId ?? null, dir, destination, sourceRoot, targetRoot, names, [...guards], snapshots, plans.map(n => [n.src, n.status, n.reason])])).digest('hex')
  const previewItem = n => {
    const item = { name: path.basename(n.src), type: n.type, ...(n.targetType ? { targetType: n.targetType } : {}), status: n.status, ...(n.reason ? { reason: n.reason } : {}) }
    let conflicts = 0, blocked = 0, first = ''
    const visit = v => { if (v.status === 'conflict') conflicts++; if (v.status === 'blocked') blocked++; if (!first && v.reason) first = v.reason; for (const c of v.children) visit(c) }
    for (const c of n.children) visit(c)
    if (n.status === 'merge' && (conflicts || blocked)) Object.assign(item, { conflicts, blocked, reason: `将合并；嵌套同名 ${conflicts} 项，受阻 ${blocked} 项；${first}` })
    return item
  }
  if (policy === 'preview') return { revision: version, destination: targetRoot, items: plans.map(previewItem) }
  if (revision !== version) throw changed(destination)
  const issues = [], items = []; let stopped = false
  const record = (result, e, p) => { result.failed++; const text = reason(e, p); if (!result.reason) result.reason = text; if (issues.length < 100) issues.push({ path: p, reason: text }) }
  const checkNode = async n => {
    await checkRoots(); await guardChain(path.dirname(n.src)); await guardChain(path.dirname(n.dst))
    if (!same(stamp(n.a), stamp(await lstat(n.src))) || !same(stamp(n.b), stamp(await lstat(n.dst)))) throw changed(n.src + ' → ' + n.dst)
  }
  const checkTree = async n => {
    if (!same(stamp(n.a), stamp(await lstat(n.src)))) throw changed(n.src)
    if (n.type === 'directory') {
      await guardChain(n.src)
      if (!same(await readNames(n.src), n.children.map(c => path.basename(c.src)))) throw changed(n.src)
      for (const c of n.children) await checkTree(c)
    }
  }
  const execute = async (n, result) => {
    active()
    if (n.status === 'blocked') { record(result, fail(409, 'FILE_MOVE_BLOCKED', n.reason), n.src); return }
    try {
      await checkNode(n)
      if (n.status === 'conflict' && policy === 'skip') { result.skipped++; return }
      if (n.status === 'merge') {
        for (const child of n.children) await execute(child, result)
        active(); await checkRoots(); await guardChain(n.src); await guardChain(n.dst)
        if ((await readNames(n.src)).length === 0) { await call('rmdir', n.src); result.moved++ }
        return
      }
      if (n.status === 'conflict') {
        if (n.type !== 'file') throw fail(409, 'FILE_MOVE_LINK_CONFLICT', '同名符号链接不覆盖，已保留双方：' + n.dst)
        if (typeof sftp.ext_openssh_rename !== 'function') throw fail(409, 'FILE_MOVE_ATOMIC_UNAVAILABLE', '服务器不支持安全原子覆盖，已保留双方：' + n.dst)
        try { await call('ext_openssh_rename', n.src, n.dst) } catch (e) {
          if ([8, 'ENOSYS', 'EOPNOTSUPP'].includes(e?.code) || /unsupported|not supported|does not support/i.test(e?.message || '')) throw fail(409, 'FILE_MOVE_ATOMIC_UNAVAILABLE', '服务器不支持安全原子覆盖，已保留双方：' + n.dst)
          throw e
        }
      } else {
        if (n.type === 'directory') { await checkTree(n); await checkNode(n) }
        await call('rename', n.src, n.dst)
      }
      result.moved++
    } catch (e) {
      if (e?.code === 'FILE_MOVE_CANCELLED') throw e
      record(result, e, n.src + ' → ' + n.dst)
    }
  }
  for (const n of plans) {
    const item = { ...previewItem(n), moved: 0, skipped: 0, failed: 0 }; delete item.reason
    if (stopped || signal?.aborted) { stopped = true; item.status = 'skipped'; item.skipped = 1; item.reason = '已取消，未继续移动：' + n.src; items.push(item); continue }
    try { await execute(n, item) } catch (e) { stopped = e?.code === 'FILE_MOVE_CANCELLED'; record(item, e, n.src) }
    item.status = item.failed ? (item.moved ? 'partial' : 'failed') : item.skipped ? (item.moved ? 'partial' : 'skipped') : 'moved'
    if (item.status === 'partial' && !item.reason) item.reason = '已移动不冲突项；同名项仍保留在源目录：' + n.src
    items.push(item)
  }
  return { revision: version, destination: targetRoot, items, issues, ...(stopped ? { cancelled: true } : {}) }
}
