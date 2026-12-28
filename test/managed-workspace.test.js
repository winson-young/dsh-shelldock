import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { openShellDockStore } from '../src/host/storage.js'
import { securePrivateDirectory } from '../src/host/external-editor.js'
import {
  createManagedWorkspace, normalizeRemotePath, localFilenameFor, WORKSPACE_MARKER, WORKSPACE_FORMAT, WORKSPACE_FORMAT_VERSION,
} from '../src/host/managed-workspace.js'

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex')
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'
const UUID_C = '33333333-3333-4333-8333-333333333333'

async function fixture(t, options = {}) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'sd-workspace-'))
  const dataDir = path.join(base, 'data')
  const stores = [openShellDockStore({ dataDir })]
  t.after(async () => {
    for (const store of stores) { try { store.close() } catch { /* idempotent teardown */ } }
    await fsp.rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  })
  const workspace = createManagedWorkspace({ store: stores[0], ...options })
  return { base, dataDir, stores, store: stores[0], workspace }
}

test('LINK-02 remote lexical validation refuses traversal, drive, UNC and oversized paths without rewriting them', () => {
  const normalized = normalizeRemotePath('/srv//app/./发布/说明.txt')
  assert.deepEqual(normalized, { originalPath: '/srv//app/./发布/说明.txt', canonicalPath: '/srv/app/发布/说明.txt', remoteKind: 'file', linkTarget: null, resolvedLinkTarget: null })
  assert.equal(normalizeRemotePath('/srv/app//', { kind: 'directory' }).canonicalPath, '/srv/app')
  const rejects = [
    ['', 'INVALID_REMOTE_PATH'], ['relative/file', 'INVALID_REMOTE_PATH'], ['C:/Windows/system.ini', 'INVALID_REMOTE_PATH'],
    ['//server/share/file.txt', 'INVALID_REMOTE_PATH'], ['///etc/passwd', 'INVALID_REMOTE_PATH'], ['/ok/../escape', 'REMOTE_PATH_TRAVERSAL'],
    ['/../../etc/shadow', 'REMOTE_PATH_TRAVERSAL'], ['/a\0b', 'INVALID_REMOTE_PATH'], ['/file/', 'INVALID_REMOTE_PATH'], ['/file/.', 'INVALID_REMOTE_PATH'],
  ]
  for (const [input, code] of rejects) assert.throws(() => normalizeRemotePath(input), error => error.code === code && error.status === 400, JSON.stringify(input))
  assert.throws(() => normalizeRemotePath('/' + 'a'.repeat(32768)), error => error.code === 'REMOTE_PATH_TOO_LONG' && error.status === 400)
  assert.equal(normalizeRemotePath('/' + 'a'.repeat(32767)).canonicalPath.length, 32768)
  assert.throws(() => normalizeRemotePath('/x', { kind: 'device' }), error => error.code === 'INVALID_REMOTE_KIND')
  assert.throws(() => normalizeRemotePath('/x', { kind: 'file', linkTarget: '/elsewhere' }), error => error.code === 'INVALID_LINK_TARGET')
  assert.throws(() => normalizeRemotePath('/x', { kind: 'symlink' }), error => error.code === 'INVALID_LINK_TARGET')
})

test('LINK-02 symlink metadata keeps both the supplied target and its resolved remote target', () => {
  const mapped = normalizeRemotePath('/opt/app/current', { kind: 'symlink', linkTarget: '../../shared/config.ini' })
  assert.equal(mapped.originalPath, '/opt/app/current')
  assert.equal(mapped.linkTarget, '../../shared/config.ini')
  assert.equal(mapped.resolvedLinkTarget, '/shared/config.ini')
  assert.equal(normalizeRemotePath('/opt/app/current', { kind: 'symlink', linkTarget: '/etc/app.conf' }).resolvedLinkTarget, '/etc/app.conf')
  assert.throws(() => normalizeRemotePath('/opt/app/current', { kind: 'symlink', linkTarget: '/bad\0target' }), error => error.code === 'INVALID_LINK_TARGET')
})

