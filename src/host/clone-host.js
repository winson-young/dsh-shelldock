import { serializeHostOptions } from './host-options.js'

// The root and every jump receive independent host IDs. Never accept destination
// credentials, addresses or routing from the caller of this operation.
export function createCloneService({ db, store, creds, now, random, withCredentialLease, activeHost,
  assertRevision, assertFolderUsable, nameTaken, nextOrder, hostSelect, hostPublic, fail, UUID, normKey, readHostOptions }) {
  const invalid = () => fail('INVALID_CLONE', '复制连接参数无效，请重新选择连接')
  const changed = () => fail('REVISION_CONFLICT', '复制范围已变化，请重新核对连接和跳板', 409)
  const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(key => keys.includes(key))

  function snapshot(raw) {
    if (!only(raw, ['id', 'baseRevision', 'sources', 'copyCredentials']) || typeof raw.id !== 'string' || !UUID.test(raw.id) ||
      (raw.copyCredentials !== undefined && typeof raw.copyCredentials !== 'boolean')) invalid()
    const chain = [], seen = new Set()
    for (let id = raw.id; id;) {
      if (seen.has(id)) fail('JUMP_CYCLE', '已有跳板配置出现循环，请先修复链上的主机', 409)
      seen.add(id)
      const row = activeHost(id)
      if (!row) {
        if (!chain.length) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404)
        fail('JUMP_HOST_UNAVAILABLE', '跳板链中的主机不存在或已删除，请重新配置跳板', 409, { hostId: id })
      }
      if (!chain.length) assertRevision(row, raw.baseRevision, '主机')
      assertFolderUsable(row.folder_id)
      const options = readHostOptions(row.options_json)
      chain.push({ row, options })
      id = options.jump.hostId
    }
    // A root revision alone does not authorize copying a newly added jump's secret.
    if (raw.sources !== undefined || (raw.copyCredentials && chain.length > 1)) {
      if (!Array.isArray(raw.sources) || raw.sources.length !== chain.length) changed()
      for (const [i, { row }] of chain.entries()) {
        const entry = raw.sources[i]
        if (!only(entry, ['id', 'baseRevision']) || entry.id !== row.id || entry.baseRevision !== row.revision) changed()
      }
    }
    const reserved = new Set()
    const exists = db.prepare('SELECT 1 FROM hosts WHERE id=? COLLATE NOCASE')
    for (const item of chain) {
      const id = random()
      if (typeof id !== 'string' || !UUID.test(id) || reserved.has(id.toLowerCase()) || exists.get(id)) throw new Error('invalid id generator')
      item.id = id.toLowerCase()
      reserved.add(item.id)
    }
    return chain
  }

  function checkSources(chain) {
    for (const { row } of chain) {
      const current = activeHost(row.id)
      if (!current || current.revision !== row.revision) changed()
      assertFolderUsable(row.folder_id)
    }
  }

  function copyName(row) {
    for (let number = 1; ; number++) {
      const suffix = number === 1 ? ' 副本' : ' 副本 ' + number
      // The editor's length limit is in UTF-16 units. Don't split a surrogate pair.
      const name = row.name.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix
      if (!nameTaken('host', normKey(name), row.folder_id)) return name
    }
  }

  function publish(chain) {
    return store._tx(() => {
      checkSources(chain)
      const last = db.prepare('SELECT MAX(created_at) AS stamp FROM hosts').get().stamp
      let time = Math.max(Date.parse(now()), (Date.parse(last) || 0) + 1)
      const insert = db.prepare(`INSERT INTO hosts(id,name,name_key,address,port,username,note,folder_id,sort_order,auth_type,
        private_key_path,options_json,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`)
      const copies = chain.map(({ row, id, options, configured }, i) => {
        const name = copyName(row)
        const stamp = new Date(time++).toISOString()
        const clonedOptions = { ...options, jump: { hostId: chain[i + 1]?.id ?? null } }
        // A copy may be repurposed for another environment. Auto-run is opt-in per host.
        delete clonedOptions.loginCommandId
        insert.run(id, name, normKey(name), row.address, row.port, row.username, row.note, row.folder_id,
          nextOrder('host', row.folder_id), row.auth_type, row.private_key_path, serializeHostOptions(clonedOptions), stamp, stamp)
        return { sourceId: row.id, id, name, configured: Boolean(configured) }
      })
      const host = hostPublic(db.prepare(hostSelect + ' WHERE id=?').get(copies[0].id))
      host.configured = copies[0].configured
      host.credential = { configured: host.configured, authType: host.configured ? chain[0].authType : null }
      return { host, copies }
    }, 'host-clone')
  }

  async function copyWithCredentials(chain) {
    checkSources(chain)
    const written = []
    try {
      for (const item of chain) {
        const { row, id } = item
        if (row.auth_type === 'privateKey' && row.private_key_path == null) continue
        if (await creds.read(id)) fail('CREDENTIAL_CONFLICT', '副本凭据位置已占用，请重新复制', 409)
        const record = await creds.read(row.id)
        if (!record) continue
        const kind = row.auth_type === 'password' ? 'password' : 'privateKeyPassphrase'
        if (record.payload.authType !== kind) fail('CREDENTIAL_RECORD_INVALID', '已保存的凭据记录格式无效，请在连接编辑器中替换或清除', 422)
        // The provider can report failure *after* persisting a record.
        written.push(id)
        await creds.write(id, kind, record.payload.secret)
        const saved = await creds.read(id)
        if (saved?.payload.authType !== kind || saved.payload.secret !== record.payload.secret) fail('CREDENTIAL_STORE_FAILED', 'DSH 凭据服务写入失败；连接配置未保存', 503)
        item.authType = kind
        item.configured = true
      }
      return publish(chain)
    } catch (error) {
      let failed = false
      for (const id of written.reverse()) {
        try { await creds.remove(id); if (await creds.read(id)) failed = true } catch { failed = true }
      }
      if (failed) fail('CREDENTIAL_COMPENSATION_FAILED', '复制失败，部分副本凭据可能未清除，请检查凭据服务', 503, { compensationFailed: true })
      throw error
    }
  }

  async function cloneHost(raw) {
    const chain = snapshot(raw)
    if (!raw.copyCredentials) return publish(chain)
    // Concurrent chains can share a jump. Always acquire leases in the same order.
    const ids = chain.flatMap(({ row, id }) => [row.id, id]).sort()
    const lock = i => i === ids.length ? copyWithCredentials(chain) : withCredentialLease(ids[i], () => lock(i + 1))
    return lock(0)
  }
  return { cloneHost }
}
