/** Authenticated named HTTP resource for ShellDock. Secret values are only accepted by POST and never returned. */
import { ShellDockStorageError, SCHEMA_VERSION } from './storage.js'
import { createConnectionService } from './connections.js'
import { listTerminalThemes } from './terminal-themes.js'
import { createHistoryService } from './history.js'
import { createCommandSender } from './command-send.js'
import { createCommandLibraryService, COMMAND_LIBRARY_BODY_BYTES, COMMAND_DRAFT_BODY_BYTES } from './command-library.js'
import { createMonitorPreferencesService } from './monitor-preferences.js'
import { listLocalFiles, listLocalPrograms, programLocations } from './local-files.js'
import { createCompletionService } from './completion.js'
import { execRemote, handleRemoteApi } from './api-remote.js'
import { handleStorageApi } from './api-storage.js'
import { createExternalEditorService } from './external-editor.js'
import { createManagedWorkspace } from './managed-workspace.js'
const PREFIX = '/shelldock/api'
const MAX_JSON = 256 * 1024
const MAX_ARCHIVE = 16 * 1024 * 1024
// Base64 expands the 10 MiB source budget. Allow bounded room for relative paths and selection.
const MAX_IMPORT_BODY = 24 * 1024 * 1024
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
function send(res, status, payload) { if (res.destroyed || res.writableEnded) return; const body = JSON.stringify(payload); res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(body) }); res.end(body) }
function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) { reject(Object.assign(new Error('Content-Type 必须是 application/json'), { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE' })); req.resume(); return }
    const chunks = []; let total = 0; let done = false
    const fail = error => { if (done) return; done = true; reject(error); req.resume() }
    req.on('data', chunk => { if (done) return; total += chunk.length; if (total > maxBytes) { fail(Object.assign(new Error('请求正文超过上限'), { status: 413, code: 'PAYLOAD_TOO_LARGE' })); return } chunks.push(chunk) })
    req.on('end', () => { if (done) return; done = true; try { const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 根必须是对象'); resolve(parsed) } catch { reject(Object.assign(new Error('JSON 正文无效'), { status: 400, code: 'INVALID_JSON' })) } })
    req.on('error', () => fail(Object.assign(new Error('请求读取中断'), { status: 400, code: 'REQUEST_ABORTED' }))); req.on('aborted', () => fail(Object.assign(new Error('请求已中断'), { status: 400, code: 'REQUEST_ABORTED' })))
  })
}
function errorInfo(error) {
  if (error?.status) return { status: error.status, code: error.code || 'REQUEST_ERROR', message: error.message, details: error.details }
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
  return { status: 500, code: 'INTERNAL_ERROR', message: '本地操作失败；请重新载入核对当前状态' }
}
const isRevision = value => Number.isSafeInteger(value) && value >= 0
function decodeArchiveBase64(raw) {
  if (typeof raw !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) throw Object.assign(new Error('dataBase64 必须是规范的 Base64 文本'), { status: 400, code: 'INVALID_BASE64' })
  return Buffer.from(raw, 'base64')
}

export function createApiHandler({ store, maxArchiveBytes = MAX_ARCHIVE, logger = null, connections = null, getCredentials = null, terminal = null, transfers = null, monitor = null, editor = null, workspace = null, workspaceRoot = null, openLocal = undefined }) {
  const catalog = connections || createConnectionService({ store, getCredentials })
  const history = createHistoryService(store, catalog)
  const sendCommands = createCommandSender({ connections: catalog, terminal, history })
  const commands = createCommandLibraryService(store)
  const monitorPreferences = createMonitorPreferencesService(store)
  // The managed workspace is host-local application data. Supplying editor/workspace stays
  // an explicit injection point for isolated tests; production defaults to durable copies.
  // Protocol-only tests may inject unrelated services without a SQLite store.
  // A supplied store is never silently downgraded if it cannot back the private workspace.
  const managedWorkspace = workspace || (editor ? null : store ? createManagedWorkspace({ store, ...(workspaceRoot ? { root: workspaceRoot } : {}) }) : null)
  // The external editor service reads editor.program / editor.arguments at every
  // open, so no settings push is needed here; tests may inject a service of their own.
  const editorService = editor || createExternalEditorService({ connections: catalog, getSettings: () => store.settingsSnapshot().values, logger, workspace: managedWorkspace })
  if (transfers?.setPerformance && store?.settingsSnapshot) transfers.setPerformance(store.settingsSnapshot().values)
  const listeners = new Set(); let eventSequence = 0
  const pendingExec = new Set()
  const complete = createCompletionService(catalog, (client, command, sessionId) =>
    execRemote(client, command, { sessionId, pendingExec, timeoutMs: 5000, maxBytes: 2 * 1024 * 1024 }))
  const publish = (type, payload) => {
    const frame = `event: ${type}\ndata: ${JSON.stringify({ seq: ++eventSequence, ...payload })}\n\n`
    for (const client of listeners) {
      try { if (!client.destroyed && !client.writableEnded) client.write(frame) } catch { listeners.delete(client) }
    }
  }
  const publishCatalog = () => publish('catalog', { at: new Date().toISOString() })
  const clearSession = (sessionId, reason = 'session-closed') => {
    if (typeof sessionId !== 'string' || !sessionId) return
    for (const job of pendingExec) if (job.sessionId === sessionId) job.cancel()
    try { monitor?.clearSession?.(sessionId) } catch {}
    try { terminal?.closeSession?.(sessionId, reason) } catch {}
    try { transfers?.cancelSession?.(sessionId, 'session-closed') } catch {}
  }
  const unsubscribeSessions = catalog.onSessionEvent?.(event => {
    if (event.status === 'disconnected') {
      clearSession(event.sessionId, event.reason === 'disconnected' ? 'session-closed' : event.reason)
    }
    publish('session', event)
  })
  let closing = null
  const closeEvents = () => {
    if (closing) return closing
    unsubscribeSessions?.()
    for (const job of pendingExec) job.cancel()
    let editorClosed
    try { editorClosed = editorService?.dispose?.() } catch { /* best effort on shutdown */ }
    for (const client of listeners) { try { client.end() } catch {} }
    listeners.clear()
    closing = Promise.resolve(editorClosed).catch(() => logger?.warn?.('external editor: final save check failed'))
    return closing
  }
  const openEvents = (req, res) => {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity' }); res.flushHeaders?.(); res.write('retry: 1500\n: shelldock catalog events\n\n')
    listeners.add(res)
    const heartbeat = setInterval(() => { try { if (!res.destroyed && !res.writableEnded) res.write(': heartbeat\n\n') } catch { cleanup() } }, 15000); heartbeat.unref?.()
    const cleanup = () => { clearInterval(heartbeat); listeners.delete(res); req.removeListener('close', cleanup); res.removeListener('close', cleanup) }
    res.on('error', cleanup); req.on('close', cleanup); res.on('close', cleanup)
  }
  const shelldockApi = async function (req, res) {
    try {
      const url = new URL(req.url || '/', 'http://shelldock.local'); let route = url.pathname.slice(PREFIX.length) || '/'; if (!route.startsWith('/')) route = '/' + route
      if (req.method === 'GET' && route === '/health') return send(res, 200, { ok: true, service: 'shelldock', schemaVersion: SCHEMA_VERSION, ready: !closing && !store.closed })
      if (closing) return send(res, 503, { ok: false, error: { code: 'SERVICE_CLOSING', message: 'ShellDock 正在关闭。' } })
      if (route === '/events') { if (req.method !== 'GET') return send(res, 405, { ok:false, error:{ code:'METHOD_NOT_ALLOWED', message:'事件流仅支持 GET' } }); openEvents(req, res); return }
      if (req.method === 'GET') {
        if (route === '/monitor/preferences') return send(res, 200, { ok: true, preferences: monitorPreferences.read() })
        if (route === '/commands/library') return send(res, 200, { ok: true, library: commands.readLibrary() })
        if (route === '/commands/draft') return send(res, 200, { ok: true, draft: commands.readDraft() })
        if (route === '/terminal-themes') return send(res, 200, { ok: true, themes: await listTerminalThemes(store.dir) })
        if (route === '/bootstrap') return send(res, 200, { ok: true, schemaVersion: SCHEMA_VERSION, settings: store.settingsSnapshot(), layout: store.layoutSnapshot(), archives: store.listArchives(), backups: store.listBackups(), ...(await catalog.bootstrap(url.searchParams.get('includeDeleted') === '1')) })
        if (route === '/catalog') return send(res, 200, { ok: true, ...(await catalog.bootstrap(url.searchParams.get('includeDeleted') === '1')) })
        if (route === '/sessions') {
          const sessions = catalog.getSessions()
          const result = { ok: true, sessions }
          if (url.searchParams.get('activity') === '1') {
            // Piggyback on the existing session heartbeat; never send editor contents or local paths.
            const attention = editorService.attention?.() || new Set()
            result.activity = { ...transfers?.activity?.(), attention: sessions.map(s => s.sessionId).filter(id => attention.has(id)) }
          }
          return send(res, 200, result)
        }
        if (route === '/known-hosts') return send(res, 200, { ok: true, knownHosts: catalog.listKnownHosts() })
        if (route === '/local-files') return send(res, 200, { ok: true, ...listLocalFiles(url.searchParams.get('directory')) })
        if (route === '/local-program-locations') return send(res, 200, { ok: true, ...await programLocations() })
        if (route === '/local-programs') return send(res, 200, { ok: true, ...listLocalPrograms(url.searchParams.get('directory')) })
        if (route === '/credentials/status') return send(res, 200, { ok: true, ...(await catalog.getCredentialStatus()) })
        if (route === '/archive') {
          const id = url.searchParams.get('id'); if (!id) return send(res, 400, { ok: false, error: { code: 'MISSING_ID', message: '缺少存档 id' } }); const rawVersion = url.searchParams.get('version');
          if (rawVersion !== null && !/^[1-9][0-9]{0,15}$/.test(rawVersion)) return send(res, 400, { ok: false, error: { code: 'INVALID_VERSION', message: 'version 必须是正整数' } })
          const found = store.readArchive(id, rawVersion === null ? undefined : Number(rawVersion)); return send(res, 200, { ok: true, id: found.id, version: found.version, sha256: found.sha256, state: found.state, dataBase64: found.data.toString('base64') })
        }
        if (await handleStorageApi({ req, res, route, url, method: req.method, send, readJson, logger, store })) return
        if (await handleRemoteApi({ req, res, route, url, method: req.method, send, readJson, logger, connections: catalog, terminal, transfers, monitor, editor: editorService, pendingExec, ...(openLocal ? { openLocal } : {}) })) return
        return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的 ShellDock 接口' } })
      }
      if (req.method === 'PUT') {
        // The only write accepted by PUT is the raw octet-stream upload staging endpoint; never expose POST handlers to PUT.
        if (await handleRemoteApi({ req, res, route, url, method: req.method, send, readJson, logger, connections: catalog, terminal, transfers, monitor, editor: editorService, pendingExec, ...(openLocal ? { openLocal } : {}) })) return
        return send(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅传输暂存文件接口支持 PUT' } })
      }
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 与 POST' } })
      if (route === '/monitor/preferences') return send(res, 200, { ok: true, preferences: monitorPreferences.save(await readJson(req, MAX_JSON)) })
      if (route === '/commands/library') return send(res, 200, { ok: true, library: commands.saveLibrary(await readJson(req, COMMAND_LIBRARY_BODY_BYTES)) })
      if (route === '/commands/draft') return send(res, 200, { ok: true, draft: commands.saveDraft(await readJson(req, COMMAND_DRAFT_BODY_BYTES)) })
      if (route === '/commands/send') return send(res, 200, sendCommands(await readJson(req, MAX_JSON)))
      if (route === '/completion') return send(res, 200, { ok: true, ...await complete(await readJson(req, 64 * 1024)) })
      if (route.startsWith('/history/')) return send(res, 200, { ok: true, ...await history(route.slice('/history/'.length), await readJson(req, MAX_JSON)) })
      if (route === '/settings') { const body = await readJson(req, MAX_JSON); if (!isRevision(body.baseRevision)) return send(res, 400, { ok: false, error: { code: 'INVALID_REVISION', message: 'baseRevision 必须是非负整数' } }); const saved = store.saveSettings(body.values, body.baseRevision); transfers?.setPerformance?.(saved.values); if (transfers && typeof transfers.setConcurrency === 'function') { try { transfers.setConcurrency(saved.values['transfer.concurrent']) } catch {} } if (transfers && typeof transfers.setDownloadPreferences === 'function') { try { transfers.setDownloadPreferences({ directory: saved.values['transfer.downloadDirectory'], askDownloadLocation: saved.values['transfer.askDownloadLocation'] }) } catch {} } return send(res, 200, { ok: true, settings: saved }) }
      if (route === '/layout') { const body = await readJson(req, MAX_JSON); if (!isRevision(body.baseRevision)) return send(res, 400, { ok: false, error: { code: 'INVALID_REVISION', message: 'baseRevision 必须是非负整数' } }); return send(res, 200, { ok: true, layout: store.saveLayout(body.layout, body.baseRevision) }) }
      if (route === '/archive') { const body = await readJson(req, Math.ceil(maxArchiveBytes * 4 / 3) + 65536); const data = decodeArchiveBase64(body.dataBase64); if (data.length > maxArchiveBytes) return send(res, 413, { ok: false, error: { code: 'ARCHIVE_TOO_LARGE', message: '存档正文超过上限' } }); return send(res, 201, { ok: true, archive: store.storeArchive({ id: body.id, kind: body.kind, title: body.title, data, state: body.state }) }) }
      if (route === '/archive/prune') { const body = await readJson(req, MAX_JSON); if (body.id !== undefined && (typeof body.id !== 'string' || !body.id)) return send(res, 400, { ok: false, error: { code: 'INVALID_ARCHIVE', message: 'id 必须是非空字符串或省略' } }); const result = store.pruneSyncedArchives(body.id); let compact = null, maintenanceError = null; try { compact = store.compact() } catch (error) { maintenanceError = { code: 'COMPACT_FAILED', message: '清理已提交，但空间回收未完成；稍后可重试' }; logger?.warn?.(`shelldock compact: ${error?.stack || error}`) } return send(res, 200, { ok: true, result, compact, ...(maintenanceError ? { maintenanceError } : {}) }) }
      if (route === '/folders/save') { const folder = await catalog.saveFolder(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, folder }); publishCatalog(); return }
      if (route === '/folders/delete') { const result = await catalog.deleteFolder(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, result }); publishCatalog(); return }
      if (route === '/hosts/agent-keys') return send(res, 200, { ok:true, ...(await catalog.probeAgent(await readJson(req, 8192))) })
      if (route === '/hosts/save') { const host = await catalog.saveHost(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, host }); publishCatalog(); return }
      if (route === '/hosts/monitor-interfaces') { const host = await catalog.saveMonitorInterfaces(await readJson(req, 8192)); send(res, 200, { ok: true, host }); publishCatalog(); return }
      if (route === '/hosts/preview-delete') return send(res, 200, { ok:true, ...(await catalog.previewDelete(await readJson(req, MAX_JSON))) })
      if (route === '/hosts/delete') { const result = await catalog.deleteHost(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, result }); publishCatalog(); return }
      if (route === '/hosts/clone') { const result = await catalog.cloneHost(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, result }); publishCatalog(); return }
      if (route === '/hosts/restore') { const result = await catalog.restoreHost(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, result }); publishCatalog(); return }
      if (route === '/hosts/purge') { const result = await catalog.purgeHost(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, result }); publishCatalog(); return }
      if (route === '/hosts/passphrase') { const credential = await catalog.storePassphrase(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, credential }); publishCatalog(); return }
      if (route === '/hosts/clear-recent') { await readJson(req, MAX_JSON); const result = await catalog.clearRecent(); send(res, 200, { ok: true, ...result }); publishCatalog(); return }
      if (route === '/imports/preview') { const result = await catalog.previewImport(await readJson(req, MAX_IMPORT_BODY)); send(res, 200, { ok: true, ...result }); return }
      if (route === '/imports/commit') { const result = await catalog.commitImport(await readJson(req, MAX_IMPORT_BODY)); send(res, 200, { ok: true, result }); if (result.importedCount > 0) publishCatalog(); return }
      if (route === '/catalog/move') { const node = await catalog.moveNode(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, node }); publishCatalog(); return }
      if (route === '/catalog/move-many') { const result = await catalog.moveNodes(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, ...result }); publishCatalog(); return }
      if (route === '/known-hosts/trust') return send(res, 200, { ok: true, result: await catalog.trustHostKey(await readJson(req, MAX_JSON)) })
      if (route === '/hosts/connect') { const session = await catalog.connect(await readJson(req, MAX_JSON)); send(res, 200, { ok: true, session }); if (!session.temporary) publishCatalog(); return }
      if (route === '/hosts/cancel') return send(res, 200, { ok: true, ...(await catalog.cancel(await readJson(req, MAX_JSON))) })
      if (route === '/hosts/disconnect') {
        const body = await readJson(req, MAX_JSON)
        const result = await catalog.disconnect(body)
        if (!catalog.onSessionEvent && result.disconnected) clearSession(body.sessionId)
        return send(res, 200, { ok: true, ...result })
      }
      if (await handleRemoteApi({ req, res, route, url, method: req.method, send, readJson, logger, connections: catalog, terminal, transfers, monitor, editor: editorService, pendingExec, ...(openLocal ? { openLocal } : {}) })) return
      if (await handleStorageApi({ req, res, route, url, method: req.method, send, readJson, logger, store })) return
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的 ShellDock 接口' } })
    } catch (error) { const info = errorInfo(error); if (info.status >= 500) logger?.warn?.(`shelldock api: ${error?.stack || error}`); send(res, info.status, { ok: false, error: { code: info.code, message: info.message, ...(info.details ? { details: info.details } : {}) } }) }
  }
  shelldockApi.dispose = closeEvents
  return shelldockApi
}
export const SHELLDOCK_API_PREFIX = PREFIX
