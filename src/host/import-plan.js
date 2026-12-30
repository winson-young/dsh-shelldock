import { createHmac, randomBytes } from 'node:crypto'
import { parseFolderPath, readAuthType, ImportError } from './connection-import.js'
import { parseBatch } from './import-batch.js'
import { ROW_LIMIT } from './import-source.js'
import { serializeHostOptions } from './host-options.js'

const at = (folder, name) => JSON.stringify([folder || null, name])
const stale = () => { throw new ImportError('IMPORT_SELECTION_STALE', '所选行已变化或不可导入；请重新预览后再确认', 409) }

function attachJumps(rows, existing, normKey) {
  const aliases = new Map(), links = new Map()
  function register(name, target) {
    const key = normKey(name)
    const prior = aliases.get(key)
    if (!aliases.has(key)) aliases.set(key, target)
    else if (!prior || prior.jumpId !== target?.jumpId || prior.jumpIndex !== target?.jumpIndex) aliases.set(key, null)
  }
  for (const host of existing) register(host.name, { jumpId:host.id, jumpRevision:host.revision })
  for (const row of rows) {
    if (row.status === 'ready') register(row.name, { jumpIndex:row.index })
    else if (row.aliasTarget) register(row.name, row.aliasTarget)
    else if (row.name) register(row.name, null)
  }
  for (const row of rows) if (row.status === 'ready' && row.jumpAlias) {
    const link = aliases.get(normKey(row.jumpAlias))
    if (link) { Object.assign(row, link); if (link.jumpIndex != null) links.set(row.index, link.jumpIndex) }
  }
  // A cycle is not a usable configuration. Keep the hosts but omit all edges of that cycle.
  const done = new Set()
  for (const start of links.keys()) {
    const chain = new Set()
    let next = start
    while (links.has(next) && !done.has(next) && !chain.has(next)) { chain.add(next); next = links.get(next) }
    if (chain.has(next)) {
      let current = next
      do { delete rows[current].jumpIndex; current = links.get(current) } while (current !== next)
    }
    for (const id of chain) done.add(id)
  }
}

function requiredFolders(folders, rows) {
  const refs = new Set()
  for (const row of rows) if (row.status === 'ready') for (const ref of row.folderRefs) refs.add(ref)
  return folders.filter(folder => refs.has(folder.ref))
}