test('LINK-02 local basenames preserve ordinary names and use a stable hash fallback for unsafe or overlong names', () => {
  const hash = sha256('path')
  const fallback = 'file-' + hash.slice(0, 32) + '.bin'
  for (const name of ['发布说明.txt', 'app.config.js', '.env', 'two words.txt', 'emoji-😀.md']) assert.equal(localFilenameFor('/remote/' + name, hash, { platform: 'win32' }), name)
  for (const name of ['CON', 'nul.txt', 'COM1.log', 'LPT².txt', 'conin$', 'CON .txt', 'a:b.txt', 'bad?.txt', 'trailing.', 'trailing ', 'a\\b.txt', 'x\x01y.txt', '汉'.repeat(81) + '.txt']) {
    assert.equal(localFilenameFor('/remote/' + name, hash, { platform: 'win32' }), fallback, name)
  }
  assert.equal(localFilenameFor('/remote/a:b.txt', hash, { platform: 'linux' }), 'a:b.txt')
  assert.equal(localFilenameFor('/remote/' + 'a'.repeat(256), hash, { platform: 'linux' }), fallback)
  assert.equal(localFilenameFor('/remote/app.txt', hash, { platform: 'win32' }), localFilenameFor('/remote/app.txt', hash, { platform: 'win32' }), 'fallback/ordinary result is deterministic')
  assert.throws(() => localFilenameFor('/remote/app.txt', 'not-a-hash'), TypeError)
})

test('LINK-02 initializes an app-private owned root, isolates connection identities and persists metadata without content', async t => {
  const { dataDir, store, workspace } = await fixture(t)
  assert.equal(workspace.root, path.join(dataDir, 'workspaces'))
  await workspace.ensureRoot()
  const marker = JSON.parse(await fsp.readFile(path.join(workspace.root, WORKSPACE_MARKER), 'utf8'))
  assert.deepEqual(marker, { format: WORKSPACE_FORMAT, version: WORKSPACE_FORMAT_VERSION, ownerToken: store.meta('workspace_owner_token') })
  assert.match(marker.ownerToken, /^[0-9a-f-]{36}$/)
  if (process.platform === 'win32') assert.equal((await securePrivateDirectory(workspace.root)).secured, true, 'the owned root DACL grants access only to the current host user')
  else assert.equal((await fsp.stat(workspace.root)).mode & 0o777, 0o700)
  const first = await workspace.ensureMapping({ connectionId: UUID_A, remotePath: '/etc//app/./app.conf', remoteKind: 'file' })
  assert.equal(first.connectionId, UUID_A)
  assert.equal(first.originalPath, '/etc//app/./app.conf')
  assert.equal(first.canonicalPath, '/etc/app/app.conf')
  assert.equal(first.pathHash, undefined, 'internal path hash is not required in the public mapping')
  assert.equal(first.id, sha256(UUID_A + '\0/etc/app/app.conf'))
  assert.equal(first.localFilename, 'app.conf')
  assert.equal(first.localRelativePath, 'connections/' + UUID_A + '/' + first.id.slice(0, 32) + '/app.conf')
  assert.equal(first.copyState, 'copy_removed')
  assert.equal(first.baseline, null)
  assert.ok(first.localRelativePath.split('/').includes(UUID_A), 'the stable saved-connection UUID, not a display name or temporary tab key, names the isolated directory')
  const upper = await workspace.ensureMapping({ connectionId: UUID_A.toUpperCase(), remotePath: '/etc/app/app.conf' })
  assert.equal(upper.id, first.id); assert.equal(upper.connectionId, UUID_A); assert.equal(upper.createdAt, first.createdAt, 'reopening the same canonical path reuses the durable row')
  assert.equal(upper.originalPath, '/etc//app/./app.conf', 'the first raw spelling is preserved as metadata')
  const other = await workspace.ensureMapping({ connectionId: UUID_B, remotePath: '/etc/app/app.conf' })
  assert.notEqual(other.id, first.id); assert.notEqual(other.localRelativePath, first.localRelativePath)
  assert.deepEqual(await workspace.inspect(UUID_B, '/etc/app/app.conf'), other)
  assert.equal(await workspace.inspect(UUID_B, '/etc/app/absent.conf'), null)
  await assert.rejects(workspace.ensureMapping({ connectionId: 'display-name', remotePath: '/etc/app/app.conf' }), error => error.code === 'WORKSPACE_IDENTITY_INVALID')
  await assert.rejects(workspace.ensureMapping({ connectionId: UUID_C, remotePath: '/etc/app/file', remoteKind: 'directory', linkTarget: '/target' }), error => error.code === 'INVALID_LINK_TARGET')
  const columns = store.db.prepare('PRAGMA table_info(workspace_mappings)').all().map(row => row.name)
  for (const forbidden of ['body', 'content', 'password', 'private_key', 'bytes']) assert.equal(columns.includes(forbidden), false)
  const storedRows = store.db.prepare('SELECT * FROM workspace_mappings').all()
  assert.equal(storedRows.length, 2); assert.equal(JSON.stringify(storedRows).includes('配置正文-CONTENT-MARKER'), false)
  assert.equal(store.meta('schema_version') ?? '3', '3', 'existing store schema version is not rewritten for the additive feature table')
})

