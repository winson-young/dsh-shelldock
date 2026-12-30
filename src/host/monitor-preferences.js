import { MONITOR_SECTIONS } from '../shared/monitor-sections.js'

const META_KEY = 'monitor_preferences'
const MAX_STORED_BYTES = 4096
const defaults = () => ({ revision: 0, visible: Object.fromEntries(MONITOR_SECTIONS.map(section => [section, true])) })
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
class MonitorPreferencesError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code }
}
const fail = (status, code, message) => { throw new MonitorPreferencesError(status, code, message) }

/** This meta document is local UI state, independent of settings, hosts and remote sync. */
export function createMonitorPreferencesService(store) {
  const guarded = fn => {
    try { store.assertOpen(); return fn() } catch (error) {
      if (error instanceof MonitorPreferencesError) throw error
      if (error?.code === 'STORE_CLOSED') fail(503, 'STORE_CLOSED', 'SQLite 存档已关闭')
      if ([5, 6].includes(error?.errcode & 0xff) || error?.code === 'STORE_BUSY') fail(503, 'STORE_BUSY', '本地存档正忙，请稍后重试；本次修改未提交')
      // SQLite errors can contain malformed stored values or trigger text; never expose them.
      fail(500, 'MONITOR_PREFERENCES_FAILED', '监控显示偏好操作失败；请重新载入核对当前状态')
    }
  }
  function snapshot() {
    // Read bounded bytes: SQLite TEXT conversion must not conceal a trailing NUL.
    const row = store.db.prepare('SELECT CASE WHEN length(CAST(value AS BLOB))<=? THEN CAST(value AS BLOB) END AS bytes FROM meta WHERE key=?').get(MAX_STORED_BYTES, META_KEY)
    try {
      if (!(row?.bytes instanceof Uint8Array)) return defaults()
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(row.bytes))
      if (!exactKeys(value, ['revision', 'visible']) || !Number.isSafeInteger(value.revision) || value.revision < 0 ||
          !exactKeys(value.visible, MONITOR_SECTIONS) || MONITOR_SECTIONS.some(section => typeof value.visible[section] !== 'boolean')) return defaults()
      return { revision: value.revision, visible: Object.fromEntries(MONITOR_SECTIONS.map(section => [section, value.visible[section]])) }
    } catch { return defaults() }
  }
  function save(body) {
    return guarded(() => {
      if (!exactKeys(body, ['section', 'visible']) || !MONITOR_SECTIONS.includes(body.section) || typeof body.visible !== 'boolean') {
        fail(400, 'INVALID_MONITOR_PREFERENCES', '监控显示偏好必须指定有效分区和布尔显隐值')
      }
      return store._tx(() => {
        // Obtain the latest document only after BEGIN IMMEDIATE. No stale window snapshot
        // can overwrite another field, and concurrent writers serialize in SQLite.
        const current = snapshot()
        const next = { revision: current.revision + 1, visible: { ...current.visible, [body.section]: body.visible } }
        if (!Number.isSafeInteger(next.revision)) fail(500, 'MONITOR_PREFERENCES_FAILED', '监控显示偏好操作失败；请重新载入核对当前状态')
        const serialized = JSON.stringify(next)
        store._setMeta(META_KEY, serialized)
        // Detect trigger mutation or a failed write before committing or acknowledging success.
        if (JSON.stringify(snapshot()) !== serialized) fail(500, 'MONITOR_PREFERENCES_FAILED', '监控显示偏好操作失败；请重新载入核对当前状态')
        return next
      }, 'monitor-preferences-save')
    })
  }
  return { read: () => guarded(snapshot), save }
}
