/** Stage 05 LINK-02/04–07: private copies, remote baselines and durable pending saves. */
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileFingerprint } from './external-editor-probe.js'
import { securePrivateDirectory } from './external-editor.js'

export const WORKSPACE_MARKER = '.shelldock-workspace.json'
export const WORKSPACE_FORMAT = 'shelldock-managed-workspace'
export const WORKSPACE_FORMAT_VERSION = 1
export const WORKSPACE_MAX_PATH_BYTES = 32 * 1024

const CONNECTION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const HASH = /^[a-f0-9]{64}$/
const REMOTE_KINDS = new Set(['file', 'directory', 'symlink'])
const CONFLICT_FORMAT = 'shelldock-conflict-copies'
const CONFLICT_KINDS = new Set(['local', 'remote', 'saveAs'])
const PENDING_STATES = new Set(['saved', 'queued', 'uploading', 'offline', 'error', 'conflict'])
const validPending = ({ sha256, size, generation, state, code }) =>
  typeof sha256 === 'string' && HASH.test(sha256) && Number.isSafeInteger(size) && size >= 0 &&
  Number.isSafeInteger(generation) && generation >= 0 && PENDING_STATES.has(state) &&
  (code === null || (typeof code === 'string' && code.length <= 96 && /^EDITOR_[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(code)))
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i
const WINDOWS_BAD = /[<>:"/\\|?*\x00-\x1f]/

export class WorkspaceError extends Error {
  constructor(code, message, status = 409) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    this.status = status
  }
}
const fail = (code, message, status = 409) => { throw new WorkspaceError(code, message, status) }
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
const samePath = (left, right, platform) => {
  const a = path.resolve(left); const b = path.resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
const copyState = value => value === 'copy_present' || value === 'copy_removed' ? value : null
const makeBaseline = (sha256, size, mtime) => mtime == null ? { sha256, size } : { sha256, size, mtime }
// The additive workspace table uses TEXT: bind canonical seconds, not a SQLite REAL.
const storedMtime = value => value == null ? null : String(value)
const baselineOf = row => {
  const mtime = row.remote_mtime === null ? null : Number(row.remote_mtime)
  if (mtime !== null && (!Number.isSafeInteger(mtime) || storedMtime(mtime) !== row.remote_mtime)) return undefined
  if (row.baseline_sha256 === null && row.baseline_size === null && mtime === null) return null
  if (!HASH.test(row.baseline_sha256 || '') || !Number.isSafeInteger(row.baseline_size) || row.baseline_size < 0) return undefined
  return makeBaseline(row.baseline_sha256, row.baseline_size, mtime)
}

/** Lexical remote POSIX normalization. It never resolves a .. escape or treats a drive/UNC as a remote absolute path. */
export function normalizeRemotePath(raw, { kind = 'file', linkTarget = null } = {}) {
  if (!REMOTE_KINDS.has(kind)) fail('INVALID_REMOTE_KIND', '远端对象类型只能是普通文件、目录或符号链接。', 400)
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) fail('INVALID_REMOTE_PATH', '远端路径必须是非空文本且不含 NUL。', 400)
  if (!raw.startsWith('/') || raw.startsWith('//')) fail('INVALID_REMOTE_PATH', '远端路径必须是以单个 / 开头的绝对 POSIX 路径；不接受盘符、UNC、相对路径或空路径。', 400)
  if (Buffer.byteLength(raw, 'utf8') > WORKSPACE_MAX_PATH_BYTES) fail('REMOTE_PATH_TOO_LONG', '远端路径过长，超过受管映射可保存的上限；没有写入任何本地文件。', 400)
  for (const segment of raw.split('/')) if (segment === '..') fail('REMOTE_PATH_TRAVERSAL', '远端路径包含 .. 片段，已拒绝；不会用父目录跳转生成映射。', 400)
  let canonical = path.posix.normalize(raw)
  if (canonical.length > 1) canonical = canonical.replace(/\/+$/, '')
  if (kind !== 'directory' && (canonical === '/' || raw.endsWith('/') || raw.endsWith('/.'))) fail('INVALID_REMOTE_PATH', '远端文件路径缺少文件名。', 400)
  if (kind !== 'symlink') {
    if (linkTarget !== null && linkTarget !== undefined) fail('INVALID_LINK_TARGET', '只有符号链接映射可以携带链接目标。', 400)
    return { originalPath: raw, canonicalPath: canonical, remoteKind: kind, linkTarget: null, resolvedLinkTarget: null }
  }
  if (typeof linkTarget !== 'string' || !linkTarget || linkTarget.includes('\0') || Buffer.byteLength(linkTarget, 'utf8') > WORKSPACE_MAX_PATH_BYTES) fail('INVALID_LINK_TARGET', '符号链接映射需要有效且非空的链接目标，以便记录原目标与解析目标。', 400)
  return { originalPath: raw, canonicalPath: canonical, remoteKind: kind, linkTarget, resolvedLinkTarget: path.posix.resolve(path.posix.dirname(canonical), linkTarget) }
}

/** A readable basename is kept when the target host can represent it; otherwise a stable short hash name is used. */
export function localFilenameFor(canonicalPath, pathHash, { platform = process.platform } = {}) {
  if (!HASH.test(pathHash)) throw new TypeError('pathHash must be a SHA-256 hex digest')
  const base = path.posix.basename(canonicalPath)
  let safe = base && base !== '.' && base !== '..' && !base.includes('/') && !base.includes('\\') && !/[\x00-\x1f\x7f]/.test(base)
  if (safe && platform === 'win32') {
    safe = !WINDOWS_BAD.test(base) && !/[ .]$/.test(base) && Buffer.byteLength(base, 'utf8') <= 240 && !WINDOWS_DEVICE.test(base.split('.')[0].replace(/[ .]+$/, ''))
  } else if (safe) safe = Buffer.byteLength(base, 'utf8') <= 255
  return safe ? base : 'file-' + pathHash.slice(0, 32) + '.bin'
}

export function createManagedWorkspace({
  store,
  root = store?.dir ? path.join(store.dir, 'workspaces') : null,
  platform = process.platform,
  protectDirectory = platform === 'win32' ? securePrivateDirectory : null,
  maxLocalBytes = 16 * 1024 * 1024,
  now = () => new Date().toISOString(),
} = {}) {
  if (!store || typeof store._tx !== 'function' || !store.db) throw new TypeError('managed workspace requires the ShellDock SQLite store')
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('managed workspace requires a root directory')
  const absoluteRoot = path.resolve(root)
  if (absoluteRoot === path.parse(absoluteRoot).root) throw new WorkspaceError('WORKSPACE_ROOT_UNSAFE', '受管工作区不能直接使用磁盘根目录，请选择应用私有的子目录。', 400)
  let rootReady = null
  let tail = Promise.resolve()

  function serialized(task) {
    const run = tail.then(task, task)
    tail = run.then(() => {}, () => {})
    return run
  }

  async function ensurePrivateDirectory(directory) {
    let stat
    try { stat = await fsp.lstat(directory) } catch { fail('WORKSPACE_PRIVATE_FAILED', '无法确认受管目录是当前用户私有的真实目录，未写入任何文件。', 500) }
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('WORKSPACE_LINK_UNSAFE', '受管工作区路径不是普通目录（可能是符号链接或联接点），已拒绝跟随。', 409)
    try {
      if (protectDirectory) {
        const outcome = await protectDirectory(directory)
        if (outcome?.secured !== true) throw new Error('private ACL unavailable')
      } else {
        await fsp.chmod(directory, 0o700)
        const after = await fsp.lstat(directory)
        if (after.isSymbolicLink() || !after.isDirectory() || (after.mode & 0o077) !== 0) throw new Error('private mode unavailable')
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      fail('WORKSPACE_PRIVATE_FAILED', '无法把受管目录限制为仅当前宿主用户可读写，未继续写入或启动文件操作。', 500)
    }
  }

  async function physicalDirectory(directory) {
    const st = await fsp.lstat(directory).catch(() => null)
    if (st && (st.isSymbolicLink() || !st.isDirectory())) fail('WORKSPACE_LINK_UNSAFE', '受管工作区路径中出现符号链接、联接点或其他非目录对象，已拒绝跟随。', 409)
    return st
  }

  async function assertRootPhysical() {
    const st = await physicalDirectory(absoluteRoot)
    let physical
    try { physical = await fsp.realpath(absoluteRoot) } catch { fail('WORKSPACE_ROOT_UNSAFE', '无法解析受管工作区的真实路径，已停止。', 409) }
    if (!samePath(physical, absoluteRoot, platform)) fail('WORKSPACE_LINK_UNSAFE', '受管工作区根路径经过符号链接或重定向；请使用不跟随任何预置链接的真实目录。', 409)
    if (!st) return false
    return true
  }

  async function createRootChain() {
    const missing = []
    let cursor = absoluteRoot
    for (;;) {
      let st = null
      try { st = await fsp.lstat(cursor) } catch (error) { if (error?.code !== 'ENOENT') fail('WORKSPACE_ROOT_UNSAFE', '无法检查受管工作区根路径，未继续。', 409) }
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) fail('WORKSPACE_LINK_UNSAFE', '受管工作区根路径或其父目录不是普通目录，已拒绝跟随。', 409)
        let real
        try { real = await fsp.realpath(cursor) } catch { fail('WORKSPACE_ROOT_UNSAFE', '无法解析受管工作区根路径，已停止。', 409) }
        if (!samePath(real, cursor, platform)) fail('WORKSPACE_LINK_UNSAFE', '受管工作区根路径经过符号链接或重定向；请选择真实目录。', 409)
        break
      }
      missing.unshift(cursor)
      const parent = path.dirname(cursor)
      if (parent === cursor) fail('WORKSPACE_ROOT_UNSAFE', '无法定位受管工作区的父目录。', 409)
      cursor = parent
    }
    for (const directory of missing) {
      try { await fsp.mkdir(directory, { mode: 0o700 }) } catch (error) { if (error?.code !== 'EEXIST') fail('WORKSPACE_ROOT_UNSAFE', '无法创建受管工作区私有目录，未写入文件。', 500) }
      const st = await physicalDirectory(directory)
      if (!st) fail('WORKSPACE_ROOT_UNSAFE', '受管工作区目录创建后无法确认，已停止。', 500)
      if (directory === absoluteRoot) await ensurePrivateDirectory(directory)
    }
  }

  async function assertOwnerMarker(marker, format) {
    const markerStat = await fsp.lstat(marker).catch(() => null)
    if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.nlink !== 1) fail('WORKSPACE_METADATA_CORRUPT', '受管工作区所有权标记不是普通文件或不可读取；不会覆盖或跟随它。', 409)
    let parsed
    try { parsed = JSON.parse(await fsp.readFile(marker, 'utf8')) } catch { fail('WORKSPACE_METADATA_CORRUPT', '受管工作区所有权标记损坏；不会覆盖或清理该目录，请保留现场。', 409) }
    const stored = store.meta('workspace_owner_token')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== format || parsed.version !== WORKSPACE_FORMAT_VERSION || typeof parsed.ownerToken !== 'string' || !CONNECTION_ID.test(parsed.ownerToken) || stored !== parsed.ownerToken) {
      fail('WORKSPACE_OWNERSHIP_MISMATCH', '该目录的所有权标记不属于当前 ShellDock 工作区存档；不会覆盖或把它当作自己的目录。', 409)
    }
  }

  async function initializeRoot() {
    await createRootChain()
    // The SQLite DB, WAL and SHM live outside a configurable workspace root.
    if (store.dir && store.dbPath) await ensurePrivateDirectory(store.dir)
    if (!(await assertRootPhysical())) fail('WORKSPACE_ROOT_UNSAFE', '受管工作区根目录不存在，已停止。', 500)
    const marker = path.join(absoluteRoot, WORKSPACE_MARKER)
    const entries = await fsp.readdir(absoluteRoot)
    if (entries.includes(WORKSPACE_MARKER)) {
      await assertOwnerMarker(marker, WORKSPACE_FORMAT)
      await ensurePrivateDirectory(absoluteRoot)
      await assertRootPhysical()
      return
    }
    if (entries.length !== 0) fail('WORKSPACE_FOREIGN_ROOT', '配置的受管根目录已有非本应用文件且没有所有权标记；已拒绝接管，请选择新的空目录。', 409)
    await ensurePrivateDirectory(absoluteRoot)
    let token = store.meta('workspace_owner_token')
    if (token !== undefined && !CONNECTION_ID.test(token)) fail('WORKSPACE_METADATA_CORRUPT', '工作区所有权元数据损坏，未写入标记。', 409)
    if (!token) {
      token = crypto.randomUUID()
      store._tx(() => store._setMeta('workspace_owner_token', token), 'workspace-owner-init')
    }
    const body = JSON.stringify({ format: WORKSPACE_FORMAT, version: WORKSPACE_FORMAT_VERSION, ownerToken: token })
    try { await fsp.writeFile(marker, body, { flag: 'wx', mode: 0o600 }) } catch (error) {
      if (error?.code === 'EEXIST') fail('WORKSPACE_OWNERSHIP_MISMATCH', '受管工作区标记在初始化时出现写入竞争；不会覆盖已有标记。', 409)
      fail('WORKSPACE_ROOT_UNSAFE', '无法写入受管工作区所有权标记，未写入任何副本。', 500)
    }
    try { await fsp.chmod(marker, 0o600) } catch (error) { if (platform !== 'win32') fail('WORKSPACE_PRIVATE_FAILED', '无法限制受管工作区所有权标记的访问权限。', 500) }
  }

  async function ensureRoot() {
    if (!rootReady) rootReady = initializeRoot().catch(error => { rootReady = null; throw error })
    return rootReady
  }

  function validateConnection(connectionId) {
    if (typeof connectionId !== 'string' || !CONNECTION_ID.test(connectionId)) fail('WORKSPACE_IDENTITY_INVALID', '受管工作区需要保存连接后分配的稳定内部连接 ID，不能使用展示名、地址或临时标签。', 400)
    return connectionId.toLowerCase()
  }

  function planFor(connectionId, normalized) {
    const id = digest(connectionId + '\0' + normalized.canonicalPath)
    const filename = localFilenameFor(normalized.canonicalPath, id, { platform })
    const rel = ['connections', connectionId, id.slice(0, 32), filename].join('/')
    return { id, filename, rel }
  }

  function validateRow(row, connectionId, normalized, plan) {
    const baseline = baselineOf(row)
    const state = copyState(row.copy_state)
    if (row.remote_kind !== normalized.remoteKind && (row.remote_kind === 'symlink' || normalized.remoteKind === 'symlink')) fail('WORKSPACE_LINK_TARGET_CHANGED', '远端符号链接类型已变；不会沿用原映射或跟随新目标。', 409)
    if (!row || row.id !== plan.id || row.connection_id !== connectionId || row.canonical_path !== normalized.canonicalPath || row.path_hash !== plan.id || row.local_filename !== plan.filename || row.local_rel_path !== plan.rel || row.remote_kind !== normalized.remoteKind || !state || baseline === undefined) {
      fail('WORKSPACE_METADATA_CORRUPT', '受管映射元数据损坏或与确定性的映射不匹配；不会沿用、覆盖或删除关联的本地内容。', 409)
    }
    if (normalized.remoteKind === 'symlink' && (row.link_target !== normalized.linkTarget || row.resolved_link_target !== normalized.resolvedLinkTarget)) fail('WORKSPACE_LINK_TARGET_CHANGED', '该符号链接的解析目标与已保存映射不同；不会静默改写本地映射或跟随到新目标。', 409)
    if (normalized.remoteKind !== 'symlink' && (row.link_target !== null || row.resolved_link_target !== null)) fail('WORKSPACE_METADATA_CORRUPT', '普通文件的受管映射带有意外的链接目标元数据，已停止。', 409)
    return { row, baseline, state }
  }

  function publicMapping(row, baseline) {
    return {
      id: row.id, connectionId: row.connection_id, originalPath: row.original_path, canonicalPath: row.canonical_path,
      remoteKind: row.remote_kind, linkTarget: row.link_target, resolvedLinkTarget: row.resolved_link_target,
      localFilename: row.local_filename, localRelativePath: row.local_rel_path, copyState: row.copy_state,
      baseline, createdAt: row.created_at, updatedAt: row.updated_at,
    }
  }

  async function assertUnusedSlot(mapping, connectionId) {
    let cursor = absoluteRoot
    for (const [index, part] of [['connections'], [connectionId], [mapping.id.slice(0, 32)], [mapping.filename]].entries()) {
      cursor = path.join(cursor, ...part)
      const st = await fsp.lstat(cursor).catch(error => { if (error?.code === 'ENOENT') return null; throw error })
      if (!st) return
      if (st.isSymbolicLink() || !st.isDirectory()) fail('WORKSPACE_LINK_UNSAFE', '受管映射的预定位置出现符号链接、联接点或非目录对象；已拒绝使用，原内容未被覆盖。', 409)
      if (index === 3) fail('WORKSPACE_FOREIGN_PATH', '受管映射的预定本地位置已有不是本映射创建的目录或文件；已拒绝覆盖，请保留现场。', 409)
    }
  }

  async function ensureMappingInternal({ connectionId: rawConnection, remotePath, remoteKind = 'file', linkTarget = null, requireFile = false } = {}) {
    const connectionId = validateConnection(rawConnection)
    const normalized = normalizeRemotePath(remotePath, { kind: remoteKind, linkTarget })
    if (requireFile && normalized.remoteKind !== 'file') fail('WORKSPACE_NOT_A_FILE', '此处只能为远端普通文件建立可写工作区映射。', 400)
    await ensureRoot()
    const plan = planFor(connectionId, normalized)
    const lookup = () => store.db.prepare('SELECT * FROM workspace_mappings WHERE id=?').get(plan.id)
    let row = store._tx(lookup, 'workspace-mapping-read')
    if (row) { const checked = validateRow(row, connectionId, normalized, plan); return { mapping: publicMapping(row, checked.baseline), baseline: checked.baseline, state: checked.state, inserted: false } }
    await assertUnusedSlot(plan, connectionId)
    const stamp = now()
    const inserted = store._tx(() => {
      const changes = store.db.prepare(`INSERT OR IGNORE INTO workspace_mappings
        (id,connection_id,original_path,canonical_path,path_hash,remote_kind,link_target,resolved_link_target,local_rel_path,local_filename,baseline_sha256,baseline_size,remote_mtime,copy_state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(plan.id, connectionId, normalized.originalPath, normalized.canonicalPath, plan.id, normalized.remoteKind, normalized.linkTarget, normalized.resolvedLinkTarget, plan.rel, plan.filename, null, null, null, 'copy_removed', stamp, stamp)
      return Number(changes.changes) > 0
    }, 'workspace-mapping-create')
    row = store._tx(lookup, 'workspace-mapping-read')
    if (!row) fail('WORKSPACE_METADATA_WRITE_FAILED', '无法保存受管映射，未继续创建副本。', 503)
    const checked = validateRow(row, connectionId, normalized, plan)
    return { mapping: publicMapping(row, checked.baseline), baseline: checked.baseline, state: checked.state, inserted }
  }

  async function ensureMapping(input) { return serialized(async () => (await ensureMappingInternal(input)).mapping) }

  async function privateChild(parent, name, { newLeaf = false } = {}) {
    const child = path.join(parent, name)
    if (path.dirname(child) !== parent || path.basename(child) !== name) fail('WORKSPACE_PATH_OUTSIDE_ROOT', '受管本地路径越出工作区，已停止。', 409)
    let st = await fsp.lstat(child).catch(error => { if (error?.code === 'ENOENT') return null; throw error })
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) fail('WORKSPACE_LINK_UNSAFE', '受管映射路径中出现符号链接、联接点或非目录对象，已拒绝跟随。', 409)
      if (newLeaf) fail('WORKSPACE_FOREIGN_PATH', '受管映射目录在创建前已存在，不会接管或覆盖其中的内容。', 409)
    } else {
      try { await fsp.mkdir(child, { mode: 0o700 }) } catch (error) {
        if (newLeaf && error?.code === 'EEXIST') fail('WORKSPACE_FOREIGN_PATH', '受管目录创建时出现竞争，不会接管已有目录。', 409)
        if (error?.code !== 'EEXIST') fail('WORKSPACE_WRITE_FAILED', '无法创建私有受管副本目录，未修改远端文件。', 500)
      }
      st = await physicalDirectory(child)
      if (!st) fail('WORKSPACE_WRITE_FAILED', '受管副本目录创建后无法确认，未继续。', 500)
    }
    await ensurePrivateDirectory(child)
    const expectedParent = await fsp.realpath(parent)
    const actual = await fsp.realpath(child)
    if (!samePath(actual, path.join(expectedParent, name), platform) || !samePath(parent, absoluteRoot, platform) && !samePath(expectedParent, parent, platform)) fail('WORKSPACE_LINK_UNSAFE', '受管目录的真实路径与预定路径不一致，已拒绝继续。', 409)
    return child
  }

  function leafPath(row) {
    const expected = planFor(row.connection_id, { canonicalPath: row.canonical_path, originalPath: row.original_path, remoteKind: row.remote_kind, linkTarget: row.link_target })
    if (row.id !== expected.id || row.local_rel_path !== expected.rel || row.local_filename !== expected.filename) fail('WORKSPACE_METADATA_CORRUPT', '受管映射元数据与本地路径不一致；不会按不可信路径访问文件。', 409)
    const pieces = row.local_rel_path.split('/')
    if (pieces.length !== 4 || pieces[0] !== 'connections' || pieces[1] !== row.connection_id || pieces[2] !== row.id.slice(0, 32) || pieces[3] !== row.local_filename) fail('WORKSPACE_METADATA_CORRUPT', '受管映射路径格式损坏，已停止。', 409)
    const target = path.join(absoluteRoot, ...pieces)
    const rel = path.relative(absoluteRoot, target)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) fail('WORKSPACE_PATH_OUTSIDE_ROOT', '受管本地路径越出工作区，已拒绝访问。', 409)
    return target
  }

  async function prepareDirectories(connectionId, mapping, { freshLeaf = false } = {}) {
    const verified = await assertRootPhysical()
    if (!verified) fail('WORKSPACE_ROOT_UNSAFE', '受管工作区根目录缺失，未创建副本。', 500)
    const connections = await privateChild(absoluteRoot, 'connections')
    const connection = await privateChild(connections, connectionId)
    const slot = await privateChild(connection, mapping.id.slice(0, 32), { newLeaf: freshLeaf })
    return { directory: slot, file: path.join(slot, mapping.localFilename) }
  }

  async function updateBaselineRow(row, baseline) {
    const stamp = now()
    return store._tx(() => {
      const result = store.db.prepare("UPDATE workspace_mappings SET baseline_sha256=?,baseline_size=?,remote_mtime=?,copy_state='copy_present',updated_at=? WHERE id=?").run(baseline.sha256, baseline.size, storedMtime(baseline.mtime), stamp, row.id)
      if (Number(result.changes) !== 1) fail('WORKSPACE_METADATA_WRITE_FAILED', '无法持久化受管副本基线，未继续。', 503)
    }, 'workspace-baseline-update')
  }

  async function prepareCopy({ connectionId: rawConnection, remotePath, bytes, sha256, size, mtime = null, linkTarget = null, maxBytes = maxLocalBytes, recover = false } = {}) {
    if (mtime !== null && !Number.isSafeInteger(mtime)) fail('WORKSPACE_BASELINE_INVALID', '远端修改时间必须是整数秒或空值。', 400)
    const targetPath = typeof linkTarget === 'string' && linkTarget.length ? linkTarget : null
    const remoteKind = targetPath === null ? 'file' : 'symlink'
    const existingOnly = recover && bytes === null
    if (!existingOnly && !Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) fail('WORKSPACE_BYTES_REQUIRED', '创建受管副本需要已读取的本地字节快照。', 400)
    const payload = existingOnly ? null : Buffer.from(bytes)
    const expectedHash = existingOnly ? null : sha256 || digest(payload)
    if (!existingOnly && (!HASH.test(expectedHash) || payload.length !== size || digest(payload) !== expectedHash)) fail('WORKSPACE_SOURCE_INVALID', '远端内容快照与摘要不一致，未创建或覆盖本地副本。', 409)
    return serialized(async () => {
      const connectionId = validateConnection(rawConnection)
      const ensured = await ensureMappingInternal({ connectionId, remotePath, remoteKind, linkTarget: targetPath })
      const row = store.db.prepare('SELECT * FROM workspace_mappings WHERE id=?').get(ensured.mapping.id)
      const normalized = normalizeRemotePath(remotePath, { kind: remoteKind, linkTarget: targetPath })
      const checked = validateRow(row, connectionId, normalized, planFor(connectionId, normalized))
      const baseline = existingOnly ? null : makeBaseline(expectedHash, payload.length, mtime)
      const target = leafPath(row)
      const expectedDirectory = path.join(absoluteRoot, 'connections', connectionId, row.id.slice(0, 32))
      if (path.dirname(target) !== expectedDirectory) fail('WORKSPACE_PATH_OUTSIDE_ROOT', '受管副本路径不符合隔离目录规则，已停止。', 409)
      // Check the slot before creating parents: an existing symlink/junction is never followed.
      let slotStat = await fsp.lstat(expectedDirectory).catch(error => { if (error?.code === 'ENOENT') return null; throw error })
      if (slotStat && (slotStat.isSymbolicLink() || !slotStat.isDirectory())) fail('WORKSPACE_LINK_UNSAFE', '受管映射目录不是普通目录（可能是链接或联接点），已拒绝使用。', 409)
      let fileStat = null
      if (slotStat) fileStat = await fsp.lstat(target).catch(error => { if (error?.code === 'ENOENT') return null; throw error })
      if (fileStat && (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.nlink !== 1)) fail('WORKSPACE_FOREIGN_PATH', '受管本地文件路径被符号链接、联接点、目录或其他非普通文件占用；没有读取、跟随或覆盖它。', 409)

      if (fileStat) {
        if (checked.state !== 'copy_present' || !checked.baseline) fail('WORKSPACE_FOREIGN_FILE', '受管元数据未记录此现有文件，或副本已标记清除；不会把预置文件当作自己的副本。', 409)
        const dirs = await prepareDirectories(connectionId, ensured.mapping)
        if (!samePath(dirs.file, target, platform)) fail('WORKSPACE_PATH_OUTSIDE_ROOT', '受管副本路径校验不一致，已停止。', 409)
        let actual
        try { actual = await fileFingerprint(target, { maxBytes }) } catch { fail('WORKSPACE_COPY_UNREADABLE', '已有受管副本无法读取，未覆盖或删除它。', 409) }
        if (actual.tooLarge || !HASH.test(actual.sha256)) fail('WORKSPACE_COPY_TOO_LARGE', '已有受管副本超过本阶段可校验大小，未覆盖或回传它。', 409)
        const existing = { directory: dirs.directory, path: target, filename: row.local_filename, size: actual.size, sha256: actual.sha256, createdAt: row.created_at, managed: true, mappingId: row.id, reusedExisting: true }
        // Reconcile a lost acknowledgement against the original baseline, even if remote now matches local.
        const pending = getPending(row.id)
        if (recover) return { ...existing, baseline: checked.baseline, pending, sync: syncInfo(row.id) }
        if (pending) return { ...existing, baseline: checked.baseline, pending }
        // A touch refreshes metadata without replacing local edits. Adopt changed content only if already local.
        if (checked.baseline.sha256 === expectedHash || (actual.sha256 === expectedHash && actual.size === payload.length)) {
          if (checked.baseline.sha256 !== expectedHash || checked.baseline.size !== baseline.size || checked.baseline.mtime !== baseline.mtime) await updateBaselineRow(row, baseline)
          return { ...existing, baseline }
        }
        fail('WORKSPACE_REMOTE_CHANGED', '远端文件在本地副本未打开期间已变化，且与现有受管副本不同；未覆盖任一侧，也未启动编辑器。本地副本和映射已保留。', 409)
      }

      if (existingOnly || getPending(row.id) || (recover && syncInfo(row.id))) fail('WORKSPACE_COPY_MISSING', '待上传的本地副本已缺失，未用远端内容重建；请先恢复本地副本。')
      if (slotStat) {
        const entries = await fsp.readdir(expectedDirectory)
        if (entries.length !== 0) fail('WORKSPACE_FOREIGN_PATH', '受管映射目录中有未在本映射元数据中登记的现有内容，已拒绝写入或清理。', 409)
        await prepareDirectories(connectionId, ensured.mapping)
      } else {
        await prepareDirectories(connectionId, ensured.mapping, { freshLeaf: true })
      }
      // Another writer may have raced; exclusive create guarantees no pre-existing local file is replaced.
      let created = false
      try {
        await fsp.writeFile(target, payload, { flag: 'wx', mode: 0o600 })
        created = true
        if (platform !== 'win32') {
          await fsp.chmod(target, 0o600)
          const fileMode = await fsp.lstat(target)
          if ((fileMode.mode & 0o077) !== 0) throw new Error('not private')
        }
        const actual = await fileFingerprint(target, { maxBytes })
        if (actual.sha256 !== expectedHash || actual.size !== payload.length) fail('WORKSPACE_COPY_VERIFY_FAILED', '新建受管副本校验不一致，未继续；原远端未被修改。', 500)
        // Only advertise a verified private copy as present; a failed read-back must not leave a new baseline behind.
        await updateBaselineRow(row, baseline)
        return { directory: expectedDirectory, path: target, filename: row.local_filename, size: actual.size, sha256: actual.sha256, createdAt: row.created_at, managed: true, mappingId: row.id, reusedExisting: false, baseline }
      } catch (error) {
        if (created) {
          // Do not leave an unregistered file that a later open might mistake for a foreign pre-planted copy.
          try { await fsp.rm(target, { force: true }) } catch { /* preserved and therefore fail-closed on the next open */ }
        }
        if (error instanceof WorkspaceError) throw error
        if (error?.code === 'EEXIST') fail('WORKSPACE_FOREIGN_FILE', '受管副本位置在创建前已有文件；不会覆盖现有本地文件。', 409)
        fail('WORKSPACE_WRITE_FAILED', '无法安全创建或登记受管副本，未修改远端文件；请检查宿主工作区权限后重试。', 500)
      }
    })
  }

  function validateMappingId(id) {
    if (typeof id !== 'string' || !HASH.test(id)) fail('WORKSPACE_MAPPING_INVALID', '受管映射 ID 无效。', 400)
  }

  // A successful handoff is durable even when a crash precedes the first watcher event.
  // The in-flight revision is independent of the latest observed save.
  function syncInfo(id) {
    validateMappingId(id)
    const row = store.db.prepare('SELECT generation,attempt_sha AS attemptSha,state FROM workspace_sync WHERE mapping_id=?').get(id)
    if (!row) return null
    if (!Number.isSafeInteger(row.generation) || row.generation < 0 || (row.attemptSha !== null && !HASH.test(row.attemptSha)) ||
        !(PENDING_STATES.has(row.state) || row.state === 'synced')) fail('WORKSPACE_METADATA_CORRUPT', '同步记录损坏，已停止自动回传。')
    return row
  }

  function markHandedOff(id) {
    validateMappingId(id)
    store._tx(() => {
      store.db.prepare(`INSERT OR IGNORE INTO workspace_sync(mapping_id,generation,state)
        SELECT id,0,'synced' FROM workspace_mappings WHERE id=? AND copy_state='copy_present'`).run(id)
    }, 'workspace-handoff')
  }

  function setPending({ id, sha256, size, generation, state, code = null, attemptSha = null } = {}) {
    validateMappingId(id)
    const pending = { id, sha256, size, generation, state, code }
    if (!validPending(pending) || (attemptSha !== null && !HASH.test(attemptSha))) fail('WORKSPACE_PENDING_INVALID', '受管副本的待上传元数据无效。', 400)
    return store._tx(() => {
      const row = store.db.prepare('SELECT copy_state,baseline_sha256 FROM workspace_mappings WHERE id=?').get(id)
      if (!row) fail('WORKSPACE_MAPPING_NOT_FOUND', '受管映射不存在，无法登记待上传副本。', 404)
      if (row.copy_state !== 'copy_present' || !row.baseline_sha256) fail('WORKSPACE_COPY_MISSING', '没有可关联的受管文件副本。')
      store.db.prepare(`INSERT INTO workspace_pending (mapping_id,sha256,size,generation,state,code,updated_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(mapping_id) DO UPDATE SET sha256=excluded.sha256,size=excluded.size,generation=excluded.generation,
        state=excluded.state,code=excluded.code,updated_at=excluded.updated_at`).run(id, sha256, size, generation, state, code, now())
      store.db.prepare(`INSERT INTO workspace_sync(mapping_id,generation,attempt_sha,state) VALUES(?,?,?,?)
        ON CONFLICT(mapping_id) DO UPDATE SET generation=excluded.generation,attempt_sha=excluded.attempt_sha,state=excluded.state`)
        .run(id, generation, attemptSha, state)
      return pending
    }, 'workspace-pending-set')
  }

  function getPending(id) {
    validateMappingId(id)
    const row = store.db.prepare('SELECT sha256,size,generation,state,code FROM workspace_pending WHERE mapping_id=?').get(id)
    if (!row) return null
    if (!validPending(row)) fail('WORKSPACE_METADATA_CORRUPT', '待上传元数据损坏，未覆盖或删除本地副本。')
    return { id, ...row }
  }

  function clearPending(id) {
    validateMappingId(id)
    return store._tx(() => Number(store.db.prepare('DELETE FROM workspace_pending WHERE mapping_id=?').run(id).changes) === 1, 'workspace-pending-clear')
  }

  async function recordBaseline({ id, sha256, size, mtime = null, clearPending = false, replacedSha256 = null } = {}) {
    if (replacedSha256 !== null && (typeof replacedSha256 !== 'string' || !HASH.test(replacedSha256))) fail('WORKSPACE_BASELINE_INVALID', '待替换版本无效。', 400)
    if (typeof id !== 'string' || !HASH.test(id) || typeof sha256 !== 'string' || !HASH.test(sha256) || !Number.isSafeInteger(size) || size < 0 || (mtime !== null && !Number.isSafeInteger(mtime))) fail('WORKSPACE_BASELINE_INVALID', '受管映射基线参数无效。', 400)
    return serialized(async () => {
      const stamp = now()
      store._tx(() => {
        const changes = store.db.prepare('UPDATE workspace_mappings SET baseline_sha256=?,baseline_size=?,remote_mtime=?,updated_at=? WHERE id=?').run(sha256, size, storedMtime(mtime), stamp, id)
        if (Number(changes.changes) !== 1) fail('WORKSPACE_MAPPING_NOT_FOUND', '受管映射不存在，无法更新基线。', 404)
        // Explicit reload acknowledges the backed-up local revision, not the remote hash.
        if (clearPending === true) store.db.prepare('DELETE FROM workspace_pending WHERE mapping_id=? AND sha256=?').run(id, replacedSha256 ?? sha256)
        if (clearPending) {
          const pending = getPending(id)
          store.db.prepare('UPDATE workspace_sync SET attempt_sha=NULL,state=? WHERE mapping_id=?').run(pending?.state ?? 'synced', id)
          if (!pending) store.finishWorkspaceBackups(id)
        }
      }, 'workspace-baseline-update')
      return { id, baseline: makeBaseline(sha256, size, mtime), updatedAt: stamp }
    })
  }

  async function conflictDirectory() {
    await ensureRoot()
    await assertRootPhysical()
    await assertOwnerMarker(path.join(absoluteRoot, WORKSPACE_MARKER), WORKSPACE_FORMAT)
    const directory = path.join(absoluteRoot, 'conflicts')
    const marker = path.join(directory, WORKSPACE_MARKER)
    const existing = await physicalDirectory(directory)
    // Even an empty pre-existing conflict directory must prove ownership before we change its permissions.
    if (existing) await assertOwnerMarker(marker, CONFLICT_FORMAT)
    await privateChild(absoluteRoot, 'conflicts', { newLeaf: !existing })
    if (!existing) {
      const body = JSON.stringify({ format: CONFLICT_FORMAT, version: WORKSPACE_FORMAT_VERSION, ownerToken: store.meta('workspace_owner_token') })
      await fsp.writeFile(marker, body, { flag: 'wx', mode: 0o600, flush: true })
    }
    await assertOwnerMarker(marker, CONFLICT_FORMAT)
    return directory
  }

  async function saveConflictCopy({ mappingId, kind, bytes, sha256 } = {}) {
    if (typeof mappingId !== 'string' || !HASH.test(mappingId)) fail('WORKSPACE_MAPPING_INVALID', '受管映射 ID 无效。', 400)
    if (!CONFLICT_KINDS.has(kind)) fail('WORKSPACE_CONFLICT_KIND_INVALID', '冲突副本类型无效。', 400)
    if (!(bytes instanceof Uint8Array)) fail('WORKSPACE_BYTES_REQUIRED', '保存冲突副本需要字节快照。', 400)
    if (bytes.length > maxLocalBytes) fail('WORKSPACE_COPY_TOO_LARGE', '冲突副本超过可校验大小，未写入。', 409)
    const payload = Buffer.from(bytes)
    if (typeof sha256 !== 'string' || !HASH.test(sha256) || digest(payload) !== sha256) fail('WORKSPACE_SOURCE_INVALID', '冲突副本快照与摘要不一致，未写入。', 409)
    return serialized(async () => {
      const row = store._tx(() => store.db.prepare('SELECT * FROM workspace_mappings WHERE id=?').get(mappingId), 'workspace-mapping-read')
      if (!row) fail('WORKSPACE_MAPPING_NOT_FOUND', '受管映射不存在，无法保存冲突副本。', 404)
      const normalized = normalizeRemotePath(row.canonical_path, { kind: row.remote_kind, linkTarget: row.link_target })
      const checked = validateRow(row, validateConnection(row.connection_id), normalized, planFor(row.connection_id, normalized))
      if (checked.state !== 'copy_present' || !checked.baseline || row.remote_kind === 'directory') fail('WORKSPACE_COPY_MISSING', '没有可关联的受管文件副本。', 409)
      const id = crypto.randomUUID()
      const name = kind + '-' + mappingId.slice(0, 16) + '-' + id + '.bin'
      try {
        const target = path.join(await conflictDirectory(), name)
        const handle = await fsp.open(target, 'wx+', 0o600)
        try {
          await handle.writeFile(payload)
          await handle.sync()
          // Read back the exclusive handle, never reopen a pathname that could have become a link.
          const hash = crypto.createHash('sha256')
          for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk)
          const st = await handle.stat()
          const entry = await fsp.lstat(target)
          if (!entry.isFile() || entry.isSymbolicLink() || st.nlink !== 1 || entry.ino !== st.ino || entry.dev !== st.dev || st.size !== payload.length || hash.digest('hex') !== sha256) fail('WORKSPACE_COPY_VERIFY_FAILED', '冲突副本写入后校验失败，已停止。', 500)
          return { id, name, kind, path: target, sha256, size: payload.length }
        } finally { await handle.close() }
      } catch (error) {
        if (error instanceof WorkspaceError) throw error
        if (error?.code === 'EEXIST') fail('WORKSPACE_FOREIGN_FILE', '冲突副本位置已被占用，不会覆盖已有文件。', 409)
        fail('WORKSPACE_WRITE_FAILED', '无法安全保存冲突副本，未修改受管副本或基线。', 500)
      }
    })
  }

  // Clear exactly the registered leaf. A sibling created by the editor is never ours.
  async function clearCopy({ id, expectedSha, discard = false }) {
    validateMappingId(id)
    return serialized(async () => {
      await ensureRoot()
      const row = store.db.prepare('SELECT * FROM workspace_mappings WHERE id=?').get(id)
      if (row?.copy_state !== 'copy_present') fail('WORKSPACE_COPY_MISSING', '副本已清除或不存在。')
      const normalized = normalizeRemotePath(row.canonical_path, { kind: row.remote_kind, linkTarget: row.link_target })
      const connection = validateConnection(row.connection_id)
      validateRow(row, connection, normalized, planFor(connection, normalized))
      const target = leafPath(row)
      await prepareDirectories(connection, publicMapping(row, baselineOf(row)))
      const stat = await fsp.lstat(target)
      if (!stat.isFile() || stat.nlink !== 1 || !HASH.test(expectedSha)) fail('WORKSPACE_COPY_CHANGED', '本地副本已变化，请重新确认。')
      const staged = path.join(path.dirname(target), `.clear-${crypto.randomUUID()}`)
      await fsp.rename(target, staged)
      try {
        const moved = await fsp.lstat(staged)
        if (moved.ino !== stat.ino || !moved.isFile() || moved.nlink !== 1 || (await fileFingerprint(staged, { maxBytes: maxLocalBytes })).sha256 !== expectedSha) {
          fail('WORKSPACE_COPY_CHANGED', '确认后本地副本又有修改，未清除。')
        }
        store._tx(() => {
          if (!discard && (getPending(id) || row.baseline_sha256 !== expectedSha)) fail('WORKSPACE_PENDING_EXISTS', '副本仍有未同步内容，请明确确认放弃。')
          store.db.prepare('DELETE FROM workspace_pending WHERE mapping_id=?').run(id)
          store.db.prepare('DELETE FROM workspace_sync WHERE mapping_id=?').run(id)
          store.clearWorkspaceBackups(id)
          store.db.prepare("UPDATE workspace_mappings SET copy_state='copy_removed',updated_at=? WHERE id=?").run(now(), id)
        }, 'workspace-clear')
      } catch (error) {
        // Exclusive restoration: never overwrite a new save at the original path.
        try { await fsp.link(staged, target); await fsp.unlink(staged) }
        catch { fail('WORKSPACE_CLEAR_RECOVERY', '清除未完成，原内容保留在副本目录的 ' + path.basename(staged) + '，请先恢复。') }
        throw error
      }
      try { await fsp.unlink(staged) } catch { return { removed: false, residual: path.basename(staged) } }
      return { removed: true }
    })
  }

  async function releaseMapping(id) {
    validateMappingId(id)
    return serialized(async () => {
      const stamp = now()
      const changes = store._tx(() => {
        if (getPending(id)) fail('WORKSPACE_PENDING_EXISTS', '受管副本仍有待上传修改，不能释放映射。')
        return store.db.prepare("UPDATE workspace_mappings SET copy_state='copy_removed',updated_at=? WHERE id=?").run(stamp, id)
      }, 'workspace-copy-release')
      return { id, released: Number(changes.changes) === 1, updatedAt: stamp }
    })
  }

  async function inspect(connectionId, remotePath, options = {}) {
    const connection = validateConnection(connectionId)
    let normalized = normalizeRemotePath(remotePath, { kind: options.remoteKind || (options.linkTarget ? 'symlink' : 'file'), linkTarget: options.linkTarget || null })
    const plan = planFor(connection, normalized)
    await ensureRoot()
    const row = store._tx(() => store.db.prepare('SELECT * FROM workspace_mappings WHERE id=?').get(plan.id), 'workspace-mapping-read')
    if (!row) return null
    if (row.remote_kind === 'symlink' && options.remoteKind === undefined && options.linkTarget === undefined) normalized = normalizeRemotePath(remotePath, { kind: 'symlink', linkTarget: row.link_target })
    const checked = validateRow(row, connection, normalized, plan)
    return publicMapping(row, checked.baseline)
  }

  return { root: absoluteRoot, ensureRoot, ensureMapping, prepareCopy, setPending, getPending, clearPending, recordBaseline, saveConflictCopy, releaseMapping, inspect,
    markHandedOff, clearCopy,
    saveBackup: input => store.saveWorkspaceBackup(input),
    latestBackup: id => store.latestWorkspaceBackup(id),
    readBackup: (id, version) => store.readWorkspaceBackup(id, version),
  }
}
