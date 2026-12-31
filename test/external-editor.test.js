import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { FakeSftp } from './fixtures/editor-sftp.js'
import { readDirectory } from '../src/host/directory-list.js'
import {
  createExternalEditorService, parseEditorArguments, EDITOR_MAX_BYTES, EDITOR_POLL_MS, EDITOR_SETTLE_MS,
  EDITOR_ACTIONS, EDITOR_STATES, EDITOR_TEMP_PREFIX, securePrivateDirectory,
} from '../src/host/external-editor.js'
import { launchExternalEditor, createEditableCopy } from '../src/host/external-editor-probe.js'
import { createLocalSaveMonitor } from '../src/host/local-save-watcher.js'
import { TRANSFER_CHUNK_BYTES, replaceRemoteFile } from '../src/host/transfer-kernel.js'
import { openShellDockStore } from '../src/host/storage.js'
import { createManagedWorkspace } from '../src/host/managed-workspace.js'
import { WORKSPACE_MARKER } from '../src/host/managed-workspace.js'


/** LINK-02 integration helpers: a real SQLite store + managed workspace behind the real editor service. */
const WS_HOST_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const WS_HOST_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const remoteClient = sftp => ({ destroyed: false, sftp: callback => queueMicrotask(() => callback(null, sftp.channel())) })
async function managedSetup(t, { sftp = new FakeSftp(), beforeService = null, ...options } = {}) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-link02-editor-'))
  const store = openShellDockStore({ dataDir: path.join(base, 'data') })
  const root = path.join(base, 'managed-workspace')
  const workspace = createManagedWorkspace({ store, root })
  if (beforeService) await beforeService({ workspace, base, root, store })
  const env = await setup(t, { sftp, workspace, ...options })
  const hosts = new Map([['S1', WS_HOST_A]])
  env.connections.getSessionHostId = sessionId => hosts.get(sessionId) || null
  env.addRemoteSession = (sessionId, hostId, otherSftp, transferKey = null) => {
    hosts.set(sessionId, hostId)
    env.connections.sessions.set(sessionId, { transferKey, client: remoteClient(otherSftp) })
  }
  t.after(async () => { store.close(); await fsp.rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 40 }) })
  return { ...env, workspace, store, root, hosts }
}

test('LINK-02 service: two saved connection identities keep same remote path isolated; another tab of the same identity reuses its managed copy', async t => {
  const sftpA = new FakeSftp().dir('/remote').put('/remote/note.txt', 'CONTENT-A-private\n')
  const sftpB = new FakeSftp().dir('/remote').put('/remote/note.txt', 'CONTENT-B-private\n')
  const env = await managedSetup(t, { sftp: sftpA })
  const { service, workspace, connections, store, launches } = env
  env.addRemoteSession('S2', WS_HOST_B, sftpB, 'tab-B')
  const first = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const second = await service.open({ sessionId: 'S2', path: '/remote/note.txt' })
  assert.equal(first.reused, false); assert.equal(second.reused, false); assert.equal(launches.length, 2)
  assert.notEqual(first.session.localPath, second.session.localPath)
  assert.notEqual(first.session.directory, second.session.directory)
  assert.ok(first.session.localPath.startsWith(path.join(workspace.root, 'connections', WS_HOST_A) + path.sep))
  assert.ok(second.session.localPath.startsWith(path.join(workspace.root, 'connections', WS_HOST_B) + path.sep))
  assert.equal(await fsp.readFile(first.session.localPath, 'utf8'), 'CONTENT-A-private\n')
  assert.equal(await fsp.readFile(second.session.localPath, 'utf8'), 'CONTENT-B-private\n')
  assert.notEqual(first.session.baseline.sha256, second.session.baseline.sha256)
  assert.equal(sftpA.value('/remote/note.txt').toString(), 'CONTENT-A-private\n'); assert.equal(sftpB.value('/remote/note.txt').toString(), 'CONTENT-B-private\n')
  const mapA = await workspace.inspect(WS_HOST_A, '/remote/note.txt'); const mapB = await workspace.inspect(WS_HOST_B, '/remote/note.txt')
  assert.notEqual(mapA.id, mapB.id); assert.notEqual(mapA.localRelativePath, mapB.localRelativePath)
  assert.equal(mapA.copyState, 'copy_present'); assert.equal(mapB.copyState, 'copy_present')
  assert.equal(mapA.baseline.sha256, first.session.baseline.sha256); assert.equal(mapB.baseline.sha256, second.session.baseline.sha256)
  const persisted = JSON.stringify(store.db.prepare('SELECT * FROM workspace_mappings').all())
  assert.equal(persisted.includes('CONTENT-A-private') || persisted.includes('CONTENT-B-private'), false, 'mapping rows never store file contents or credentials')
  assert.deepEqual(store.db.prepare('SELECT connection_id, canonical_path, copy_state FROM workspace_mappings ORDER BY connection_id').all().map(row => ({ ...row })), [
    { connection_id: WS_HOST_A, canonical_path: '/remote/note.txt', copy_state: 'copy_present' },
    { connection_id: WS_HOST_B, canonical_path: '/remote/note.txt', copy_state: 'copy_present' },
  ])

  // Saving from either identity must upload only to its own remote target and advance only its own baseline.
  const savedA = Buffer.from('LOCAL-A-only-saved\n'); const savedB = Buffer.from('LOCAL-B-only-saved\n')
  await fsp.writeFile(first.session.localPath, savedA); await fsp.writeFile(second.session.localPath, savedB)
  const uploadedA = await until(async () => { const item = service.list({ sessionId: 'S1' })[0]; return item?.state === 'uploaded' && item.baseline.sha256 === sha256(savedA) ? item : null }, 'A managed save uploads')
  const uploadedB = await until(async () => { const item = service.list({ sessionId: 'S2' })[0]; return item?.state === 'uploaded' && item.baseline.sha256 === sha256(savedB) ? item : null }, 'B managed save uploads')
  assert.equal(uploadedA.lastUpload.verified, true); assert.equal(uploadedB.lastUpload.verified, true)
  assert.deepEqual(sftpA.value('/remote/note.txt'), savedA, 'A saves only to A target'); assert.deepEqual(sftpB.value('/remote/note.txt'), savedB, 'B saves only to B target')
  assert.equal((await workspace.inspect(WS_HOST_A, '/remote/note.txt')).baseline.sha256, sha256(savedA))
  assert.equal((await workspace.inspect(WS_HOST_B, '/remote/note.txt')).baseline.sha256, sha256(savedB))

  // A new tab has a different service owner, but the same saved host identity + remote path resolves to the same local copy.
  env.addRemoteSession('S3', WS_HOST_A, sftpA)
  const third = await service.open({ sessionId: 'S3', path: '/remote/note.txt' })
  assert.equal(third.reused, false, 'it is a separate editor session for a separate tab')
  assert.notEqual(third.session.id, first.session.id)
  assert.equal(third.session.localPath, first.session.localPath, 'the managed local path is reused rather than overwritten with a new slot')
  assert.equal(third.session.baseline.sha256, sha256(savedA), 'the new editor session starts from the latest saved baseline, not the original open snapshot')
  assert.equal(await fsp.readFile(third.session.localPath, 'utf8'), 'LOCAL-A-only-saved\n')
  assert.equal((await workspace.inspect(WS_HOST_A, '/remote/note.txt')).id, mapA.id)
  assert.equal(launches.length, 3)
})

test('LINK-02 service: a saved stable edit updates the durable baseline, and explicit clear removes only the copy while retaining mapping metadata', async t => {
  const original = Buffer.from('原始远端版本\n')
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  const { service, workspace, tempDir } = await managedSetup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const localPath = opened.session.localPath
  assert.ok(localPath.startsWith(workspace.root + path.sep), 'the service uses the managed root, not its ordinary tmp staging root')
  assert.equal(localPath.startsWith(tempDir + path.sep), false)
  const before = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(before.copyState, 'copy_present'); assert.equal(before.baseline.sha256, sha256(original))
  const saved = Buffer.from('LOCAL-SAVED-stable\n'.repeat(20))
  await fsp.writeFile(localPath, saved)
  const synced = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.baseline.sha256 === sha256(saved) ? item : null }, 'managed stable save is uploaded')
  assert.equal(synced.lastUpload.verified, true); assert.ok(sftp.value('/remote/note.txt').equals(saved))
  const after = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(after.id, before.id); assert.equal(after.copyState, 'copy_present')
  assert.deepEqual(after.baseline, { sha256: sha256(saved), size: saved.length }, 'the durable baseline advances only after verified upload')
  assert.equal(after.createdAt, before.createdAt)
  const ended = await service.act({ id: opened.session.id, action: 'end' })
  assert.equal(ended.state, 'ended'); assert.equal(ended.cleanup.preserved, true)
  assert.equal(fs.existsSync(localPath), true, 'end keeps even a synced copy')
  const cleared = await service.act({ id: ended.id, action: 'clear', confirm: true, expectedSha: ended.local.sha256 })
  assert.equal(cleared.cleanup.removed, true)
  assert.equal(fs.existsSync(localPath), false)
  const released = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(released.copyState, 'copy_removed'); assert.equal(released.id, before.id); assert.deepEqual(released.baseline, after.baseline)
  assert.ok(sftp.value('/remote/note.txt').equals(saved), 'ending never rolls back the saved remote version')
})

test('LINK-02 service: a failed first launch removes only its freshly-owned copy and reports that truthfully; a retry reuses the same deterministic slot', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'remote stays untouched\n')
  let launchCalls = 0
  const launch = async () => { launchCalls += 1; if (launchCalls === 1) throw Object.assign(new Error('spawn missing ENOENT C:/secret-private-path'), { code: 'ENOENT' }); return { pid: 8901, launchedAt: Date.now() } }
  const { service, workspace, root } = await managedSetup(t, { sftp, launch })
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => error.status === 502 && error.code === 'EDITOR_LAUNCH_FAILED' && /本次临时副本已清理/.test(error.message) && !/secret-private-path/.test(error.message))
  assert.equal(service.list({ sessionId: 'S1' }).length, 0, 'a failed launch creates no editor session')
  const released = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(released.copyState, 'copy_removed', 'a fresh copy is not left as an unowned local candidate when no editor ever started')
  assert.equal(released.baseline.sha256, sha256(Buffer.from('remote stays untouched\n')))
  const firstSlot = path.join(root, ...released.localRelativePath.split('/'))
  assert.equal(fs.existsSync(firstSlot), false, 'the failed launch has no lingering copy or editor session')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'remote stays untouched\n')
  const retried = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(launchCalls, 2); assert.equal(retried.session.localPath, firstSlot); assert.equal(retried.session.state, 'editing')
  const reopened = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(reopened.id, released.id); assert.equal(reopened.copyState, 'copy_present', 'the next launch restores the same stable mapping slot')
  assert.equal(await fsp.readFile(firstSlot, 'utf8'), 'remote stays untouched\n')
  assert.equal(fs.existsSync(path.join(root, WORKSPACE_MARKER)), true)
})

test('LINK-02 service: a failed relaunch preserves an existing dirty managed copy, does not auto-upload it, and restores it without overwriting', async t => {
  const original = Buffer.from('baseline on both sides\n')
  const localEdit = Buffer.from('LOCAL-only-existing-managed-candidate\n')
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  let seededPath
  let launchCalls = 0
  const launch = async () => { launchCalls += 1; if (launchCalls === 1) throw Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' }); return { pid: 8902, launchedAt: Date.now() } }
  const { service, workspace, root } = await managedSetup(t, { sftp, launch, beforeService: async ({ workspace: seed }) => {
    const prepared = await seed.prepareCopy({ connectionId: WS_HOST_A, remotePath: '/remote/note.txt', bytes: original, sha256: sha256(original), size: original.length })
    seededPath = prepared.path
    await fsp.writeFile(prepared.path, localEdit)
  } })
  const seeded = await workspace.inspect(WS_HOST_A, '/remote/note.txt')
  assert.equal(seeded.copyState, 'copy_present'); assert.equal(seeded.baseline.sha256, sha256(original))
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => error.status === 502 && error.code === 'EDITOR_LAUNCH_FAILED' && /原有受管副本已保留，未删除/.test(error.message) && !/已清理/.test(error.message) && error.details.cleanup.retained === true && error.details.cleanup.removed === false)
  assert.equal(launchCalls, 1)
  assert.equal(service.list({ sessionId: 'S1' }).length, 0)
  assert.equal((await workspace.inspect(WS_HOST_A, '/remote/note.txt')).copyState, 'copy_present', 'failed relaunch does not release the existing local candidate')
  assert.deepEqual(await fsp.readFile(seededPath), localEdit, 'the failed attempt never deletes or overwrites the existing dirty copy')
  const again = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(again.session.localPath, seededPath); assert.equal(again.session.error.code, 'EDITOR_PENDING_REVIEW')
  assert.equal(again.session.baseline.sha256, sha256(original), 'the durable remote baseline is still the old version, not the dirty local candidate')
  assert.equal(launchCalls, 2, 'the first launch failed; the second created a new editor session for the same preserved copy')
  await delay(240)
  assert.ok(sftp.value('/remote/note.txt').equals(original), 'reopening restores a dirty local candidate without automatically uploading it')
  assert.deepEqual(await fsp.readFile(seededPath), localEdit, 'reopening preserves the existing dirty local bytes')
  assert.equal((await workspace.inspect(WS_HOST_A, '/remote/note.txt')).copyState, 'copy_present')
  assert.equal(fs.existsSync(path.join(root, WORKSPACE_MARKER)), true)
})

test('LINK-02 service: new managed warning logs never include document bodies, credentials, local paths, or raw errors', async t => {
  const original = Buffer.from('initial private body\n')
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  const logs = []; const logger = { warn: (...parts) => logs.push(parts.map(String).join(' ')) }
  const { service, workspace } = await managedSetup(t, { sftp, logger })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const secretBody = 'LOG-BODY-MUST-NOT-APPEAR'; const secretCredential = 'password=LOG-CREDENTIAL-MUST-NOT-APPEAR'; const secretError = 'password=RAW-ERROR-SECRET'
  workspace.recordBaseline = async () => { throw new Error(secretError) }
  await fsp.writeFile(opened.session.localPath, secretBody + '\n' + secretCredential + '\n')
  await until(() => sessionOf(service).error?.code === 'EDITOR_PENDING_FAILED', 'journal failure requires attention')
  assert.equal(sessionOf(service).dirty, true)
  assert.equal(sessionOf(service).lastUpload.verified, true)
  workspace.releaseMapping = async () => { throw new Error(secretError) }
  const ended = await service.act({ id: opened.session.id, action: 'end' })
  assert.equal(ended.cleanup.preserved, true, 'failed durable baseline must not discard the pending copy')
  sftp.put('/remote/clean.txt', 'clean')
  const clean = await service.open({ sessionId: 'S1', path: '/remote/clean.txt' })
  assert.equal((await service.act({ id: clean.session.id, action: 'end' })).cleanup.preserved, true)
  assert.equal(logs.length, 1, 'ending retains a clean mapping without attempting to release it')
  const serialized = logs.join('\n')
  for (const secret of [secretBody, secretCredential, secretError, 'RAW-ERROR-SECRET', opened.session.localPath, workspace.root]) assert.equal(serialized.includes(secret), false, 'managed warnings omit: ' + secret)
  assert.ok(logs.some(line => /managed workspace baseline persistence will be reconciled/.test(line)))
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const until = async (check, label, limit = 6000) => {
  const deadline = Date.now() + limit; let last
  while (Date.now() < deadline) { try { last = await check(); if (last) return last } catch (error) { last = error } await delay(12) }
  throw new Error('Timed out: ' + label + '; last=' + (last && last.stack ? last.stack : last))
}
async function decide(service, id, action) {
  const review = await service.act({ id, action: 'review' })
  return service.act({ id, action, confirm: true, conflictToken: review.conflict.token })
}
/** Connection service double exposing the same accessors the host provides (04.6 owner key口径). */
function createConnections(sftp) {
  const sessions = new Map()
  const client = () => ({ destroyed: false, sftp: callback => queueMicrotask(() => callback(null, sftp.channel())) })
  const listeners = new Set()
  return {
    sessions,
    listeners, onSessionEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(event) { for (const listen of listeners) listen(event) },
    connect(sessionId, transferKey = null) { sessions.set(sessionId, { transferKey, client: client() }); return this },
    disconnect(sessionId) { sessions.delete(sessionId); return this },
    getSessionClient(sessionId) { return sessions.get(sessionId)?.client || null },
    getTransferOwner(sessionId) { return sessions.get(sessionId)?.transferKey || null },
    getTransferConnection(ownerKey) { if (!ownerKey) return null; const match = [...sessions.entries()].filter(([, value]) => value.transferKey === ownerKey).at(-1); return match ? { sessionId: match[0], client: match[1].client } : null },
  }
}

async function setup(t, { sftp = new FakeSftp(), settings = {}, platform = 'win32', ...serviceOptions } = {}) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-04-7-'))
  const connections = createConnections(sftp).connect('S1', 'tab-1')
  const settingsState = { values: { 'editor.program': '', 'editor.arguments': '{file}', ...settings } }
  const launches = []
  const service = createExternalEditorService({
    connections, getSettings: () => settingsState.values, tempDir, platform, env: {},
    debounceMs: 60, maxWaitMs: 400, missingGraceMs: 120, fallbackPollMs: 300, exposeLocalPaths: true,
    secureDirectory: async () => ({ secured: true }),
    launch: async (invocation, options) => { launches.push({ invocation, options }); return { pid: 4242, launchedAt: Date.now() } },
    ...serviceOptions,
  })
  t.after(async () => { await service.dispose(); await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }) })
  return { service, sftp, connections, settingsState, tempDir, launches }
}

