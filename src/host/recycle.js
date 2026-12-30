/** The catalogue owns the serial queue. Keep the vault outside SQLite transactions. */
export function createRecycleService({ db, store, creds, now, withCredentialLease, activeFolder, assertRevision,
  nameTaken, nextOrder, hostSelect, hostPublic, fail, UUID, normKey, text, readHostOptions }) {
  function target(raw, deleted) {
    const id = raw?.id
    if (typeof id !== 'string' || !UUID.test(id)) fail('INVALID_HOST', '主机 id 无效')
    const row = db.prepare('SELECT id,name,revision,folder_id,deleted_at FROM hosts WHERE id=?').get(id)
    if (!row || (deleted === false && row.deleted_at)) fail('HOST_NOT_FOUND', '主机不存在或已删除', 404)
    if (deleted && !row.deleted_at) fail('HOST_NOT_DELETED', '请先将连接移入回收站', 409)
    assertRevision(row, raw.baseRevision, '主机')
    return row
  }

  // Reverse the active jump graph once, then walk outwards. A deleted intermediate
  // node already breaks the route; its old references no longer count as active.
  function dependents(id) {
    const children = new Map()
    for (const row of db.prepare('SELECT id,name,revision,options_json FROM hosts WHERE deleted_at IS NULL ORDER BY rowid').iterate()) {
      const parent = readHostOptions(row.options_json).jump.hostId
      if (!parent) continue
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push({ id: row.id, name: row.name, revision: row.revision })
    }
    const found = []
    const seen = new Set([id])
    for (const parent of seen) {
      for (const child of children.get(parent) || []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        found.push(child)
      }
    }
    return found
  }

  async function previewDelete(raw) {
    return store._tx(() => {
      const row = target(raw)
      return { id: row.id, name: row.name, revision: row.revision, deletedAt: row.deleted_at, dependents: dependents(row.id) }
    }, 'host-delete-preview')
  }

  function checkedTarget(raw, deleted) {
    const row = target(raw, deleted)
    const current = dependents(row.id)
    const expected = raw.dependents === undefined ? [] : raw.dependents
    const byId = new Map()
    if (Array.isArray(expected)) for (const entry of expected) byId.set(entry?.id, entry)
    if (!Array.isArray(expected) || expected.length !== current.length || !current.every(host => {
      const entry = byId.get(host.id)
      return entry?.revision === host.revision && entry.name === host.name
    })) fail('JUMP_DEPENDENCIES_CHANGED', '跳板依赖需要重新核对，请刷新后再次确认', 409, { dependents: current })
    return row
  }

  function deleteHost(raw) {
    return store._tx(() => {
      const { id, revision } = checkedTarget(raw, false)
      const stamp = now()
      db.prepare('UPDATE hosts SET deleted_at=?,updated_at=?,revision=revision+1 WHERE id=?').run(stamp, stamp, id)
      return { id, deletedAt: stamp, revision: revision + 1 }
    }, 'host-delete')
  }

  function restoreHost(raw) {
    const { id } = target(raw, true)
    return withCredentialLease(id, () => store._tx(() => {
      const row = target(raw, true)
      const name = raw.name === undefined ? row.name : text(raw.name, '名称', { required: true, max: 120 })
      const key = normKey(name)
      const parent = row.folder_id && activeFolder(row.folder_id) ? row.folder_id : null
      if (nameTaken('host', key, parent)) fail('NAME_CONFLICT', '同级连接名称不能重复（不区分大小写）', 409)
      db.prepare(`UPDATE hosts SET name=?,name_key=?,folder_id=?,sort_order=?,deleted_at=NULL,updated_at=?,revision=revision+1
        WHERE id=?`).run(name, key, parent, nextOrder('host', parent), now(), id)
      return hostPublic(db.prepare(hostSelect + ' WHERE id=?').get(id))
    }, 'host-restore'))
  }

  async function purgeHost(raw) {
    if (raw?.confirmed !== true) fail('PURGE_CONFIRMATION_REQUIRED', '彻底删除需要明确确认，未删除连接或凭据', 409)
    const { id } = target(raw, true)
    return withCredentialLease(id, async () => {
      store._tx(() => checkedTarget(raw, true), 'host-purge-check')
      // Fail closed if the vault cannot tell us whether a credential exists. An
      // acknowledged delete alone is insufficient; require an empty read-back.
      const previous = await creds.read(id)
      try {
        if (previous) {
          await creds.remove(id)
          if (await creds.read(id)) fail('CREDENTIAL_STORE_FAILED', '凭据未成功清除，连接仍在回收站', 503)
        }
        return store._tx(() => {
          checkedTarget(raw, true)
          db.prepare('DELETE FROM hosts WHERE id=?').run(id)
          return { id, purged: true }
        }, 'host-purge')
      } catch (error) {
        // A vault failure can also mean a lost acknowledgement. Do not overwrite
        // a record still present, but replace a removed secret on SQL rollback.
        if (previous) {
          try {
            let current
            try { current = await creds.read(id) } catch { /* still attempt compensation under the lease */ }
            if (!current) {
              await creds.restore(id, previous)
              current = await creds.read(id)
            }
            if (current?.payload.authType !== previous.payload.authType || current.payload.secret !== previous.payload.secret) throw error
          } catch {
            fail('CREDENTIAL_COMPENSATION_FAILED', '彻底删除未完成，无法确认凭据是否已恢复，请检查凭据服务', 503)
          }
        }
        throw error
      }
    })
  }

  return { previewDelete, deleteHost, restoreHost, purgeHost }
}