test('LINK-02 creates exclusive private copies inside the root, preserves local work across restart and blocks an unreviewed remote change', async t => {
  const { dataDir, stores, store, workspace } = await fixture(t)
  const text = Buffer.from('第一行\nbody-CONTENT-MARKER-only-on-disk\n', 'utf8')
  const digest = sha256(text)
  const first = await workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/app/配置 说明.txt', bytes: text, sha256: digest, size: text.length })
  const expectedDir = path.join(workspace.root, 'connections', UUID_A)
  assert.ok(first.path.startsWith(expectedDir + path.sep), 'copy stays below its connection-specific deterministic directory')
  assert.equal(path.basename(first.path), '配置 说明.txt')
  assert.equal(first.managed, true); assert.equal(first.reusedExisting, false); assert.equal(first.sha256, digest); assert.equal(first.size, text.length)
  assert.deepEqual(await fsp.readFile(first.path), text)
  if (process.platform !== 'win32') assert.equal((await fsp.stat(first.path)).mode & 0o777, 0o600, 'copy is readable/writable only by the host user')
  let mapping = await workspace.inspect(UUID_A, '/srv/app/配置 说明.txt')
  assert.equal(mapping.copyState, 'copy_present'); assert.deepEqual(mapping.baseline, { sha256: digest, size: text.length })
  const reused = await workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/app/配置 说明.txt', bytes: text, sha256: digest, size: text.length })
  assert.equal(reused.reusedExisting, true); assert.equal(reused.path, first.path); assert.equal(reused.sha256, digest)
  const edited = Buffer.from('LOCAL-EDIT-persisted local work\n')
  await fsp.writeFile(first.path, edited)
  store.close()
  const reopened = openShellDockStore({ dataDir }); stores.push(reopened)
  const ws2 = createManagedWorkspace({ store: reopened })
  const restored = await ws2.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/app/配置 说明.txt', bytes: text, sha256: digest, size: text.length })
  assert.equal(restored.path, first.path); assert.equal(restored.directory, first.directory); assert.equal(restored.reusedExisting, true)
  assert.equal(restored.sha256, sha256(edited), 'restart returns the existing edited copy, not a freshly overwritten remote snapshot')
  assert.deepEqual(await fsp.readFile(restored.path), edited)
  const remoteChanged = Buffer.from('REMOTE changed while app was closed\n')
  await assert.rejects(ws2.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/app/配置 说明.txt', bytes: remoteChanged, sha256: sha256(remoteChanged), size: remoteChanged.length }), error => error.code === 'WORKSPACE_REMOTE_CHANGED' && error.status === 409)
  assert.deepEqual(await fsp.readFile(restored.path), edited, 'neither side is overwritten on an unreviewed two-sided change')
  const actual = await ws2.inspect(UUID_A, '/srv/app/配置 说明.txt')
  assert.deepEqual(actual.baseline, { sha256: digest, size: text.length }, 'refused preparation leaves the last remote baseline untouched')
  await ws2.releaseMapping(actual.id)
  assert.equal((await ws2.inspect(UUID_A, '/srv/app/配置 说明.txt')).copyState, 'copy_removed', 'explicit release only updates ownership metadata')
  assert.deepEqual(await fsp.readFile(restored.path), edited, 'release does not secretly erase the local file')
})

test('LINK-02 never adopts a pre-planted local file, follows an injected junction, clobbers a foreign root, or uses another store’s ownership marker', async t => {
  const { base, dataDir, stores, store, workspace } = await fixture(t)
  const target = await workspace.ensureMapping({ connectionId: UUID_A, remotePath: '/etc/app.conf' })
  const expected = path.join(workspace.root, ...target.localRelativePath.split('/'))
  await fsp.mkdir(path.dirname(expected), { recursive: true })
  await fsp.writeFile(expected, 'PREPLANTED-USER-BYTES', { flag: 'wx' })
  const bytes = Buffer.from('remote-body')
  await assert.rejects(workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/etc/app.conf', bytes, sha256: sha256(bytes), size: bytes.length }), error => error.code === 'WORKSPACE_FOREIGN_FILE' && error.status === 409)
  assert.equal(await fsp.readFile(expected, 'utf8'), 'PREPLANTED-USER-BYTES')
  assert.equal((await workspace.inspect(UUID_A, '/etc/app.conf')).copyState, 'copy_removed')

  const linked = await fixture(t)
  await linked.workspace.ensureRoot()
  const outside = path.join(base, 'outside-owned'); await fsp.mkdir(outside); await fsp.writeFile(path.join(outside, 'keep.txt'), 'outside-untouched')
  await fsp.symlink(outside, path.join(linked.workspace.root, 'connections'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(linked.workspace.ensureMapping({ connectionId: UUID_B, remotePath: '/etc/app.conf' }), error => error.code === 'WORKSPACE_LINK_UNSAFE' && error.status === 409)
  assert.equal(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'outside-untouched')
  await assert.rejects(linked.workspace.prepareCopy({ connectionId: UUID_C, remotePath: '/etc/app.conf', bytes, sha256: sha256(bytes), size: bytes.length }), error => error.code?.startsWith('WORKSPACE_') && error.status === 409)
  assert.equal(await fsp.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'outside-untouched')

  const foreignRoot = path.join(base, 'foreign-root'); await fsp.mkdir(foreignRoot); await fsp.writeFile(path.join(foreignRoot, 'my-notes.txt'), 'do not touch')
  const foreignWs = createManagedWorkspace({ store, root: foreignRoot })
  await assert.rejects(foreignWs.ensureRoot(), error => error.code === 'WORKSPACE_FOREIGN_ROOT')
  assert.equal(await fsp.readFile(path.join(foreignRoot, 'my-notes.txt'), 'utf8'), 'do not touch')
  assert.equal(fs.existsSync(path.join(foreignRoot, WORKSPACE_MARKER)), false)

  const dataDir2 = path.join(base, 'data-other'); const otherStore = openShellDockStore({ dataDir: dataDir2 }); stores.push(otherStore)
  const otherWs = createManagedWorkspace({ store: otherStore, root: path.join(dataDir, 'workspaces') })
  await assert.rejects(otherWs.ensureRoot(), error => error.code === 'WORKSPACE_OWNERSHIP_MISMATCH')
  assert.equal(JSON.parse(await fsp.readFile(path.join(dataDir, 'workspaces', WORKSPACE_MARKER), 'utf8')).ownerToken, store.meta('workspace_owner_token'), 'the existing marker is not overwritten by the other store')
})

test('LINK-02 refuses to proceed when a private directory cannot be secured or the ownership marker is corrupt', async t => {
  const first = await fixture(t, { protectDirectory: async () => ({ secured: false }) })
  await assert.rejects(first.workspace.ensureRoot(), error => error.code === 'WORKSPACE_PRIVATE_FAILED')
  assert.equal(fs.existsSync(path.join(first.workspace.root, WORKSPACE_MARKER)), false, 'no ownership marker is written before privacy is verified')
  assert.deepEqual(await fsp.readdir(first.workspace.root), [], 'no content is written into an unsecured root')
  await assert.rejects(first.workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/etc/app.conf', bytes: Buffer.from('x'), size: 1 }), error => error.code === 'WORKSPACE_PRIVATE_FAILED')
  assert.equal(first.store.db.prepare('SELECT count(*) AS n FROM workspace_mappings').get().n, 0)

  const second = await fixture(t)
  await second.workspace.ensureRoot()
  const markerPath = path.join(second.workspace.root, WORKSPACE_MARKER)
  await fsp.writeFile(markerPath, '{broken')
  const reread = createManagedWorkspace({ store: second.store, root: second.workspace.root })
  await assert.rejects(reread.ensureRoot(), error => error.code === 'WORKSPACE_METADATA_CORRUPT')
  assert.equal(await fsp.readFile(markerPath, 'utf8'), '{broken', 'corrupt metadata is preserved for diagnosis rather than replaced')
})

test('LINK-02 records symlink targets and uses a hashed safe basename for a maximal-length remote path', async t => {
  const { workspace } = await fixture(t)
  const link = await workspace.ensureMapping({ connectionId: UUID_A, remotePath: '/opt/app/current', remoteKind: 'symlink', linkTarget: '../releases/42/' })
  assert.equal(link.linkTarget, '../releases/42/'); assert.equal(link.resolvedLinkTarget, '/opt/releases/42'); assert.equal(link.localFilename, 'current')
  await assert.rejects(workspace.inspect(UUID_A, '/opt/app/current', { remoteKind: 'symlink', linkTarget: '/opt/releases/new' }), error => error.code === 'WORKSPACE_LINK_TARGET_CHANGED')
  assert.equal((await workspace.ensureMapping({ connectionId: UUID_A, remotePath: '/opt/app/current', remoteKind: 'symlink', linkTarget: '../releases/42/' })).id, link.id)
  const longPath = '/' + 'a'.repeat(32767)
  const long = await workspace.ensureMapping({ connectionId: UUID_B, remotePath: longPath })
  assert.equal(long.originalPath, longPath); assert.equal(long.canonicalPath, longPath)
  assert.match(long.localFilename, /^file-[0-9a-f]{32}\.bin$/); assert.ok(Buffer.byteLength(long.localFilename, 'utf8') < 60)
  assert.equal(path.posix.basename(long.localRelativePath), long.localFilename)
  const longAgain = await workspace.ensureMapping({ connectionId: UUID_B, remotePath: longPath })
  assert.equal(longAgain.id, long.id); assert.equal(longAgain.localRelativePath, long.localRelativePath)
  await assert.rejects(workspace.ensureMapping({ connectionId: UUID_C, remotePath: longPath, remoteKind: 'file', linkTarget: '/x' }), error => error.code === 'INVALID_LINK_TARGET')
})

test('LINK-04 stores integer seconds, refreshes touch metadata without losing local edits and rejects invalid baselines', async t => {
  const { store, workspace } = await fixture(t)
  const bytes = Buffer.from('source')
  const request = { connectionId: UUID_A, remotePath: '/etc/note', bytes, size: bytes.length, sha256: sha256(bytes) }
  const first = await workspace.prepareCopy({ ...request, mtime: 0 })
  const id = first.mappingId
  const baseline = { sha256: request.sha256, size: bytes.length }
  assert.deepEqual(first.baseline, { ...baseline, mtime: 0 })
  await fsp.writeFile(first.path, 'local')
  const touch = await workspace.prepareCopy({ ...request, mtime: 1700000001 })
  assert.equal(touch.sha256, sha256('local'))
  assert.deepEqual(touch.baseline, { ...baseline, mtime: 1700000001 })
  assert.equal(store.db.prepare('SELECT remote_mtime FROM workspace_mappings WHERE id=?').get(id).remote_mtime, '1700000001')
  const restored = createManagedWorkspace({ store })
  assert.deepEqual((await restored.inspect(UUID_A, request.remotePath)).baseline, touch.baseline)
  const changed = Buffer.from('local')
  const adopted = await restored.prepareCopy({ ...request, bytes: changed, sha256: sha256(changed), size: changed.length, mtime: 1700000002 })
  assert.deepEqual(adopted.baseline, { sha256: sha256(changed), size: changed.length, mtime: 1700000002 })
  for (const mtime of ['123', 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(restored.prepareCopy({ ...request, mtime }), { code: 'WORKSPACE_BASELINE_INVALID' })
    await assert.rejects(restored.recordBaseline({ id, ...baseline, mtime }), { code: 'WORKSPACE_BASELINE_INVALID' })
  }
  assert.deepEqual((await restored.inspect(UUID_A, request.remotePath)).baseline, adopted.baseline)
  assert.deepEqual((await restored.recordBaseline({ id, ...baseline, mtime: 42 })).baseline, { ...baseline, mtime: 42 })
  assert.deepEqual((await restored.inspect(UUID_A, request.remotePath)).baseline, { ...baseline, mtime: 42 })
  await restored.recordBaseline({ id, ...baseline, mtime: null })
  assert.deepEqual((await restored.inspect(UUID_A, request.remotePath)).baseline, baseline)
  store.db.prepare("UPDATE workspace_mappings SET remote_mtime='bad' WHERE id=?").run(id)
  await assert.rejects(restored.inspect(UUID_A, request.remotePath), { code: 'WORKSPACE_METADATA_CORRUPT' })
})

test('LINK-04 confirmed remote symlinks become ordinary private copies and cannot silently change their target', async t => {
  const { workspace } = await fixture(t)
  const request = { connectionId: UUID_A, remotePath: '/srv/app/current', linkTarget: '../v1/file', bytes: Buffer.from('v1'), size: 2, mtime: 5 }
  const first = await workspace.prepareCopy(request)
  assert.equal((await fsp.lstat(first.path)).isFile(), true)
  const mapping = await workspace.inspect(UUID_A, request.remotePath)
  assert.equal(mapping.remoteKind, 'symlink')
  assert.equal(mapping.linkTarget, request.linkTarget)
  assert.equal(mapping.resolvedLinkTarget, '/srv/v1/file')
  assert.deepEqual(mapping.baseline, first.baseline)
  for (const linkTarget of [null, '', '../v2/file', '/srv/v1/file']) {
    await assert.rejects(workspace.prepareCopy({ ...request, linkTarget, mtime: 99 }), { code: 'WORKSPACE_LINK_TARGET_CHANGED' })
  }
  await assert.rejects(workspace.prepareCopy({ ...request, linkTarget: 'bad\0link' }), { code: 'INVALID_LINK_TARGET' })
  assert.deepEqual(await workspace.inspect(UUID_A, request.remotePath, { linkTarget: request.linkTarget }), mapping)
  assert.equal((await workspace.prepareCopy(request)).reusedExisting, true)
  await workspace.releaseMapping(first.mappingId)
  assert.equal((await workspace.inspect(UUID_A, request.remotePath)).copyState, 'copy_removed')
  assert.deepEqual(await fsp.readFile(first.path), request.bytes)
})

test('LINK-04 independent verified conflict copies survive main copy removal and restart without changing the baseline', async t => {
  const { workspace, store, dataDir, stores } = await fixture(t)
  const first = await workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/current', bytes: Buffer.from('main'), size: 4, mtime: 42 })
  const mappingId = first.mappingId
  const copies = await Promise.all(['local', 'remote', 'saveAs', 'saveAs'].map(async kind => {
    const bytes = kind === 'remote' ? Buffer.alloc(0) : Buffer.from([0, 10, 255])
    const input = Uint8Array.from(bytes)
    const pending = workspace.saveConflictCopy({ mappingId, kind, bytes: input, sha256: sha256(bytes) })
    input.fill(42)
    const copy = await pending
    assert.deepEqual(copy, { id: copy.id, kind, name: path.basename(copy.path), path: copy.path, size: bytes.length, sha256: sha256(bytes) })
    assert.ok(path.isAbsolute(copy.path))
    assert.equal(path.dirname(copy.path), path.join(workspace.root, 'conflicts'))
    assert.deepEqual(await fsp.readFile(copy.path), bytes)
    if (process.platform !== 'win32') {
      assert.equal((await fsp.stat(copy.path)).mode & 0o777, 0o600)
      assert.equal((await fsp.stat(path.dirname(copy.path))).mode & 0o777, 0o700)
    }
    return copy
  }))
  assert.equal(new Set(copies.map(copy => copy.id)).size, copies.length)
  assert.equal(new Set(copies.map(copy => copy.path)).size, copies.length)
  const collision = t.mock.method(crypto, 'randomUUID', () => copies[0].id)
  const different = Buffer.from('must not overwrite')
  await assert.rejects(workspace.saveConflictCopy({ mappingId, kind: 'local', bytes: different, sha256: sha256(different) }), { code: 'WORKSPACE_FOREIGN_FILE' })
  collision.mock.restore()
  assert.equal(sha256(await fsp.readFile(copies[0].path)), copies[0].sha256)
  assert.equal(await fsp.readFile(first.path, 'utf8'), 'main')
  assert.deepEqual((await workspace.inspect(UUID_A, '/srv/current')).baseline, first.baseline)
  await fsp.unlink(first.path)
  await workspace.releaseMapping(mappingId)
  store.close()
  const reopened = openShellDockStore({ dataDir }); stores.push(reopened)
  const restored = createManagedWorkspace({ store: reopened })
  assert.equal((await restored.inspect(UUID_A, '/srv/current')).copyState, 'copy_removed')
  for (const copy of copies) assert.equal(sha256(await fsp.readFile(copy.path)), copy.sha256)
})

test('LINK-04 rejects invalid requests, foreign and redirected conflict directories and lost workspace ownership', async t => {
  const { workspace, base } = await fixture(t, { maxLocalBytes: 4 })
  const bytes = Buffer.from('main')
  const { mappingId } = await workspace.prepareCopy({ connectionId: UUID_A, remotePath: '/srv/main', bytes, size: bytes.length })
  const input = { mappingId, kind: 'local', bytes, sha256: sha256(bytes) }
  const directory = path.join(workspace.root, 'conflicts')
  for (const [overrides, code] of [
    [{ mappingId: '../path' }, 'WORKSPACE_MAPPING_INVALID'], [{ mappingId: sha256('unknown') }, 'WORKSPACE_MAPPING_NOT_FOUND'],
    [{ kind: '../path' }, 'WORKSPACE_CONFLICT_KIND_INVALID'], [{ bytes: 'not bytes' }, 'WORKSPACE_BYTES_REQUIRED'],
    [{ sha256: sha256('wrong') }, 'WORKSPACE_SOURCE_INVALID'], [{ sha256: null }, 'WORKSPACE_SOURCE_INVALID'],
    [{ bytes: Buffer.from('large'), sha256: sha256('large') }, 'WORKSPACE_COPY_TOO_LARGE'],
  ]) await assert.rejects(workspace.saveConflictCopy({ ...input, ...overrides }), { code })
  assert.equal(fs.existsSync(directory), false)
  await fsp.mkdir(directory)
  await assert.rejects(workspace.saveConflictCopy(input), { code: 'WORKSPACE_METADATA_CORRUPT' })
  assert.deepEqual(await fsp.readdir(directory), [])
  await fsp.rmdir(directory)
  const outside = path.join(base, 'outside'); await fsp.mkdir(outside)
  await fsp.symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(workspace.saveConflictCopy(input), { code: 'WORKSPACE_LINK_UNSAFE' })
  assert.deepEqual(await fsp.readdir(outside), [])
  await fsp.unlink(directory)
  await fsp.writeFile(path.join(workspace.root, WORKSPACE_MARKER), 'broken')
  await assert.rejects(workspace.saveConflictCopy(input), { code: 'WORKSPACE_METADATA_CORRUPT' })
  assert.equal(fs.existsSync(directory), false)
})

test('LINK-05 upgrades an existing v3 store and reopens the latest private save without adopting remote changes', async t => {
  const { workspace, store, dataDir, stores } = await fixture(t)
  const request = { connectionId: UUID_A, remotePath: '/srv/notes.txt', bytes: Buffer.from('base'), size: 4, mtime: 10 }
  const first = await workspace.prepareCopy(request)
  const id = first.mappingId
  store.db.exec('DROP TABLE workspace_pending') // Pre-LINK-05 database, including a mapping and feature version.
  store.close()
  const upgraded = openShellDockStore({ dataDir }); stores.push(upgraded)
  const stamp = '2026-10-10T12:00:00.000Z'
  const ws = createManagedWorkspace({ store: upgraded, now: () => stamp })
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 3)
  assert.equal(upgraded.meta('feature_schema_version'), '1')
  assert.equal(ws.getPending(id), null)
  assert.deepEqual(upgraded.db.prepare('PRAGMA table_info(workspace_pending)').all().map(row => row.name),
    ['mapping_id', 'sha256', 'size', 'generation', 'state', 'code', 'updated_at'])
  await fsp.writeFile(first.path, 'edit')
  ws.setPending({ id, sha256: sha256('edit'), size: 4, generation: 1, state: 'uploading' })
  const local = Buffer.from('PRIVATE-CONTENT-FINAL')
  await fsp.writeFile(first.path, local)
  const pending = { id, sha256: sha256(local), size: local.length, generation: 2, state: 'offline', code: 'EDITOR_DISCONNECTED' }
  ws.setPending({ ...pending, path: first.path, bytes: local, error: 'RAW-ERROR-DETAIL' })
  const rows = upgraded.db.prepare('SELECT * FROM workspace_pending').all()
  assert.equal(rows.length, 1)
  assert.deepEqual({ ...rows[0] }, { mapping_id: id, sha256: pending.sha256, size: local.length, generation: 2, state: 'offline', code: pending.code, updated_at: stamp })
  upgraded.close()
  const reopened = openShellDockStore({ dataDir }); stores.push(reopened)
  const restored = createManagedWorkspace({ store: reopened })
  assert.deepEqual(restored.getPending(id), pending)
  for (const bytes of [Buffer.from('third version'), request.bytes, local]) {
    const copy = await restored.prepareCopy({ ...request, bytes, size: bytes.length, mtime: 20 })
    assert.deepEqual(copy, { ...first, reusedExisting: true, size: local.length, sha256: pending.sha256, pending })
  }
  assert.deepEqual((await restored.inspect(UUID_A, request.remotePath)).baseline, first.baseline)
  assert.deepEqual(await fsp.readFile(first.path), local)
  // A save while the watcher was down must not be mistaken for the persisted candidate.
  const newer = Buffer.from('newer on disk')
  await fsp.writeFile(first.path, newer)
  const changed = await restored.prepareCopy({ ...request, bytes: local, size: local.length })
  assert.deepEqual(changed, { ...first, reusedExisting: true, size: newer.length, sha256: sha256(newer), pending })
  if (process.platform === 'win32') assert.equal((await securePrivateDirectory(first.directory)).secured, true)
  else assert.equal((await fsp.stat(first.path)).mode & 0o777, 0o600)
})

test('LINK-05 commits baseline and matching acknowledgement atomically, even when a newer generation arrives', async t => {
  const { workspace, store } = await fixture(t)
  const request = { connectionId: UUID_A, remotePath: '/srv/ack', bytes: Buffer.from('old'), size: 3 }
  const { mappingId: id } = await workspace.prepareCopy(request)
  const previous = { id, sha256: sha256('v1'), size: 2, generation: 1, state: 'uploading' }
  const latest = { id, sha256: sha256('v2'), size: 2, generation: 2, state: 'queued', code: null }
  workspace.setPending(previous)
  const ack = workspace.recordBaseline({ ...previous, clearPending: true })
  workspace.setPending(latest)
  const { baseline } = await ack
  assert.deepEqual(workspace.getPending(id), latest)
  store.db.exec(`CREATE TEMP TRIGGER fail_ack BEFORE DELETE ON workspace_pending BEGIN SELECT RAISE(ABORT, 'ack rollback'); END`)
  await assert.rejects(workspace.recordBaseline({ ...latest, clearPending: true }), /ack rollback/)
  store.db.exec('DROP TRIGGER fail_ack')
  assert.deepEqual((await workspace.inspect(UUID_A, request.remotePath)).baseline, baseline)
  assert.deepEqual(workspace.getPending(id), latest)
  await workspace.recordBaseline(latest)
  assert.deepEqual(workspace.getPending(id), latest)
  await workspace.recordBaseline({ ...latest, clearPending: true, mtime: 0 })
  assert.equal(workspace.getPending(id), null)
  assert.deepEqual((await workspace.inspect(UUID_A, request.remotePath)).baseline, { sha256: latest.sha256, size: 2, mtime: 0 })
})

test('LINK-05 cannot release or recreate a pending copy, nor bypass private directory checks', async t => {
  const { workspace, store } = await fixture(t)
  const request = { connectionId: UUID_A, remotePath: '/srv/retained', bytes: Buffer.from('base'), size: 4 }
  const copy = await workspace.prepareCopy(request)
  const id = copy.mappingId
  await fsp.writeFile(copy.path, 'local')
  const pending = { id, sha256: sha256('local'), size: 5, generation: 1, state: 'error', code: 'EDITOR_PERMISSION_DENIED' }
  workspace.setPending(pending)
  const denied = createManagedWorkspace({ store, protectDirectory: async directory => ({ secured: directory !== copy.directory }) })
  await assert.rejects(denied.prepareCopy(request), { code: 'WORKSPACE_PRIVATE_FAILED' })
  await assert.rejects(workspace.releaseMapping(id), { code: 'WORKSPACE_PENDING_EXISTS' })
  assert.equal((await workspace.inspect(UUID_A, request.remotePath)).copyState, 'copy_present')
  assert.equal(await fsp.readFile(copy.path, 'utf8'), 'local')
  await fsp.unlink(copy.path)
  await assert.rejects(workspace.prepareCopy(request), { code: 'WORKSPACE_COPY_MISSING' })
  assert.equal(fs.existsSync(copy.path), false)
  assert.deepEqual(workspace.getPending(id), pending)
  assert.equal(workspace.clearPending(id), true)
  assert.equal(workspace.getPending(id), null)
  assert.equal((await workspace.releaseMapping(id)).released, true)
  assert.equal((await workspace.prepareCopy(request)).reusedExisting, false)
})

test('LINK-05 validates metadata on write and read, rejects raw errors and fails closed on corruption', async t => {
  const { workspace, store } = await fixture(t)
  const request = { connectionId: UUID_A, remotePath: '/srv/check', bytes: Buffer.alloc(0), size: 0 }
  const { mappingId: id } = await workspace.prepareCopy(request)
  const pending = { id, sha256: sha256(''), size: 0, generation: 0, state: 'saved' }
  for (const state of ['saved', 'queued', 'uploading', 'offline', 'error', 'conflict']) {
    workspace.setPending({ ...pending, state })
    assert.deepEqual(workspace.getPending(id), { ...pending, state, code: null })
  }
  for (const call of [workspace.getPending, workspace.clearPending]) assert.throws(() => call('../bad'), { code: 'WORKSPACE_MAPPING_INVALID' })
  assert.throws(() => workspace.setPending({ ...pending, id: sha256('missing') }), { code: 'WORKSPACE_MAPPING_NOT_FOUND' })
  for (const override of [
    { sha256: 'bad' }, { size: -1 }, { generation: 1.5 }, { generation: -1 }, { generation: Number.MAX_SAFE_INTEGER + 1 },
    { state: 'synced' }, { code: 'EACCES' }, { code: 'EDITOR_bad' }, { code: 'EDITOR_' }, { code: 'EDITOR_ERROR /private/path' },
  ]) assert.throws(() => workspace.setPending({ ...pending, ...override }), { code: 'WORKSPACE_PENDING_INVALID' })
  store.failNext('workspace-pending-set')
  assert.throws(() => workspace.setPending(pending), { code: 'INJECTED_FAILURE' })
  assert.deepEqual(workspace.getPending(id), { ...pending, state: 'conflict', code: null })
  store.db.prepare('UPDATE workspace_pending SET generation=? WHERE mapping_id=?').run(1.5, id)
  assert.throws(() => workspace.getPending(id), { code: 'WORKSPACE_METADATA_CORRUPT' })
  await assert.rejects(workspace.prepareCopy(request), { code: 'WORKSPACE_METADATA_CORRUPT' })
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM workspace_pending').get().n, 1)
})