const sessionOf = (service, sessionId = 'S1') => service.list({ sessionId })[0]

test('LINK-03 AC1: continuous changes hit the maximum wait; stale reads and late events are ignored', async t => {
  let time = 0; let epoch = 0; let value = 'base'; let event; let reads = 0
  const abort = new AbortController()
  const stable = []
  const watcher = new EventEmitter()
  watcher.close = () => { watcher.closed = true }
  const monitor = createLocalSaveMonitor({
    filePath: path.resolve('example.txt'), initialSha: 'base', now: () => time, getToken: () => epoch,
    signal: abort.signal, debounceMs: 100, maxWaitMs: 250, fallbackPollMs: 0,
    fingerprint: async () => { reads++; return { sha256: value } },
    watchFactory: (_, options, listener) => { event = listener; return watcher },
    onInvalidate() {}, onMissingChange() {}, onError: () => assert.fail('unexpected monitor error'),
    onStable: (fp, token) => stable.push([fp.sha256, token]),
  })
  t.after(() => abort.abort())
  await monitor.scan()
  event('change', 'sibling.txt')
  assert.equal(reads, 1)
  for (time of [0, 60, 120, 180, 240]) { value = String(time); await monitor.scan() }
  assert.deepEqual(stable, [])
  time = 250; await monitor.scan()
  assert.deepEqual(stable, [['240', 0]])
  time = 300; value = 'old'; await monitor.scan()
  time = 400; const stale = monitor.scan(); epoch++; value = 'new'
  await stale; await Promise.resolve()
  time = 500; await monitor.scan()
  assert.deepEqual(stable, [['240', 0], ['new', 1]])
  abort.abort()
  const count = reads
  event('rename', null)
  assert.equal(reads, count)
  assert.equal(watcher.closed, true)
})

const linkTarget = '/remote/note.txt'
async function linkedEditor(t, options = {}) {
  const sftp = new FakeSftp().put(linkTarget, 'base')
  const writes = []
  const env = await managedSetup(t, { sftp, uploadCopy: args => {
    writes.push(args.bytes.toString())
    return replaceRemoteFile(args)
  }, ...options })
  const { session } = await env.service.open({ sessionId: 'S1', path: linkTarget })
  sftp.calls.length = 0
  const current = () => sessionOf(env.service)
  const uploaded = text => until(() => current().state === 'uploaded' && current().baseline.sha256 === sha256(text), 'upload ' + text)
  return { ...env, session, local: session.localPath, current, uploaded, writes }
}

test('LINK-03 AC1: direct and atomic saves coalesce; touches and unrelated files make no requests', async t => {
  const { local, sftp, writes, uploaded } = await linkedEditor(t, { fallbackPollMs: 0, debounceMs: 120 })
  await fsp.utimes(local, new Date(), new Date(Date.now() + 10000))
  const temp = local + '.saving'
  await fsp.writeFile(temp, 'unregistered')
  await delay(220)
  assert.deepEqual(sftp.calls, [])
  for (const version of ['p', 'part', 'complete']) await fsp.writeFile(local, version)
  await uploaded('complete')
  for (const version of ['replace', 'last']) {
    await fsp.writeFile(temp, version)
    await fsp.rename(temp, local)
  }
  await uploaded('last')
  await delay(200)
  assert.deepEqual(writes, ['complete', 'last'])
  assert.deepEqual(sftp.value(linkTarget), await fsp.readFile(local))
})

test('LINK-03 AC1: debounce defaults to 500 ms and settings only affect newly monitored files', async t => {
  const { session, service, settingsState, sftp } = await linkedEditor(t, { debounceMs: null })
  assert.equal(session.debounceMs, 500)
  settingsState.values['editor.debounceMs'] = 175
  const same = await service.open({ sessionId: 'S1', path: linkTarget })
  assert.equal(same.session.debounceMs, 500)
  sftp.put('/remote/other.txt', 'other')
  const next = await service.open({ sessionId: 'S1', path: '/remote/other.txt' })
  assert.equal(next.session.debounceMs, 175)
})

for (const final of ['latest', 'base']) {
  test('LINK-03 AC2: two saves during upload, newest wins even when reverting to ' + final, async t => {
    const gate = Promise.withResolvers()
    const writes = []
    let active = 0; let peak = 0
    const { current, local, uploaded, sftp } = await linkedEditor(t, { uploadCopy: async args => {
      writes.push(args.bytes.toString())
      peak = Math.max(peak, ++active)
      try {
        if (writes.length === 1) await gate.promise
        return await replaceRemoteFile(args)
      } finally { active-- }
    } })
    try {
      await fsp.writeFile(local, 'first')
      await until(() => active === 1, 'first upload blocked')
      await fsp.writeFile(local, 'second')
      await until(() => current().pendingSave && current().local.sha256 === sha256('second'), 'second version queued')
      await fsp.writeFile(local, final)
      await until(() => current().pendingSave && current().local.sha256 === sha256(final), 'last version queued')
      assert.deepEqual(writes, ['first'])
    } finally { gate.resolve() }
    await uploaded(final)
    assert.equal(peak, 1)
    assert.equal(current().pendingSave, false)
    assert.deepEqual(writes, ['first', final])
    assert.deepEqual(sftp.value(linkTarget), await fsp.readFile(local))
  })
}

test('LINK-03 AC2: initial handoff and confirmed reload never echo; the next user edit still uploads', async t => {
  const { service, session, current, sftp, local, writes, uploaded } = await linkedEditor(t)
  await delay(180)
  assert.deepEqual(sftp.calls, [])
  sftp.put(linkTarget, 'upstream')
  await fsp.writeFile(local, 'conflicting')
  await until(() => current().state === 'conflict', 'conflict')
  await decide(service, session.id, 'reload')
  sftp.calls.length = 0
  await delay(380)
  assert.equal(await fsp.readFile(local, 'utf8'), 'upstream')
  assert.deepEqual(sftp.calls, [])
  await fsp.writeFile(local, 'user edit')
  await uploaded('user edit')
  assert.deepEqual(writes, ['user edit'])
})

test('LINK-03 AC3: grace, confirmed disappearance and recovery never propagate deletion', async t => {
  const { current, sftp, local, uploaded, writes, service, session } = await linkedEditor(t, { missingGraceMs: 200 })
  await fsp.unlink(local)
  await delay(50)
  assert.equal(current().localMissing, false)
  await fsp.writeFile(local, 'base')
  await delay(260)
  assert.equal(current().localMissing, false)
  await fsp.unlink(local)
  await until(() => current().localMissing, 'local missing')
  assert.equal(current().local.sha256, null)
  assert.deepEqual(sftp.calls, [])
  assert.equal(sftp.value(linkTarget).toString(), 'base')
  await fsp.writeFile(local, 'restored')
  await uploaded('restored')
  assert.equal(current().localMissing, false)
  assert.deepEqual(writes, ['restored'])
  sftp.calls.length = 0
  await fsp.unlink(local)
  await until(() => current().localMissing, 'editor closed without copy')
  await service.act({ id: session.id, action: 'end' })
  assert.deepEqual(sftp.calls, [])
  assert.equal(sftp.value(linkTarget).toString(), 'restored')
})

test('LINK-03 AC2/AC3: tabs sharing a mapping have one watcher and one writer; only last end releases it', async t => {
  const watches = []
  const { service, addRemoteSession, sftp, session, local, writes, uploaded } = await linkedEditor(t, {
    watchFactory(directory, options, callback) {
      const watcher = fs.watch(directory, options, callback)
      const trace = { directory, options, closed: false, callback }
      watcher.once('close', () => { trace.closed = true })
      watches.push(trace)
      return watcher
    },
  })
  addRemoteSession('S2', WS_HOST_A, sftp, 'other-tab')
  const other = await service.open({ sessionId: 'S2', path: linkTarget })
  assert.notEqual(other.session.id, session.id)
  assert.equal(watches.length, 1)
  assert.equal(watches[0].directory, path.dirname(local))
  assert.equal(watches[0].options.recursive, false)
  await fsp.writeFile(local, 'shared')
  await uploaded('shared')
  assert.equal(sessionOf(service, 'S2').baseline.sha256, sha256('shared'))
  const detached = await service.act({ id: session.id, action: 'end' })
  assert.equal(detached.cleanup.shared, true)
  assert.equal(watches[0].closed, false)
  await fsp.writeFile(local, 'remaining tab')
  await until(() => sessionOf(service, 'S2').baseline.sha256 === sha256('remaining tab'), 'second tab still watched')
  assert.deepEqual(writes, ['shared', 'remaining tab'])
  await service.act({ id: other.session.id, action: 'end' })
  await until(() => watches[0].closed, 'last handle closed')
  sftp.calls.length = 0
  await fsp.mkdir(path.dirname(local), { recursive: true })
  await fsp.writeFile(local, 'not registered')
  watches[0].callback('change', path.basename(local))
  await delay(420)
  assert.deepEqual(sftp.calls, [])
})

test('LINK-03 AC3: lost directory events fall back to polling without logging private paths', async t => {
  const messages = []
  const { local, uploaded, writes } = await linkedEditor(t, { fallbackPollMs: 40,
    watchFactory(directory) { throw new Error('private: ' + directory) },
    logger: { warn: line => messages.push(line) },
  })
  await delay(100)
  await fsp.writeFile(local, 'polled')
  await uploaded('polled')
  assert.deepEqual(writes, ['polled'])
  assert.ok(messages.length && !messages.join('').includes(path.dirname(local)))
})

test('04.7 service: constants, action list and argv templates without a shell', () => {
  assert.equal(EDITOR_MAX_BYTES, 2 * 1024 * 1024)
  assert.equal(EDITOR_POLL_MS, 120)
  assert.equal(EDITOR_SETTLE_MS, 350)
  assert.equal(EDITOR_TEMP_PREFIX, 'shelldock-editor-')
  assert.deepEqual([...EDITOR_STATES], ['editing', 'uploading', 'uploaded', 'conflict', 'error', 'ended'])
  assert.deepEqual([...EDITOR_ACTIONS], ['overwrite', 'reload', 'retry', 'end', 'cleanup', 'review', 'saveAs', 'revealBackup', 'clear', 'restoreBackup', 'fallback'])
  assert.deepEqual(parseEditorArguments('{file}'), ['{file}'])
  assert.deepEqual(parseEditorArguments('--reuse "{file}" --wait'), ['--reuse', '{file}', '--wait'])
  assert.deepEqual(parseEditorArguments("--flag ' spaced arg ' {file}"), ['--flag', ' spaced arg ', '{file}'])
  assert.deepEqual(parseEditorArguments('   '), [], 'a blank template falls back to the default argv in buildEditorInvocation')
  assert.throws(() => parseEditorArguments('--x "{file}'), error => error.code === 'EDITOR_ARGUMENTS_INVALID' && error.status === 400)
})

test('04.7 AC1: open creates a private copy and launches the configured argv; the same owner+path reuses it', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/发布说明.txt', '第一版远端内容\n')
  const { service, tempDir, launches, settingsState } = await setup(t, { sftp })
  const first = await service.open({ sessionId: 'S1', path: '/remote/发布说明.txt' })
  assert.equal(first.reused, false)
  assert.equal(first.session.state, 'editing')
  assert.equal(first.session.baseline.sha256, sha256(Buffer.from('第一版远端内容\n')))
  assert.equal(first.session.remoteDir, '/remote')
  assert.equal(first.session.filename, '发布说明.txt')
  assert.ok(first.session.directory.startsWith(path.join(tempDir, EDITOR_TEMP_PREFIX)), 'copy lives in a shelldock-editor- directory under the private temp root: ' + first.session.directory)
  assert.equal(await fsp.readFile(first.session.localPath, 'utf8'), '第一版远端内容\n')
  assert.equal(sftp.value('/remote/发布说明.txt').toString('utf8'), '第一版远端内容\n', 'the remote file is not modified by opening')
  assert.equal(launches.length, 1)
  assert.deepEqual(launches[0].invocation, { command: 'notepad.exe', args: [first.session.localPath] }, 'empty editor.program uses the platform default and passes the copy path as argv[1]')
  assert.equal(first.session.editor.kind, 'os-default')
  assert.equal(first.session.editor.pid, 4242)

  const again = await service.open({ sessionId: 'S1', path: '/remote/发布说明.txt' })
  assert.equal(again.reused, true)
  assert.equal(again.session.id, first.session.id)
  assert.equal(launches.length, 1, 'a second open never launches a second editor')
  assert.equal((await fsp.readdir(tempDir)).filter(name => name.startsWith(EDITOR_TEMP_PREFIX)).length, 1, 'no second copy is created')

  // Settings are read at open time, so a saved program applies to the next open without any push.
  settingsState.values['editor.program'] = 'C:/Program Files/Editor/editor.exe'
  settingsState.values['editor.arguments'] = '--reuse {file} --wait'
  const stillOpen = await service.open({ sessionId: 'S1', path: '/remote/发布说明.txt' })
  assert.equal(stillOpen.reused, true, 'changing the saved program does not relaunch or replace an existing session')
  assert.equal(stillOpen.session.id, first.session.id)
  assert.deepEqual(stillOpen.session.editor, first.session.editor)
  assert.equal(launches.length, 1, 'only the next open of a different file uses the new program')
  sftp.put('/remote/其他.txt', 'other\n')
  const other = await service.open({ sessionId: 'S1', path: '/remote/其他.txt' })
  assert.deepEqual(launches.at(-1).invocation, { command: 'C:/Program Files/Editor/editor.exe', args: ['--reuse', other.session.localPath, '--wait'] })
  assert.equal(other.session.editor.kind, 'configured-program')
  // Without a {file} placeholder the kernel appends the absolute copy path at the end.
  settingsState.values['editor.program'] = 'custom-editor'
  settingsState.values['editor.arguments'] = '--wait'
  sftp.put('/remote/第三.txt', 'third\n')
  const third = await service.open({ sessionId: 'S1', path: '/remote/第三.txt' })
  assert.deepEqual(launches.at(-1).invocation.args, ['--wait', third.session.localPath])
})

test('04.7 AC1: folder, symlink, binary, non-UTF-8, missing and oversized targets are refused with named codes and no copy', async t => {
  const sftp = new FakeSftp()
  sftp.dir('/remote/dir').put('/remote/note.txt', 'plain text\n').link('/remote/link.txt')
  sftp.dir('/remote').put('/remote/binary.bin', Buffer.from([0x41, 0x00, 0x42]))
  sftp.put('/remote/invalid.txt', Buffer.from([0xff, 0xfe, 0x41, 0x42]))
  sftp.put('/remote/big.txt', Buffer.alloc(EDITOR_MAX_BYTES + 1, 0x61))
  const { service, tempDir, launches } = await setup(t, { sftp })
  const cases = [
    ['/remote/dir', 'EDITOR_TARGET_DIRECTORY'],
    ['/remote/link.txt', 'EDITOR_TARGET_SYMLINK'],
    ['/remote/binary.bin', 'EDITOR_NOT_TEXT'],
    ['/remote/invalid.txt', 'EDITOR_NOT_UTF8'],
    ['/remote/big.txt', 'EDITOR_TOO_LARGE'],
    ['/remote/missing.txt', 'EDITOR_REMOTE_MISSING'],
  ]
  for (const [target, code] of cases) {
    await assert.rejects(service.open({ sessionId: 'S1', path: target }), error => {
      assert.equal(error.code, code, target)
      assert.ok(error.status >= 400 && error.message.length > 0, 'the refusal carries a readable reason for ' + target)
      return true
    })
  }
  assert.equal(launches.length, 0, 'a refused target never launches an editor')
  assert.deepEqual((await fsp.readdir(tempDir)), [], 'a refused target never leaves a temp copy behind')
  assert.equal(sftp.calls.some(call => call[0] === 'write' || (call[0] === 'open' && call[2] !== 'r')), false, 'nothing is written remotely')
  assert.equal(service.list({ sessionId: 'S1' }).length, 0)
  const notConnected = createExternalEditorService({ connections: createConnections(sftp), getSettings: () => ({}), tempDir })
  await assert.rejects(notConnected.open({ sessionId: 'ghost', path: '/remote/note.txt' }), error => error.status === 409 && error.code === 'NOT_CONNECTED')
  await assert.rejects(notConnected.open({ sessionId: 'S1', path: 'relative.txt' }), error => error.status === 400 && error.code === 'INVALID_PATH')
  await notConnected.dispose()
})