export function createImportService({ db, store, creds, validateHost, random, now, UUID, normKey, fail, nextOrder, knownAddress }) {
  const endpoint = ({address,port,username}) => JSON.stringify([knownAddress(address), port, username])
  // Bind the preview to source bytes, options, and resolved catalogue targets without storing upload data.
  const signingKey = randomBytes(32)
  function analyze(batch) {
    const {parsed, passwords, legacy, fallback} = batch
    const folders = new Map(), pending = []
    for (const f of db.prepare('SELECT id,name_key AS key,parent_id AS parent FROM folders WHERE deleted_at IS NULL').all()) folders.set(at(f.parent, f.key), f.id)
    const existing = db.prepare('SELECT id,revision,name,name_key AS key,folder_id AS folder,address,port,username FROM hosts WHERE deleted_at IS NULL').all()
    const names = new Set(existing.map(h => at(h.folder, h.key)))
    const seenNames = new Set(), seenEndpoints = new Set(), endpoints = new Map()
    for (const host of existing) {
      const key = endpoint(host)
      endpoints.set(key, endpoints.has(key) ? null : host)
    }
    const rows = parsed.rows.map((record, index) => {
      const row = {index, line:record.line, source:record.source}
      if (record.skip) return {...row, status:'skipped', error:record.skip}
      if (record.invalid) return {...row, status:'invalid', error:record.invalid}
      try {
        const f = record.fields
        const authType = readAuthType(f.authType)
        if (!['password','privateKey'].includes(authType)) fail('INVALID_AUTH_TYPE', '无法识别会话认证方式；请手动配置')
        const needsKey = !legacy && authType === 'privateKey'
        const username = f.username?.trim() || fallback || ''
        if (!username && !legacy) fail('INVALID_HOST', '缺少用户名，请填写默认用户名后重新预览')
        const input = validateHost({ name:f.name, address:f.address, port:f.port, username, note:f.note ?? '', authType,
          privateKeyPath:needsKey ? '' : f.privateKeyPath, options:{exec:{enabled:f.execEnabled !== false}}, credential:{mode:'none'} }, {pendingKey:needsKey})
        const parts = parseFolderPath(f.folder)
        let parent = null
        const missing = [], refs = []
        for (const name of parts) {
          const nameKey = normKey(name), key = at(parent, nameKey)
          if (!folders.has(key)) {
            const ref = '@new:' + pending.length
            pending.push({ref, parent, name, nameKey}); folders.set(key, ref)
          }
          parent = folders.get(key)
          if (parent.startsWith('@new:')) { refs.push(parent); missing.push(name) }
        }
        const key = at(parent, input.nameKey), target = endpoint(input)
        Object.assign(row, { name:input.name, address:input.address, port:input.port, username, folderPath:parts.join(' / ') })
        if (endpoints.has(target)) {
          const host = endpoints.get(target)
          return { ...row, status:'existing', error:'已有相同地址、端口和用户名的连接', aliasTarget:host && { jumpId:host.id, jumpRevision:host.revision } }
        }
        if (names.has(key)) return {...row, status:'existing', error:'同级已存在同名连接；不会覆盖或重复导入'}
        if (seenEndpoints.has(target)) return {...row, status:'duplicate', error:'文件内前面的行已使用相同地址、端口和用户名'}
        if (seenNames.has(key)) return {...row, status:'duplicate', error:'文件内前面的行已使用同一文件夹中的同名连接'}
        const secret = passwords.get(record)
        if (secret && secret.length > 8192) fail('INVALID_CREDENTIAL', '密码超过凭据服务的长度上限')
        const pathHint = needsKey && f.privateKeyPath || null
        if (pathHint && (pathHint.length > 2048 || /-----BEGIN|[\p{Cc}\p{Bidi_Control}]/u.test(pathHint))) fail('INVALID_IMPORT_ROW', '私钥列只能填写文件路径，不能填写私钥内容')
        seenNames.add(key); seenEndpoints.add(target)
        return { ...row, status:'ready', note:input.note, authType, privateKeyPath:pathHint || input.privateKeyPath || null,
          needsKey, hasPassword:Boolean(secret), execEnabled:input.options.exec.enabled, jumpAlias:record.jumpAlias, warnings:record.warnings,
          newFolderNames:missing, input, folderRef:parent, folderRefs:refs }
      } catch (error) {
        if (!(error instanceof ImportError) && error.name !== 'ConnectionError') throw error
        return { ...row, status:'invalid', error:error.message }
      }
    })
    if (parsed.format === 'openssh') attachJumps(rows, existing, normKey)
    const newFolders = requiredFolders(pending, rows)
    const counts = { total:rows.length, ready:0, existing:0, duplicate:0, invalid:0, newFolders:newFolders.length }
    for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1
    const warnings = [...(parsed.warnings || [])]
    if (parsed.secretColumnCount && parsed.format !== 'table') warnings.push('检测到密码、口令或私钥内容列：已全部丢弃，不预览、不写凭据服务、不落入 SQLite。导入后请在认证分区单独配置凭据。')
    if (parsed.ignoredColumnCount) warnings.push('文件含未识别的列或字段：已忽略，不写入存档。')
    if (legacy) warnings.push('导入只创建新连接和缺失的文件夹；已有同名连接保留原样。私有跳板、代理、隧道与执行偏好不会随文件导入。')
    const view = { format:parsed.format, counts, warnings, rows:rows.map(({ input, folderRef, folderRefs, aliasTarget, jumpRevision, ...visible }) => visible) }
    const token = legacy ? undefined : createHmac('sha256', signingKey).update(batch.digest).update(JSON.stringify(rows)).digest('hex')
    return { view, rows, newFolders, token }
  }

  function parse(raw) {
    const batch = parseBatch(raw)
    if (!batch.legacy) batch.digest = createHmac('sha256', signingKey)
      .update(JSON.stringify([raw.source, raw.entry, raw.defaultUsername, raw.defaultConfig, raw.files])).digest()
    return batch
  }
  function previewImport(raw) {
    const batch = parse(raw)
    const {view, token} = store._tx(() => analyze(batch), 'import-preview')
    return { ...view, ...(token && { token }) }
  }
  function checked(batch, raw) {
    const plan = analyze(batch)
    if (!batch.legacy && plan.token !== raw.token) stale()
    const selected = new Set(raw.selected)
    const rows = plan.rows.filter(row => selected.has(row.index) && row.status === 'ready')
    if (rows.length !== selected.size) stale()
    return { ...plan, selected:rows }
  }
  function newId() {
    const id = random()
    if (typeof id !== 'string' || !UUID.test(id)) throw new Error('invalid id generator')
    return id
  }
  function publish(plan, ids, saved) {
    const stamp = now(), createdFolders = [], imported = [], orders = new Map()
    const folderInsert = db.prepare('INSERT INTO folders(id,name,name_key,parent_id,sort_order,revision,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)')
    const insert = db.prepare(`INSERT INTO hosts(id,name,name_key,address,port,username,note,folder_id,sort_order,auth_type,private_key_path,options_json,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`)
    function order(kind, parentId) {
      const key = kind + ':' + parentId
      const value = orders.get(key) ?? nextOrder(kind, parentId)
      orders.set(key, value + 1)
      return value
    }
    for (const folder of requiredFolders(plan.newFolders, plan.selected)) {
      const id = newId(), parentId = ids.get(folder.parent) || folder.parent
      folderInsert.run(id, folder.name, folder.nameKey, parentId, order('folder', parentId), stamp, stamp)
      ids.set(folder.ref, id); createdFolders.push({ id, name:folder.name, parentId })
    }
    for (const row of plan.selected) {
      const {input, index, folderRef} = row, id = ids.get(index), folderId = ids.get(folderRef) || folderRef
      const jump = row.jumpId || ids.get(row.jumpIndex) || null
      input.options.jump.hostId = jump
      insert.run(id, input.name, input.nameKey, input.address, input.port, input.username, input.note, folderId, order('host', folderId),
        input.authType, input.privateKeyPath, serializeHostOptions(input.options), stamp, stamp)
      imported.push({index, id, name:input.name, folderId, needsKey:row.needsKey, jumpConfigured:Boolean(jump)})
    }
    const counts = { ...plan.view.counts, imported:imported.length, skipped:plan.rows.length - imported.length,
      failed:plan.view.counts.invalid, needsKey:imported.filter(item => item.needsKey).length, credentials:saved }
    return { importedCount:imported.length, createdFolders, imported, counts, credentialsImported:saved > 0 }
  }
  async function commitImport(raw) {
    if (!Array.isArray(raw?.selected) || !raw.selected.length) fail('IMPORT_EMPTY_SELECTION', '请至少选择一条可导入的连接', 400)
    if (raw.selected.length > ROW_LIMIT || raw.selected.some(i => !Number.isSafeInteger(i) || i < 0)) fail('INVALID_IMPORT_SELECTION', 'selected 必须是文件内的行序号', 400)
    if (new Set(raw.selected).size !== raw.selected.length) fail('INVALID_IMPORT_SELECTION', 'selected 不能包含重复行序号', 400)
    const batch = parse(raw)
    const plan = store._tx(() => checked(batch, raw), 'import-check')
    const ids = new Map(plan.selected.map(row => [row.index, newId()]))
    const written = []
    try {
      if (raw.savePasswords === true && batch.parsed.format === 'table') {
        // New UUIDs are unpublished until SQL commits. Never write a pre-existing slot.
        for (const row of plan.selected) {
          const secret = batch.passwords.get(batch.parsed.rows[row.index])
          if (!secret || row.authType !== 'password') continue
          const id = ids.get(row.index)
          if (db.prepare('SELECT 1 FROM hosts WHERE id=?').get(id) || await creds.read(id)) stale()
          written.push(id)
          await creds.write(id, 'password', secret)
          const saved = await creds.read(id)
          if (saved?.payload.authType !== 'password' || saved.payload.secret !== secret) fail('CREDENTIAL_STORE_FAILED', '凭据未能保存，导入已取消', 503)
        }
      }
      // Other windows may have changed the catalogue while we awaited the vault.
      return store._tx(() => publish(checked(batch, raw), ids, written.length), 'import-commit')
    } catch (error) {
      let failed = false
      for (const id of written.reverse()) {
        try { await creds.remove(id); if (await creds.read(id)) failed = true } catch { failed = true }
      }
      if (failed) fail('CREDENTIAL_COMPENSATION_FAILED', '导入失败，部分新凭据可能未清除，请检查凭据服务', 503)
      throw error
    }
  }
  return { previewImport, commitImport }
}
