/** Connection catalogue, DSH credential orchestration and real SSH handshakes. */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import ssh2 from 'ssh2'
import { createCredentialVault, credentialKey } from './credentials.js'
import { createAgentService, validateAgentAddress } from './ssh-agent.js'
import { createRecycleService } from './recycle.js'
import { createCloneService } from './clone-host.js'
import { readHostOptions, validateHostOptions, serializeHostOptions, resolveTerminalOptions, HostOptionsError } from './host-options.js'
import { parseImportText, parseFolderPath, readAuthType, ImportError, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS } from './connection-import.js'
import { openProxyTunnel, ProxyTunnelError } from './proxy.js'
import { createKeepalive } from './keepalive.js'
import { parseQuickTarget } from '../shared/quick-connect.js'
const { Client, utils } = ssh2
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const MODES = new Set(['keep', 'set', 'clear', 'none'])
export class ConnectionError extends Error {
  constructor(code, message, status = 400, details = undefined) { super(message); this.name = 'ConnectionError'; this.code = code; this.status = status; if (details !== undefined) this.details = details }
}
const fail = (code, message, status = 400, details) => { throw new ConnectionError(code, message, status, details) }
const normKey = value => value.normalize('NFC').toLowerCase()
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
function knownAddress(value) {
  let address = value.toLowerCase()
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1)
  if (address.includes(':')) { try { return new URL(`ssh://[${address}]`).hostname.slice(1, -1) } catch { return address } }
  return address.endsWith('.') ? address.slice(0, -1) : address
}
function text(value, label, { required = false, max = 255, multiline = false, control = true, code = 'INVALID_HOST' } = {}) {
  if (typeof value !== 'string') fail(code, `${label}必须是文本`)
  if (value.length > max) fail(code, `${label}不能超过 ${max} 个字符`)
  const trimmed = value.trim()
  if (required && !trimmed) fail(code, `请填写${label}`)
  if (control && [...trimmed].some(ch => { const n = ch.codePointAt(0); return (n < 32 && !(multiline && (ch === '\n' || ch === '\r' || ch === '\t'))) || n === 127 })) fail(code, `${label}包含不允许的控制字符`)
  return trimmed
}
function portValue(value) {
  const port = value === undefined || value === null || value === '' ? 22 : (typeof value === 'string' && /^[0-9]{1,5}$/.test(value) ? Number(value) : value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('INVALID_PORT', '端口必须是 1 到 65535 的整数')
  return port
}
function authValue(value) { if (!['password', 'privateKey', 'agent'].includes(value)) fail('INVALID_AUTH_TYPE', '认证方式仅支持密码、私钥文件或 SSH Agent'); return value }
// Schema 4 distinguishes password from public-key authentication. An Agent is a
// public-key provider with no private key path; a missing/invalid provider fails closed.
function authKind(row) {
  return row.auth_type === 'privateKey' && row.private_key_path == null ? 'agent' : row.auth_type
}
const storedKind = authType => authType === 'agent' ? 'privateKey' : authType
function folderIdValue(value) { if (value === undefined || value === null || value === '') return null; if (typeof value !== 'string' || !UUID.test(value)) fail('INVALID_FOLDER', '文件夹 id 无效'); return value }
function credentialValue(raw) {
  const value = raw === undefined ? { mode: 'keep' } : raw
  if (!value || typeof value !== 'object' || Array.isArray(value) || !MODES.has(value.mode)) fail('INVALID_CREDENTIAL', 'credential.mode 必须是 keep、set、clear 或 none')
  if (value.mode === 'set' && (typeof value.value !== 'string' || !value.value.length || value.value.length > 8192)) fail('INVALID_CREDENTIAL', '凭据内容不能为空，且不能超过 8192 个字符')
  return { mode: value.mode, value: value.mode === 'set' ? value.value : undefined }
}
function parseKeyBlob(raw) {
  if (!Buffer.isBuffer(raw)) raw = Buffer.from(raw)
  if (raw.length < 8 || raw.length > 65536) throw new Error('bad host key')
  const length = raw.readUInt32BE(0); if (length < 1 || length > raw.length - 4) throw new Error('bad host key')
  const algorithm = raw.subarray(4, 4 + length).toString('ascii'); if (!/^[a-z0-9@._-]+$/i.test(algorithm)) throw new Error('bad host key')
  return { algorithm, fingerprint: 'SHA256:' + crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/, '') }
}
const hostSelect = `SELECT rowid AS sequence,id,name,name_key AS nameKey,address,port,username,note,folder_id AS folderId,sort_order AS sortOrder,auth_type AS authType,private_key_path AS privateKeyPath,options_json AS optionsJson,last_connect_at AS lastConnectAt,revision,created_at AS createdAt,updated_at AS updatedAt,deleted_at AS deletedAt FROM hosts`
const folderSelect = `SELECT rowid AS sequence,id,name,name_key AS nameKey,parent_id AS parentId,sort_order AS sortOrder,revision,created_at AS createdAt,updated_at AS updatedAt,deleted_at AS deletedAt FROM folders`
const hostPublic = row => ({ id: row.id, name: row.name, address: row.address, port: row.port, username: row.username, note: row.note, folderId: row.folderId, sortOrder: row.sortOrder, authType: authKind({ auth_type:row.authType, private_key_path:row.privateKeyPath }), privateKeyPath: row.privateKeyPath, options: readHostOptions(row.optionsJson), lastConnectAt: row.lastConnectAt, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt, deletedAt: row.deletedAt, sequence: row.sequence })
const folderPublic = row => ({ id: row.id, name: row.name, parentId: row.parentId, sortOrder: row.sortOrder, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt, deletedAt: row.deletedAt, sequence: row.sequence })