test('04.7 AC1: a launch failure is reported with its reason and removes the temp copy', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'hello\n')
  const { service, tempDir } = await setup(t, { sftp, launch: async () => { throw Object.assign(new Error('无法启动外部编辑器：spawn missing-editor ENOENT'), { code: 'EDITOR_LAUNCH_FAILED' }) } })
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => {
    assert.equal(error.status, 502)
    assert.equal(error.code, 'EDITOR_LAUNCH_FAILED')
    assert.match(error.message, /无法启动外部编辑器/)
    assert.match(error.message, /临时目录已清理/)
    assert.equal(error.details.cleanup.removed, true)
    return true
  })
  assert.deepEqual(await fsp.readdir(tempDir), [], 'the private copy is removed after a launch failure')
  assert.equal(service.list({ sessionId: 'S1' }).length, 0, 'a failed launch leaves no session behind')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'hello\n')
})

test('04.7 AC2: a stable local save is written back through the 64 KiB streaming kernel and the baseline is updated', async t => {
  const first = Buffer.from('第一版文档\n'.repeat(4000))
  const sftp = new FakeSftp().dir('/remote').put('/remote/文档.txt', first)
  const { service, sftp: fixture } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/文档.txt' })
  assert.equal(session.baseline.size, first.length)

  const second = Buffer.from('第二版：外部编辑器保存的内容\n'.repeat(5000))
  const started = Date.now()
  await fsp.writeFile(session.localPath, second)
  const uploaded = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.baseline.sha256 === sha256(second) ? item : null }, 'stable save is written back')
  assert.ok(uploaded.uploadedAt, 'the write-back time is recorded')
  assert.equal(uploaded.local.sha256, sha256(second))
  assert.equal(uploaded.lastUpload.verified, true, 'the remote read-back matched the uploaded copy')
  assert.equal(uploaded.lastUpload.chunks, Math.ceil(second.length / TRANSFER_CHUNK_BYTES))
  assert.ok(fixture.value('/remote/文档.txt').equals(second), 'remote bytes match the saved copy')
  assert.equal(fixture.methods().includes('fastPut'), false)
  assert.equal(fixture.methods().includes('fastGet'), false)
  assert.ok(fixture.calls.some(call => call[0] === 'open' && call[2] === 'wx' && String(call[1]).startsWith('/remote/.shelldock-')))
  assert.ok(fixture.calls.some(call => call[0] === 'rename'))
  assert.ok(Date.now() - started >= 60, 'the save had to stay stable for the debounce interval before the write-back')
  assert.equal(uploaded.state, 'uploaded')

  // A second save in the same session is also detected and written back.
  const third = Buffer.from('第三版：连续保存\n')
  await fsp.writeFile(session.localPath, third)
  const again = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.baseline.sha256 === sha256(third) ? item : null }, 'second save is written back too')
  assert.ok(fixture.value('/remote/文档.txt').equals(third))
  assert.ok(again.uploadedAt)
  // A later save that keeps the same bytes as the remote never triggers another write.
  const writesBefore = fixture.calls.filter(call => call[0] === 'write').length
  await fsp.writeFile(session.localPath, third)
  await delay(220)
  assert.equal(fixture.calls.filter(call => call[0] === 'write').length, writesBefore, 'identical content is not re-uploaded')
})

test('04.7 AC2: a metadata-only touch is not a save and never triggers a write-back', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'content v1\n')
  const { service } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const future = new Date(Date.now() + 30000)
  await fsp.utimes(session.localPath, future, future)
  await delay(320)
  const current = sessionOf(service)
  assert.equal(current.state, 'editing', 'only the mtime changed, so the session keeps waiting for a save')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'content v1\n')
  assert.equal(sftp.methods().includes('write'), false)
})

test('04.7 AC3: a changed or missing remote becomes a conflict that never overwrites without an explicit decision', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'baseline\n')
  const { service } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const localEdit = Buffer.from('我的本地修改\n')
  await fsp.writeFile(session.localPath, localEdit)
  sftp.put('/remote/note.txt', '别人在远端改的\n')
  const conflict = await until(async () => { const item = sessionOf(service); return item.state === 'conflict' ? item : null }, 'remote change becomes a conflict')
  assert.equal(conflict.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.equal(conflict.conflict.remoteSha256, sha256(Buffer.from('别人在远端改的\n')))
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), '别人在远端改的\n', 'the remote content is untouched')
  assert.ok(fs.existsSync(session.localPath), 'the local copy is kept')
  assert.ok(fs.existsSync(session.directory))

  // A further local save while conflicted stays conflicted and still does not write.
  const newer = Buffer.from('冲突期间的第二次本地保存\n')
  await fsp.writeFile(session.localPath, newer)
  await delay(260)
  const stillConflicted = sessionOf(service)
  assert.equal(stillConflicted.state, 'conflict')
  assert.equal(stillConflicted.conflict.localSha, sha256(newer))
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), '别人在远端改的\n')

  await assert.rejects(service.act({ id: session.id, action: 'overwrite' }), error => error.status === 409 && error.code === 'EDITOR_CONFIRMATION_REQUIRED')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), '别人在远端改的\n', 'a missing confirmation never overwrites')
  const overwritten = await decide(service, session.id, 'overwrite')
  assert.equal(overwritten.state, 'uploaded')
  assert.ok(sftp.value('/remote/note.txt').equals(newer), 'confirmed overwrite writes the current local copy')
  assert.equal(overwritten.baseline.sha256, sha256(newer))
})

test('04.7 AC3: reload rewrites the local copy from the remote and republishes the baseline; a deleted remote is reported', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'v1\n')
  const { service } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(session.localPath, 'local edit\n')
  sftp.put('/remote/note.txt', '远端新的版本\n')
  await until(async () => sessionOf(service).state === 'conflict', 'conflict detected')
  await assert.rejects(service.act({ id: session.id, action: 'reload' }), error => error.code === 'EDITOR_CONFIRMATION_REQUIRED' && error.status === 409)
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'local edit\n', 'an unconfirmed reload keeps the local copy')
  const reloaded = await decide(service, session.id, 'reload')
  assert.equal(reloaded.state, 'editing')
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), '远端新的版本\n')
  assert.equal(reloaded.baseline.sha256, sha256(Buffer.from('远端新的版本\n')))
  assert.equal(reloaded.local.sha256, sha256(Buffer.from('远端新的版本\n')))
  assert.ok(reloaded.reloadedAt)

  // Remote deleted before a save: conflict, and no remote file is recreated by the save.
  sftp.remove('/remote/note.txt')
  await fsp.writeFile(session.localPath, '又改了\n')
  const missing = await until(async () => { const item = sessionOf(service); return item.state === 'conflict' ? item : null }, 'deleted remote becomes a conflict')
  assert.equal(missing.conflict.code, 'EDITOR_REMOTE_MISSING')
  assert.equal(sftp.nodes.has('/remote/note.txt'), false, 'the deleted remote file is not silently recreated')
  // An explicit overwrite decision recreates it with the confirmed local copy.
  const recreated = await decide(service, session.id, 'overwrite')
  assert.equal(recreated.state, 'uploaded')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), '又改了\n')
})

test('04.7 AC4: a failed write-back keeps the copy and the remote intact, leaves no remote part file and retries safely', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  const { service } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  sftp.failPrefix('open', '/remote/.shelldock-', 3)
  const edited = Buffer.from('保存但远端拒绝写入\n')
  await fsp.writeFile(session.localPath, edited)
  const failed = await until(async () => { const item = sessionOf(service); return item.state === 'error' ? item : null }, 'permission failure is reported')
  assert.equal(failed.error.code, 'EDITOR_PERMISSION_DENIED')
  assert.match(failed.error.message, /远端原内容未被替换/)
  assert.ok(fs.existsSync(session.localPath), 'the local copy is retained after a failure')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'original\n')
  assert.deepEqual(sftp.names('/remote'), ['note.txt'], 'no remote temporary part file is left behind')

  // Retry with the permission problem still present fails again without touching the remote.
  const stillFailing = await service.act({ id: session.id, action: 'retry' })
  assert.equal(stillFailing.state, 'error')
  assert.deepEqual(sftp.names('/remote'), ['note.txt'])

  // Publishing failure (the part file's publish rename) rolls back to the original target.
  sftp.clearFailures().failWhere('rename', args => String(args[0]).startsWith('/remote/.shelldock-') && String(args[0]).endsWith('.part') && args[1] === '/remote/note.txt', 4)
  const publishFailed = await service.act({ id: session.id, action: 'retry' })
  assert.equal(publishFailed.state, 'error')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'original\n', 'a failed publish keeps the previous remote file')
  assert.deepEqual(sftp.names('/remote'), ['note.txt'], 'the hidden part file is removed after a failed publish')

  sftp.clearFailures()
  const retried = await service.act({ id: session.id, action: 'retry' })
  assert.equal(retried.state, 'uploaded')
  assert.ok(sftp.value('/remote/note.txt').equals(edited))
  assert.equal(retried.baseline.sha256, sha256(edited))
})

test('04.7 AC4: retry re-checks the live remote and turns into a conflict instead of reusing the old decision', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'v1\n')
  const { service } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  sftp.failPrefix('open', '/remote/.shelldock-', 3)
  await fsp.writeFile(session.localPath, 'local v2\n')
  await until(async () => sessionOf(service).state === 'error', 'first failure')
  sftp.clearFailures().put('/remote/note.txt', 'someone else\n')
  const retried = await service.act({ id: session.id, action: 'retry' })
  assert.equal(retried.state, 'conflict')
  assert.equal(retried.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'someone else\n', 'the retry never overwrites a remote that changed in the meantime')
})

test('04.7 AC4: a disconnected owner blocks retry, and reconnecting the same tab rebinds the session', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'v1\n').put('/remote/other.txt', 'other\n')
  const { service, connections } = await setup(t, { sftp })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  connections.connect('S9', 'tab-9')
  const otherSession = await service.open({ sessionId: 'S9', path: '/remote/other.txt' })
  sftp.failPrefix('open', '/remote/.shelldock-', 3)
  await fsp.writeFile(session.localPath, 'local v2\n')
  await until(async () => sessionOf(service).state === 'error', 'failure before the disconnect')
  sftp.clearFailures()

  connections.disconnect('S1')
  const offline = sessionOf(service)
  assert.equal(offline.disconnected, true, 'the session reports its owner connection is disconnected')
  assert.equal(offline.canRetry, false)
  assert.match(offline.retryBlockedReason, /所属连接已断开/)
  await assert.rejects(service.act({ id: session.id, action: 'retry' }), error => error.status === 409 && error.code === 'EDITOR_DISCONNECTED')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'v1\n')

  // The other owner's session keeps working and is never listed for the disconnected tab.
  assert.equal(service.list({ sessionId: 'S9' }).every(item => item.id === otherSession.session.id), true)
  assert.equal(service.list({ sessionId: 'S9' }).length, 1)

  // Same tab key reconnects under a new session id: the old record is rebound, not orphaned.
  connections.connect('S2', 'tab-1')
  const rebound = service.list({ sessionId: 'S2' })
  assert.equal(rebound.length, 1)
  assert.equal(rebound[0].id, session.id)
  assert.equal(rebound[0].sessionId, 'S2')
  assert.equal(rebound[0].disconnected, false)
  assert.equal(rebound[0].canRetry, true)
  const retried = await service.act({ id: session.id, action: 'retry' })
  assert.equal(retried.state, 'uploaded')
  assert.equal(retried.sessionId, 'S2')
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), 'local v2\n')
  assert.equal(service.list({ sessionId: 'S9' }).some(item => item.id === session.id), false, 'the rebound session never appears under another owner')
})

test('04.7 AC5: end cleans the copy truthfully, a failed cleanup is reported and can be retried', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'v1\n')
  let blockRemoval = true
  const removeDirectory = async directory => {
    if (blockRemoval) return { removed: false, error: { code: 'EBUSY', message: '临时副本仍被外部编辑器占用' } }
    await fsp.rm(directory, { recursive: true, force: true })
    return { removed: true }
  }
  const { service } = await setup(t, { sftp, removeDirectory })
  const { session } = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await assert.rejects(service.act({ id: session.id, action: 'cleanup' }), error => error.status === 409 && error.code === 'EDITOR_NOT_ENDED')
  assert.ok(fs.existsSync(session.directory), 'cleanup never deletes a copy that is still being edited')

  const ended = await service.act({ id: session.id, action: 'end' })
  assert.equal(ended.state, 'ended')
  assert.equal(ended.cleanup.removed, false)
  assert.equal(ended.cleanup.error.code, 'EBUSY')
  assert.match(ended.cleanup.error.message, /仍被外部编辑器占用/)
  assert.ok(fs.existsSync(session.directory), 'a failed cleanup keeps the directory and says so')

  blockRemoval = false
  const cleaned = await service.act({ id: session.id, action: 'cleanup' })
  assert.equal(cleaned.cleanup.removed, true)
  assert.equal(fs.existsSync(session.directory), false, 'the retried cleanup removes the directory')
  assert.equal(cleaned.state, 'ended')

  // Ending again is idempotent, and a new open for the same path starts a fresh session.
  const again = await service.act({ id: session.id, action: 'end' })
  assert.equal(again.state, 'ended')
  const reopened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(reopened.reused, false)
  assert.notEqual(reopened.session.id, session.id)
})

test('04.7 AC5: dispose stops watching without deleting a copy an editor may still hold', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/a.txt', 'a\n').put('/remote/b.txt', 'b\n')
  const state = { block: false }
  const removeDirectory = async directory => {
    if (state.block) return { removed: false, error: { code: 'EBUSY', message: '占用中' } }
    await fsp.rm(directory, { recursive: true, force: true }); return { removed: true }
  }
  const { service } = await setup(t, { sftp, removeDirectory })
  const editing = await service.open({ sessionId: 'S1', path: '/remote/a.txt' })
  const second = await service.open({ sessionId: 'S1', path: '/remote/b.txt' })
  state.block = true
  const ended = await service.act({ id: second.session.id, action: 'end' })
  assert.equal(ended.cleanup.removed, false)
  state.block = false
  await service.dispose()
  assert.ok(fs.existsSync(editing.session.directory), 'an editing session keeps its copy so an open editor never loses its file')
  assert.equal(fs.existsSync(second.session.directory), false, 'an ended session with leftover bytes is retried on dispose')
  await service.dispose()
})

test('04.7 AC1/AC2/AC6: a real detached script editor writes the copy through configured settings and the service writes it back', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-helper-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  const helper = path.join(root, 'script-editor.cjs')
  await fsp.writeFile(helper, ['const fs = require("node:fs")', 'const file = process.argv[2]', 'fs.appendFileSync(file, "脚本编辑器保存行。\\n", "utf8")'].join('\n'))
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', '原始内容\n')
  const { service, settingsState } = await setup(t, {
    sftp, launch: launchExternalEditor,
    settings: { 'editor.program': process.execPath, 'editor.arguments': helper + ' {file}' },
  })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.session.editor.command, process.execPath)
  assert.ok(Number.isInteger(opened.session.editor.pid) && opened.session.editor.pid > 0, 'a real detached process was started')
  assert.equal(settingsState.values['editor.arguments'], helper + ' {file}', 'the saved argument template was applied')
  const uploaded = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' ? item : null }, 'the script editor save is detected and written back', 12000)
  assert.equal(sftp.value('/remote/note.txt').toString('utf8'), '原始内容\n脚本编辑器保存行。\n')
  assert.equal(uploaded.baseline.sha256, sha256(Buffer.from('原始内容\n脚本编辑器保存行。\n')))
  const ended = await service.act({ id: opened.session.id, action: 'end' })
  assert.equal(ended.state, 'ended')
  assert.equal(ended.cleanup.removed, true)
  assert.equal(fs.existsSync(opened.session.directory), false)
})

const hiddenFiles = sftp => sftp.names('/remote').filter(name => name.startsWith('.'))
const publishedWrites = sftp => sftp.calls.filter(call => ['write', 'createWriteStream', 'appendFile', 'setstat', 'rename'].includes(call[0]))

const note = '/remote/note.txt'
const waitForConflict = service => until(() => sessionOf(service).state === 'conflict' && sessionOf(service), 'LINK-04 conflict')

