/** Authenticated named HTTP resource for the ShellDock UI. IO happens outside SQLite transactions. */
import { ShellDockStorageError, SCHEMA_VERSION } from './storage.js'

const PREFIX = '/shelldock/api'
const MAX_JSON = 256 * 1024
const MAX_ARCHIVE = 16 * 1024 * 1024
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
function send(res, status, payload) { if (res.destroyed || res.writableEnded) return; const body = JSON.stringify(payload); res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(body) }); res.end(body) }
function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) { reject(Object.assign(new Error('Content-Type 必须是 application/json'), { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' })); req.resume(); return }
    const chunks = []; let total = 0; let done = false
    const fail = error => { if (done) return; done = true; reject(error); req.resume() }
    req.on('data', chunk => { if (done) return; total += chunk.length; if (total > maxBytes) { fail(Object.assign(new Error('请求正文超过上限'), { status: 413, code: 'PAYLOAD_TOO_LARGE' })); return } chunks.push(chunk) })
    req.on('end', () => { if (done) return; done = true; try { const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 根必须是对象'); resolve(parsed) } catch (error) { reject(Object.assign(new Error('JSON 正文无效'), { status: 400, code: 'INVALID_JSON' })) } })
    req.on('error', () => fail(Object.assign(new Error('请求读取中断'), { status: 400, code: 'REQUEST_ABORTED' }))); req.on('aborted', () => fail(Object.assign(new Error('请求已中断'), { status: 400, code: 'REQUEST_ABORTED' })))
  })
}
function errorInfo(error) {
  if (error?.status) return { status: error.status, code: error.code || 'REQUEST_ERROR', message: error.message }
  if (error instanceof ShellDockStorageError) {
    const status = error.code === 'REVISION_CONFLICT' || error.code === 'ARCHIVE_KIND_CONFLICT' ? 409
      : error.code === 'ARCHIVE_NOT_FOUND' || error.code === 'BACKUP_NOT_FOUND' ? 404
      : ['INVALID_LAYOUT', 'INVALID_VALUE', 'INVALID_PATCH', 'EMPTY_PATCH', 'INVALID_ARCHIVE'].includes(error.code) ? 400
      : error.code === 'ARCHIVE_CORRUPT' ? 422
      : ['STORE_CLOSED', 'STORE_BUSY'].includes(error.code) ? 503 : 500
    return { status, code: error.code, message: error.message }
  }
  if (error?.code === 'INVALID_VALUE' || error?.code === 'UNKNOWN_SETTING' || error?.code === 'INVALID_PATCH' || error?.code === 'EMPTY_PATCH') return { status: 400, code: error.code, message: error.message }
  if ([5, 6].includes(error?.errcode & 0xff)) return { status: 503, code: 'STORE_BUSY', message: '本地存档正忙，请稍后重试；本次修改未提交' }
  return { status: 500, code: 'INTERNAL_ERROR', message: '本地存档操作失败；请重新载入核对当前状态' }
}
const isRevision = value => Number.isSafeInteger(value) && value >= 0
function decodeArchiveBase64(raw) {
  if (typeof raw !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) throw Object.assign(new Error('dataBase64 必须是规范的 Base64 文本'), { status: 400, code: 'INVALID_BASE64' })
  return Buffer.from(raw, 'base64')
}

export function createApiHandler({ store, maxArchiveBytes = MAX_ARCHIVE, logger = null }) {
  return async function shelldockApi(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://shelldock.local'); let route = url.pathname.slice(PREFIX.length) || '/'; if (!route.startsWith('/')) route = '/' + route
      if (req.method === 'GET') {
        if (route === '/health') return send(res, 200, { ok: true, service: 'shelldock', schemaVersion: SCHEMA_VERSION, ready: !store.closed })
        if (route === '/bootstrap') return send(res, 200, { ok: true, schemaVersion: SCHEMA_VERSION, settings: store.settingsSnapshot(), layout: store.layoutSnapshot(), archives: store.listArchives(), backups: store.listBackups() })
        if (route === '/archive') {
          const id = url.searchParams.get('id'); if (!id) return send(res, 400, { ok: false, error: { code: 'MISSING_ID', message: '缺少存档 id' } }); const rawVersion = url.searchParams.get('version');
          if (rawVersion !== null && !/^[1-9][0-9]{0,15}$/.test(rawVersion)) return send(res, 400, { ok: false, error: { code: 'INVALID_VERSION', message: 'version 必须是正整数' } })
          const found = store.readArchive(id, rawVersion === null ? undefined : Number(rawVersion)); return send(res, 200, { ok: true, id: found.id, version: found.version, sha256: found.sha256, state: found.state, dataBase64: found.data.toString('base64') })
        }
        return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的 ShellDock 接口' } })
      }
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 与 POST' } })
      if (route === '/settings') { const body = await readJson(req, MAX_JSON); if (!isRevision(body.baseRevision)) return send(res, 400, { ok: false, error: { code: 'INVALID_REVISION', message: 'baseRevision 必须是非负整数' } }); return send(res, 200, { ok: true, settings: store.saveSettings(body.values, body.baseRevision) }) }
      if (route === '/layout') { const body = await readJson(req, MAX_JSON); if (!isRevision(body.baseRevision)) return send(res, 400, { ok: false, error: { code: 'INVALID_REVISION', message: 'baseRevision 必须是非负整数' } }); return send(res, 200, { ok: true, layout: store.saveLayout(body.layout, body.baseRevision) }) }
      if (route === '/archive') { const body = await readJson(req, Math.ceil(maxArchiveBytes * 4 / 3) + 65536); const data = decodeArchiveBase64(body.dataBase64); if (data.length > maxArchiveBytes) return send(res, 413, { ok: false, error: { code: 'ARCHIVE_TOO_LARGE', message: '存档正文超过上限' } }); return send(res, 201, { ok: true, archive: store.storeArchive({ id: body.id, kind: body.kind, title: body.title, data, state: body.state }) }) }
      if (route === '/archive/prune') { const body = await readJson(req, MAX_JSON); if (body.id !== undefined && (typeof body.id !== 'string' || !body.id)) return send(res, 400, { ok: false, error: { code: 'INVALID_ARCHIVE', message: 'id 必须是非空字符串或省略' } }); const result = store.pruneSyncedArchives(body.id); let compact = null, maintenanceError = null; try { compact = store.compact() } catch (error) { maintenanceError = { code: 'COMPACT_FAILED', message: '清理已提交，但空间回收未完成；稍后可重试' }; logger?.warn?.(`shelldock compact: ${error?.stack || error}`) } return send(res, 200, { ok: true, result, compact, ...(maintenanceError ? { maintenanceError } : {}) }) }
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的 ShellDock 接口' } })
    } catch (error) { const info = errorInfo(error); if (info.status >= 500) logger?.warn?.(`shelldock api: ${error?.stack || error}`); send(res, info.status, { ok: false, error: { code: info.code, message: info.message } }) }
  }
}
export const SHELLDOCK_API_PREFIX = PREFIX
