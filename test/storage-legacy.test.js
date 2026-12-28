/** SET-10: legacy JSON/text imports, redaction, evidence, cleanup and rollback. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  openShellDockStore,
  DEFAULT_LAYOUT,
  LegacyImportError,
  ShellDockStorageError,
  parseLegacySource,
  isValidLegacySourceName,
  LEGACY_SOURCE_KINDS,
} from '../src/host/storage.js'

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-legacy-'))
function makeClock(start = Date.UTC(2026, 0, 1)) { let n = 0; return () => new Date(start + (++n) * 1000) }
const SETTINGS_JSON = JSON.stringify({ settings: { 'layout.showGrid': false, 'terminal.copyOnSelect': true, 'unknown.legacyKey': 'ignored', 'terminal.keepaliveSeconds': 3601, 'sync.wifiOnly': 'not-a-boolean' } })
const LAYOUT_VALUE = { leftWidth: 300, rightWidth: 600, monitorHeight: 200, terminalHeight: 400, activeTool: 'files' }
const LAYOUT_JSON = JSON.stringify(LAYOUT_VALUE)
const HOSTS_JSON = JSON.stringify({ hosts: [
  { id: 'h1', name: 'prod', address: '10.0.0.5', port: 2222, username: 'root', note: 'primary', authType: 'privateKey', privateKeyPath: 'C:/keys/id', folder: 'Servers\\Prod/API', password: 'hunter2-super-secret', passphrase: 'hostPassphraseXYZ', token: 'ghp_legacySecret1234567890' },
  { name: 'dev', address: '10.0.0.6', username: 'ubuntu', authType: 'agent', folder: 'Servers' },
  { name: 'dev', address: '10.0.0.6', username: 'ubuntu', authType: 'password', folder: 'Servers' },
] })
const DRAFTS_JSON = JSON.stringify([{ title: '秘密草稿', text: 'ssh password=topDraftPass999\n' }])
const NOTE_TXT = 'login password=hunter2abc\nAuthorization: Bearer abcdef1234567890abcd\nrun ls\n'
const HISTORY_TXT = 'echo hello\ntoken=historySecret789\npassword=HistoryPass456\n'

test('legacy parsers validate shapes, drop credentials and redact drafts/history', () => {
  const settings = parseLegacySource('settings', SETTINGS_JSON, 'settings.json')
  assert.deepEqual(settings.values, { 'layout.showGrid': false, 'terminal.copyOnSelect': true })
  assert.ok(settings.warnings.some(w => w.code === 'INVALID_SETTING' && w.key === 'terminal.keepaliveSeconds'))
  const custom = parseLegacySource('settings', JSON.stringify({ 'terminal.keepaliveSeconds': 17 }), 'settings.json')
  assert.equal(custom.values['terminal.keepaliveSeconds'], 17)
  assert.ok(settings.warnings.some(w => w.code === 'UNKNOWN_SETTING' && w.key === 'sync.wifiOnly'))
  assert.throws(() => parseLegacySource('settings', '{not json', 's'), e => e.code === 'LEGACY_PARSE_ERROR')
  assert.throws(() => parseLegacySource('settings', JSON.stringify({ nope: 1 }), 's'), e => e.code === 'LEGACY_SETTINGS_EMPTY')
  assert.throws(() => parseLegacySource('layout', '[]', 'l'), e => e.code === 'LEGACY_INVALID_SHAPE')
  assert.equal(parseLegacySource('layout', LAYOUT_JSON, 'l').value.leftWidth, 300)
  const hosts = parseLegacySource('hosts', HOSTS_JSON, 'hosts.json')
  assert.equal(hosts.hosts.length, 3)
  assert.equal(hosts.secretFieldsDropped, 3)
  assert.equal(hosts.warnings.filter(w => w.code === 'LEGACY_SECRET_DROPPED').length, 1)
  assert.match(hosts.warnings.find(w => w.code === 'LEGACY_SECRET_DROPPED').message, /3 个凭据字段/)
  assert.deepEqual(hosts.hosts[0].folder, ['Servers', 'Prod', 'API'])
  assert.equal(hosts.hosts[0].authType, 'privateKey')
  assert.equal(hosts.hosts[0].privateKeyPath, 'C:/keys/id')
  assert.equal(hosts.hosts[1].port, 22)
  assert.equal(hosts.hosts[1].authType, 'password')
  assert.ok(hosts.warnings.some(w => w.code === 'LEGACY_AUTH_MAPPED'))
  assert.ok(!JSON.stringify(hosts).includes('hunter2-super-secret'))
  assert.ok(!JSON.stringify(hosts).includes('ghp_legacySecret'))
  assert.throws(() => parseLegacySource('hosts', JSON.stringify([{ name: 'x', address: 'h', username: 'u', port: 99999 }]), 'h'), e => e.code === 'LEGACY_HOST_INVALID')
  assert.throws(() => parseLegacySource('hosts', '{"hosts": 5}', 'h'), e => e.code === 'LEGACY_INVALID_SHAPE')
  const drafts = parseLegacySource('drafts', DRAFTS_JSON, 'drafts.json')
  assert.equal(drafts.drafts.length, 1)
  assert.equal(drafts.drafts[0].title, '秘密草稿')
  assert.ok(drafts.totalRedactions >= 1)
  assert.ok(drafts.drafts[0].text.includes('[REDACTED]'))
  assert.ok(!drafts.drafts[0].text.includes('topDraftPass999'))
  const plain = parseLegacySource('drafts', 'just a note with password=plainSecret123\n', 'drafts/note.txt')
  assert.equal(plain.drafts[0].title, 'note.txt')
  assert.ok(plain.totalRedactions >= 1 && !plain.drafts[0].text.includes('plainSecret123'))
  const history = parseLegacySource('history', HISTORY_TXT, 'history.txt')
  assert.ok(history.totalRedactions >= 2)
  assert.ok(history.text.includes('echo hello'))
  assert.ok(!history.text.includes('historySecret789') && !history.text.includes('HistoryPass456'))
  assert.ok(history.text.includes('[REDACTED]'))
  const jsonHistory = parseLegacySource('history', JSON.stringify({ lines: ['echo a', { command: 'echo b' }] }), 'h.json')
  assert.equal(jsonHistory.text, 'echo a\necho b\n')
  assert.throws(() => parseLegacySource('mystery', 'x', 'x'), e => e.code === 'LEGACY_UNKNOWN_KIND')
  assert.throws(() => parseLegacySource('history', Buffer.from('x')), e => e.code === 'LEGACY_INVALID_SOURCE')
  assert.deepEqual([...LEGACY_SOURCE_KINDS], ['settings', 'layout', 'hosts', 'drafts', 'history'])
  assert.equal(isValidLegacySourceName('drafts/note-1.txt'), true)
  for (const bad of ['../escape', 'a\\b', '/abs', 'a//b', 'a/../b', '.', 'x'.repeat(181), '']) assert.equal(isValidLegacySourceName(bad), false, bad)
})

test('legacy directory import applies settings/layout/hosts, stores redacted drafts/history, cleans up and can be rolled back', () => {
  const dir = temp(); let store
  try {
    const legacyDir = path.join(dir, 'legacy')
    fs.mkdirSync(path.join(legacyDir, 'drafts'), { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'settings.json'), SETTINGS_JSON)
    fs.writeFileSync(path.join(legacyDir, 'layout.json'), LAYOUT_JSON)
    fs.writeFileSync(path.join(legacyDir, 'hosts.json'), HOSTS_JSON)
    fs.writeFileSync(path.join(legacyDir, 'drafts.json'), DRAFTS_JSON)
    fs.writeFileSync(path.join(legacyDir, 'drafts', 'note.txt'), NOTE_TXT)
    fs.writeFileSync(path.join(legacyDir, 'history.txt'), HISTORY_TXT)
    fs.writeFileSync(path.join(legacyDir, 'notes.md'), 'unknown file is ignored')
    store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    const result = store.importLegacy({ dir: legacyDir })
    assert.equal(result.status, 'imported')
    assert.match(result.importId, /^legacy-[a-z0-9-]+$/)
    assert.equal(result.batchId, result.importId)
    assert.deepEqual(result.sources.map(s => s.name).sort(), ['drafts.json', 'drafts/note.txt', 'history.txt', 'hosts.json', 'layout.json', 'settings.json'])
    assert.deepEqual(result.skipped, [])
    assert.equal(result.imported.settings.applied, 2)
    assert.deepEqual(result.imported.settings.keys.sort(), ['layout.showGrid', 'terminal.copyOnSelect'])
    assert.equal(result.imported.settings.revision, 1)
    assert.equal(result.imported.layout.applied, true)
    assert.equal(result.imported.layout.revision, 1)
    assert.equal(result.imported.hosts.inserted, 2)
    assert.equal(result.imported.hosts.skipped, 1)
    assert.equal(result.imported.hosts.foldersCreated, 3)
    assert.equal(result.imported.hosts.ids[0], 'h1')
    assert.equal(result.imported.secretFieldsDropped, 3)
    assert.equal(result.imported.drafts.stored, 2)
    assert.equal(result.imported.history.stored, 1)
    assert.ok(result.imported.drafts.redactions >= 3)
    assert.ok(result.imported.history.redactions >= 2)
    assert.ok(result.imported.redactions >= 5)
    const codes = new Set(result.warnings.map(w => w.code))
    assert.ok(codes.has('LEGACY_SECRET_DROPPED'))
    assert.ok(codes.has('LEGACY_AUTH_MAPPED'))
    assert.ok(codes.has('LEGACY_DRAFT_REDACTED'))
    assert.ok(codes.has('LEGACY_HISTORY_REDACTED'))
    // Applied values are live in the store.
    const snap = store.settingsSnapshot()
    assert.equal(snap.values['layout.showGrid'], false)
    assert.equal(snap.values['terminal.copyOnSelect'], true)
    assert.equal(Object.hasOwn(snap.values, 'general.language'), false)
    assert.equal(snap.values['terminal.cursorStyle'], 'block')
    assert.equal(snap.revision, 1)
    assert.deepEqual(store.layoutSnapshot().value, { ...DEFAULT_LAYOUT, ...LAYOUT_VALUE, slots: { ...DEFAULT_LAYOUT.slots, tools: 'bottom' }, toolsDockWidth: 460 })
    // Drafts and history land as pending archives, redacted before storage.
    assert.equal(result.imported.drafts.ids.length, 2)
    for (const id of result.imported.drafts.ids) {
      const draft = store.readArchive(id)
      const text = draft.data.toString('utf8')
      assert.equal(draft.state, 'pending')
      assert.ok(text.includes('[REDACTED]'))
      assert.ok(!text.includes('topDraftPass999') && !text.includes('hunter2abc') && !text.includes('abcdef1234567890abcd'))
    }
    const historyId = result.imported.history.ids[0]
    const history = store.readArchive(historyId)
    assert.equal(history.state, 'pending')
    const historyText = history.data.toString('utf8')
    assert.ok(historyText.includes('echo hello') && historyText.includes('[REDACTED]'))
    assert.ok(!historyText.includes('historySecret789') && !historyText.includes('HistoryPass456'))
    const kinds = store.listArchives().map(r => r.kind).sort()
    assert.deepEqual(kinds, ['legacy-draft', 'legacy-draft', 'legacy-history'])
    assert.equal(store.verifyIntegrity().ok, true)
    // Default cleanup moved originals into a verifiable per-batch archive.
    assert.equal(result.cleanup.cleaned.length, 6)
    assert.equal(result.cleanup.archiveDir, path.join(dir, 'legacy-archive', result.importId))
    const manifestPath = path.join(result.cleanup.archiveDir, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    assert.equal(manifest.importId, result.importId)
    assert.equal(manifest.sources.length, 6)
    assert.ok(manifest.sources.every(s => s.status === 'cleaned' && s.cleanedAt))
    assert.deepEqual(manifest.failures, [])
    for (const s of result.sources) {
      assert.equal(fs.existsSync(path.join(legacyDir, s.name)), false, s.name + ' should have been moved out')
      assert.equal(fs.existsSync(path.join(result.cleanup.archiveDir, s.name)), true, s.name + ' should be archived')
    }
    assert.equal(fs.readFileSync(path.join(legacyDir, 'notes.md'), 'utf8'), 'unknown file is ignored')
    const ledger = store.listLegacyImports()
    assert.equal(ledger.length, 6)
    assert.ok(ledger.every(r => r.batchId === result.importId && r.status === 'cleaned' && r.cleanedAt))
    assert.equal(ledger.find(r => r.name === 'hosts.json').summary.kind, 'hosts')
    assert.ok(store.listAudit({ action: 'legacy.import' }).length === 1)
    assert.equal(store.listAudit({ action: 'legacy.cleanup' }).length, 6)
    store.close(); store = null
    // Inspect the closed database: hosts and folders are materialized, credentials never reached it.
    const rawDb = fs.readFileSync(path.join(dir, 'shelldock.db'))
    for (const secret of ['hunter2-super-secret', 'ghp_legacySecret', 'hostPassphraseXYZ', 'topDraftPass999', 'hunter2abc', 'abcdef1234567890abcd', 'historySecret789', 'HistoryPass456']) {
      assert.equal(rawDb.includes(Buffer.from(secret)), false, 'plaintext secret leaked into database: ' + secret)
    }
    const db = new DatabaseSync(path.join(dir, 'shelldock.db'), { readOnly: true })
    const hosts = db.prepare('SELECT id,name,address,port,username,note,auth_type,private_key_path,folder_id,options_json FROM hosts ORDER BY name').all()
    assert.equal(hosts.length, 2)
    const prod = hosts.find(h => h.name === 'prod'); const dev = hosts.find(h => h.name === 'dev')
    assert.equal(prod.id, 'h1')
    assert.equal(prod.address, '10.0.0.5')
    assert.equal(prod.port, 2222)
    assert.equal(prod.auth_type, 'privateKey')
    assert.equal(prod.private_key_path, 'C:/keys/id')
    assert.equal(prod.options_json, '{}')
    assert.equal(dev.port, 22)
    assert.equal(dev.auth_type, 'password')
    assert.equal(dev.private_key_path, null)
    assert.match(dev.id, /^[0-9a-f-]{36}$/)
    assert.notEqual(dev.id, prod.id)
    const folders = db.prepare('SELECT id,name,parent_id FROM folders ORDER BY name').all()
    assert.deepEqual(folders.map(f => f.name).sort(), ['API', 'Prod', 'Servers'])
    assert.equal(folders.find(f => f.name === 'Servers').parent_id, null)
    assert.equal(folders.find(f => f.name === 'Prod').parent_id, folders.find(f => f.name === 'Servers').id)
    assert.equal(hosts.find(h => h.name === 'dev').folder_id, folders.find(f => f.name === 'Servers').id)
    assert.equal(prod.folder_id, folders.find(f => f.name === 'API').id)
    db.close()
    // Reopen: data survives restart and rollback of source cleanup restores originals without re-importing.
    store = openShellDockStore({ dataDir: dir, clock: makeClock(Date.UTC(2026, 0, 2)) })
    assert.equal(store.settingsSnapshot().values['layout.showGrid'], false)
    const restored = store.restoreLegacySources(result.importId)
    assert.equal(restored.importId, result.importId)
    assert.equal(restored.restored.length, 6)
    assert.deepEqual(restored.remainingCleaned, [])
    assert.equal(fs.readFileSync(path.join(legacyDir, 'settings.json'), 'utf8'), SETTINGS_JSON)
    assert.equal(fs.readFileSync(path.join(legacyDir, 'drafts', 'note.txt'), 'utf8'), NOTE_TXT)
    assert.equal(fs.existsSync(path.join(result.cleanup.archiveDir, 'settings.json')), false)
    const afterRestore = store.listLegacyImports()
    assert.ok(afterRestore.every(r => r.status === 'imported' && (r.cleanedAt === null || r.cleanedAt === undefined)))
    assert.deepEqual(store.restoreLegacySources(result.importId).restored, [])
    const again = store.importLegacy({ dir: legacyDir, cleanup: false })
    assert.equal(again.status, 'skipped')
    assert.equal(again.importId, null)
    assert.equal(again.skipped.length, 6)
    assert.ok(again.skipped.every(s => s.reason === 'already-imported' && /:/.test(s.importId)))
    assert.equal(store.listLegacyImports().length, 6)
    assert.equal(store.listArchives().length, 3)
    const hostsAfter = (() => { const againDb = new DatabaseSync(path.join(dir, 'shelldock.db'), { readOnly: true }); const n = againDb.prepare('SELECT COUNT(*) AS n FROM hosts').get().n; againDb.close(); return n })()
    assert.equal(hostsAfter, 2)
    // Sources can be archived again after restoration.
    const recleaned = store.cleanupLegacyImport(result.importId, { dir: legacyDir })
    assert.equal(recleaned.cleaned.length, 6)
    assert.equal(fs.existsSync(path.join(legacyDir, 'history.txt')), false)
    store.close(); store = null
  } finally { try { store?.close() } catch {}; try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {} }
})

test('explicit legacy sources: cleanup faults, changed-source refusal, missing archive, parse errors and transaction rollback evidence', () => {
  const dir = temp(); let store
  try {
    const legacyDir = path.join(dir, 'legacy')
    fs.mkdirSync(legacyDir, { recursive: true })
    store = openShellDockStore({ dataDir: dir, clock: makeClock() })
    // 1) Explicit import defaults to no cleanup; cleanup later uses an explicit directory, restore uses <dataDir>/legacy.
    const text1 = 'echo ok\ntoken=explicitSecret123\n'
    const first = store.importLegacy({ sources: [{ kind: 'history', name: 'ops/history.txt', text: text1 }] })
    assert.equal(first.status, 'imported')
    assert.equal(first.cleanup, null)
    assert.equal(first.imported.history.stored, 1)
    assert.ok(first.imported.history.redactions >= 1)
    const histId = first.imported.history.ids[0]
    assert.ok(!store.readArchive(histId).data.toString('utf8').includes('explicitSecret123'))
    const customDir = path.join(dir, 'custom-legacy'); fs.mkdirSync(path.join(customDir, 'ops'), { recursive: true })
    fs.writeFileSync(path.join(customDir, 'ops', 'history.txt'), text1)
    const cleaned1 = store.cleanupLegacyImport(first.importId, { dir: customDir })
    assert.deepEqual(cleaned1.cleaned, ['ops/history.txt'])
    assert.equal(fs.existsSync(path.join(customDir, 'ops', 'history.txt')), false)
    const restored1 = store.restoreLegacySources(first.importId)
    assert.deepEqual(restored1.restored, ['ops/history.txt'])
    assert.equal(fs.readFileSync(path.join(legacyDir, 'ops', 'history.txt'), 'utf8'), text1)
    // 2) Injected cleanup fault leaves files and ledger untouched; retry succeeds.
    const text2 = 'echo extra\n'; fs.writeFileSync(path.join(legacyDir, 'extra.txt'), text2)
    const second = store.importLegacy({ sources: [{ kind: 'history', name: 'extra.txt', text: text2 }] })
    store.failNext('legacy-cleanup')
    assert.throws(() => store.cleanupLegacyImport(second.importId), e => e instanceof ShellDockStorageError && e.code === 'INJECTED_FAILURE')
    assert.equal(fs.readFileSync(path.join(legacyDir, 'extra.txt'), 'utf8'), text2)
    assert.equal(store.listLegacyImports().find(r => r.batchId === second.importId).status, 'imported')
    const cleaned2 = store.cleanupLegacyImport(second.importId)
    assert.deepEqual(cleaned2.cleaned, ['extra.txt'])
    assert.equal(fs.existsSync(path.join(legacyDir, 'extra.txt')), false)
    assert.equal(fs.readFileSync(path.join(cleaned2.archiveDir, 'extra.txt'), 'utf8'), text2)
    // 3) A source modified after import is never moved; the rest of the batch is cleaned and reported.
    const original3 = 'echo one\n'; fs.writeFileSync(path.join(legacyDir, 'changing.txt'), original3)
    const third = store.importLegacy({ sources: [{ kind: 'history', name: 'changing.txt', text: original3 }] })
    fs.writeFileSync(path.join(legacyDir, 'changing.txt'), 'echo modified\n')
    let changedError
    try { store.cleanupLegacyImport(third.importId) } catch (error) { changedError = error }
    assert.ok(changedError instanceof LegacyImportError)
    assert.equal(changedError.code, 'LEGACY_SOURCE_CHANGED')
    assert.equal(changedError.status, 409)
    assert.equal(changedError.retryable, true)
    assert.deepEqual(changedError.changed, ['changing.txt'])
    assert.equal(changedError.committed, true)
    assert.equal(fs.readFileSync(path.join(legacyDir, 'changing.txt'), 'utf8'), 'echo modified\n')
    const archiveDir3 = path.join(dir, 'legacy-archive', third.importId)
    const manifest3 = JSON.parse(fs.readFileSync(path.join(archiveDir3, 'manifest.json'), 'utf8'))
    assert.equal(manifest3.failures.length, 1)
    assert.equal(manifest3.failures[0].name, 'changing.txt')
    assert.equal(manifest3.failures[0].code, 'LEGACY_SOURCE_CHANGED')
    assert.equal(store.listLegacyImports().find(r => r.batchId === third.importId).status, 'imported')
    fs.writeFileSync(path.join(legacyDir, 'changing.txt'), original3)
    const cleaned3 = store.cleanupLegacyImport(third.importId)
    assert.deepEqual(cleaned3.cleaned, ['changing.txt'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(archiveDir3, 'manifest.json'), 'utf8')).failures.length, 0)
    // 4) Restore guards: conflicting destination and missing archived copy are reported without touching files.
    fs.writeFileSync(path.join(legacyDir, 'changing.txt'), 'echo conflict\n')
    assert.throws(() => store.restoreLegacySources(third.importId), e => e instanceof LegacyImportError && e.code === 'LEGACY_RESTORE_CONFLICT' && e.status === 409)
    assert.equal(fs.readFileSync(path.join(legacyDir, 'changing.txt'), 'utf8'), 'echo conflict\n')
    assert.equal(fs.existsSync(path.join(archiveDir3, 'changing.txt')), true)
    fs.rmSync(path.join(legacyDir, 'changing.txt'))
    assert.equal(store.restoreLegacySources(third.importId).restored[0], 'changing.txt')
    // 5) Parse failure: evidence written, no DB mutation, source files untouched.
    const archivesBefore = store.listArchives().length; const ledgerBefore = store.listLegacyImports().length
    const badHosts = JSON.stringify({ hosts: [{ name: 'x', address: 'h', username: 'u', port: 99999 }] })
    let parseError
    try { store.importLegacy({ sources: [{ kind: 'history', name: 'good.txt', text: 'echo good\n' }, { kind: 'hosts', name: 'bad-hosts.json', text: badHosts }] }) } catch (error) { parseError = error }
    assert.ok(parseError instanceof LegacyImportError)
    assert.equal(parseError.code, 'LEGACY_HOST_INVALID')
    assert.equal(parseError.status, 422)
    assert.match(parseError.batchId, /^legacy-/)
    assert.equal(parseError.evidencePath, path.join(dir, 'import-failures', parseError.batchId + '.json'))
    const evidence1 = JSON.parse(fs.readFileSync(parseError.evidencePath, 'utf8'))
    assert.equal(evidence1.batchId, parseError.batchId)
    assert.equal(evidence1.code, 'LEGACY_HOST_INVALID')
    assert.equal(evidence1.originalSources, 'untouched')
    assert.deepEqual(evidence1.sources.map(s => s.name), ['good.txt', 'bad-hosts.json'])
    assert.ok(evidence1.sources.every(s => /^[0-9a-f]{64}$/.test(s.sha256) && s.size > 0))
    assert.equal(store.listArchives().length, archivesBefore)
    assert.equal(store.listLegacyImports().length, ledgerBefore)
    assert.equal(store.listLegacyImports().some(r => r.name === 'good.txt'), false)
    // 6) Failure inside the import transaction rolls everything back and still records evidence.
    store.failNext('legacy-import')
    let txError
    try { store.importLegacy({ sources: [{ kind: 'history', name: 'tx-fail.txt', text: 'echo tx\n' }] }) } catch (error) { txError = error }
    assert.ok(txError instanceof ShellDockStorageError)
    assert.equal(txError.code, 'INJECTED_FAILURE')
    assert.equal(txError.committed, false)
    assert.equal(txError.rolledBack, true)
    assert.equal(txError.importId, null)
    assert.equal(txError.batchId, evidence1.batchId === txError.batchId ? 'unexpected' : txError.batchId, 'each failure has its own batch id')
    assert.equal(txError.evidencePath, path.join(dir, 'import-failures', txError.batchId + '.json'))
    const evidence2 = JSON.parse(fs.readFileSync(txError.evidencePath, 'utf8'))
    assert.equal(evidence2.code, 'INJECTED_FAILURE')
    assert.equal(evidence2.sources[0].name, 'tx-fail.txt')
    assert.equal(store.listArchives().length, archivesBefore)
    assert.equal(store.listLegacyImports().length, ledgerBefore)
    assert.equal(store.listLegacyImports().some(r => r.name === 'tx-fail.txt'), false)
    // 7) Unsupported kinds and unsafe names are rejected before touching the DB or filesystem.
    assert.throws(() => store.importLegacy({ sources: [{ kind: 'secrets', name: 'x.txt', text: 'x' }] }), e => e instanceof LegacyImportError && e.code === 'LEGACY_KIND_UNSUPPORTED')
    assert.throws(() => store.importLegacy({ sources: [{ kind: 'history', name: '../evil.txt', text: 'x' }] }), e => e instanceof LegacyImportError && e.code === 'LEGACY_SOURCE_NAME_INVALID')
    assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false)
    assert.equal(fs.existsSync(path.join(dir, 'import-failures', '..', 'evil.txt')), false)
    // 8) Empty directory and unknown batch are explicit, harmless outcomes.
    const emptyDir = path.join(dir, 'empty-legacy'); fs.mkdirSync(emptyDir)
    const nothing = store.importLegacy({ dir: emptyDir })
    assert.equal(nothing.status, 'nothing')
    assert.equal(nothing.importId, null)
    assert.equal(nothing.cleanup, null)
    assert.throws(() => store.cleanupLegacyImport('legacy-does-not-exist'), e => e instanceof LegacyImportError && e.code === 'LEGACY_IMPORT_NOT_FOUND' && e.status === 404)
    assert.throws(() => store.restoreLegacySources('legacy-does-not-exist'), e => e instanceof LegacyImportError && e.code === 'LEGACY_IMPORT_NOT_FOUND')
    // 9) Missing archive copy is rejected on restore.
    const original4 = 'echo four\n'; fs.writeFileSync(path.join(legacyDir, 'four.txt'), original4)
    const fourth = store.importLegacy({ sources: [{ kind: 'history', name: 'four.txt', text: original4 }] })
    const cleaned4 = store.cleanupLegacyImport(fourth.importId)
    fs.rmSync(path.join(cleaned4.archiveDir, 'four.txt'))
    assert.throws(() => store.restoreLegacySources(fourth.importId), e => e instanceof LegacyImportError && e.code === 'LEGACY_ARCHIVE_MISSING' && e.status === 404)
    assert.equal(fs.existsSync(path.join(legacyDir, 'four.txt')), false)
    assert.equal(store.verifyIntegrity().ok, true)
    store.close(); store = null
  } finally { try { store?.close() } catch {}; try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {} }
})