// A separate process edits the backing directory. The SFTP callback adapter uses real
// file handles and a portable readlink fixture (no Windows symlink privileges needed).
test('LINK-04 AC1: external touch, same-size edit, deletion and retargeting of a confirmed link', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-link04-remote-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true }))
  const at = name => path.join(root, path.posix.basename(name))
  const target = '/remote/file.txt'
  const alias = '/remote/link.txt'
  const other = '/remote/other.txt'
  const regular = '/remote/plain.txt'
  const writes = []
  const attrsOf = st => ({ uid: st.uid, gid: st.gid, size: st.size, mode: st.mode, mtime: Math.floor(st.mtimeMs / 1000) })
  const sftp = { channel: () => ({
    end() {},
    lstat(name, cb) { fs.lstat(at(name), (err, st) => cb(err, st && (name === alias ? { mode: 0o120777 } : attrsOf(st)))) },
    readlink(name, cb) { fs.readFile(at(name), 'utf8', cb) },
    realpath(name, cb) { fs.readFile(at(name), 'utf8', (err, link) => cb(err, link && path.posix.resolve('/remote', link))) },
    open(name, flags, ...tail) { if (flags !== 'r') writes.push(name); fs.open(at(name), flags, 0o600, tail.at(-1)) },
    fstat(handle, cb) { fs.fstat(handle, (err, st) => cb(err, st && attrsOf(st))) },
    read: fs.read, write: fs.write, close: fs.close,
    setstat(name, attrs, cb) { fs.chmod(at(name), attrs.mode, cb) },
    rename(from, to, cb) { fs.rename(at(from), at(to), cb) },
    ext_openssh_rename(from, to, cb) { fs.rename(at(from), at(to), cb) },
    unlink(name, cb) { fs.unlink(at(name), cb) },
  }) }
  const change = (name, op) => execFileSync(process.execPath, ['-e', [
    "const fs = require('node:fs'); const [file, op] = process.argv.slice(1)",
    "if (op === 'delete') fs.unlinkSync(file)",
    "else { if (op !== 'touch') fs.writeFileSync(file, op); fs.utimesSync(file, 1800000000, 1800000000) }",
  ].join('\n'), at(name), op], { stdio: 'inherit', timeout: 10000 })
  for (const name of [target, other, regular]) await fsp.writeFile(at(name), 'base')
  await fsp.writeFile(at(alias), 'file.txt')
  const { service, workspace } = await managedSetup(t, { sftp })
  const open = async (name, linkTarget) => (await service.open({ sessionId: 'S1', path: name, linkTarget })).session
  await assert.rejects(open(alias), { code: 'EDITOR_TARGET_SYMLINK' })
  const link = await open(alias, 'file.txt')
  assert.equal(link.resolvedLinkTarget, target)
  assert.equal((await workspace.inspect(WS_HOST_A, alias)).resolvedLinkTarget, target)
  await fsp.writeFile(link.localPath, 'same')
  await until(() => sessionOf(service).state === 'uploaded', 'confirmed target written')
  assert.equal(await fsp.readFile(at(alias), 'utf8'), 'file.txt')
  assert.equal(await fsp.readFile(at(target), 'utf8'), 'same')
  change(other, 'same')
  change(alias, 'other.txt')
  writes.length = 0
  await fsp.writeFile(link.localPath, 'must not follow')
  assert.equal((await waitForConflict(service)).conflict.reasonCode, 'EDITOR_LINK_CHANGED')
  const reviewed = await service.act({ id: link.id, action: 'review' })
  assert.equal(reviewed.conflict.canOverwrite, false)
  assert.equal(reviewed.conflict.canReload, false)
  assert.deepEqual(writes, [])
  await service.act({ id: link.id, action: 'end' })
  const item = await open(regular)
  const state = () => service.list({ sessionId: 'S1' }).find(entry => entry.id === item.id)
  assert.equal(item.baseline.mtime, (await workspace.inspect(WS_HOST_A, regular)).baseline.mtime)
  change(regular, 'touch')
  await fsp.writeFile(item.localPath, 'edit')
  await until(() => state().state === 'uploaded', 'touch is not a conflict')
  const uploaded = state().baseline
  assert.equal(await fsp.readFile(at(regular), 'utf8'), 'edit')
  assert.equal(uploaded.mtime, Math.floor((await fsp.stat(at(regular))).mtimeMs / 1000))
  assert.deepEqual(uploaded, (await workspace.inspect(WS_HOST_A, regular)).baseline)
  writes.length = 0
  change(regular, 'evil')
  await fsp.utimes(at(regular), uploaded.mtime, uploaded.mtime)
  await fsp.writeFile(item.localPath, 'local')
  await until(() => state().conflict?.code === 'EDITOR_REMOTE_CHANGED', 'same size and mtime conflict')
  assert.deepEqual(writes, [])
  await decide(service, item.id, 'reload')
  change(regular, 'delete')
  await fsp.writeFile(item.localPath, 'new content')
  await until(() => state().conflict?.remoteMissing, 'deleted remote conflict')
  const missing = await service.act({ id: item.id, action: 'review' })
  change(regular, 'recreated')
  await assert.rejects(service.act({ id: item.id, action: 'overwrite', confirm: true, conflictToken: missing.conflict.token }), { code: 'EDITOR_CONFLICT_STALE' })
  assert.equal(await fsp.readFile(at(regular), 'utf8'), 'recreated')
  assert.deepEqual(writes, [])
})


async function conflictFixture(t, options = {}) {
  const sftp = new FakeSftp().put(note, 'one\nbase\nthree\n')
  const env = await managedSetup(t, { sftp, ...options })
  const { session } = await env.service.open({ sessionId: 'S1', path: note })
  const act = (action, extra = {}) => env.service.act({ id: session.id, action, ...extra })
  sftp.calls.length = 0
  sftp.put(note, 'one\nthem\nthree\n')
  await fsp.writeFile(session.localPath, 'one\nmine\nthree\n')
  await waitForConflict(env.service)
  return { ...env, act, session }
}

test('LINK-04 AC2/3: bounded read-only review, cancel, private save-as and confirmed overwrite with retained remote', async t => {
  const revealed = []
  const { service, act, session, sftp, workspace } = await conflictFixture(t, { reveal: async (...args) => revealed.push(args) })
  const review = await act('review')
  const { token, diff } = review.conflict
  assert.deepEqual(diff.lines.map(line => [line.side, line.number, line.text.trim().split(' ')[0]]), [['local', 2, 'mine'], ['remote', 2, 'them']])
  assert.equal(sessionOf(service).conflict.diff, undefined)
  assert.equal(sessionOf(service).backup, null)
  assert.equal(fs.existsSync(path.join(workspace.root, 'conflicts')), false)
  await assert.rejects(act('overwrite', { conflictToken: token }), { code: 'EDITOR_CONFIRMATION_REQUIRED' })
  await assert.rejects(act('reload', { confirm: true, conflictToken: 'unseen' }), { code: 'EDITOR_CONFLICT_STALE' })
  const copy = await act('saveAs', { confirm: true, conflictToken: token })
  assert.equal(copy.state, 'conflict')
  assert.deepEqual(copy.baseline, session.baseline)
  assert.equal((await workspace.inspect(WS_HOST_A, note)).baseline.sha256, session.baseline.sha256)
  assert.equal(await fsp.readFile(copy.backup.path, 'utf8'), 'one\nmine\nthree\n')
  await assert.rejects(act('revealBackup', { backupId: session.localPath }), { code: 'EDITOR_BACKUP_NOT_FOUND' })
  await act('revealBackup', { backupId: copy.backup.id })
  assert.deepEqual(revealed, [[copy.backup.path, 'reveal']])
  await assert.rejects(act('overwrite', { confirm: true, conflictToken: token }), { code: 'EDITOR_CONFLICT_STALE' })
  assert.deepEqual(publishedWrites(sftp), [])
  const saved = await decide(service, session.id, 'overwrite')
  assert.equal(saved.state, 'uploaded')
  assert.equal(saved.backup.kind, 'remote')
  assert.equal(saved.previousVersion.sha256, sha256('one\nthem\nthree\n'))
  assert.equal(sftp.value(note).toString(), 'one\nmine\nthree\n')
  await fsp.writeFile(session.localPath, 'edited after resolution\n')
  await until(() => sftp.value(note)?.toString() === 'edited after resolution\n', 'new edits upload normally')
  await act('end')
  assert.equal(await fsp.readFile(saved.backup.path, 'utf8'), 'one\nthem\nthree\n')
  assert.equal(await fsp.readFile(copy.backup.path, 'utf8'), 'one\nmine\nthree\n')
})

test('LINK-04 AC2: reload retains the local candidate without echoing, binary review has no text', async t => {
  const { service, act, session, sftp } = await conflictFixture(t)
  sftp.put(note, Buffer.from([0, 255, 20]))
  const { conflict } = await act('review')
  assert.deepEqual(conflict.diff.lines, [])
  assert.match(conflict.diff.summary, /二进制/)
  assert.equal(conflict.remoteSha256, sha256(sftp.value(note)))
  assert.equal(conflict.canReload, false)
  await assert.rejects(act('reload', { confirm: true, conflictToken: conflict.token }), { code: 'EDITOR_CONFLICT_BLOCKED' })
  sftp.put(note, 'reloaded')
  const reloaded = await decide(service, session.id, 'reload')
  assert.equal(reloaded.backup.kind, 'local')
  assert.equal(await fsp.readFile(reloaded.backup.path, 'utf8'), 'one\nmine\nthree\n')
  assert.deepEqual(await fsp.readFile(session.localPath), sftp.value(note))
  await delay(350)
  assert.deepEqual(publishedWrites(sftp), [])
  await fsp.writeFile(session.localPath, 'still watching')
  await until(() => sftp.value(note)?.toString() === 'still watching', 'reload resumes monitoring')
})

test('LINK-04 AC3: stale confirmation, failed backup and another writer during backup never publish', async t => {
  const { act, session, sftp, workspace, service } = await conflictFixture(t)
  const stale = { code: 'EDITOR_CONFLICT_STALE' }
  const approve = token => act('overwrite', { confirm: true, conflictToken: token })
  const first = await act('review')
  await fsp.writeFile(session.localPath, 'mine 2')
  await assert.rejects(approve(first.conflict.token), stale)
  const second = await act('review')
  sftp.put(note, 'changed again')
  await assert.rejects(approve(second.conflict.token), stale)
  const preserve = workspace.saveConflictCopy
  workspace.saveConflictCopy = async () => { throw new Error('disk full') }
  for (const action of ['overwrite', 'reload']) await assert.rejects(decide(service, session.id, action), { code: 'EDITOR_BACKUP_FAILED' })
  workspace.saveConflictCopy = async data => { const saved = await preserve(data); sftp.put(note, 'another writer'); return saved }
  await assert.rejects(decide(service, session.id, 'overwrite'), stale)
  assert.equal(await fsp.readFile(sessionOf(service).backup.path, 'utf8'), 'changed again')
  workspace.saveConflictCopy = async data => { const saved = await preserve(data); await fsp.writeFile(session.localPath, 'mine 3'); return saved }
  await assert.rejects(decide(service, session.id, 'reload'), stale)
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'mine 3')
  assert.equal((await act('review')).conflict.remoteSha256, sha256(Buffer.from('another writer')))
  assert.equal(sessionOf(service).state, 'conflict')
  assert.equal(sftp.value(note).toString(), 'another writer')
  assert.deepEqual(publishedWrites(sftp), [])
})

test('LINK-04 AC3: a mismatch at readback does not advance the reviewed baseline', async t => {
  const { service, sftp, act, session, workspace } = await conflictFixture(t, { uploadCopy: async args => {
    const result = await replaceRemoteFile(args)
    sftp.put(note, 'external save after publish')
    return result
  } })
  const result = await decide(service, session.id, 'overwrite')
  assert.equal(result.state, 'conflict')
  assert.equal(result.conflict.code, 'EDITOR_VERIFY_MISMATCH')
  assert.equal(result.lastUpload.verified, false)
  assert.deepEqual(result.baseline, session.baseline)
  assert.equal((await workspace.inspect(WS_HOST_A, note)).baseline.sha256, session.baseline.sha256)
  assert.equal((await act('review')).conflict.remoteSha256, sha256(sftp.value(note)))
})

test('LINK-04 AC3: remote changes during staging, fresh conflict instead of publishing the reviewed candidate', async t => {
  const { service, session, sftp, act } = await conflictFixture(t, { uploadCopy: args => {
    sftp.put(note, 'one\nlate\nthree\n')
    return replaceRemoteFile(args)
  } })
  const result = await decide(service, session.id, 'overwrite')
  assert.equal(result.state, 'conflict')
  assert.equal(result.conflict.reasonCode, 'TRANSFER_BASELINE_CHANGED')
  assert.equal(sftp.value(note).toString(), 'one\nlate\nthree\n')
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.ok((await act('review')).conflict.diff.lines.some(row => row.text.includes('late')))
})


test('04.7 remote replacement preserves mode, uid and gid and leaves no staging artifacts', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n', { mode: 0o100640, uid: 2001, gid: 2002 })
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(opened.session.localPath, path.join(opened.session.directory, 'note.txt'))
  await fsp.writeFile(opened.session.localPath, 'permission-safe\n')
  await until(async () => sessionOf(service).state === 'uploaded' && sftp.value('/remote/note.txt').toString() === 'permission-safe\n', 'metadata-preserving upload')
  const node = sftp.nodes.get('/remote/note.txt')
  assert.equal(node.mode & 0o7777, 0o640)
  assert.equal(node.uid, 2001)
  assert.equal(node.gid, 2002)
  const staged = sftp.calls.find(call => call[0] === 'setstat' && call[1].startsWith('/remote/.'))
  assert.ok(staged, 'metadata was applied to the private staging file before publishing')
  assert.deepEqual(staged[2], { mode: 0o640, uid: 2001, gid: 2002 })
  assert.deepEqual(hiddenFiles(sftp), [])
})

test('04.7 metadata rejection cancels replacement without modifying the original or leaving staging files', async t => {
  const original = 'original\n'
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original, { mode: 0o100640, uid: 2001, gid: 2002 })
  sftp.failWhere('setstat', args => String(args[0]).startsWith('/remote/.'), 4)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'must-not-publish\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_METADATA_PRESERVE_FAILED' ? item : null }, 'metadata rejection')
  assert.equal(failed.state, 'error')
  assert.match(failed.error.message, /无法保留远端原文件的权限或属主/)
  assert.equal(failed.recoveryPending, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), original)
  assert.equal(sftp.nodes.get('/remote/note.txt').mode & 0o7777, 0o640)
  assert.equal(sftp.nodes.get('/remote/note.txt').uid, 2001)
  assert.deepEqual(hiddenFiles(sftp), [])
})

test('04.7 invalid local saves write nothing and wait for explicit retry', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'short\n')
  const { service } = await setup(t, { sftp, maxBytes: 64 })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const local = opened.session.localPath
  sftp.calls.length = 0
  await fsp.writeFile(local, Buffer.from([0, 1, 2]))
  const binary = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_LOCAL_NOT_TEXT' ? item : null }, 'local binary rejection')
  assert.equal(binary.state, 'error')
  assert.equal(binary.canRetry, true)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'short\n')
  assert.deepEqual(publishedWrites(sftp), [])

  // A repaired local save is not uploaded until the user explicitly retries.
  await fsp.writeFile(local, 'valid\n')
  await delay(220)
  assert.equal(sessionOf(service).state, 'error')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'short\n')
  assert.deepEqual(publishedWrites(sftp), [])
  const retried = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(retried.state, 'uploaded')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'valid\n')

  sftp.calls.length = 0
  await fsp.writeFile(local, 'x'.repeat(65))
  const oversized = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_LOCAL_TOO_LARGE' ? item : null }, 'local size rejection')
  assert.equal(oversized.state, 'error')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'valid\n')
  assert.deepEqual(publishedWrites(sftp), [])
})

test('04.7 changed remote binary or directory becomes a conflict rather than an error or overwrite', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/a.txt', 'original-a\n').put('/remote/b.txt', 'original-b\n')
  const { service } = await setup(t, { sftp })
  const a = await service.open({ sessionId: 'S1', path: '/remote/a.txt' })
  const b = await service.open({ sessionId: 'S1', path: '/remote/b.txt' })
  sftp.calls.length = 0
  sftp.put('/remote/a.txt', Buffer.from([0x66, 0x00, 0x6f]))
  sftp.remove('/remote/b.txt').dir('/remote/b.txt')
  await fsp.writeFile(a.session.localPath, 'local-a\n')
  await fsp.writeFile(b.session.localPath, 'local-b\n')
  const gate = async (id, reason) => until(async () => {
    const item = service.list({ sessionId: 'S1' }).find(entry => entry.id === id)
    return item?.state === 'conflict' && item.conflict?.reasonCode === reason ? item : null
  }, 'remote gate ' + reason)
  const ca = await gate(a.session.id, 'EDITOR_NOT_TEXT')
  assert.equal(ca.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.equal(ca.error, null)
  const cb = await gate(b.session.id, 'EDITOR_TARGET_DIRECTORY')
  assert.equal(cb.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.equal(sftp.nodes.get('/remote/b.txt').kind, 'directory')
  assert.deepEqual(sftp.value('/remote/a.txt'), Buffer.from([0x66, 0x00, 0x6f]))
  assert.deepEqual(publishedWrites(sftp), [])
})

test('04.7 upload publishes the frozen snapshot even when the local copy changes after the first chunk', async t => {
  const original = Buffer.from('start\n')
  const second = Buffer.concat([Buffer.from('A'.repeat(TRANSFER_CHUNK_BYTES + 128)), Buffer.from('\n第二版\n')])
  const third = Buffer.from('第三版（在首个上传进行中写入）\n')
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  let local = null; let changed = false; let frozenAfterEdit = null
  const seen = []
  const uploadCopy = async ({ hooks, ...args }) => {
    seen.push(sha256(args.bytes))
    return replaceRemoteFile({ ...args, hooks: { ...hooks, onBytes: async count => {
      await hooks.onBytes(count)
      if (!changed) {
        changed = true
        await fsp.writeFile(local, third)
        frozenAfterEdit = sha256(args.bytes)
      }
    } } })
  }
  const { service } = await setup(t, { sftp, uploadCopy })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  local = opened.session.localPath
  await fsp.writeFile(local, second)
  const uploaded = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.baseline.sha256 === sha256(third) ? item : null }, 'both snapshots uploaded in order', 12000)
  assert.equal(frozenAfterEdit, sha256(second), 'the in-flight upload did not switch to the newer local bytes')
  assert.deepEqual(seen, [sha256(second), sha256(third)])
  assert.equal(uploaded.baseline.sha256, sha256(third))
  assert.deepEqual(sftp.value('/remote/note.txt'), third)
  assert.deepEqual(hiddenFiles(sftp), [])
})