export function createConnectionService({ store, getCredentials = null, vault = null, clock = () => new Date(), random = () => crypto.randomUUID(), platform = process.platform, agentService = createAgentService({ platform }), readFile = fs.readFileSync, sshClientFactory = config => new Client(), readyTimeout = 15000, proxyTunnel = openProxyTunnel, keepaliveFactory = createKeepalive } = {}) {
  if (!store) throw new Error('connection service requires store')
  const creds = vault || createCredentialVault(getCredentials)
  const now = () => clock().toISOString()
  const db = store.db
  const pendingHostKeys = new Map()
  const activeAttempts = new Set()
  // A cancel can arrive before the connect HTTP request is dispatched. Keep a short-lived tombstone so that late connect cannot create an unowned session.
  const cancelledAttempts = new Map()
  const sessions = new Map()
  const sessionListeners = new Set()
  const emitSession = event => { for (const listener of [...sessionListeners]) { try { listener(event) } catch {} } }
  let disposed = false
  let chain = Promise.resolve()
  const serial = fn => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next }
  // Credential mutation and its SQLite CAS form one logical operation even across service instances.
  // The lease lives in SQLite so instance-local serialization is never the only protection.
  const CREDENTIAL_LEASE_SECONDS = 30
  const CREDENTIAL_LEASE_WAIT_MS = 8000
  async function withCredentialLease(subject, task) {
    if (disposed) fail('SERVICE_DISPOSED', '连接服务已关闭，不能再更新凭据', 503)
    const key = 'credential-lease:' + subject
    const token = random(); if (typeof token !== 'string') throw new Error('invalid id generator')
    const deadline = Date.now() + CREDENTIAL_LEASE_WAIT_MS
    let granted = false; let leaseValue = ''
    while (!granted) {
      if (disposed) fail('SERVICE_DISPOSED', '连接服务已关闭，不能再更新凭据', 503)
      const stamp = Date.now()
      leaseValue = JSON.stringify({ token, expiresAt: stamp + CREDENTIAL_LEASE_SECONDS * 1000 })
      granted = store._tx(() => {
        const current = db.prepare('SELECT value FROM meta WHERE key=?').get(key)
        if (current) {
          let active = false
          try { const holder = JSON.parse(current.value); active = typeof holder.expiresAt === 'number' && holder.expiresAt > stamp } catch {}
          if (active) return false
        }
        db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, leaseValue)
        return true
      }, 'credential-lease-acquire')
      if (!granted) {
        if (Date.now() >= deadline) fail('CREDENTIAL_BUSY', '该连接的凭据正在被另一操作更新，请稍后重试；本次没有保存更改', 503)
        await new Promise(resolve => setTimeout(resolve, 8))
      }
    }
    try { return await task() }
    finally {
      // A release failure must not turn an already committed result into an apparent failure.
      // If the store cannot release, the bounded lease expires on its own.
      try { store._tx(() => db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(key, leaseValue), 'credential-lease-release') } catch {}
    }
  }
  function validateHost(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_HOST', '主机资料必须是对象')
    const name = text(raw.name, '名称', { required: true, max: 120 })
    const address = text(raw.address, '地址', { required: true, max: 255 })
    if (/\s/.test(address) || address.includes('/') || address.includes('\\')) fail('INVALID_HOST', '地址必须是主机名或 IP，不含空白、斜线')
    const username = text(raw.username, '用户名', { required: true, max: 128 })
    if (/\s/.test(username)) fail('INVALID_HOST', '用户名不能包含空白')
    const note = text(raw.note ?? '', '备注', { max: 4000, multiline: true })
    const port = portValue(raw.port)
    const authType = authValue(raw.authType)
    const privateKeyPath = authType === 'privateKey' ? text(raw.privateKeyPath ?? '', '私钥文件路径', { required: true, max: 2048 }) : null
    const credential = credentialValue(raw.credential)
    let options
    try { options = validateHostOptions(raw.options) }
    catch (error) { if (error instanceof HostOptionsError) fail(error.code, error.message, 400, { field:error.field }); throw error }
    if (authType === 'agent') {
      if (credential.mode === 'set' || raw.privateKeyPath || raw.password || raw.passphrase) fail('INVALID_CREDENTIAL', 'SSH Agent 认证不接受密码、私钥文件或口令')
      options.agent = { address:validateAgentAddress(options.agent?.address ?? '') }
    } else if (options.agent) fail('INVALID_AGENT_OPTIONS', '仅 SSH Agent 认证可指定 Agent 地址')
    return { name, nameKey: normKey(name), address, port, username, note, authType, privateKeyPath, folderId:folderIdValue(raw.folderId), credential, options }
  }
  function validateFolder(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_FOLDER', '文件夹资料必须是对象')
    const name = text(raw.name, '文件夹名称', { required: true, max: 120, code: 'INVALID_FOLDER' }); return { name, nameKey: normKey(name), parentId: folderIdValue(raw.parentId) }
  }
  function activeFolder(id) { return db.prepare('SELECT * FROM folders WHERE id=? AND deleted_at IS NULL').get(id) }
  function activeHost(id) { return db.prepare('SELECT * FROM hosts WHERE id=? AND deleted_at IS NULL').get(id) }
  function assertCurrent(row, baseRevision, message, required = 'baseRevision 必须是非负整数') {
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) fail('REVISION_REQUIRED', required)
    if (row.revision !== baseRevision) fail('REVISION_CONFLICT', message, 409)
  }
  function assertRevision(row, baseRevision, label) {
    assertCurrent(row, baseRevision, `${label}已被其他窗口更新；请重新载入后再保存，当前草稿未覆盖存档`, `保存${label}需要提供有效的 baseRevision`)
  }
  function nameTaken(kind, nameKey, parentId, excludeId = null) {
    if (kind === 'folder') return !!db.prepare('SELECT id FROM folders WHERE deleted_at IS NULL AND parent_id IS ? AND name_key=? AND id IS NOT ?').get(parentId, nameKey, excludeId)
    return !!db.prepare('SELECT id FROM hosts WHERE deleted_at IS NULL AND folder_id IS ? AND name_key=? AND id IS NOT ?').get(parentId, nameKey, excludeId)
  }
  function nextOrder(kind, parentId) { const col = kind === 'folder' ? 'parent_id' : 'folder_id'; const table = kind === 'folder' ? 'folders' : 'hosts'; return db.prepare(`SELECT COALESCE(MAX(sort_order),-1)+1 AS next FROM ${table} WHERE ${col} IS ? AND deleted_at IS NULL`).get(parentId).next }
  function assertFolderUsable(id) { if (id !== null && !activeFolder(id)) fail('FOLDER_NOT_FOUND', '目标文件夹不存在或已删除', 404) }
  function descendant(folderId, ancestorId) { let cursor = folderId; const seen = new Set(); while (cursor !== null && cursor !== undefined) { if (cursor === ancestorId) return true; if (seen.has(cursor)) fail('FOLDER_CYCLE', '文件夹层级数据异常，已停止移动', 409); seen.add(cursor); cursor = db.prepare('SELECT parent_id AS p FROM folders WHERE id=?').get(cursor)?.p ?? null } return false }

  async function describe(host) { if (host.authType === 'agent') return { configured:false, authType:null }; if (!creds.available()) return { configured: null, authType: null, error: 'CREDENTIAL_SERVICE_UNAVAILABLE' }; try { return await creds.describe(host.id) } catch (error) { return { configured: false, authType: null, error: error?.code === 'CREDENTIAL_RECORD_INVALID' ? 'CREDENTIAL_RECORD_INVALID' : 'CREDENTIAL_SERVICE_UNAVAILABLE' } } }
  async function bootstrap(includeDeleted = false) {
    const hosts = store._tx(() => db.prepare(hostSelect + (includeDeleted ? '' : ' WHERE deleted_at IS NULL') + ' ORDER BY folder_id IS NOT NULL,folder_id,sort_order,created_at,id').all().map(hostPublic), 'catalog-read')
    const folders = store._tx(() => db.prepare(folderSelect + (includeDeleted ? '' : ' WHERE deleted_at IS NULL') + ' ORDER BY parent_id IS NOT NULL,parent_id,sort_order,created_at,id').all().map(folderPublic), 'catalog-read')
    const decorated = await Promise.all(hosts.map(async host => { const credential = await describe(host); return { ...host, configured:credential.configured, credential, ...(credential.error ? { credentialError:credential.error } : {}) } }))
    const serviceAvailable = await creds.probe()
    return { hosts: decorated, folders, credentials: { available: serviceAvailable } }
  }
  function listKnownHosts() { return db.prepare('SELECT address,port,algorithm,fingerprint,first_seen_at AS firstSeenAt FROM known_hosts ORDER BY address,port').all() }

  async function saveFolder(raw) {
    return serial(async () => {
      const input = validateFolder(raw); const id = raw.id ?? null; const stamp = now()
      return store._tx(() => {
        if (id !== null) {
          if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_FOLDER', '文件夹 id 无效')
          const old = db.prepare('SELECT * FROM folders WHERE id=?').get(id); if (!old || old.deleted_at) fail('FOLDER_NOT_FOUND', '文件夹不存在或已删除', 404); assertRevision(old, raw.baseRevision, '文件夹');
          assertFolderUsable(input.parentId); if (descendant(input.parentId, id)) fail('FOLDER_CYCLE', '不能把文件夹移入自身或其后代', 409);
          if (nameTaken('folder', input.nameKey, input.parentId, id)) fail('NAME_CONFLICT', '同级文件夹名称不能重复（不区分大小写）', 409)
          const moving = old.parent_id !== input.parentId; const order = moving ? nextOrder('folder', input.parentId) : old.sort_order; const rev = old.revision + 1
          db.prepare('UPDATE folders SET name=?,name_key=?,parent_id=?,sort_order=?,revision=?,updated_at=? WHERE id=?').run(input.name, input.nameKey, input.parentId, order, rev, stamp, id)
        } else {
          assertFolderUsable(input.parentId); if (nameTaken('folder', input.nameKey, input.parentId)) fail('NAME_CONFLICT', '同级文件夹名称不能重复（不区分大小写）', 409)
          const fresh = random(); if (typeof fresh !== 'string' || !UUID.test(fresh)) throw new Error('invalid id generator');
          db.prepare('INSERT INTO folders(id,name,name_key,parent_id,sort_order,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(fresh, input.name, input.nameKey, input.parentId, nextOrder('folder', input.parentId), stamp, stamp)
          return folderPublic(db.prepare(folderSelect + ' WHERE id=?').get(fresh))
        }
        return folderPublic(db.prepare(folderSelect + ' WHERE id=?').get(id))
      }, 'folder-save')
    })
  }
  async function deleteFolder(raw) {
    return serial(async () => store._tx(() => {
      const id = raw?.id; if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_FOLDER', '文件夹 id 无效'); const old = db.prepare('SELECT * FROM folders WHERE id=?').get(id); if (!old || old.deleted_at) fail('FOLDER_NOT_FOUND', '文件夹不存在或已删除', 404); assertRevision(old, raw.baseRevision, '文件夹')
      const stamp = now(); const parent = old.parent_id ?? null
      // Promote direct children only. Existing siblings keep their relative order; promoted items follow in their own prior order.
      // Folders and hosts have separate sibling sequence spaces. Starting both at one shared counter collides with existing hosts.
      const promotedFolders = db.prepare('SELECT id,name,name_key AS nameKey FROM folders WHERE parent_id=? AND deleted_at IS NULL ORDER BY sort_order,created_at,id').all(id)
      const promotedHostRows = db.prepare('SELECT id,name,name_key AS nameKey FROM hosts WHERE folder_id=? AND deleted_at IS NULL ORDER BY sort_order,created_at,id').all(id)
      // Promotion keeps every child. Reject the whole delete before any write if a promoted sibling collides with an active parent entry.
      const conflicts = []
      for (const child of promotedFolders) if (nameTaken('folder', child.nameKey, parent, child.id)) conflicts.push({ kind:'folder', id:child.id, name:child.name })
      for (const child of promotedHostRows) if (nameTaken('host', child.nameKey, parent)) conflicts.push({ kind:'host', id:child.id, name:child.name })
      if (conflicts.length) fail('NAME_CONFLICT', '删除后要提升的子项与目标文件夹内已有项目重名；请先重命名或移动冲突项，文件夹及子项均未更改', 409, { conflicts })
      let folderOrder = nextOrder('folder', parent); for (const child of promotedFolders) db.prepare('UPDATE folders SET parent_id=?,sort_order=?,revision=revision+1,updated_at=? WHERE id=?').run(parent, folderOrder++, stamp, child.id)
      let hostOrder = nextOrder('host', parent); for (const child of promotedHostRows) db.prepare('UPDATE hosts SET folder_id=?,sort_order=?,revision=revision+1,updated_at=? WHERE id=?').run(parent, hostOrder++, stamp, child.id)
      db.prepare('UPDATE folders SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=?').run(stamp, stamp, id)
      return { id, deletedAt: stamp, promotedFolders:promotedFolders.length, promotedHosts:promotedHostRows.length, parentId: parent }
    }, 'folder-delete'))
  }

  async function saveHost(raw) {
    return serial(async () => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_HOST', '主机资料必须是对象'); const input = validateHost(raw); const id = raw.id ?? null; const saveAsNew = raw.saveAsNew === true; if (raw.saveAsNew !== undefined && typeof raw.saveAsNew !== 'boolean') fail('INVALID_HOST', 'saveAsNew 必须是布尔值')
      if (saveAsNew && id === null) fail('INVALID_HOST', '另存为新连接需要提供原主机 id')
      let old = null; if (id !== null) { if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_HOST', '主机 id 无效'); old = db.prepare('SELECT * FROM hosts WHERE id=?').get(id); if (!old) fail('HOST_NOT_FOUND', '主机不存在', 404); if (old.deleted_at && !saveAsNew) fail('HOST_DELETED', '该主机已被删除，不能以旧 ID 复活；可另存为新连接或放弃草稿', 409, { canSaveAsNew: true }) }
      // An omitted credential on an old save-as-new request must not opt into copying.
      if (saveAsNew && raw.credential === undefined) input.credential = { mode: 'none' }
      const inheritSecret = saveAsNew && input.authType !== 'agent' && authKind(old) !== 'agent' && input.credential.mode === 'keep'
      if (inheritSecret && old.deleted_at) fail('HOST_DELETED', '已删除连接不能复制已保存凭据，请改为不带凭据另存', 409)
      // A partial edit or copy must not undo a saved opt-out.
      if (old && raw.options?.exec === undefined) input.options.exec = readHostOptions(old.options_json).exec
      if (old && !saveAsNew && authKind(old) === 'agent' && input.authType === 'agent' && !raw.options?.agent) {
        const provider = readHostOptions(old.options_json).agent
        if (!provider) fail('INVALID_AGENT_OPTIONS', 'SSH Agent 配置无效，请检查地址', 422)
        input.options.agent = { address:validateAgentAddress(provider.address) }
      }
      if (old && !saveAsNew && !Object.hasOwn(raw.options || {}, 'loginCommandId')) {
        const prior = readHostOptions(old.options_json).loginCommandId
        if (prior) input.options.loginCommandId = prior
      }
      const targetId = old && !saveAsNew ? id : random(); if (typeof targetId !== 'string' || !UUID.test(targetId)) throw new Error('invalid id generator')
      return await withCredentialLease(targetId, async () => {
      const jumpId = input.options.jump.hostId
      function checkJump() {
        if (!jumpId) return
        if (old && !saveAsNew && jumpId === id) fail('JUMP_CYCLE', '不能选择本主机作为自己的跳板', 409, { field:'jumpHostId', hostId:jumpId })
        const jumpTarget = activeHost(jumpId); if (!jumpTarget) fail('JUMP_HOST_UNAVAILABLE', '所选跳板主机不存在或已删除，请重新选择', 422, { field:'jumpHostId', hostId:jumpId })
        const visited = new Set(); let cursor = jumpTarget
        while (cursor) {
          if (old && !saveAsNew && cursor.id === id) fail('JUMP_CYCLE', '跳板链不能指回当前主机，请选择链外的已保存主机', 409, { field:'jumpHostId', hostId:jumpId })
          if (visited.has(cursor.id)) fail('JUMP_CYCLE', '已有跳板配置出现循环，请先修复链上的主机', 409, { field:'jumpHostId' })
          visited.add(cursor.id); const next = readHostOptions(cursor.options_json).jump.hostId; cursor = next ? activeHost(next) : null
          if (next && !cursor) fail('JUMP_HOST_UNAVAILABLE', '跳板链中的主机不存在或已删除，请重新配置跳板', 422, { field:'jumpHostId', hostId:next })
        }
      }
      checkJump()
      const stamp = now(); const folderId = input.folderId
      // Only credential mutations need the external vault. Metadata-only edits keep working when it is temporarily offline.
      let previous = null; let desired = null; let touchCredential = false
      const previousKind = old && authKind(old)
      const sameAuth = old && previousKind === input.authType
      const oldAuth = !saveAsNew && old && previousKind !== 'agent'
      if (input.credential.mode === 'set') { touchCredential = true; desired = { authType: input.authType === 'password' ? 'password' : 'privateKeyPassphrase', secret: input.credential.value } }
      else if (input.credential.mode === 'keep' || input.authType === 'agent') { if (!sameAuth) { touchCredential = !!oldAuth; desired = null } }
      else if (input.credential.mode === 'clear') { touchCredential = !!old; desired = null }
      // Copying a connection never mutates the source credential. Copy it only when its stored auth kind still matches the new draft and the user kept credentials.
      if (inheritSecret) { const wanted = input.authType === 'password' ? 'password' : 'privateKeyPassphrase'; const copied = await creds.read(old.id); if (copied?.payload.authType === wanted) { touchCredential = true; desired = { authType: wanted, secret: copied.payload.secret }; previous = null } }
      else if (touchCredential) { try { previous = await creds.read(targetId) } catch (error) { if (error?.code !== 'CREDENTIAL_RECORD_INVALID') throw error; previous = null } }
      let saved;
      try {
        if (touchCredential) { if (desired) await creds.write(targetId, desired.authType, desired.secret); else await creds.remove(targetId) }
        saved = store._tx(() => {
          if (touchCredential) checkJump() // A jump may have been deleted during the vault round trip.
          if (old && !saveAsNew) { const fresh = db.prepare('SELECT * FROM hosts WHERE id=?').get(id); if (!fresh || fresh.deleted_at) fail('HOST_DELETED', '该主机已被删除，不能以旧 ID 复活；可另存为新连接或放弃草稿', 409, { canSaveAsNew: true }); assertRevision(fresh, raw.baseRevision, '主机') }
          if (inheritSecret) {
            const fresh = activeHost(old.id)
            if (!fresh) fail('HOST_DELETED', '已删除连接不能复制已保存凭据，请改为不带凭据另存', 409)
            assertRevision(fresh, old.revision, '主机')
          }
          assertFolderUsable(folderId); if (nameTaken('host', input.nameKey, folderId, old && !saveAsNew ? id : null)) fail('NAME_CONFLICT', '同级连接名称不能重复（不区分大小写）', 409)
          if (old && !saveAsNew) {
            const moved = old.folder_id !== folderId; const order = moved ? nextOrder('host', folderId) : old.sort_order
            db.prepare('UPDATE hosts SET name=?,name_key=?,address=?,port=?,username=?,note=?,folder_id=?,sort_order=?,auth_type=?,private_key_path=?,options_json=?,revision=revision+1,updated_at=? WHERE id=?').run(input.name, input.nameKey, input.address, input.port, input.username, input.note, folderId, order, storedKind(input.authType), input.privateKeyPath, serializeHostOptions(input.options), stamp, id)
          } else {
            db.prepare('INSERT INTO hosts(id,name,name_key,address,port,username,note,folder_id,sort_order,auth_type,private_key_path,options_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)').run(targetId, input.name, input.nameKey, input.address, input.port, input.username, input.note, folderId, nextOrder('host', folderId), storedKind(input.authType), input.privateKeyPath, serializeHostOptions(input.options), stamp, stamp)
          }
          const row = hostPublic(db.prepare(hostSelect + ' WHERE id=?').get(targetId)); return { ...row, credential: { configured: desired ? true : touchCredential ? false : null, authType: desired?.authType ?? null }, savedAsNew: saveAsNew }
        }, 'host-save')
      } catch (error) {
        if (touchCredential) { try { await creds.restore(targetId, previous) } catch { error.compensationFailed = true; error.message += '；凭据服务补偿失败，请检查该连接的已保存凭据' } }
        throw error
      }
      if (!touchCredential) { const credential = await describe(saved); saved.credential = { configured:credential.configured, authType:credential.authType }; saved.configured = credential.configured }
      return saved
      })
    })
  }
  const lifecycle = { db, store, creds, now, random, withCredentialLease, activeHost, activeFolder, assertRevision,
    assertFolderUsable, nameTaken, nextOrder, hostSelect, hostPublic, fail, UUID, normKey, text, readHostOptions }
  const recycle = createRecycleService(lifecycle)
  const clone = createCloneService(lifecycle)
  const serialized = operation => raw => serial(() => operation(raw))
  async function moveNode(raw) {
    return serial(async () => store._tx(() => {
      const kind = raw?.kind; if (!['host', 'folder'].includes(kind)) fail('INVALID_MOVE', '移动类型必须是 host 或 folder'); const id = raw.id; if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_MOVE', '节点 id 无效'); const target = folderIdValue(raw.folderId); if (target !== null && !activeFolder(target)) fail('FOLDER_NOT_FOUND', '目标文件夹不存在或已删除', 404)
      const table = kind === 'folder' ? 'folders' : 'hosts'; const col = kind === 'folder' ? 'parent_id' : 'folder_id'; const old = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id); if (!old || old.deleted_at) fail(kind === 'folder' ? 'FOLDER_NOT_FOUND' : 'HOST_NOT_FOUND', '要移动的节点不存在或已删除', 404); assertRevision(old, raw.baseRevision, kind === 'folder' ? '文件夹' : '主机'); if (kind === 'folder' && (target === id || descendant(target, id))) fail('FOLDER_CYCLE', '不能把文件夹移入自身或其后代', 409)
      if (nameTaken(kind, old.name_key, target, id)) fail('NAME_CONFLICT', kind === 'folder' ? '目标位置已有同名文件夹（不区分大小写）；请重命名或选择其他位置' : '目标位置已有同名连接（不区分大小写）；请重命名或选择其他文件夹', 409)
      const siblings = db.prepare(`SELECT id FROM ${table} WHERE ${col} IS ? AND deleted_at IS NULL ORDER BY sort_order,created_at,id`).all(target).map(r => r.id).filter(x => x !== id); let index = raw.index === undefined ? siblings.length : raw.index; if (!Number.isInteger(index) || index < 0 || index > siblings.length) fail('INVALID_MOVE', '目标位置超出范围'); siblings.splice(index, 0, id)
      const stamp = now(); for (const [i, nodeId] of siblings.entries()) { if (nodeId === id) db.prepare(`UPDATE ${table} SET ${col}=?,sort_order=?,revision=revision+1,updated_at=? WHERE id=?`).run(target, i, stamp, id); else if (target === old[col] && i === old.sort_order) continue; else db.prepare(`UPDATE ${table} SET sort_order=? WHERE id=?`).run(i, nodeId) }
      return kind === 'folder' ? folderPublic(db.prepare(folderSelect + ' WHERE id=?').get(id)) : hostPublic(db.prepare(hostSelect + ' WHERE id=?').get(id))
    }, 'catalog-move'))
  }

  async function moveNodes(raw) {
    return serial(() => store._tx(() => {
      const invalid = () => fail('INVALID_MOVE', '批量移动参数无效，请重新选择项目和目标位置')
      const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(key => keys.includes(key))
      if (!only(raw, ['items', 'target', 'position']) || !Array.isArray(raw.items) || !raw.items.length) invalid()
      const { position } = raw
      if (!['inside', 'before', 'after'].includes(position)) invalid()
      const lookup = {
        folder: db.prepare('SELECT id, name_key, parent_id AS parent, revision FROM folders WHERE id=? AND deleted_at IS NULL'),
        host: db.prepare('SELECT id, name_key, folder_id AS parent, revision FROM hosts WHERE id=? AND deleted_at IS NULL'),
      }
      function resolve(ref) {
        if (!only(ref, ['kind', 'id', 'baseRevision']) || !['folder', 'host'].includes(ref.kind) || typeof ref.id !== 'string' || !UUID.test(ref.id)) invalid()
        const row = lookup[ref.kind].get(ref.id)
        if (!row && ref.kind === 'folder') fail('FOLDER_NOT_FOUND', '文件夹不存在或已删除', 404)
        if (!row) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404)
        assertCurrent(row, ref.baseRevision, '移动项目或目标已更新，请刷新后重试')
        return { kind: ref.kind, ...row }
      }
      // Validate even descendants that will travel implicitly with their selected ancestor.
      const selected = { folder: new Set(), host: new Set() }
      const nodes = []
      for (const ref of raw.items) {
        const node = resolve(ref)
        if (selected[node.kind].has(node.id)) invalid()
        selected[node.kind].add(node.id)
        nodes.push(node)
      }
      const target = raw.target === null ? null : resolve(raw.target)
      const inside = position === 'inside'
      if (inside ? target && target.kind !== 'folder' : !target) invalid()
      if (!inside && selected[target.kind].has(target.id)) fail('INVALID_MOVE', '目标不能是已选项目')
      const parent = inside ? target?.id ?? null : target.parent

      // Memoize shared paths, but reject damaged ancestry rather than dropping every node in a cycle.
      const covered = new Map([[null, false]])
      function underSelection(id) {
        const path = new Set()
        while (!covered.has(id)) {
          if (path.has(id)) fail('FOLDER_CYCLE', '文件夹层级数据异常，已停止移动', 409)
          path.add(id)
          const folder = lookup.folder.get(id)
          if (!folder) fail('FOLDER_NOT_FOUND', '目标文件夹不存在或已删除', 404)
          id = folder.parent
        }
        let found = covered.get(id)
        for (const ancestor of [...path].reverse()) {
          found ||= selected.folder.has(ancestor)
          covered.set(ancestor, found)
        }
        return found
      }
      if (underSelection(parent)) fail('FOLDER_CYCLE', '不能把文件夹移入自身或其后代', 409)
      const moved = [], skipped = []
      const groups = { folder: [], host: [] }
      for (const node of nodes) {
        const { kind, id } = node
        if (underSelection(node.parent)) { skipped.push({ kind, id }); continue }
        if (!inside && kind !== target.kind) fail('INVALID_MOVE', '只能将同类项目移到目标之前或之后')
        groups[kind].push(node)
        moved.push({ kind, id })
      }

      // Each kind has its own name and order space. Plan both partitions before writing either.
      const plans = []
      for (const [kind, table, col] of [['folder', 'folders', 'parent_id'], ['host', 'hosts', 'folder_id']]) {
        const incoming = groups[kind]
        if (!incoming.length) continue
        const siblings = db.prepare(`SELECT id, name_key, sort_order FROM ${table} WHERE ${col} IS ? AND deleted_at IS NULL ORDER BY sort_order,created_at,id`).all(parent)
          .filter(row => !selected[kind].has(row.id))
        const names = new Set(siblings.map(row => row.name_key))
        for (const node of incoming) {
          if (names.has(node.name_key)) fail('NAME_CONFLICT', kind === 'folder' ? '目标位置已有同名文件夹（不区分大小写）；请重命名或选择其他位置' : '目标位置已有同名连接（不区分大小写）；请重命名或选择其他文件夹', 409)
          names.add(node.name_key)
        }
        let index = inside ? siblings.length : siblings.findIndex(row => row.id === target.id)
        if (index < 0) invalid()
        if (position === 'after') index++
        plans.push({ table, col, rows: siblings.slice(0, index).concat(incoming, siblings.slice(index)) })
      }
      const stamp = now()
      for (const { table, col, rows } of plans) {
        const move = db.prepare(`UPDATE ${table} SET ${col}=?,sort_order=?,revision=revision+1,updated_at=? WHERE id=?`)
        const shift = db.prepare(`UPDATE ${table} SET sort_order=? WHERE id=?`)
        for (const [index, row] of rows.entries()) {
          if (row.kind) move.run(parent, index, stamp, row.id)
          else if (row.sort_order !== index) shift.run(index, row.id)
        }
      }
      return { moved, skipped }
    }, 'catalog-move-many'))
  }

  async function clearRecent() {
    return serial(async () => store._tx(() => {
      const result = db.prepare('UPDATE hosts SET last_connect_at=NULL WHERE last_connect_at IS NOT NULL').run()
      return { cleared: Number(result.changes) }
    }, 'recent-clear'))
  }

  async function storePassphrase(raw) {
    return serial(async () => {
      const id = raw?.id; if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_HOST', '主机 id 无效');
      if (!Number.isSafeInteger(raw?.baseRevision) || raw.baseRevision < 0) fail('REVISION_REQUIRED', '保存私钥口令需要提供有效的 baseRevision');
      const host = activeHost(id); if (!host) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404);
      assertRevision(host, raw.baseRevision, '主机');
      if (authKind(host) !== 'privateKey') fail('INVALID_AUTH_TYPE', '只有私钥认证的连接可以保存私钥口令');
      if (typeof raw.passphrase !== 'string' || !raw.passphrase.length || raw.passphrase.length > 8192) fail('INVALID_CREDENTIAL', '私钥口令不能为空', 422);
      return await withCredentialLease(id, async () => {
      const previous = await creds.read(id);
      try {
        await creds.write(id, 'privateKeyPassphrase', raw.passphrase);
        const saved = store._tx(() => {
          const fresh = activeHost(id); if (!fresh) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404);
          assertRevision(fresh, raw.baseRevision, '主机');
          if (authKind(fresh) !== 'privateKey') fail('INVALID_AUTH_TYPE', '主机的认证方式已更改，口令未保存');
          const stamp = now();
          const result = db.prepare('UPDATE hosts SET revision=revision+1, updated_at=? WHERE id=? AND deleted_at IS NULL AND revision=?').run(stamp, id, raw.baseRevision);
          if (Number(result.changes) !== 1) fail('REVISION_CONFLICT', '主机已被其他窗口更新；口令未保存', 409);
          return { configured: true, authType: 'privateKeyPassphrase', revision: raw.baseRevision + 1 };
        }, 'host-passphrase-saved');
        return saved;
      } catch (error) {
        try { await creds.restore(id, previous); } catch { error.compensationFailed = true; }
        throw error;
      }
      })
    })
  }
  function expandHome(file) { return file === '~' ? os.homedir() : file.startsWith('~/') || file.startsWith('~\\') ? path.join(os.homedir(), file.slice(2)) : file }
  function loadPrivateKey(file, passphrase) {
    const resolved = path.resolve(expandHome(file)); let bytes; try { const stat = fs.statSync(resolved); if (!stat.isFile()) fail('PRIVATE_KEY_UNREADABLE', '私钥路径不是普通文件，请选择私钥文件', 422); if (platform !== 'win32' && (stat.mode & 0o077) !== 0) fail('PRIVATE_KEY_PERMISSIONS', '私钥文件对其他用户可访问；请将权限收紧为仅当前用户可读（chmod 600）后重试', 422); bytes = readFile(resolved) } catch (error) { if (error instanceof ConnectionError) throw error; fail('PRIVATE_KEY_NOT_FOUND', error?.code === 'ENOENT' ? '找不到私钥文件；请检查路径，文件可能已移动或删除' : '无法读取私钥文件；请检查路径和权限后重试', 422) }
    if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes); if (bytes.length === 0 || bytes.length > 1024 * 1024) fail('INVALID_PRIVATE_KEY', '私钥文件为空或过大，不支持该格式', 422)
    let parsed; try { parsed = passphrase ? utils.parseKey(bytes, passphrase) : utils.parseKey(bytes) } catch (error) { parsed = error }
    if (parsed instanceof Error) { const message = String(parsed.message || ''); if (/no passphrase|passphrase required|encrypted/i.test(message) && (!passphrase || /no passphrase|passphrase required/i.test(message))) fail('PASSPHRASE_REQUIRED', '该私钥已加密，请输入私钥口令后重试', 422, { retryable: true }); if (/bad passphrase|integrity check failed|decrypt/i.test(message)) fail('PASSPHRASE_INVALID', '私钥口令不正确，请重试或检查所选文件', 422, { retryable: true }); fail('INVALID_PRIVATE_KEY', '私钥无法解析：不支持该格式，或文件实际是公钥/其他文本。请选择受支持的私钥文件', 422) }
    if (!parsed || typeof parsed.isPrivateKey !== 'function' || !parsed.isPrivateKey()) fail('INVALID_PRIVATE_KEY', '所选文件不是私钥（可能是公钥）；请选择私钥文件', 422)
    return { resolved, bytes, parsed }
  }
  async function probeAgent(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => k !== 'address')) fail('INVALID_AGENT_OPTIONS', 'SSH Agent 配置无效，请检查地址')
    return agentService.probe(validateAgentAddress(raw.address ?? ''))
  }
  async function resolveAuth(host, raw) {
    if (authKind(host) === 'agent') {
      const provider = readHostOptions(host.options_json).agent
      if (!provider) fail('INVALID_AGENT_OPTIONS', 'SSH Agent 配置无效，请检查地址', 422)
      if (raw.password !== undefined || raw.passphrase !== undefined) fail('INVALID_CREDENTIAL', 'SSH Agent 认证不接受密码、私钥文件或口令')
      return agentService.auth(validateAgentAddress(provider.address))
    }
    if (host.auth_type === 'password') { let password = raw.password; if (typeof password !== 'string' || !password.length) { const saved = await creds.read(host.id); if (!saved || saved.payload.authType !== 'password') fail('PASSWORD_REQUIRED', '此连接未保存密码，请输入本次登录密码', 422); password = saved.payload.secret } if (!password.length) fail('PASSWORD_REQUIRED', '请输入本次登录密码', 422); return { password } }
    let passphrase = raw.passphrase; if (typeof passphrase !== 'string' || !passphrase.length) { passphrase = undefined; if (creds.available()) { const saved = await creds.read(host.id); if (saved?.payload.authType === 'privateKeyPassphrase') passphrase = saved.payload.secret } }
    const key = loadPrivateKey(host.private_key_path, passphrase); return { privateKey: key.bytes, ...(passphrase ? { passphrase } : {}) }
  }
  function hostKeyDecision(host, raw, temporaryTrust = null, transferKey = null) {
    const presented = parseKeyBlob(raw)
    // Existing catalogue rows preserve their spelling. Temporary parsing normalizes it, so consider every equivalent address and fail closed if any known key conflicts.
    const targetAddress = host.temporary ? knownAddress(host.address) : null
    const matches = host.temporary
      ? db.prepare('SELECT address,algorithm,fingerprint FROM known_hosts WHERE port=?').all(host.port).filter(row => knownAddress(row.address) === targetAddress)
      : [db.prepare('SELECT algorithm,fingerprint FROM known_hosts WHERE address=? AND port=?').get(host.address, host.port)].filter(Boolean)
    const stored = matches.find(row => row.fingerprint !== presented.fingerprint) || matches[0]
    if (stored && stored.fingerprint !== presented.fingerprint) return { ok: false, refusal: { code: 'HOST_KEY_CHANGED', message: '主机密钥与已信任记录不同，已阻止登录；没有发送密码或私钥凭据。请核对服务器密钥来源后处理 known_hosts', status: 409, oldKey: { algorithm: stored.algorithm, fingerprint: stored.fingerprint }, newKey: presented, guidance: '这可能是服务器重装，也可能是中间人攻击。ShellDock 不会静默覆盖；请先核实服务器指纹。' } }
    if (temporaryTrust) {
      if (!temporaryTrust.verified && temporaryTrust.expiresAt <= Date.now()) return { ok:false, refusal:{ code:'HOST_KEY_CHALLENGE_EXPIRED', message:'指纹确认已过期，请重新连接并核对指纹', status:409 } }
      if (temporaryTrust.algorithm !== presented.algorithm || temporaryTrust.fingerprint !== presented.fingerprint) return { ok:false, refusal:{ code:'HOST_KEY_CHANGED', message:'服务器密钥与本次确认的指纹不同，已阻止登录；没有发送凭据', status:409, oldKey:{ algorithm:temporaryTrust.algorithm, fingerprint:temporaryTrust.fingerprint }, newKey:presented } }
      // A successful first verification pins this key to this transport, including its later rekeys.
      temporaryTrust.verified = true
      return { ok:true }
    }
    if (stored) return { ok: true }
    for (const [key, pending] of pendingHostKeys) if (pending.expiresAt <= Date.now()) pendingHostKeys.delete(key)
    const challengeId = random(); pendingHostKeys.set(challengeId, { hostId: host.id, address: host.address, port: host.port, ...(host.temporary ? { temporary:true, target:host.target, transferKey } : {}), ...presented, expiresAt: Date.now() + 10 * 60 * 1000 }); return { ok: false, refusal: { code: 'HOST_KEY_UNKNOWN', message: '首次连接此主机，请核对并明确信任指纹后才能登录；尚未发送凭据', status: 409, challengeId, ...(host.temporary ? { temporary:true } : {}), newKey: presented, guidance: host.temporary ? '请通过可信渠道核对服务器指纹；本次信任仅用于这一次连接，不写入 known_hosts。' : '请通过可信渠道核对服务器主机密钥指纹。取消不会保存信任，也不会建立连接。' } }
  }
  function trustHostKey(raw) {
    if (pendingHostKeys.get(raw?.challengeId)?.temporary) fail('HOST_KEY_CHALLENGE_INVALID', '临时连接的指纹只能随本次连接确认，不能保存到 known_hosts', 409)
    return store._tx(() => { const pending = pendingHostKeys.get(raw?.challengeId); if (!pending || pending.expiresAt < Date.now()) { if (pending) pendingHostKeys.delete(raw.challengeId); fail('HOST_KEY_CHALLENGE_EXPIRED', '指纹确认已过期，请重新连接以重新获取主机密钥', 409) } const host = activeHost(pending.hostId); if (!host || host.address !== pending.address || host.port !== pending.port) { pendingHostKeys.delete(raw.challengeId); fail('HOST_KEY_CHALLENGE_INVALID', '主机资料已变化，请重新连接并核对新的指纹', 409) } const stored = db.prepare('SELECT algorithm,fingerprint FROM known_hosts WHERE address=? AND port=?').get(pending.address, pending.port); if (stored && stored.fingerprint !== pending.fingerprint) fail('HOST_KEY_CHANGED', '主机密钥已与已信任记录不同，不能覆盖', 409); if (!stored) db.prepare('INSERT INTO known_hosts(address,port,algorithm,fingerprint,first_seen_at) VALUES(?,?,?,?,?)').run(pending.address, pending.port, pending.algorithm, pending.fingerprint, now()); pendingHostKeys.delete(raw.challengeId); return { trusted: true, address: pending.address, port: pending.port, algorithm: pending.algorithm, fingerprint: pending.fingerprint } }, 'host-key-trust')
  }
  function publicSession(s) { return { sessionId: s.sessionId, hostId: s.hostId, ...(s.temporary ? { temporary:true } : {}), ...(s.snapshot.loginCommandId ? { loginCommandId:s.snapshot.loginCommandId } : {}), title: s.title, address: s.address, port: s.port, username: s.username, connectedAt: s.connectedAt, terminal: s.snapshot.terminal, proxy: s.snapshot.proxy || { mode:'direct' }, jumps: s.snapshot.jumps || [], execEnabled: s.snapshot.execEnabled === true } }
  function terminate(client) { try { client?.end?.() } catch {} try { client?.destroy?.() } catch {} }
  function terminateChain({ keepalives, chain }) {
    for (const keepalive of keepalives) { try { keepalive?.stop?.() } catch {} }
    for (const client of [...chain].reverse()) terminate(client)
  }
  function closeSession(session, reason = 'disconnected') {
    if (!session || sessions.get(session.sessionId) !== session) return false
    sessions.delete(session.sessionId)
    emitSession({ type:'session', sessionId:session.sessionId, status:'disconnected', reason, at:now() })
    terminateChain(session)
    return true
  }
  function cancelAttempt(attempt) {
    if (attempt.cancelled) return
    attempt.cancelled = true
    attempt.controller.abort()
    terminateChain(attempt)
  }
  // Resolve the configured jump references against the catalogue read at connect time. The returned path is ordered root jump first, target last.
  function jumpChain(target) {
    const path = []; const visited = new Set([target.id]); let cursor = target
    while (true) {
      const jumpId = readHostOptions(cursor.options_json).jump.hostId; if (!jumpId) break
      if (visited.has(jumpId)) fail('JUMP_CYCLE', '跳板引用出现循环，已停止连接；没有发送凭据', 409, { field:'jumpHostId', hostId:jumpId })
      const jump = activeHost(jumpId); if (!jump) fail('JUMP_HOST_UNAVAILABLE', '配置的跳板主机不存在或已删除，请编辑此连接并重新选择跳板或改为直连', 409, { field:'jumpHostId', hostId:jumpId })
      visited.add(jumpId); path.unshift(jump); cursor = jump
    }
    return path
  }
  async function cancel(raw) {
    const attemptId = raw?.attemptId; const hostId = raw?.hostId
    if (attemptId !== undefined && (typeof attemptId !== 'string' || !UUID.test(attemptId))) fail('INVALID_ATTEMPT', '连接尝试 id 无效')
    if (!attemptId && (typeof hostId !== 'string' || !UUID.test(hostId))) fail('INVALID_ATTEMPT', '取消连接需要连接尝试 id 或主机 id')
    let cancelled = false, disconnected = false
    for (const attempt of activeAttempts) { if ((attemptId && attempt.id === attemptId) || (!attemptId && attempt.hostId === hostId)) { cancelAttempt(attempt); cancelled = true } }
    if (attemptId) for (const session of sessions.values()) { if (session.attemptId === attemptId) disconnected = closeSession(session) }
    if (attemptId && !cancelled && !disconnected) { const expiry = Date.now() + 120000; if (cancelledAttempts.size >= 256) { const oldest = cancelledAttempts.keys().next().value; cancelledAttempts.delete(oldest) } cancelledAttempts.set(attemptId, expiry) }
    return { cancelled, disconnected }
  }
  async function connect(raw) {
    if (disposed) fail('SERVICE_DISPOSED', '连接服务正在释放，不能建立新会话', 503)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_HOST', '连接请求必须是对象')
    const temporary = Object.hasOwn(raw, 'quickTarget')
    const tabKey = typeof raw.transferKey === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(raw.transferKey) ? raw.transferKey : null
    const checkVersion = !temporary && Object.hasOwn(raw, 'baseRevision')
    const baseRevision = raw.baseRevision
    let route = []
    function checkTarget(row) {
      if (temporary) return
      const current = row ?? activeHost(host.id)
      if (!current) fail('HOST_DELETED', '主机在握手期间已被删除；会话未创建', 409)
      if (checkVersion) assertCurrent(current, baseRevision, '主机已更新，请刷新后重新连接')
      for (const hop of route) {
        const live = activeHost(hop.id)
        if (!live || live.revision !== hop.revision) fail('JUMP_HOST_UNAVAILABLE', '跳板已更改或删除，请刷新后重新连接', 409, { hostId:hop.id })
      }
    }
    let host
    if (temporary) {
      const allowed = new Set(['quickTarget', 'password', 'attemptId', 'transferKey', 'challengeId'])
      if (Object.keys(raw).some(key => !allowed.has(key))) fail('INVALID_QUICK_CONNECT', '临时连接只支持目标、密码及本次连接参数，不能与已保存主机或高级选项混用')
      const parsed = parseQuickTarget(raw.quickTarget)
      if (!parsed) fail('INVALID_QUICK_TARGET', '请输入有效的 user@host:port，IPv6 地址须使用方括号')
      if (typeof raw.password !== 'string' || !raw.password.length) fail('PASSWORD_REQUIRED', '请输入本次临时连接的登录密码', 422)
      if (raw.password.length > 8192) fail('INVALID_CREDENTIAL', '登录密码不能超过 8192 个字符')
      if (raw.transferKey !== undefined && !tabKey) fail('INVALID_QUICK_CONNECT', '临时连接的传输标识无效')
      host = { ...parsed, id:null, name:parsed.target, temporary:true, auth_type:'password', private_key_path:null, options_json:JSON.stringify(validateHostOptions({ exec:{ enabled:false } })) }
    } else {
      if (Object.hasOwn(raw, 'challengeId')) fail('HOST_KEY_CHALLENGE_INVALID', '已保存主机须通过主机指纹确认接口建立信任', 409)
      const id = raw.id; if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_HOST', '主机 id 无效'); host = activeHost(id); if (!host) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404)
      checkTarget(host)
    }
    const attemptId = raw.attemptId === undefined ? random() : raw.attemptId; if (typeof attemptId !== 'string' || !UUID.test(attemptId)) fail('INVALID_ATTEMPT', '连接尝试 id 必须是 UUID')
    if (cancelledAttempts.has(attemptId)) { const expiry = cancelledAttempts.get(attemptId); cancelledAttempts.delete(attemptId); if (expiry > Date.now()) fail('CONNECT_CANCELLED', '连接已取消；未创建会话', 409) }
    let temporaryTrust = null
    if (temporary && Object.hasOwn(raw, 'challengeId')) {
      if (typeof raw.challengeId !== 'string' || !UUID.test(raw.challengeId)) fail('HOST_KEY_CHALLENGE_INVALID', '本次指纹确认标识无效', 409)
      const pending = pendingHostKeys.get(raw.challengeId)
      pendingHostKeys.delete(raw.challengeId)
      if (!pending || pending.expiresAt <= Date.now()) fail('HOST_KEY_CHALLENGE_EXPIRED', '指纹确认已过期，请重新连接以重新获取主机密钥', 409)
      if (!pending.temporary || pending.target !== host.target || pending.transferKey !== tabKey) fail('HOST_KEY_CHALLENGE_INVALID', '本次指纹确认与连接目标或会话不匹配，请重新连接并核对指纹', 409)
      temporaryTrust = pending
    }
    const controller = new AbortController()
    const attempt = { id:attemptId, hostId:host.id, chain:[], keepalives:[], cancelled:false, controller, signal:controller.signal }
    activeAttempts.add(attempt)
    let session = null
    let loss = null
    function lost(reason) {
      // A hop can fail while the next one is still authenticating or forwarding.
      if (session) return closeSession(session, reason)
      if (attempt.cancelled) return
      loss = reason === 'keepalive-timeout'
        ? new ConnectionError('SSH_TIMEOUT', 'SSH 保活超时，连接已断开；请重新连接', 504)
        : new ConnectionError('SSH_CONNECT_FAILED', 'SSH 连接已断开；请重新连接', 502)
      cancelAttempt(attempt)
    }
    try {
      route = jumpChain(host)
      const path = [...route, host]; let previous = null; let targetTerminal = null; let targetProxy = null
      for (const [index, hop] of path.entries()) {
        const isTarget = index === path.length - 1; const prefix = isTarget ? '' : `跳板“${hop.name}”：`
        if (attempt.cancelled || disposed) fail('CONNECT_CANCELLED', '连接已取消；未发送认证信息或创建会话', 409)
        let auth
        try { auth = temporary ? { password:raw.password } : await resolveAuth(hop, isTarget ? raw : {}) } catch (error) { if (isTarget) throw error; throw new ConnectionError(error.code || 'JUMP_AUTH_FAILED', prefix + error.message, error.status || 502, { ...(error.details || {}), hopId:hop.id, hopName:hop.name, stage:'resolve-auth' }) }
        if (attempt.cancelled || disposed) fail('CONNECT_CANCELLED', '连接已取消；未发送认证信息或创建会话', 409)
        checkTarget()
        const terminal = resolveTerminalOptions(hop.options_json, store.settingsSnapshot().values); const proxy = readHostOptions(hop.options_json).proxy; if (isTarget) { targetTerminal = terminal; targetProxy = proxy }
        let sock = null
        const forward = (toHost, toPort) => new Promise((resolve, reject) => {
          const abort = () => reject(attempt.signal.reason)
          attempt.signal.addEventListener('abort', abort, { once:true })
          previous.forwardOut('127.0.0.1', 0, toHost, toPort, (error, stream) => {
            attempt.signal.removeEventListener('abort', abort)
            if (attempt.cancelled) return stream?.destroy?.()
            error ? reject(error) : resolve(stream)
          })
        })
        const proxyFailure = error => {
          if (!(error instanceof ProxyTunnelError)) return new ConnectionError('PROXY_CONNECT_FAILED', `${prefix}通过独立代理建立隧道失败；请检查代理设置、目标地址和网络后重试`, 502, { stage:'proxy', ...(isTarget ? {} : { hopId:hop.id, hopName:hop.name }) })
          const kind = proxy.mode === 'http' ? 'HTTP' : 'SOCKS5'; let code = 'PROXY_CONNECT_FAILED', status = 502, why = '建立隧道失败；请检查代理设置、目标地址和网络后重试'
          if (error.code === 'PROXY_AUTH_UNSUPPORTED') { code = 'PROXY_AUTH_UNSUPPORTED'; why = '要求身份验证；当前版本尚未支持代理认证' }
          else if (error.code === 'PROXY_REJECTED') { code = 'PROXY_REJECTED'; why = error.httpStatus ? `拒绝了隧道请求（HTTP ${error.httpStatus}）；请检查代理策略或目标地址` : '拒绝了隧道请求；请检查代理策略或目标地址' }
          else if (error.code === 'PROXY_TIMEOUT' || error.code === 'PROXY_HANDSHAKE_TIMEOUT') { code = 'PROXY_TIMEOUT'; status = 504; why = '建立隧道超时；请检查代理主机、端口和网络后重试' }
          return new ConnectionError(code, `${prefix}通过 ${kind} 代理 ${proxy.host}:${proxy.port} ${why}`, status, { stage:'proxy', ...(isTarget ? {} : { hopId:hop.id, hopName:hop.name }), proxyMode:proxy.mode, reason:error.code, ...(error.httpStatus ? { httpStatus:error.httpStatus } : {}), ...(error.socksCode ? { socksCode:error.socksCode } : {}) })
        }
        if (previous && proxy.mode === 'direct') {
          try { sock = await forward(hop.address, hop.port) }
          catch (error) { throw new ConnectionError('JUMP_FORWARD_FAILED', `跳板“${path[index - 1].name}”无法转发到下一跳“${hop.name}”；未创建会话`, 502, { hopId:hop.id, hopName:hop.name, stage:'forward' }) }
        } else if (proxy.mode !== 'direct') {
          let carrier = null
          if (previous) {
            try { carrier = await forward(proxy.host, proxy.port) }
            catch (error) { throw new ConnectionError('JUMP_FORWARD_FAILED', `跳板“${path[index - 1].name}”无法转发到 ${proxy.mode === 'http' ? 'HTTP' : 'SOCKS5'} 代理 ${proxy.host}:${proxy.port}；未创建会话`, 502, { hopId:hop.id, hopName:hop.name, stage:'proxy-forward' }) }
          }
          if (attempt.cancelled || disposed) { try { carrier?.destroy?.() } catch {} fail('CONNECT_CANCELLED', '连接已取消；未发送认证信息或创建会话', 409) }
          try { sock = await proxyTunnel({ proxy, targetHost:hop.address, targetPort:hop.port, upstreamSocket:carrier, timeoutMs:Math.min(Math.max(1, Number(readyTimeout) || 15000), 10000), signal:attempt.signal }) }
          catch (error) { try { carrier?.destroy?.() } catch {} if (attempt.cancelled || disposed) fail('CONNECT_CANCELLED', '连接已取消；未发送认证信息或创建会话', 409); throw proxyFailure(error) }
        }
        if (sock && (attempt.cancelled || disposed)) { try { sock.destroy?.() } catch {} fail('CONNECT_CANCELLED', '连接已取消；未发送认证信息或创建会话', 409) }
        if (sock) {
          try { checkTarget() } catch (error) { try { sock.destroy?.() } catch {} throw error }
        }
        const client = sshClientFactory(); attempt.chain.push(client); let refusal = null; let sshError = null
        const config = { host:hop.address, port:hop.port, username:hop.username, readyTimeout, ...(sock ? { sock } : {}), hostVerifier:key => { try { const decision = hostKeyDecision(hop, key, temporaryTrust, tabKey); if (!decision.ok) refusal = decision.refusal; return decision.ok } catch { refusal = { code:'HOST_KEY_INVALID', message:'服务器返回的主机密钥无法识别，已停止连接', status:502 }; return false } }, ...auth }
        const result = await new Promise(resolve => {
          let ready = false
          const finish = () => { attempt.signal.removeEventListener('abort', finish); resolve(ready) }
          attempt.signal.addEventListener('abort', finish, { once:true })
          client.once('ready', () => { ready = true; finish() })
          client.on('error', error => { sshError = error; finish() })
          client.once('close', () => { if (ready) lost('connection-lost'); else finish() })
          try { client.connect(config) } catch (error) { sshError = error; finish() }
        })
        if (attempt.cancelled || disposed) fail('CONNECT_CANCELLED', '连接已取消；未创建会话', 409)
        if (result !== true) {
          if (refusal) throw new ConnectionError(refusal.code, prefix + refusal.message, refusal.status, { ...refusal, ...(isTarget ? {} : { hopId:hop.id, hopName:hop.name, stage:'verify-host-key' }) })
          const level = sshError?.level; const details = { ...(isTarget ? {} : { hopId:hop.id, hopName:hop.name, stage:'authenticate' }) }
          if (level === 'client-authentication') {
            const authType = authKind(hop)
            if (authType === 'agent') {
              const cause = auth.agent.signError
              throw new ConnectionError(cause?.code || 'AGENT_AUTH_FAILED', prefix + (cause?.message || '服务器未接受 SSH Agent 提供的密钥，请检查用户名、服务器授权和 Agent 设置'), 422, { ...details, authType, retryable:false })
            }
            if (authType === 'privateKey') throw new ConnectionError('SSH_AUTH_FAILED', prefix + '服务器拒绝了此私钥；请确认该用户名的公钥已获服务器授权，或更换私钥文件', 422, { ...details, authType, retryable:false })
            throw new ConnectionError('SSH_AUTH_FAILED', prefix + 'SSH 认证失败，请检查用户名或密码后重试', 422, { ...details, authType, retryable:true })
          }
          if (level === 'client-timeout' || /timed? ?out/i.test(sshError?.message || '')) throw new ConnectionError('SSH_TIMEOUT', prefix + '连接 SSH 主机超时；请检查地址、端口和网络后重试', 504, details)
          throw new ConnectionError('SSH_CONNECT_FAILED', prefix + '无法建立 SSH 连接；请检查地址、端口、网络和主机配置', 502, details)
        }
        // Keepalive is per SSH hop, on the same transport socket (including proxy transports), and independent of exec channels and monitoring.
        const keepalive = keepaliveFactory({ client, intervalMs: terminal.keepaliveSeconds * 1000, onTimeout: () => lost('keepalive-timeout') })
        attempt.keepalives.push(keepalive); keepalive?.start?.()
        if (attempt.cancelled) fail('CONNECT_CANCELLED', '连接已取消；未创建会话', 409)
        previous = client
      }
      const sessionId = random(); let connectedAt = now(); const jumps = Object.freeze(route.map(hop => Object.freeze({ hostId:hop.id, name:hop.name, address:hop.address, port:hop.port })))
      // Keep the original tab ID for fingerprint checks; scope transfer ownership to this target.
      const transferKey = temporary && tabKey ? `quick:${sha256(host.target)}:${tabKey}` : tabKey
      session = { client:previous, chain:attempt.chain, attemptId, sessionId, hostId:host.id, temporary, title:host.name, address:host.address, port:host.port, username:host.username, connectedAt, keepalives:attempt.keepalives, transferKey, snapshot:Object.freeze({ name:host.name, address:host.address, port:host.port, username:host.username, authType:authKind(host), loginCommandId:readHostOptions(host.options_json).loginCommandId, privateKeyPath:host.private_key_path, terminal:Object.freeze(targetTerminal), proxy:Object.freeze({ ...targetProxy }), jumps, execEnabled:readHostOptions(host.options_json).exec.enabled }) }
      if (!temporary) store._tx(() => {
        checkTarget()
        const latest = db.prepare('SELECT MAX(last_connect_at) AS value FROM hosts').get()?.value
        if (typeof latest === 'string' && latest >= connectedAt) { const next = Date.parse(latest); if (Number.isFinite(next)) connectedAt = new Date(next + 1).toISOString() }
        const result = db.prepare('UPDATE hosts SET last_connect_at=? WHERE id=? AND deleted_at IS NULL').run(connectedAt, host.id)
        if (Number(result.changes) !== 1) fail('HOST_DELETED', '主机在握手期间已被删除；会话未创建', 409)
      }, 'host-connected')
      session.connectedAt = connectedAt
      sessions.set(sessionId, session)
      emitSession({ type:'session', status:'connected', sessionId, hostId:session.hostId, ...(temporary ? { temporary:true } : {}), at:session.connectedAt })
      return publicSession(session)
    } catch (error) {
      if (loss) throw loss
      if (attempt.cancelled) fail('CONNECT_CANCELLED', '连接已取消；未创建会话', 409)
      cancelAttempt(attempt)
      throw error
    } finally {
      activeAttempts.delete(attempt)
    }
  }
  function requiredImportFolders(result, rows) {
    const refs = new Set()
    for (const row of rows) if (row.status === 'ready') for (const ref of row.folderRefs || []) refs.add(ref)
    return result.newFolders.filter(folder => refs.has(folder.ref))
  }
  /** Analyze a file against the live catalogue. No rows or vault entries are created by preview. */
  function analyzeImport(raw, previewOnly = true) {
    const parsed = parseImportText(raw)
    const folders = db.prepare('SELECT id,name,name_key AS nameKey,parent_id AS parentId FROM folders WHERE deleted_at IS NULL').all()
    const children = new Map(); const addChild = (parent, child) => { if (!children.has(parent)) children.set(parent, new Map()); children.get(parent).set(child.nameKey, child) }
    for (const folder of folders) addChild(folder.parentId || '', folder)
    const newFolders = []; const newCountByRef = new Map()
    const existingHosts = new Set(db.prepare('SELECT folder_id AS folderId,name_key AS nameKey FROM hosts WHERE deleted_at IS NULL').all().map(row => `${row.folderId || ''}\u0000${row.nameKey}`))
    const seenInFile = new Set(); const rows = []
    for (let index = 0; index < parsed.rows.length; index++) {
      const record = parsed.rows[index]; let input; let ref = null; let refs = []; let missing = []; let pathNames = []
      try {
        if (record.invalid) fail('INVALID_IMPORT_ROW', record.invalid)
        const f = record.fields || {}
        // Metadata only: credentials are deliberately not accepted by this importer, even when a file carries a password column.
        input = validateHost({ name:f.name ?? '', address:f.address ?? '', port:f.port ?? '', username:f.username ?? '', note:f.note ?? '', authType:readAuthType(f.authType), privateKeyPath:f.authType ? f.privateKeyPath : '', credential:{ mode:'none' }, folderId:null })
        const parts = parseFolderPath(f.folder)
        if (parts.length) {
          pathNames = parts.slice(); let parent = ''; let parentRef = null; refs = []
          for (const part of parts) {
            const key = normKey(part); let parentChildren = children.get(parent); if (!parentChildren) { parentChildren = new Map(); children.set(parent, parentChildren) }
            let node = parentChildren.get(key)
            if (!node) { const freshRef = `@new:${newFolders.length}`; node = { id:null, ref:freshRef, name:part, nameKey:key }; parentChildren.set(key, node); newFolders.push({ ref:freshRef, parentRef, name:part, nameKey:key }) }
            if (node.ref) { refs.push(node.ref); missing.push(part) }
            parent = node.id || node.ref; parentRef = parent
          }
          ref = parentRef
        }
      } catch (error) { if (!(error instanceof ConnectionError) && !(error instanceof ImportError) && !(error instanceof HostOptionsError)) throw error; rows.push({ index, line:record.line, status:'invalid', error:error.message }); continue }
      const identity = `${ref || ''}\u0000${input.nameKey}`; const existing = !ref || !ref.startsWith('@new:') ? existingHosts.has(`${ref || ''}\u0000${input.nameKey}`) : false
      if (existing) { rows.push({ index, line:record.line, status:'existing', name:input.name, folderPath:pathNames.join(' / '), error:'同级已存在同名连接；不会覆盖或重复导入' }); seenInFile.add(identity); continue }
      if (seenInFile.has(identity)) { rows.push({ index, line:record.line, status:'duplicate', name:input.name, folderPath:pathNames.join(' / '), error:'文件内前面的行已使用同一文件夹中的同名连接' }); continue }
      seenInFile.add(identity)
      rows.push({ index, line:record.line, status:'ready', name:input.name, address:input.address, port:input.port, username:input.username, note:input.note, authType:input.authType, privateKeyPath:input.privateKeyPath, folderPath:pathNames.join(' / '), newFolderNames:missing, input, folderRef:ref || null, folderRefs:refs })
    }
    const needed = requiredImportFolders({ newFolders }, rows)
    const counts = { total:rows.length, ready:0, existing:0, duplicate:0, invalid:0, newFolders:needed.length }
    for (const row of rows) counts[row.status]++
    const warnings = []
    if (parsed.secretColumnCount) warnings.push('检测到密码、口令或私钥内容列：已全部丢弃，不预览、不写凭据服务、不落入 SQLite。导入后请在认证分区单独配置凭据。')
    if (parsed.ignoredColumnCount) warnings.push('文件含未识别的列或字段：已忽略，不写入存档。')
    warnings.push('导入只创建新连接和缺失的文件夹；已有同名连接保留原样。私有跳板、代理、隧道与执行偏好不会随文件导入。')
    return { parsed, rows, counts, warnings, newFolders }
  }
  async function previewImport(raw) {
    return serial(async () => {
      const result = store._tx(() => analyzeImport(raw, true), 'import-preview')
      return { format:result.parsed.format, rows:result.rows.map(({ index, line, status, name, address, port, username, note, authType, privateKeyPath, folderPath, newFolderNames, error }) => ({ index, line, status, ...(name !== undefined ? { name } : {}), ...(address !== undefined ? { address, port, username, note, authType, privateKeyPath:privateKeyPath || null, folderPath, newFolderNames } : {}), ...(error ? { error } : {}) })), counts:result.counts, warnings:result.warnings }
    })
  }
  async function commitImport(raw) {
    if (!Array.isArray(raw?.selected) || !raw.selected.length) fail('IMPORT_EMPTY_SELECTION', '请至少选择一条可导入的连接', 400)
    if (raw.selected.length > MAX_IMPORT_ROWS || raw.selected.some(index => !Number.isSafeInteger(index) || index < 0)) fail('INVALID_IMPORT_SELECTION', 'selected 必须是文件内的行序号', 400)
    if (new Set(raw.selected).size !== raw.selected.length) fail('INVALID_IMPORT_SELECTION', 'selected 不能包含重复行序号', 400)
    return serial(async () => store._tx(() => {
      const result = analyzeImport(raw, false); const byIndex = new Map(result.rows.map(row => [row.index, row])); const selected = raw.selected
      const unavailable = selected.filter(index => byIndex.get(index)?.status !== 'ready')
      if (unavailable.length) fail('IMPORT_SELECTION_STALE', '所选行已变化或不可导入；请重新预览后再确认', 409, { indexes:unavailable, counts:result.counts })
      const selectedRows = selected.map(index => byIndex.get(index))
      const stamp = now(); const ids = new Map(); const createdFolders = []; const imported = []
      // Only ancestors of selected ready rows are created; previews and unselected rows never leave folders behind.
      for (const folder of requiredImportFolders(result, selectedRows)) { const id = random(); if (typeof id !== 'string' || !UUID.test(id)) throw new Error('invalid id generator'); const parentId = folder.parentRef ? (folder.parentRef.startsWith('@new:') ? ids.get(folder.parentRef) : folder.parentRef) : null; if (parentId === undefined || (parentId !== null && !activeFolder(parentId))) fail('IMPORT_FOLDER_CONFLICT', '导入所需文件夹已变化；请重新预览', 409)
        db.prepare('INSERT INTO folders(id,name,name_key,parent_id,sort_order,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)').run(id, folder.name, folder.nameKey, parentId, nextOrder('folder', parentId), stamp, stamp); ids.set(folder.ref, id); createdFolders.push({ id, name:folder.name, parentId })
      }
      for (const index of selected) { const row = result.rows.find(candidate => candidate.index === index); const input = row.input; const targetId = random(); if (typeof targetId !== 'string' || !UUID.test(targetId)) throw new Error('invalid id generator'); const folderId = row.folderRef ? (row.folderRef.startsWith('@new:') ? ids.get(row.folderRef) : row.folderRef) : null; if (folderId === undefined || (folderId !== null && !activeFolder(folderId))) fail('IMPORT_FOLDER_CONFLICT', '导入所需文件夹已变化；请重新预览', 409)
        if (nameTaken('host', input.nameKey, folderId)) fail('IMPORT_SELECTION_STALE', '所选连接的同级名称已存在；请重新预览后再确认', 409, { indexes:[index] })
        db.prepare('INSERT INTO hosts(id,name,name_key,address,port,username,note,folder_id,sort_order,auth_type,private_key_path,options_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)').run(targetId, input.name, input.nameKey, input.address, input.port, input.username, input.note, folderId, nextOrder('host', folderId), input.authType, input.privateKeyPath, JSON.stringify(input.options), stamp, stamp)
        imported.push({ index, id:targetId, name:input.name, folderId })
      }
      const counts = { ...result.counts, imported:imported.length, skipped:result.rows.length - imported.length }
      return { importedCount:imported.length, createdFolders, imported, counts, credentialsImported:false }
    }, 'import-commit'))
  }
  async function disconnect(raw) { return { disconnected:closeSession(sessions.get(raw?.sessionId)) } }
  async function dispose() {
    disposed = true
    for (const attempt of activeAttempts) cancelAttempt(attempt)
    activeAttempts.clear(); pendingHostKeys.clear(); cancelledAttempts.clear()
    sessionListeners.clear()
    for (const session of sessions.values()) closeSession(session)
  }
  return { probeAgent, previewDelete: recycle.previewDelete, deleteHost: serialized(recycle.deleteHost),
    restoreHost: serialized(recycle.restoreHost), purgeHost: serialized(recycle.purgeHost), cloneHost: serialized(clone.cloneHost),
    bootstrap, saveFolder, deleteFolder, saveHost, moveNode, moveNodes, trustHostKey, storePassphrase, clearRecent, previewImport, commitImport, connect, cancel, disconnect, dispose, listKnownHosts, getSessions: () => [...sessions.values()].map(publicSession), getSessionClient: sessionId => sessions.get(sessionId)?.client || null, getSessionHostId: sessionId => sessions.get(sessionId)?.hostId || null, getTransferOwner: sessionId => sessions.get(sessionId)?.transferKey || null, getTransferConnection: ownerKey => { if (!ownerKey) return null; const match = [...sessions.values()].filter(session => session.transferKey === ownerKey).at(-1); return match ? { sessionId: match.sessionId, client: match.client } : null }, isExecEnabled: sessionId => sessions.get(sessionId)?.snapshot.execEnabled === true, onSessionEvent: listener => { sessionListeners.add(listener); return () => sessionListeners.delete(listener) }, getCredentialStatus: async () => ({ available: await creds.probe() }), validateHost, loadPrivateKey }
}
export const connectionInternals = { parseKeyBlob, UUID }
