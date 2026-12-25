import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { createApiHandler, SHELLDOCK_API_PREFIX } from '../src/host/api.js'

async function setup(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-transfer-routes-'))
  const store = openShellDockStore({ dataDir: dir })
  const handler = createApiHandler({ store, logger: { warn() {} }, ...options })
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => { handler.dispose(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections() }); store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return { store, base: 'http://127.0.0.1:' + server.address().port + SHELLDOCK_API_PREFIX }
}

async function exchange(base, method, route, { body, contentType } = {}) {
  const headers = contentType ? { 'Content-Type': contentType } : {}
  const response = await fetch(base + route, { method, headers, body })
  return { status: response.status, data: await response.json() }
}

test('04.4 transfer HTTP: conflict preflight, raw staging, commit and abort are reachable; PUT stays restricted to raw staging', async t => {
  const events = []
  const transfers = {
    async previewConflicts(body) { events.push(['preview', body]); return { direction: 'upload', remoteDir: body.remoteDir, conflicts: [{ path: '同名.txt', action: 'replace' }], hasConflicts: true } },
    createUploadStage(body) { events.push(['create-stage', body]); return { id: 'stage-route-1', sessionId: body.sessionId, remoteDir: body.remoteDir, manifest: body.manifest, uploaded: [] } },
    async writeStageFile(stageId, relativePath, stream) { const chunks = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk)); const bytes = Buffer.concat(chunks); events.push(['write-stage', stageId, relativePath, bytes]); return { stage: { id: stageId, uploaded: [relativePath] }, path: relativePath, size: bytes.length } },
    commitUploadStage(id, options) { events.push(['commit', id, options]); return [{ id: 'transfer-route-1', state: 'queued', conflictPolicy: options.conflictPolicy }] },
    abortUploadStage(id) { events.push(['abort', id]); return { aborted: true, stageId: id } },
  }
  const { base, store } = await setup(t, { transfers })
  const manifest = [{ path: '同名.txt', kind: 'file', size: 7 }, { path: '新文件.txt', kind: 'file', size: 11 }]
  const preview = await exchange(base, 'POST', '/transfers/conflicts', { body: JSON.stringify({ sessionId: 's1', direction: 'upload', remoteDir: '/work', manifest }), contentType: 'application/json' })
  assert.equal(preview.status, 200)
  assert.equal(preview.data.ok, true)
  assert.equal(preview.data.hasConflicts, true)
  assert.equal(preview.data.conflicts[0].path, '同名.txt')
  assert.deepEqual(events[0], ['preview', { sessionId: 's1', direction: 'upload', remoteDir: '/work', manifest }])
  assert.equal((await exchange(base, 'GET', '/transfers/conflicts')).status, 405)

  const created = await exchange(base, 'POST', '/transfers/upload-stage', { body: JSON.stringify({ sessionId: 's1', remoteDir: '/work', manifest, conflictPolicy: 'skip' }), contentType: 'application/json' })
  assert.equal(created.status, 201)
  assert.equal(created.data.stage.id, 'stage-route-1')
  const stageRoute = '/transfers/upload-stage/file?stageId=stage-route-1&path=' + encodeURIComponent('新文件.txt')
  assert.equal((await exchange(base, 'PUT', stageRoute, { body: 'MUST-NOT-STAGE', contentType: 'text/plain' })).status, 415)
  assert.equal(events.filter(event => event[0] === 'write-stage').length, 0)
  const raw = Buffer.from([0, 1, 2, 255, 128, 65, 66, 67, 10, 13, 0, 42])
  const staged = await exchange(base, 'PUT', stageRoute, { body: raw, contentType: 'application/octet-stream' })
  assert.equal(staged.status, 200)
  assert.equal(staged.data.ok, true)
  assert.equal(staged.data.path, '新文件.txt')
  assert.equal(staged.data.size, raw.length)
  const written = events.filter(event => event[0] === 'write-stage')
  assert.equal(written.length, 1)
  assert.equal(written[0][1], 'stage-route-1')
  assert.equal(written[0][2], '新文件.txt')
  assert.deepEqual(written[0][3], raw)

  const committed = await exchange(base, 'POST', '/transfers/upload-stage/commit', { body: JSON.stringify({ stageId: 'stage-route-1', conflictPolicy: 'skip' }), contentType: 'application/json' })
  assert.equal(committed.status, 200)
  assert.equal(committed.data.transfer.id, 'transfer-route-1')
  assert.deepEqual(events.at(-1), ['commit', 'stage-route-1', { conflictPolicy: 'skip' }])
  const aborted = await exchange(base, 'POST', '/transfers/upload-stage/abort', { body: JSON.stringify({ stageId: 'stage-route-2' }), contentType: 'application/json' })
  assert.equal(aborted.status, 200)
  assert.equal(aborted.data.aborted, true)
  assert.deepEqual(events.at(-1), ['abort', 'stage-route-2'])

  // A PUT must never fall through to the ordinary settings POST handler or any other write endpoint.
  const before = store.settingsSnapshot()
  const forbidden = await exchange(base, 'PUT', '/settings', { body: JSON.stringify({ baseRevision: before.revision, values: { 'terminal.copyOnSelect': true } }), contentType: 'application/json' })
  assert.equal(forbidden.status, 405)
  assert.equal(forbidden.data.error.code, 'METHOD_NOT_ALLOWED')
  assert.deepEqual(store.settingsSnapshot(), before)
  const unknownPut = await exchange(base, 'PUT', '/hosts/disconnect', { body: JSON.stringify({ sessionId: 's1' }), contentType: 'application/json' })
  assert.equal(unknownPut.status, 405)
  assert.equal(unknownPut.data.error.code, 'METHOD_NOT_ALLOWED')
})