test('04.7 lost publish response reconciles the exact committed bytes and does not upload twice', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  sftp.failAfter('rename', args => String(args[0]).startsWith('/remote/.') && args[0].endsWith('.part') && args[1] === '/remote/note.txt', 6)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'committed once\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_RECOVERY_PENDING' ? item : null }, 'ambiguous publish response')
  assert.equal(failed.state, 'error')
  assert.equal(failed.recoveryPending, true)
  assert.equal(failed.lastUpload, null, 'an unacknowledged replacement is not reported as uploaded')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'committed once\n')
  assert.equal(hiddenFiles(sftp).length, 1)
  assert.ok(hiddenFiles(sftp).every(name => name.endsWith('.part.bak')))
  assert.equal(sftp.value('/remote/' + hiddenFiles(sftp)[0]).toString(), 'original\n')

  sftp.clearFailures(); sftp.calls.length = 0
  const recovered = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(recovered.state, 'uploaded')
  assert.equal(recovered.recoveryPending, false)
  assert.equal(recovered.lastUpload.mode, 'recovery')
  assert.equal(recovered.lastUpload.verified, true)
  assert.equal(recovered.uploadedSha, sha256(Buffer.from('committed once\n')))
  assert.equal(sftp.calls.some(call => call[0] === 'write' || call[0] === 'rename'), false, 'the already committed bytes were neither rewritten nor republished; read-only hashing is allowed')
  assert.deepEqual(hiddenFiles(sftp), [])
})

test('04.7 response lost before the backup rename restores the original baseline and retries cleanly', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  sftp.failWhere('rename', args => args[0] === '/remote/note.txt' && String(args[1]).endsWith('.part.bak'), 6)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'retry works\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.error ? item : null }, 'lost rename response')
  assert.equal(failed.recoveryPending, true)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'original\n')
  assert.ok(hiddenFiles(sftp).some(name => name.endsWith('.part')))
  assert.equal(hiddenFiles(sftp).some(name => name.endsWith('.bak')), false)

  sftp.clearFailures()
  const recovered = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(recovered.state, 'uploaded')
  assert.equal(recovered.recoveryPending, false)
  assert.equal(recovered.lastUpload.mode, 'save')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'retry works\n')
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.deepEqual(sftp.names('/remote'), ['note.txt'])
})

test('04.7 restored original with a leftover staging file clears it before a retry writes', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  sftp.failWhere('rename', args => String(args[0]).startsWith('/remote/.') && args[0].endsWith('.part') && args[1] === '/remote/note.txt', 4)
  sftp.failWhere('unlink', args => String(args[0]).endsWith('.part'), 4)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'after cleanup\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_UPLOAD_FAILED' ? item : null }, 'publish rejected after rollback')
  assert.match(failed.error.message, /已恢复远端原内容/)
  assert.match(failed.error.message, /尚未清理/)
  assert.equal(failed.recoveryPending, true)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'original\n')
  assert.equal(hiddenFiles(sftp).filter(name => name.endsWith('.part')).length, 1)
  assert.equal(hiddenFiles(sftp).some(name => name.endsWith('.bak')), false)

  sftp.clearFailures()
  const recovered = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(recovered.state, 'uploaded')
  assert.equal(recovered.recoveryPending, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'after cleanup\n')
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.deepEqual(sftp.names('/remote'), ['note.txt'])
})

test('04.7 rollback failure keeps the original in the hidden backup and recovers it before retry', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'only original copy\n')
  sftp.failWhere('rename', args => args[0].endsWith('.part') && args[1] === '/remote/note.txt', 4)
  sftp.failWhere('rename', args => args[0].endsWith('.part.bak') && args[1] === '/remote/note.txt', 4)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'eventual save\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.error?.code === 'EDITOR_RECOVERY_PENDING' ? item : null }, 'rollback failure')
  assert.match(failed.error.message, /可能仍保存在同目录的隐藏备份中/)
  assert.equal(failed.recoveryPending, true)
  assert.equal(sftp.nodes.has('/remote/note.txt'), false)
  const backup = hiddenFiles(sftp).find(name => name.endsWith('.bak'))
  assert.ok(backup)
  assert.equal(sftp.value('/remote/' + backup).toString(), 'only original copy\n')

  sftp.clearFailures()
  const recovered = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(recovered.state, 'uploaded')
  assert.equal(recovered.recoveryPending, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'eventual save\n')
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.deepEqual(sftp.names('/remote'), ['note.txt'])
})

test('04.7 a committed upload with backup cleanup pending stays uploaded and cleans before the next save', async t => {
  const original = 'original\n'; const second = 'second\n'; const third = 'third\n'
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  sftp.failWhere('unlink', args => String(args[0]).endsWith('.part.bak'), 4)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, second)
  const committed = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.lastUpload ? item : null }, 'commit despite backup cleanup failure')
  assert.equal(committed.lastUpload.verified, true)
  assert.equal(committed.lastUpload.cleanupPending, true)
  assert.equal(committed.recoveryPending, true)
  assert.equal(committed.error, null)
  assert.equal(sftp.value('/remote/note.txt').toString(), second)
  assert.equal(hiddenFiles(sftp).length, 1)
  assert.ok(hiddenFiles(sftp)[0].endsWith('.part.bak'))
  assert.deepEqual(committed.recovery, { residualBackup: '/remote/' + hiddenFiles(sftp)[0] })

  assert.equal(committed.canRetry, true)
  assert.equal(committed.retryBlockedReason, null)
  sftp.clearFailures(); sftp.calls.length = 0
  const cleaned = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(cleaned.state, 'uploaded', 'cleanup-only retry keeps the acknowledged upload')
  assert.equal(cleaned.recoveryPending, false)
  assert.equal(cleaned.recovery, null)
  assert.equal(cleaned.lastUpload.cleanupPending, false)
  assert.equal(cleaned.lastUpload.mode, 'save')
  assert.equal(cleaned.canRetry, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), second)
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.equal(sftp.calls.some(call => call[0] === 'open' || call[0] === 'write'), false, 'cleanup-only retry does not upload again')
  await assert.rejects(service.act({ id: opened.session.id, action: 'retry' }), error => error.code === 'EDITOR_NOT_FAILED')

  sftp.calls.length = 0
  await fsp.writeFile(opened.session.localPath, third)
  const next = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.baseline.sha256 === sha256(Buffer.from(third)) ? item : null }, 'next save after cleanup')
  assert.equal(next.recoveryPending, false)
  assert.equal(next.lastUpload.cleanupPending, false)
  assert.equal(next.lastUpload.mode, 'save')
  assert.equal(sftp.value('/remote/note.txt').toString(), third)
  assert.deepEqual(hiddenFiles(sftp), [])
})

test('04.7 ending editing still allows an explicit cleanup-only retry and never revives the session', async t => {
  const original = 'original\n'; const second = 'second\n'
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', original)
  sftp.failWhere('unlink', args => String(args[0]).endsWith('.part.bak'), 4)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, second)
  const committed = await until(async () => { const item = sessionOf(service); return item.state === 'uploaded' && item.lastUpload?.cleanupPending ? item : null }, 'commit with cleanup pending before ending')
  assert.equal(committed.recoveryPending, true)

  const ended = await service.act({ id: opened.session.id, action: 'end' })
  assert.equal(ended.state, 'ended')
  assert.equal(ended.recoveryPending, true)
  assert.equal(ended.canRetry, true)
  assert.equal(ended.retryBlockedReason, null)
  const listed = service.list({ sessionId: 'S1' }).find(item => item.id === opened.session.id)
  assert.equal(listed.state, 'ended', 'pending remote recovery keeps the ended session visible')

  // A failed cleanup retry must also remain ended. Otherwise the next successful
  // retry sees error state and mistakes cleanup for a new acknowledged upload.
  sftp.calls.length = 0
  const stillPending = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(stillPending.state, 'ended', 'a failed cleanup retry cannot turn ended back into error')
  assert.equal(stillPending.recoveryPending, true)
  assert.equal(stillPending.canRetry, true)
  assert.equal(stillPending.error?.code, 'EDITOR_RECOVERY_PENDING')
  assert.equal(stillPending.lastUpload.mode, 'save')
  assert.equal(sftp.value('/remote/note.txt').toString(), second)
  assert.equal(hiddenFiles(sftp).length, 1, 'the failed cleanup leaves the backup for another retry')
  assert.equal(sftp.calls.some(call => call[0] === 'write' || call[0] === 'rename'), false)

  sftp.clearFailures(); sftp.calls.length = 0
  const cleaned = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(cleaned.state, 'ended', 'cleanup-only retry must not revive an ended session')
  assert.equal(cleaned.recoveryPending, false)
  assert.equal(cleaned.lastUpload.cleanupPending, false)
  assert.equal(cleaned.lastUpload.mode, 'save')
  assert.equal(cleaned.canRetry, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), second)
  assert.deepEqual(hiddenFiles(sftp), [])
  assert.equal(sftp.calls.some(call => call[0] === 'open' || call[0] === 'write'), false)
})

test('04.7 explicit overwrite of a missing target reconciles both an unpublished and an applied response loss', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  const { service } = await setup(t, { sftp })
  const open = () => service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const overwrite = async (id, text) => {
    const current = service.list({ sessionId: 'S1' }).find(item => item.id === id)
    await fsp.writeFile(current.localPath, text)
    const missing = await until(async () => { const item = service.list({ sessionId: 'S1' }).find(entry => entry.id === id); return item.state === 'conflict' && item.conflict?.code === 'EDITOR_REMOTE_MISSING' ? item : null }, 'missing remote before explicit overwrite')
    assert.equal(missing.id, id)
    const attempted = await decide(service, id, 'overwrite')
    assert.equal(attempted.state, 'error')
    assert.equal(attempted.recoveryPending, true)
    return attempted
  }

  const first = await open()
  sftp.remove('/remote/note.txt')
  sftp.failWhere('rename', args => String(args[0]).endsWith('.part') && args[1] === '/remote/note.txt', 6)
  let attempted = await overwrite(first.session.id, 'created by overwrite\n')
  assert.equal(sftp.nodes.has('/remote/note.txt'), false)
  assert.ok(hiddenFiles(sftp).some(name => name.endsWith('.part') && !name.endsWith('.bak')))
  sftp.clearFailures()
  const resolved = await service.act({ id: first.session.id, action: 'retry' })
  assert.equal(resolved.state, 'conflict')
  assert.equal(resolved.conflict.code, 'EDITOR_REMOTE_MISSING')
  assert.equal(resolved.recoveryPending, false)
  assert.deepEqual(hiddenFiles(sftp), [], 'unpublished explicit-create staging bytes are cleaned up')
  assert.equal(sftp.nodes.has('/remote/note.txt'), false)
  const recreated = await decide(service, first.session.id, 'overwrite')
  assert.equal(recreated.state, 'uploaded')
  assert.equal(recreated.lastUpload.mode, 'overwrite')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'created by overwrite\n')

  sftp.remove('/remote/note.txt')
  sftp.failAfter('rename', args => String(args[0]).endsWith('.part') && args[1] === '/remote/note.txt', 6)
  attempted = await overwrite(first.session.id, 'created with lost ack\n')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'created with lost ack\n')
  assert.deepEqual(hiddenFiles(sftp), [], 'the published staging file no longer exists')
  sftp.clearFailures(); sftp.calls.length = 0
  const confirmed = await service.act({ id: first.session.id, action: 'retry' })
  assert.equal(confirmed.state, 'uploaded')
  assert.equal(confirmed.recoveryPending, false)
  assert.equal(confirmed.lastUpload.mode, 'recovery')
  assert.equal(confirmed.uploadedSha, sha256(Buffer.from('created with lost ack\n')))
  assert.equal(sftp.calls.some(call => call[0] === 'write' || call[0] === 'rename'), false, 'the acknowledged creation is verified read-only and not rewritten')
})

test('04.7 default snapshots omit local paths and raw launch errors do not leak them', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'private source\n')
  const { service, tempDir } = await setup(t, { sftp, exposeLocalPaths: false })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal('localPath' in opened.session, false)
  assert.equal('directory' in opened.session, false)
  const serialized = JSON.stringify(opened)
  assert.equal(serialized.includes(tempDir), false)
  assert.equal(serialized.includes('private source'), false)
  assert.equal(service.list({ sessionId: 'S1' }).some(item => 'localPath' in item || 'directory' in item), false)

  const secretMarker = 'raw-local-error-must-not-escape'
  let attempts = 0; let leakedLocal = null
  const second = await setup(t, { sftp: new FakeSftp().dir('/remote').put('/remote/b.txt', 'other\n'), launch: async invocation => {
    attempts++; leakedLocal = invocation.arguments[0]
    throw new Error('spawn ENOENT: ' + leakedLocal + ' token=' + secretMarker)
  } })
  await assert.rejects(second.service.open({ sessionId: 'S1', path: '/remote/b.txt' }), error => {
    assert.equal(error.status, 502)
    assert.equal(error.code, 'EDITOR_LAUNCH_FAILED')
    const visible = JSON.stringify({ message: error.message, details: error.details })
    assert.equal(visible.includes(leakedLocal), false)
    assert.equal(visible.includes(secretMarker), false)
    assert.match(error.message, /本次临时目录已清理/)
    return true
  })
  assert.equal(attempts, 1)
  assert.equal(second.service.list({ sessionId: 'S1' }).length, 0)
  assert.deepEqual(await fsp.readdir(second.tempDir), [])
})

test('04.7 Windows batch programs are refused before launch and their private copy is removed', async t => {
  for (const program of ['C:\\Program Files\\Untrusted\\editor.cmd', 'D:\\Tools\\EDITOR.BAT']) {
    const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'safe remote\n')
    const { service, tempDir, launches } = await setup(t, { sftp, settings: { 'editor.program': program } })
    await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => {
      assert.equal(error.status, 400)
      assert.equal(error.code, 'EDITOR_UNSAFE_PROGRAM')
      assert.equal(error.message.includes(tempDir), false)
      assert.equal(error.details.cleanup.removed, true)
      return true
    })
    assert.equal(launches.length, 0)
    assert.deepEqual(await fsp.readdir(tempDir), [])
    assert.equal(sftp.value('/remote/note.txt').toString(), 'safe remote\n')
  }
})

test('04.7 Windows private-directory ACL helper uses the current user SID and sanitizes failures', async () => {
  const calls = []
  const directory = 'C:\\Users\\alice\\AppData\\Local\\Temp\\sd-editor-acl-test'
  const systemRoot = 'C:\\Windows-Test-SystemRoot'
  const success = await securePrivateDirectory(directory, { systemRoot, exec: async (file, args) => {
    calls.push([file, args])
    if (file.endsWith('\\System32\\whoami.exe')) return '"desktop\\alice","S-1-5-21-987654321-222-333-1001"\r\n'
    if (args.length === 1) return directory + ' DESKTOP\\alice:(OI)(CI)(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n'
    return 'Successfully processed 1 files; Failed processing 0 files'
  } })
  assert.deepEqual(success, { secured: true })
  assert.deepEqual(calls, [
    ['C:\\Windows-Test-SystemRoot\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh']],
    ['C:\\Windows-Test-SystemRoot\\System32\\icacls.exe', [directory, '/inheritance:r', '/grant:r', '*S-1-5-21-987654321-222-333-1001:(OI)(CI)F']],
    ['C:\\Windows-Test-SystemRoot\\System32\\icacls.exe', [directory]],
  ], 'only the absolute System32 tools are invoked; the effective DACL is read back after granting')
  for (const effective of ['C:\\temp DESKTOP\\alice:(I)(OI)(CI)(F)', 'C:\\temp Everyone:(OI)(CI)(F)'] ) {
    let step = 0
    const bad = await securePrivateDirectory(directory, { systemRoot, exec: async () => { step++; return step === 1 ? '"desktop\\alice","S-1-5-21-987654321-222-333-1001"\r\n' : step === 3 ? effective : '' } })
    assert.equal(bad.secured, false, 'refuse an inherited or overly broad effective DACL: ' + effective)
  }
  let second = null
  const failed = await securePrivateDirectory(directory, { exec: async () => { if (second === null) { second = 'icacls'; throw new Error('Access denied for ' + directory) } return 'no-user' } })
  assert.equal(failed.secured, false)
  assert.equal(failed.error.code, 'EDITOR_PRIVATE_COPY_FAILED')
  assert.equal(JSON.stringify(failed).includes(directory), false)
  const malformed = await securePrivateDirectory(directory, { exec: async () => '"no sid here"' })
  assert.equal(malformed.secured, false)
  assert.equal(JSON.stringify(malformed).includes(directory), false)
})

test('04.7 Windows private-directory ACL removes only SYSTEM and Administrators grants and verifies the result', async () => {
  const directory = 'C:\\private copies\\editor'
  const grant = directory + ' DESKTOP\\alice:(OI)(CI)(F)'
  const system = 'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)'
  const admins = 'BUILTIN\\Administrators:(OI)(CI)(F)'
  const initial = [grant, system, admins].join('\r\n    ')
  const systemRoot = 'C:\\Windows-Test-SystemRoot'
  const icacls = path.win32.join(systemRoot, 'System32', 'icacls.exe')
  const remove = [icacls, [directory, '/remove:g', '*S-1-5-18', '*S-1-5-32-544']]
  const read = [icacls, [directory]]
  for (const { after, failure } of [
    { after: grant },
    { after: grant + '\r\n    ' + system },
    { after: grant + '\r\n    Everyone:(R)' },
    { after: grant + '\r\n    NT AUTHORITY\\SYSTEM:(DENY)(W)' },
    { after: directory + ' DESKTOP\\alice:(I)(OI)(CI)(F)' },
    { failure: 'remove' },
    { failure: 'readback' },
  ]) {
    const calls = []
    let reads = 0
    const result = await securePrivateDirectory(directory, { systemRoot, exec: async (file, args) => {
      if (file.endsWith('whoami.exe')) return '"desktop\\alice","S-1-5-21-987654321-222-333-1001"'
      if (args[1] === '/inheritance:r') return ''
      calls.push([file, args])
      if (args.length === 1 && ++reads === 1) return initial
      if ((args[1] === '/remove:g' && failure === 'remove') || (reads === 2 && failure === 'readback')) {
        throw new Error('Access denied for ' + directory)
      }
      return args.length === 1 ? after : ''
    } })
    assert.deepEqual(calls, failure === 'remove' ? [read, remove] : [read, remove, read])
    if (after === grant) {
      assert.deepEqual(result, { secured: true })
    } else {
      assert.equal(result.secured, false, failure || after)
      assert.equal(result.error.code, 'EDITOR_PRIVATE_COPY_FAILED')
      assert.equal(result.error.message.includes(directory), false)
    }
  }
})

test('04.7 Windows private-directory ACL secures a real directory with explicit SYSTEM and Administrators grants', { skip: process.platform !== 'win32' }, async t => {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-acl-'))
  t.after(() => fsp.rm(directory, { recursive: true, force: true }))
  const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe')
  execFileSync(icacls, [directory, '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'])
  const grants = () => execFileSync(icacls, [directory], { encoding: 'utf8' }).split(/\r?\n/).filter(line => line.endsWith(':(OI)(CI)(F)'))
  assert.ok(grants().length >= 2)
  assert.deepEqual(await securePrivateDirectory(directory), { secured: true })
  assert.equal(grants().length, 1)
})

test('04.7 Windows private-directory ACL separates low integrity labels from access grants', async () => {
  const directory = 'C:\\private copies\\editor'
  const grant = directory + ' DESKTOP\\alice:(OI)(CI)(F)'
  const inheritedLabel = 'Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'
  const check = (...entries) => securePrivateDirectory(directory, { exec: async (file, args) => {
    if (file.endsWith('whoami.exe')) return '"desktop\\alice","S-1-5-21-987654321-222-333-1001"'
    return args.length === 1 ? entries.join('\r\n    ') + '\r\n' : ''
  } })
  for (const label of [inheritedLabel, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)', '强制标签\\低强制级别:(I)(OI)(CI)(NW)']) {
    assert.deepEqual(await check(grant, label), { secured: true }, label)
  }
  for (const entries of [
    [inheritedLabel],
    [directory + ' DESKTOP\\alice:(I)(OI)(CI)(F)', inheritedLabel],
    [directory + ' DESKTOP\\alice:(OI)(CI)(RX)', inheritedLabel],
    [grant, 'Everyone:(OI)(CI)(R)', inheritedLabel],
    [grant, 'DESKTOP\\alice:(I)(F)', inheritedLabel],
    [grant, 'Everyone:(I)(OI)(CI)(NW)'],
    [grant, 'Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(F)'],
  ]) {
    assert.equal((await check(...entries)).secured, false, entries.join(' / '))
  }
})

test('04.7 failed directory protection never launches an editor and removes the private copy', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'keep me\n')
  const secretDirectory = 'C:\\private-parent-marker\\copy'
  const { service, tempDir, launches } = await setup(t, { sftp, secureDirectory: async () => { throw new Error('ACL failed at ' + secretDirectory) } })
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => {
    assert.equal(error.status, 500)
    assert.equal(error.code, 'EDITOR_PRIVATE_COPY_FAILED')
    assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes('private-parent-marker'), false)
    assert.equal(error.details.cleanup.removed, true)
    return true
  })
  assert.equal(launches.length, 0)
  assert.deepEqual(await fsp.readdir(tempDir), [])
  assert.equal(service.list({ sessionId: 'S1' }).length, 0)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'keep me\n')
})

test('04.7 concurrent opens join one copy and launch, and dispose waits for an in-flight open', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'one copy\n')
  let protections = 0
  const joined = await setup(t, { sftp, secureDirectory: async () => { protections++; await delay(35); return { secured: true } } })
  const [a, b] = await Promise.all([
    joined.service.open({ sessionId: 'S1', path: '/remote/note.txt' }),
    joined.service.open({ sessionId: 'S1', path: '/remote/note.txt' }),
  ])
  assert.equal(a.session.id, b.session.id)
  assert.deepEqual([a.reused, b.reused].sort(), [false, true])
  assert.equal(protections, 1)
  assert.equal(joined.launches.length, 1)
  assert.equal(joined.service.list({ sessionId: 'S1' }).length, 1)

  let release; let enteredResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  const pending = await setup(t, { sftp: new FakeSftp().dir('/remote').put('/remote/note.txt', 'pending\n'), secureDirectory: async () => {
    enteredResolve()
    await new Promise(resolve => { release = resolve })
    return { secured: true }
  } })
  const opening = pending.service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const observed = assert.rejects(opening, error => error.code === 'EDITOR_UNAVAILABLE' && error.status === 503 && /已清理/.test(error.message))
  await entered
  let released = false
  const disposal = pending.service.dispose().then(() => { released = true })
  await delay(40)
  assert.equal(released, false, 'dispose waits for the in-flight open to settle')
  release()
  await observed
  await disposal
  assert.equal(released, true)
  assert.equal(pending.launches.length, 0)
  assert.equal(pending.service.list({ sessionId: 'S1' }).length, 0)
  assert.deepEqual(await fsp.readdir(pending.tempDir), [])
})

test('04.7 private directory is restricted before any plaintext bytes are written', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-protect-order-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  let observed = null; let protectedDirectory = null
  const copy = await createEditableCopy({ bytes: Buffer.from('sensitive plaintext\n'), filename: 'note.txt', parentDir: root, protectDirectory: async directory => {
    protectedDirectory = directory
    observed = await fsp.readdir(directory)
    return { secured: true }
  } })
  assert.notEqual(protectedDirectory, null)
  assert.deepEqual(observed, [], 'the directory was still empty when its DACL was replaced')
  assert.equal(copy.path, path.join(protectedDirectory, 'note.txt'))
  assert.equal(await fsp.readFile(copy.path, 'utf8'), 'sensitive plaintext\n')

  let refusedDirectory = null
  await assert.rejects(createEditableCopy({ bytes: Buffer.from('must never be written'), filename: 'note.txt', parentDir: root, protectDirectory: async directory => { refusedDirectory = directory; return { secured: false } } }), error => {
    assert.equal(error.code, 'EDITOR_PRIVATE_COPY_FAILED')
    assert.equal(error.message.includes('must never be written'), false)
    assert.equal(error.cleanup.removed, true)
    return true
  })
  assert.notEqual(refusedDirectory, null)
  assert.equal(fs.existsSync(refusedDirectory), false, 'the empty private directory is removed when protection fails')
  await fsp.rm(copy.directory, { recursive: true, force: true })
})

test('04.7 Windows reserved device names are rejected as remote basenames, including with extensions', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-editor-device-names-'))
  t.after(() => fsp.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 30 }))
  for (const filename of ['CON', 'con.txt', 'PRN.log', 'AUX.txt', 'NUL', 'nul.json', 'COM1', 'com9.txt', 'LPT1.rs', 'COM1 .txt']) {
    await assert.rejects(createEditableCopy({ bytes: Buffer.from('x'), filename, parentDir: root }), error => error.code === 'EDITOR_INVALID_FILENAME', filename)
    assert.deepEqual(await fsp.readdir(root), [], filename)
  }
  for (const filename of ['console.txt', 'auxiliary.md', 'com10.txt', 'lpt0.rs']) {
    const copy = await createEditableCopy({ bytes: Buffer.from('ordinary'), filename, parentDir: root })
    assert.equal(await fsp.readFile(copy.path, 'utf8'), 'ordinary')
    await fsp.rm(copy.directory, { recursive: true, force: true })
  }
})

test('04.7 dispose during a successful launch never deletes the copy handed to the new editor', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'handed off\n')
  let enteredResolve; let releaseLaunch; let launchedPath = null; let calls = 0
  const entered = new Promise(resolve => { enteredResolve = resolve })
  const { service, tempDir } = await setup(t, { sftp, launch: async invocation => {
    calls++; launchedPath = invocation.args[0]
    enteredResolve()
    return await new Promise(resolve => { releaseLaunch = resolve })
  } })
  const opening = service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const observed = assert.rejects(opening, error => {
    assert.equal(error.status, 503)
    assert.equal(error.code, 'EDITOR_UNAVAILABLE')
    assert.equal(error.details.retained, true)
    assert.equal(error.details.cleanup.removed, false)
    assert.equal(error.details.cleanup.retained, true)
    assert.match(error.message, /编辑器已成功启动/)
    assert.equal(error.message.includes(launchedPath), false)
    return true
  })
  await entered
  let disposed = false
  const disposing = service.dispose().then(() => { disposed = true })
  await delay(40)
  assert.equal(disposed, false, 'shutdown waits for the pending launch outcome')
  releaseLaunch({ pid: 5151, launchedAt: Date.now() })
  await observed
  await disposing
  assert.equal(calls, 1)
  assert.equal(fs.existsSync(launchedPath), true, 'the launched editor still owns its readable copy')
  assert.equal(fs.readFileSync(launchedPath, 'utf8'), 'handed off\n')
  assert.ok(path.dirname(launchedPath).startsWith(tempDir))
  // The fake launch does not hold an OS file lock; emulate the editor exiting before test cleanup.
  await fsp.rm(path.dirname(launchedPath), { recursive: true, force: true, maxRetries: 8, retryDelay: 30 })
})

test('04.7 remote text reads are bounded on one handle even when the file grows after fstat', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'a'.repeat(24))
  // A small limit makes the bounded read observable without allocating a large fixture.
  const { service, tempDir, launches } = await setup(t, { sftp, maxBytes: 32 })
  let grew = false
  sftp.afterRead = item => { if (!grew) { grew = true; item.bytes = Buffer.alloc(10000, 0x61) } }
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => {
    assert.equal(error.status, 413)
    assert.equal(error.code, 'EDITOR_TOO_LARGE')
    return true
  })
  assert.equal(grew, true)
  assert.equal(launches.length, 0, 'a file that grows past the limit never launches an editor')
  assert.deepEqual(await fsp.readdir(tempDir), [], 'no plaintext copy is written for an oversized stream')
  assert.equal(sftp.calls.some(call => call[0] === 'readFile'), false, 'the service never falls back to unbounded readFile')
  const reads = sftp.calls.filter(call => call[0] === 'read')
  assert.equal(reads.length, 2, 'the second bounded read sees the limit crossed and stops immediately')
  assert.ok(reads.every(call => call[3] === 0 && call[4] > 0 && call[4] <= 32 + 1), 'each chunk is capped by the remaining budget')
  assert.equal(sftp.calls.filter(call => call[0] === 'close').length, 1, 'the remote handle closes on rejection')
  assert.equal(sftp.handles.size, 0)
})

test('04.7 after open, replacing the remote path cannot switch the digest being read to another object', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original handle bytes\n')
  const { service } = await setup(t, { sftp })
  let swapped = false
  sftp.afterOpenRead = () => { if (!swapped) { swapped = true; sftp.put('/remote/note.txt', 'replacement after open\n') } }
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  assert.equal(swapped, true)
  assert.equal(await fsp.readFile(opened.session.localPath, 'utf8'), 'original handle bytes\n', 'the copy hashes the opened object, not a re-read of the substituted path')
  assert.equal(sftp.calls.some(call => call[0] === 'readFile'), false)
  assert.ok(sftp.handles.size === 0 || [...sftp.handles.values()].every(entry => entry.mode !== 'r'), 'every read handle is closed (later writes use separate handles)')
})

test('04.7 a save racing the baseline read is restored as a conflict, never silently overwritten', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'baseline A\n')
  const { service, launches } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const local = opened.session.localPath
  let changed = false
  sftp.afterOpenRead = () => { if (!changed) { changed = true; sftp.put('/remote/note.txt', 'concurrent B\n') } }
  await fsp.writeFile(local, 'local save\n')
  const conflicted = await until(async () => { const item = sessionOf(service); return item.state === 'conflict' && item.conflict?.code === 'EDITOR_REMOTE_CHANGED' ? item : null }, 'racing remote writer becomes a conflict')
  assert.equal(changed, true)
  assert.equal(conflicted.conflict.reasonCode, 'TRANSFER_BASELINE_CHANGED')
  assert.equal(conflicted.recoveryPending, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'concurrent B\n', 'the newer remote bytes survive the aborted publish')
  assert.equal(await fsp.readFile(local, 'utf8'), 'local save\n', 'the local bytes remain available for explicit reload/overwrite choice')
  assert.deepEqual(hiddenFiles(sftp), [], 'verification rolls the original back and cleans staging')
  assert.equal(sftp.calls.some(call => call[0] === 'rename' && call[2] === '/remote/note.txt' && String(call[1]).endsWith('.part')), false, 'no new content was renamed onto the racing target')
  assert.equal(launches.length, 1)
})

test('04.7 a symlink appearing after open is rejected before any local copy or launch', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'ordinary before race\n')
  const { service, tempDir, launches } = await setup(t, { sftp })
  let swapped = false
  sftp.afterOpenRead = () => { if (!swapped) { swapped = true; sftp.link('/remote/note.txt') } }
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => error.code === 'EDITOR_TARGET_SYMLINK' && error.status === 400)
  assert.equal(swapped, true)
  assert.equal(launches.length, 0)
  assert.deepEqual(await fsp.readdir(tempDir), [])
})

test('04.7 an ordinary copy failure retains truthful cleanup failure details without leaking paths', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'source\n')
  let copiedDirectory = null
  const { service, launches } = await setup(t, { sftp, createCopy: async options => {
    copiedDirectory = await fsp.mkdtemp(path.join(options.parentDir, 'sd-editor-cleanup-fail-'))
    await fsp.writeFile(path.join(copiedDirectory, options.filename), 'partial plaintext')
    throw Object.assign(new Error('write failed in ' + copiedDirectory), { code: 'EIO', cleanup: { removed: false, error: { code: 'EBUSY' } } })
  } })
  await assert.rejects(service.open({ sessionId: 'S1', path: '/remote/note.txt' }), error => {
    assert.equal(error.status, 400)
    assert.equal(error.code, 'EDITOR_COPY_FAILED')
    assert.match(error.message, /临时目录清理未完成/)
    assert.equal(error.details.cleanup.removed, false)
    assert.equal(error.details.cleanup.error.code, 'EBUSY')
    assert.equal(error.message.includes(copiedDirectory), false)
    assert.equal(JSON.stringify(error.details).includes(copiedDirectory), false)
    return true
  })
  assert.equal(launches.length, 0)
  assert.equal(fs.existsSync(copiedDirectory), true, 'the fixture reports a genuinely retained directory')
})

test('04.7 lost open response tracks its residual staging name and retry removes it before uploading', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  sftp.failAfter('open', args => String(args[0]).startsWith('/remote/.') && args[0].endsWith('.part') && args[1] === 'wx', 6)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  await fsp.writeFile(opened.session.localPath, 'after open ack loss\n')
  const failed = await until(async () => { const item = sessionOf(service); return item.state === 'error' && item.recoveryPending ? item : null }, 'residual staging receipt')
  assert.equal(sftp.value('/remote/note.txt').toString(), 'original\n')
  assert.equal(hiddenFiles(sftp).length, 1)
  assert.ok(hiddenFiles(sftp)[0].endsWith('.part') && !hiddenFiles(sftp)[0].endsWith('.bak'))
  assert.equal(failed.canRetry, true)

  sftp.clearFailures(); sftp.calls.length = 0
  const retried = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(retried.state, 'uploaded')
  assert.equal(retried.recoveryPending, false)
  assert.equal(sftp.value('/remote/note.txt').toString(), 'after open ack loss\n')
  assert.deepEqual(hiddenFiles(sftp), [], 'the previously untracked staging file is removed')
  assert.equal(sftp.calls.some(call => call[0] === 'unlink' && String(call[1]).endsWith('.part')), true)
})

test('04.7 recovery hashes a growing remote target only up to its recorded upload size', async t => {
  const sftp = new FakeSftp().dir('/remote').put('/remote/note.txt', 'original\n')
  sftp.failAfter('rename', args => String(args[0]).startsWith('/remote/.') && args[0].endsWith('.part') && args[1] === '/remote/note.txt', 6)
  const { service } = await setup(t, { sftp })
  const opened = await service.open({ sessionId: 'S1', path: '/remote/note.txt' })
  const written = 'known size\n'
  await fsp.writeFile(opened.session.localPath, written)
  const failed = await until(async () => { const item = sessionOf(service); return item.state === 'error' && item.recoveryPending ? item : null }, 'ambiguous publish before growth')
  assert.equal(failed.recoveryPending, true)
  assert.equal(sftp.value('/remote/note.txt').toString(), written)
  assert.equal(hiddenFiles(sftp).length, 1)
  const recordedSize = Buffer.byteLength(written)

  sftp.clearFailures(); sftp.calls.length = 0
  let grew = false
  sftp.afterRead = item => { if (!grew && item.bytes?.toString() === written) { grew = true; item.bytes = Buffer.alloc(4 * 1024 * 1024, 0x62) } }
  const pending = await service.act({ id: opened.session.id, action: 'retry' })
  assert.equal(grew, true)
  assert.equal(pending.state, 'error')
  assert.equal(pending.error.code, 'EDITOR_RECOVERY_PENDING')
  assert.equal(pending.recoveryPending, true)
  assert.equal(sftp.value('/remote/note.txt').length, 4 * 1024 * 1024, 'an unverified changed target is left untouched')
  assert.equal(hiddenFiles(sftp).length, 1, 'the original backup is retained for manual recovery')
  assert.equal(sftp.calls.some(call => call[0] === 'readFile'), false)
  const reads = sftp.calls.filter(call => call[0] === 'read')
  assert.equal(reads.length, 2, 'the read stops as soon as the recorded size is exceeded')
  assert.ok(reads.every(call => call[4] > 0 && call[4] <= recordedSize + 1), 'recovery never requests bytes beyond the recorded bound')
  assert.equal(sftp.calls.some(call => call[0] === 'write' || call[0] === 'rename'), false, 'an unresolved recovery never rewrites or publishes')
});

// A real workspace and SQLite journal behind synthetic SSH session events.
async function offlineEditor(t, options = {}) {
  const remote = '/remote/note.txt'
  const sftp = new FakeSftp().put(remote, 'base')
  const env = await managedSetup(t, { sftp, ...options })
  const { service, connections, workspace } = env
  const { session } = await service.open({ sessionId: 'S1', path: remote })
  const { id } = await workspace.inspect(WS_HOST_A, remote)
  const reconnect = (sessionId = 'S2', hostId = WS_HOST_A, server = sftp, key = 'new-tab') => {
    env.addRemoteSession(sessionId, hostId, server, key)
    connections.emit({ status: 'connected', sessionId, hostId })
  }
  const current = (sid = 'S1') => sessionOf(service, sid)
  return { ...env, remote, session, current, reconnect, pending: () => workspace.getPending(id),
    save: value => fsp.writeFile(session.localPath, value), retry: () => service.act({ id: session.id, action: 'retry' }) }
}

test('LINK-05 AC1: link lost on second chunk, latest offline save wins across tabs and never crosses hosts', async t => {
  const { remote, sftp, session, connections, reconnect, current, pending, save, service } = await offlineEditor(t)
  sftp.failWhere('write', args => args[4] === TRANSFER_CHUNK_BYTES, 'ECONNRESET')
  await save('X'.repeat(TRANSFER_CHUNK_BYTES + 20))
  await until(() => current().syncState === 'offline', 'second chunk failed')
  assert.equal(current().autoRetry, true); assert.equal(current().canRetry, true)
  assert.equal(sftp.value(remote).toString(), 'base')
  assert.equal(pending().state, 'offline')
  const initial = pending().generation
  connections.disconnect('S1')
  await save('intermediate')
  await until(() => pending()?.sha256 === sha256('intermediate'), 'offline change journaled')
  assert.ok(pending().generation > initial); assert.equal(current().dirty, true)
  const other = new FakeSftp().put(remote, 'base')
  reconnect('B', WS_HOST_B, other, 'tab-1')
  assert.deepEqual(service.list({ sessionId: 'B' }), [])
  await save('still offline')
  await until(() => pending()?.sha256 === sha256('still offline'), 'another offline save')
  assert.equal(current().canRetry, false); assert.equal(other.calls.length, 0)
  sftp.clearFailures(); sftp.calls.length = 0
  await save('final') // reconnect even before the final debounce has settled
  reconnect()
  await until(() => current('S2')?.syncState === 'uploaded' && !pending(), 'reconnected and verified')
  assert.equal(current('S2').id, session.id); assert.equal(current('S2').dirty, false)
  assert.equal(sftp.value(remote).toString(), 'final')
  assert.deepEqual(sftp.calls.filter(c => c[0] === 'write').map(c => c[2].toString()), ['final'])
  assert.deepEqual(hiddenFiles(sftp), []); assert.equal(other.calls.length, 0)
})

test('LINK-05 AC1: SFTP interruption during attribute preservation resumes on a fresh connection', async t => {
  const { remote, sftp, current, reconnect, pending, save } = await offlineEditor(t)
  sftp.failPrefix('setstat', '/remote/.shelldock-', 7)
  await save('saved before publication')
  await until(() => current().syncState === 'offline', 'setstat interrupted')
  assert.equal(sftp.value(remote).toString(), 'base')
  assert.equal(pending().state, 'offline')
  sftp.clearFailures(); reconnect()
  await until(() => current('S2')?.syncState === 'uploaded' && !pending(), 'channel restarted')
  assert.equal(sftp.value(remote).toString(), 'saved before publication')
})

test('LINK-05 AC3: failed local journal blocks publication; manual retry still reads the latest file', async t => {
  const { remote, sftp, current, workspace, pending, save, retry } = await offlineEditor(t)
  const persist = workspace.setPending
  workspace.setPending = () => { throw new Error('private-storage-detail') }
  await save('retain')
  await until(() => current().error?.code === 'EDITOR_PENDING_FAILED', 'pending write failure')
  assert.equal(current().autoRetry, false); assert.equal(current().dirty, true)
  assert.equal(sftp.value(remote).toString(), 'base'); assert.equal(pending(), null)
  workspace.setPending = persist
  await save('after repair')
  assert.equal((await retry()).syncState, 'uploaded')
  assert.equal(sftp.value(remote).toString(), 'after repair'); assert.equal(pending(), null)
})

for (const target of ['published', 'base', 'third', 'newer']) {
  test('LINK-05 AC2: lost publish acknowledgement, retry with ' + target, async t => {
    const { remote, sftp, connections, current, reconnect, pending, save, session, service } = await offlineEditor(t)
    sftp.failAfter('ext_openssh_rename', args => args[0].endsWith('.part') && args[1] === remote, 7)
    await save('published')
    await until(() => current().syncState === 'offline' && current().recoveryPending, 'lost acknowledgement')
    connections.disconnect('S1'); sftp.clearFailures(); sftp.calls.length = 0
    if (target === 'newer') await save('newer')
    else sftp.put(remote, target)
    reconnect()
    if (target === 'third') {
      await until(() => current('S2')?.syncState === 'conflict', 'third version needs LINK-04')
      assert.equal(pending().state, 'conflict'); assert.equal(current('S2').autoRetry, false)
      const review = await service.act({ id: session.id, action: 'review' })
      assert.equal(review.conflict.canOverwrite, true)
      assert.equal(sftp.value(remote).toString(), 'third')
      assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'published')
    } else {
      await until(() => current('S2')?.syncState === 'uploaded' && !pending(), 'idempotent convergence')
      assert.equal(sftp.value(remote).toString(), target === 'newer' ? 'newer' : 'published')
      assert.deepEqual(hiddenFiles(sftp), [])
    }
    assert.equal(sftp.calls.filter(c => c[0] === 'write').length, ['base', 'newer'].includes(target) ? 1 : 0)
    if (target === 'published') assert.equal(current('S2').lastUpload.mode, 'recovery')
  })
}

test('LINK-05 AC2: manual retry after readback lost checks content without a second write', async t => {
  const { remote, sftp, current, save, retry, pending } = await offlineEditor(t)
  sftp.failWhere('open', args => args[0] === remote && sftp.value(remote)?.toString() === 'saved', 'EPIPE')
  await save('saved')
  await until(() => current().syncState === 'offline', 'readback unavailable')
  assert.equal(pending().sha256, sha256('saved')); assert.equal(current().canRetry, true)
  sftp.clearFailures(); sftp.calls.length = 0
  const result = await retry()
  assert.equal(result.syncState, 'uploaded'); assert.equal(result.lastUpload.mode, 'recovery')
  assert.equal(pending(), null); assert.equal(sftp.methods().includes('write'), false)
})

for (const [raw, code] of [['EROFS', 'EDITOR_PERMISSION_DENIED'], ['AUTH_FAILED', 'EDITOR_AUTH_FAILED']]) {
  test('LINK-05 AC3: ' + raw + ' waits for explicit retry, even after new saves and reconnect', async t => {
    const { remote, sftp, connections, current, reconnect, pending, save, retry } = await offlineEditor(t)
    sftp.failPrefix('open', '/remote/.shelldock-', raw)
    await save('blocked')
    await until(() => current().syncState === 'error', 'permanent failure')
    assert.equal(current().error.code, code); assert.equal(current().autoRetry, false)
    connections.disconnect('S1')
    await assert.rejects(retry(), { code: 'EDITOR_DISCONNECTED' })
    sftp.clearFailures(); sftp.calls.length = 0
    reconnect(); await save('latest')
    await until(() => pending()?.sha256 === sha256('latest'), 'latest save retained')
    assert.equal(pending().code, code); assert.equal(sftp.calls.length, 0)
    assert.equal((await retry()).syncState, 'uploaded'); assert.equal(pending(), null)
    assert.equal(sftp.value(remote).toString(), 'latest')
  })
}

test('LINK-05 AC3: end inside debounce retains file and pending row; reopening resumes only after stable recheck', async t => {
  const { session, service, save, pending, sftp, remote } = await offlineEditor(t, { debounceMs: 1000 })
  await save('last saved bytes')
  const ended = await service.act({ id: session.id, action: 'end' })
  assert.equal(ended.cleanup.preserved, true)
  await service.act({ id: session.id, action: 'cleanup' })
  assert.equal(pending().sha256, sha256('last saved bytes'))
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'last saved bytes')
  const reopened = await service.open({ sessionId: 'S1', path: remote })
  assert.equal(reopened.session.dirty, true)
  assert.equal(sftp.value(remote).toString(), 'base')
  await until(() => sessionOf(service).syncState === 'uploaded', 'reopened stable revision resumes')
  assert.equal(sftp.value(remote).toString(), 'last saved bytes')
  assert.equal(pending(), null)
})

test('LINK-05 AC3: shutdown before debounce keeps the real SQLite journal and local bytes after restart', async t => {
  const { service, connections, session, save, store, root, remote } = await offlineEditor(t, { debounceMs: 1000 })
  connections.disconnect('S1'); await save('shutdown'); await service.dispose()
  assert.equal(connections.listeners.size, 0)
  store.close()
  const reopened = openShellDockStore({ dataDir: path.join(path.dirname(root), 'data') })
  try {
    const workspace = createManagedWorkspace({ store: reopened, root })
    const mapping = await workspace.inspect(WS_HOST_A, remote)
    assert.equal(mapping.baseline.sha256, sha256('base'))
    assert.equal(workspace.getPending(mapping.id).sha256, sha256('shutdown'))
    assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'shutdown')
  } finally { reopened.close() }
})

test('LINK-06 AC2/3: unsupported extension pauses, explicit fallback is version-bound and restores only a private copy', async t => {
  const { sftp, service, session, save, remote, current } = await offlineEditor(t)
  sftp.failWhere('ext_openssh_rename', () => true, 8)
  await save('change')
  await until(() => current().canFallback, 'unsupported atomic rename')
  assert.equal(sftp.value(remote).toString(), 'base')
  assert.ok(!sftp.methods().includes('rename'))
  assert.deepEqual(hiddenFiles(sftp), [])
  const action = { id: session.id, action: 'fallback', expectedSha: sha256('change') }
  await assert.rejects(service.act(action), { code: 'EDITOR_CONFIRMATION_REQUIRED' })
  await assert.rejects(service.act({ ...action, confirm: true, expectedSha: sha256('stale') }), { code: 'EDITOR_CONFLICT_STALE' })
  const saved = await service.act({ ...action, confirm: true })
  assert.equal(saved.state, 'uploaded'); assert.equal(saved.lastUpload.nonAtomic, true)
  assert.equal(sftp.value(remote).toString(), 'change')
  const restore = backupId => service.act({ id: session.id, action: 'restoreBackup', backupId })
  await assert.rejects(restore('unknown'), { code: 'EDITOR_BACKUP_STALE' })
  const exported = await restore(saved.previousVersion.id)
  assert.equal(await fsp.readFile(exported.backup.path, 'utf8'), 'base')
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'change')
  assert.equal(sftp.value(remote).toString(), 'change')
})

test('LINK-06 AC1/3: SQLite backup fails before staging; retry preserves special bits and owner', async t => {
  const { sftp, store, remote, save, current, retry } = await offlineEditor(t)
  sftp.put(remote, 'base', { uid: 321, gid: 654, mode: 0o107751 })
  store.failNext('workspace-backup-save')
  await save('change')
  await until(() => current().error?.code === 'EDITOR_BACKUP_FAILED', 'private backup failure')
  assert.deepEqual(publishedWrites(sftp), [])
  assert.equal(sftp.value(remote).toString(), 'base')
  const result = await retry()
  assert.equal(result.state, 'uploaded'); assert.equal(result.lastUpload.nonAtomic, false)
  const node = sftp.nodes.get(remote)
  assert.deepEqual([node.mode & 0o7777, node.uid, node.gid], [0o7751, 321, 654])
})

test('LINK-07 AC2/3: manual session close stops auto-upload; stale and unconfirmed clear cannot discard a later save', async t => {
  const { service, connections, session, remote, save, sftp, pending, reconnect } = await offlineEditor(t)
  connections.disconnect('S1').emit({ status: 'disconnected', reason: 'disconnected', sessionId: 'S1' })
  await until(() => sessionOf(service).state === 'ended', 'closed session stopped watcher')
  await save('after close'); reconnect(); await delay(200)
  const action = { id: session.id, action: 'clear', confirm: true, expectedSha: session.local.sha256 }
  await assert.rejects(service.act({ ...action, discard: true }), { code: 'EDITOR_CANDIDATE_CHANGED' })
  action.expectedSha = sha256('after close')
  await assert.rejects(service.act(action), { code: 'EDITOR_DISCARD_REQUIRED' })
  const sibling = path.join(session.directory, 'editor-sidecar')
  await fsp.writeFile(sibling, 'keep')
  assert.equal((await service.act({ ...action, discard: true })).cleanup.removed, true)
  assert.equal(fs.existsSync(session.localPath), false)
  assert.equal(await fsp.readFile(sibling, 'utf8'), 'keep')
  assert.equal(pending(), null)
  assert.equal(sftp.value(remote).toString(), 'base')
  assert.deepEqual(publishedWrites(sftp), [])
})

for (const phase of ['queued', 'uploading', 'offline', 'conflict', 'published', 'newer', 'rollback', 'debounce', 'remoteOnly']) {
  test('LINK-07 AC1/2: restart after forced process exit at ' + phase, async t => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-link07-'))
    const remote = '/remote/note.txt'
    let store
    t.after(async () => { store?.close(); await fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) })
    const script = fileURLToPath(new URL('./fixtures/link07-crash.mjs', import.meta.url))
    const exit = spawnSync(process.execPath, [script, dir, phase, WS_HOST_A, remote], { stdio: 'inherit', timeout: 18000 })
    assert.ifError(exit.error); assert.ok(exit.signal === 'SIGKILL' || (process.platform === 'win32' && exit.status !== 0))
    const sftp = new FakeSftp().put(remote, await fsp.readFile(path.join(dir, 'remote-after-crash')))
    store = openShellDockStore({ dataDir: dir })
    const workspace = createManagedWorkspace({ store })
    const { id } = await workspace.inspect(WS_HOST_A, remote)
    if (phase === 'rollback') {
      assert.equal(workspace.getPending(id).state, 'queued')
      assert.equal(store.db.prepare('SELECT generation FROM workspace_sync WHERE mapping_id=?').get(id).generation, 1)
    }
    const { service, connections } = await setup(t, { sftp, workspace })
    connections.getSessionHostId = () => WS_HOST_A
    const { session } = await service.open({ sessionId: 'S1', path: remote })
    const expected = phase === 'remoteOnly' ? 'base' : phase === 'newer' ? 'newer' : 'saved'
    assert.equal(await fsp.readFile(session.localPath, 'utf8'), expected)
    if (phase === 'conflict' || phase === 'remoteOnly') {
      assert.equal(session.syncState, 'conflict')
      assert.equal(sftp.value(remote).toString(), 'third')
      assert.deepEqual(publishedWrites(sftp), [])
    } else {
      await until(() => sessionOf(service).syncState === 'uploaded', 'recover ' + phase)
      assert.equal(sftp.value(remote).toString(), expected)
      assert.equal(sftp.methods().filter(x => x === 'write').length, phase === 'published' ? 0 : 1)
      assert.equal(workspace.getPending(id), null)
      assert.equal((await workspace.inspect(WS_HOST_A, remote)).baseline.sha256, sha256(expected))
    }
    await service.dispose()
  })
}

test('09.4: exactly 2 MiB of valid UTF-8 opens and syncs byte-for-byte', async t => {
  const limit = 2 * 1024 * 1024
  assert.equal(EDITOR_MAX_BYTES, limit)
  const original = Buffer.alloc(limit, 0x61)
  const saved = Buffer.from('x'.repeat(limit - 3) + '文')
  const { service, sftp } = await setup(t, { sftp: new FakeSftp().put(note, original) })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  assert.ok((await fsp.readFile(session.localPath)).equals(original))
  await fsp.writeFile(session.localPath, saved)
  await until(() => sessionOf(service).state === 'uploaded', '2 MiB save')
  assert.ok(sftp.value(note).equals(saved))
  assert.equal(sessionOf(service).baseline.sha256, sha256(saved))
})

for (const [label, bytes, reason] of [
  ['2 MiB + 1 byte', Buffer.alloc(2 * 1024 * 1024 + 1, 0x61), 'TOO_LARGE'],
  ['NUL past byte 8000', Buffer.from('a'.repeat(8192) + '\0tail'), 'NOT_TEXT'],
  ['truncated UTF-8', Buffer.from([0x61, 0xe4, 0xb8]), 'NOT_UTF8'],
]) {
  test('09.4: reject ' + label + ' on open, save and retry', async t => {
    const { service, sftp, launches } = await setup(t, { sftp: new FakeSftp().put(note, bytes) })
    const open = () => service.open({ sessionId: 'S1', path: note })
    await assert.rejects(open(), { code: 'EDITOR_' + reason })
    assert.equal(launches.length, 0)
    sftp.put(note, 'base')
    const { session } = await open()
    await fsp.writeFile(session.localPath, bytes)
    await until(() => sessionOf(service).state === 'error', 'unsafe local save')
    assert.equal(sessionOf(service).error.code, 'EDITOR_LOCAL_' + reason)
    const retry = await service.act({ id: session.id, action: 'retry' })
    assert.equal(retry.error.code, 'EDITOR_LOCAL_' + reason)
    assert.deepEqual(publishedWrites(sftp), [])
    assert.equal(sftp.value(note).toString(), 'base')
    assert.ok((await fsp.readFile(session.localPath)).equals(bytes))
  })
}

const noEol = { bom: false, eol: 'none', lf: 0, crlf: 0, cr: 0, trailing: false }
const oneLf = { ...noEol, eol: 'LF', lf: 1 }
const oneCrlf = { ...noEol, eol: 'CRLF', crlf: 1 }
const oneCr = { ...noEol, eol: 'CR', cr: 1 }
const mixedEol = { ...noEol, eol: 'mixed', lf: 1, crlf: 1, cr: 1 }

for (const [label, original, saved, before, after, changes] of [
  ['add BOM', '文', '\uFEFF文', noEol, { ...noEol, bom: true }, ['bom']],
  ['remove BOM', '\uFEFF文', '文', { ...noEol, bom: true }, noEol, ['bom']],
  ['LF to CRLF', 'a\nb', 'a\r\nb', oneLf, oneCrlf, ['eol']],
  ['CRLF to LF', 'a\r\nb', 'a\nb', oneCrlf, oneLf, ['eol']],
  ['CR to LF', 'a\rb', 'a\nb', oneCr, oneLf, ['eol']],
  ['add trailing LF', 'a\nb', 'a\nb\n', oneLf, { ...oneLf, lf: 2, trailing: true }, ['trailing']],
  ['remove trailing CR', 'a\rb\r', 'a\rb', { ...oneCr, cr: 2, trailing: true }, oneCr, ['trailing']],
  ['normalize mixed', 'a\r\nb\nc\rd', 'a\nb\nc\nd', mixedEol, { ...oneLf, lf: 3 }, ['eol']],
  ['introduce mixed', 'a\nb\nc\nd', 'a\r\nb\nc\rd', { ...oneLf, lf: 3 }, mixedEol, ['eol']],
  ['reorder mixed', 'a\r\nb\nc\rd', 'a\nb\r\nc\rd', mixedEol, mixedEol, ['eol']],
  ['first trailing LF', 'a', 'a\n', noEol, { ...oneLf, trailing: true }, ['trailing']],
]) {
  test('09.4: ' + label + ' pauses before staging and reports exact format counts', async t => {
    const { service, sftp } = await setup(t, { sftp: new FakeSftp().put(note, original) })
    const { session } = await service.open({ sessionId: 'S1', path: note })
    await fsp.writeFile(session.localPath, saved)
    const paused = await waitForConflict(service)
    assert.equal(paused.conflict.code, 'EDITOR_FORMAT_CHANGED')
    assert.deepEqual(paused.conflict.formatChange, { before, after, changes })
    assert.equal(paused.baseline.sha256, sha256(original))
    assert.equal(sftp.calls.some(([op, , flags]) => op === 'open' && flags === 'wx'), false)
    assert.deepEqual(publishedWrites(sftp), [])
    assert.deepEqual(sftp.value(note), Buffer.from(original))
    assert.deepEqual(await fsp.readFile(session.localPath), Buffer.from(saved))
  })
}

test('09.4: format approval backs up the remote, publishes exact bytes and advances the format baseline', async t => {
  const original = Buffer.from('甲\n乙')
  const saved = Buffer.from('\uFEFF甲\r\n乙\r\n')
  const { service, sftp, workspace } = await managedSetup(t, { sftp: new FakeSftp().put(note, original) })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  const act = (action, extra = {}) => service.act({ id: session.id, action, ...extra })
  await fsp.writeFile(session.localPath, saved)
  await waitForConflict(service)
  const { conflict } = await act('review')
  assert.equal(conflict.code, 'EDITOR_FORMAT_CHANGED')
  assert.deepEqual(conflict.formatChange, {
    before: oneLf, after: { ...oneCrlf, bom: true, crlf: 2, trailing: true }, changes: ['bom', 'eol', 'trailing'],
  })
  assert.equal(conflict.canOverwrite, true)
  assert.ok(conflict.token)
  await assert.rejects(act('overwrite', { conflictToken: conflict.token }), { code: 'EDITOR_CONFIRMATION_REQUIRED' })
  assert.deepEqual(publishedWrites(sftp), [])
  assert.equal((await workspace.inspect(WS_HOST_A, note)).baseline.sha256, sha256(original))
  const result = await act('overwrite', { confirm: true, conflictToken: conflict.token })
  assert.equal(result.state, 'uploaded')
  assert.equal(result.backup.kind, 'remote')
  assert.deepEqual(await fsp.readFile(result.backup.path), original)
  assert.deepEqual(sftp.value(note), saved)
  assert.equal((await workspace.inspect(WS_HOST_A, note)).baseline.sha256, sha256(saved))

  const next = Buffer.from('\uFEFF新的一行\r\n')
  await fsp.writeFile(session.localPath, next)
  await until(() => sessionOf(service).baseline.sha256 === sha256(next), 'same format, fewer lines sync automatically')
  assert.deepEqual(sftp.value(note), next)
})

test('09.4: local and remote edits invalidate format approval; remote conflict retains the format warning', async t => {
  const { service, sftp } = await managedSetup(t, { sftp: new FakeSftp().put(note, 'a\nb') })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  const review = () => service.act({ id: session.id, action: 'review' })
  const approve = conflictToken => service.act({ id: session.id, action: 'overwrite', confirm: true, conflictToken })
  await fsp.writeFile(session.localPath, 'a\r\nb')
  await waitForConflict(service)
  const first = await review()
  await fsp.writeFile(session.localPath, 'a\rb')
  await assert.rejects(approve(first.conflict.token), { code: 'EDITOR_CONFLICT_STALE' })
  const second = await review()
  assert.deepEqual(second.conflict.formatChange, { before: oneLf, after: oneCr, changes: ['eol'] })
  sftp.put(note, 'new\nb')
  await assert.rejects(approve(second.conflict.token), { code: 'EDITOR_CONFLICT_STALE' })
  const latest = await review()
  assert.equal(latest.conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.deepEqual(latest.conflict.formatChange, second.conflict.formatChange)
  assert.deepEqual(publishedWrites(sftp), [])
  assert.equal(sftp.value(note).toString(), 'new\nb')
})

test('09.4: manual retry and reopening a managed conflict cannot bypass format approval', async t => {
  const { service, sftp } = await managedSetup(t, { sftp: new FakeSftp().put(note, 'a\nb') })
  const open = () => service.open({ sessionId: 'S1', path: note })
  const { session } = await open()
  await fsp.writeFile(session.localPath, 'a\0b')
  await until(() => sessionOf(service).error?.code === 'EDITOR_LOCAL_NOT_TEXT', 'retryable save failure')
  await fsp.writeFile(session.localPath, 'a\r\nb')
  const retry = await service.act({ id: session.id, action: 'retry' })
  assert.equal(retry.state, 'conflict')
  assert.equal(retry.conflict.code, 'EDITOR_FORMAT_CHANGED')
  await service.act({ id: session.id, action: 'end' })
  const { session: reopened } = await open()
  assert.equal(reopened.localPath, session.localPath)
  assert.equal(reopened.state, 'conflict')
  assert.equal(reopened.conflict.code, 'EDITOR_FORMAT_CHANGED')
  const { conflict } = await service.act({ id: reopened.id, action: 'review' })
  assert.deepEqual(conflict.formatChange, { before: oneLf, after: oneCrlf, changes: ['eol'] })
  await assert.rejects(service.act({ id: reopened.id, action: 'retry' }), { code: 'EDITOR_NOT_FAILED' })
  assert.deepEqual(publishedWrites(sftp), [])
  assert.equal(sftp.value(note).toString(), 'a\nb')
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'a\r\nb')
})

test('09.4: a concurrent remote save takes priority over the local format change', async t => {
  const { service, sftp } = await setup(t, { sftp: new FakeSftp().put(note, 'a\nb') })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  sftp.put(note, 'remote\nb')
  await fsp.writeFile(session.localPath, 'a\r\nb')
  const paused = await waitForConflict(service)
  assert.equal(paused.conflict.code, 'EDITOR_REMOTE_CHANGED')
  const { conflict } = await service.act({ id: session.id, action: 'review' })
  assert.equal(conflict.code, 'EDITOR_REMOTE_CHANGED')
  assert.deepEqual(conflict.formatChange, { before: oneLf, after: oneCrlf, changes: ['eol'] })
  assert.deepEqual(publishedWrites(sftp), [])
  assert.equal(sftp.value(note).toString(), 'remote\nb')
})

test('09.4: a binary remote blocks even a confirmed overwrite after review', async t => {
  const { service, sftp } = await managedSetup(t, { sftp: new FakeSftp().put(note, 'base') })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  const binary = Buffer.from('a'.repeat(8192) + '\0')
  sftp.put(note, binary)
  await fsp.writeFile(session.localPath, 'edited')
  assert.equal((await waitForConflict(service)).conflict.code, 'EDITOR_REMOTE_CHANGED')
  const { conflict } = await service.act({ id: session.id, action: 'review' })
  assert.equal(conflict.canOverwrite, false)
  await assert.rejects(service.act({ id: session.id, action: 'overwrite', confirm: true, conflictToken: conflict.token }), { code: 'EDITOR_CONFLICT_BLOCKED' })
  assert.deepEqual(publishedWrites(sftp), [])
  assert.deepEqual(sftp.value(note), binary)
  assert.equal(await fsp.readFile(session.localPath, 'utf8'), 'edited')
})

test('09.4: startup rejects an invalid UTF-8 managed copy before launch and preserves both files', async t => {
  const bytes = Buffer.from('base')
  const invalid = Buffer.from([0xff, 0xfe, 0x61])
  let localPath
  const { service, sftp, launches, workspace } = await managedSetup(t, {
    sftp: new FakeSftp().put(note, bytes),
    beforeService: async ({ workspace: seed }) => {
      const copy = await seed.prepareCopy({ connectionId: WS_HOST_A, remotePath: note, bytes, sha256: sha256(bytes), size: bytes.length })
      localPath = copy.path
      await fsp.writeFile(localPath, invalid)
    },
  })
  await assert.rejects(service.open({ sessionId: 'S1', path: note }), { code: 'EDITOR_LOCAL_NOT_UTF8' })
  assert.equal(launches.length, 0)
  assert.deepEqual(service.list({ sessionId: 'S1' }), [])
  assert.equal((await workspace.inspect(WS_HOST_A, note)).baseline.sha256, sha256(bytes))
  assert.deepEqual(await fsp.readFile(localPath), invalid)
  assert.deepEqual(publishedWrites(sftp), [])
  assert.deepEqual(sftp.value(note), bytes)
})

test('09.4: directory packets and resolved links distinguish special files from regular files', async () => {
  const fifo = { mode: 0o010600, size: 4 }
  const sftp = {
    realpath: (p, cb) => cb(null, p),
    readdir: (p, cb) => cb(null, [{ filename: 'pipe', attrs: fifo }, { filename: 'link', attrs: { mode: 0o120777 } }]),
    readlink: (p, cb) => cb(null, 'pipe'), stat: (p, cb) => cb(null, fifo),
  }
  const { entries } = await readDirectory(sftp, '/srv', null, new AbortController().signal)
  assert.equal(entries.find(e => e.name === 'pipe').type, 'other')
  assert.equal(entries.find(e => e.name === 'link').targetType, 'other')
})

test('09.4: unknown handle type or a short read cannot establish a remote baseline', async t => {
  const { sftp, service, launches } = await setup(t, { sftp: new FakeSftp().put(note, 'hello') })
  const channel = sftp.channel.bind(sftp)
  for (const [attrs, code] of [[{ size: 5 }, 'EDITOR_TARGET_NOT_FILE'], [{ mode: 0o100644, size: 6 }, 'EDITOR_INCOMPLETE_READ']]) {
    sftp.channel = () => Object.assign(channel(), { fstat: (_, cb) => cb(null, attrs) })
    await assert.rejects(service.open({ sessionId: 'S1', path: note }), { code })
    assert.equal(sftp.handles.size, 0)
  }
  assert.equal(launches.length, 0)
  assert.deepEqual(publishedWrites(sftp), [])
})

test('09.4: a hard-linked replacement is rejected before monitoring or uploading its bytes', async t => {
  const { sftp, service, tempDir } = await setup(t, { sftp: new FakeSftp().put(note, 'original') })
  const { session } = await service.open({ sessionId: 'S1', path: note })
  const other = path.join(tempDir, 'other')
  await fsp.writeFile(other, 'not the managed copy')
  await fsp.unlink(session.localPath)
  await fsp.link(other, session.localPath)
  await until(() => sessionOf(service).error?.code === 'EDITOR_LOCAL_COPY_INVALID', 'unsafe local copy')
  const retry = await service.act({ id: session.id, action: 'retry' })
  assert.equal(retry.error.code, 'EDITOR_LOCAL_COPY_INVALID')
  assert.equal(sftp.value(note).toString(), 'original')
  assert.deepEqual(publishedWrites(sftp), [])
})
