import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  openShellDockStore, restoreLatestValidBackup, verifyBackupFile,
  encryptSyncPayload, decryptSyncPayload, isSyncEnvelope, scanSecrets, SecretLeakError,
  DB_FILE, CHUNK_SIZE,
} from '../src/host/storage.js'

const MODULE_URL = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/host/storage.js')).href
const sha = value => crypto.createHash('sha256').update(value).digest('hex')
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-set10-more-'))
const clocks = () => { let tick = 0; return () => new Date(Date.UTC(2026, 1, 1, 0, 0, tick++)) }
const read = file => fs.readFileSync(file)
const walBytes = dir => { try { return fs.statSync(path.join(dir, DB_FILE + '-wal')).size } catch { return 0 } }
const waitCell = (cell, index, value, timeoutMs = 15000) => { const deadline = Date.now() + timeoutMs; while (Atomics.load(cell, index) < value) { const left = deadline - Date.now(); if (left <= 0) throw new Error('worker did not reach cell ' + index + '=' + value + ', current=' + Atomics.load(cell, index)); Atomics.wait(cell, index, Atomics.load(cell, index), Math.min(left, 50)) } }

test('SET-10/3 backups taken while another handle commits are complete transaction prefixes and the newest is restorable', async () => {
  const dir = temp(); const COUNT = 5; const PREFIX = 'concurrent-archive-'
  const payload = i => Buffer.from((PREFIX + ':' + i + ':').padEnd(90000, 'abcdefghijklmnopqrstuvwxyz0123456789'))
  const controlBuffer = new SharedArrayBuffer(32); const ctl = new Int32Array(controlBuffer)
  // ctl[0]=requested commit, ctl[1]=committed, ctl[3]=writer closed, ctl[4]=ready.
  const workerScript = [
    "const { workerData, parentPort } = require('node:worker_threads');",
    '(async () => { let store; try {',
    '  const { openShellDockStore } = await import(workerData.moduleUrl);',
    '  const ctl = new Int32Array(workerData.control);',
    '  store = openShellDockStore({ dataDir: workerData.dir, busyTimeoutMs: 1200, maxRetries: 40, retryBaseMs: 5 });',
    '  Atomics.store(ctl, 4, 1); Atomics.notify(ctl, 4);',
    '  const pause = new Int32Array(new SharedArrayBuffer(4));',
    '  for (let i = 1; i <= workerData.count; i++) {',
    '    while (Atomics.load(ctl, 0) < i) Atomics.wait(ctl, 0, Atomics.load(ctl, 0));',
    '    Atomics.wait(pause, 0, 0, 30);',
    '    const data = Buffer.from((workerData.prefix + ":" + i + ":").padEnd(90000, "abcdefghijklmnopqrstuvwxyz0123456789"));',
    '    store.storeArchive({ id: "concurrent-" + String(i).padStart(2, "0"), kind: "background", title: "Concurrent " + i, data, state: "synced" });',
    '    Atomics.store(ctl, 1, i); Atomics.notify(ctl, 1);',
    '  }',
    '  store.close(); store = null; Atomics.store(ctl, 3, 1); Atomics.notify(ctl, 3); parentPort.postMessage({ ok: true });',
    '} catch (error) { try { store?.close() } catch {} parentPort.postMessage({ ok: false, message: String(error?.stack || error) }); } })();',
  ].join('\n')
  const worker = new Worker(workerScript, { eval: true, workerData: { moduleUrl: MODULE_URL, dir, control: controlBuffer, count: COUNT, prefix: PREFIX } })
  const done = new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject) })
  let store
  try {
    // Let the independent connection finish its first-open schema setup before this handle opens;
    // two cold opens racing on a loaded machine only test retry timing, not backup consistency.
    waitCell(ctl, 4, 1, 30000)
    store = openShellDockStore({ dataDir: dir, clock: clocks(), busyTimeoutMs: 1200, maxRetries: 40, retryBaseMs: 5 })
    const backups = []
    for (let i = 1; i <= COUNT; i++) {
      Atomics.store(ctl, 0, i); Atomics.notify(ctl, 0)
      // The writer is requested to commit i and is in flight now. VACUUM INTO on an independent
      // read-only connection must see either the committed prefix i-1 or the committed prefix i.
      const snapshot = store.backup(); const verified = verifyBackupFile(snapshot.file)
      assert.equal(verified.ok, true, verified.reason); assert.equal(verified.sha256, snapshot.sha256); assert.equal(sha(read(snapshot.file)), snapshot.sha256)
      assert.ok(verified.checked.archiveRevisions === i - 1 || verified.checked.archiveRevisions === i, 'snapshot must be a committed prefix, got ' + verified.checked.archiveRevisions + ' while transaction ' + i + ' was in flight')
      backups.push({ ...snapshot, archives: verified.checked.archiveRevisions })
      waitCell(ctl, 1, i)
    }
    const writer = await done; assert.equal(writer.ok, true, writer.message); assert.equal(Atomics.load(ctl, 3), 1)
    assert.equal(backups.length, COUNT); assert.equal(new Set(backups.map(b => b.sha256)).size, COUNT, 'each snapshot includes the previous backup records so all are distinct')
    assert.ok(backups.some(b => b.archives > 0 && b.archives < COUNT), 'snapshots were taken during the writer churn, not only at its endpoints: ' + backups.map(b => b.archives).join(','))
    store.close(); store = null
    const restored = restoreLatestValidBackup({ dataDir: dir })
    assert.equal(restored.sha256, backups.at(-1).sha256, 'newest consistent backup taken during churn is restorable')
    const expectedArchives = backups.at(-1).archives; assert.ok(expectedArchives >= COUNT - 1 && expectedArchives <= COUNT)
    store = openShellDockStore({ dataDir: dir })
    assert.equal(store.listArchives().length, expectedArchives)
    for (let i = 1; i <= expectedArchives; i++) { const item = store.readArchive('concurrent-' + String(i).padStart(2, '0')); assert.equal(item.data.equals(payload(i)), true); assert.equal(item.sha256, sha(payload(i))) }
    assert.equal(store.verifyIntegrity().ok, true); store.close(); store = null
  } finally { try { store?.close() } catch {} await worker.terminate(); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('SET-10/3 real Windows ACL denial leaves primary and best backup untouched; truncated newest is skipped and damaged primary quarantined', { skip: process.platform !== 'win32' }, () => {
  const dir = temp(); let store; let aclDenied = false; const user = `${process.env.USERDOMAIN || os.hostname()}\\${process.env.USERNAME || os.userInfo().username}`
  try {
    const clock = clocks(); store = openShellDockStore({ dataDir: dir, clock })
    const baseline = Buffer.alloc(70000, 0x51); store.saveSettings({ 'layout.showGrid': false }, 0)
    store.storeArchive({ id: 'baseline.bg', kind: 'background', title: 'Baseline', data: baseline, state: 'synced' }); const good = store.backup()
    store.saveSettings({ 'layout.showGrid': true }, 1)
    store.storeArchive({ id: 'newer.theme', kind: 'theme', title: 'Newer', data: Buffer.alloc(80000, 0x62), state: 'synced' }); const newest = store.backup()
    store.saveSettings({ 'terminal.copyOnSelect': true }, 2); store.close(); store = null
    // newest is now an invalid/truncated candidate; good remains the latest verifiable snapshot.
    const truncated = read(newest.file).subarray(0, Math.floor(read(newest.file).length / 3)); fs.writeFileSync(newest.file, truncated)
    const main = path.join(dir, DB_FILE); const mainBefore = read(main); const goodBefore = read(good.file); const newestBefore = read(newest.file)
    execFileSync('icacls', [main, '/deny', user + ':(D)'], { stdio: 'pipe' }); aclDenied = true
    let denied; assert.throws(() => restoreLatestValidBackup({ dataDir: dir }), error => { denied = error; return error.code === 'RESTORE_WRITE_FAILED' && /主库|权限|回滚/.test(error.message) })
    assert.deepEqual(denied.rollbackFailed, [])
    // DELETE was denied on the old primary, which also blocks opening it for reads. Lift only
    // that deny ACE to compare bytes; the failed restore has already completed and cleaned up.
    execFileSync('icacls', [main, '/remove:d', user], { stdio: 'pipe' }); aclDenied = false
    assert.equal(Buffer.compare(read(main), mainBefore), 0, 'ACL-denied restore must not alter one byte of the old primary')
    assert.equal(Buffer.compare(read(good.file), goodBefore), 0, 'best backup remains intact after failed restore')
    assert.equal(Buffer.compare(read(newest.file), newestBefore), 0, 'failed restore does not rewrite or delete the bad candidate either')
    const quarantine = path.join(dir, 'quarantine'); const moved = fs.existsSync(quarantine) ? fs.readdirSync(quarantine).flatMap(d => fs.readdirSync(path.join(quarantine, d))) : []
    assert.deepEqual(moved, [], 'old primary was not moved out before the denied operation; if anything was moved rollback restored it')
    assert.deepEqual(fs.readdirSync(dir).filter(n => /restore-tmp|restore-[0-9a-f]|\.partial-|restore\.lock/.test(n)), [])
    // Now damage the primary. Restore must skip the truncated newest and pick the recent good backup.
    const damaged = Buffer.from('physically damaged primary bytes, not a sqlite database'); fs.writeFileSync(main, damaged)
    const restored = restoreLatestValidBackup({ dataDir: dir }); assert.equal(restored.sha256, good.sha256); assert.equal(restored.restoredFrom, path.basename(good.file))
    assert.equal(Buffer.compare(read(good.file), goodBefore), 0); assert.equal(Buffer.compare(read(newest.file), newestBefore), 0, 'invalid candidate preserved as evidence')
    let foundDamaged = false; for (const d of fs.readdirSync(quarantine)) { const files = fs.readdirSync(path.join(quarantine, d)); if (!files.includes(DB_FILE)) continue; assert.equal(Buffer.compare(read(path.join(quarantine, d, DB_FILE)), damaged), 0); foundDamaged = true }
    assert.equal(foundDamaged, true, 'damaged primary is quarantined byte-for-byte')
    store = openShellDockStore({ dataDir: dir, clock }); assert.equal(store.settingsSnapshot().values['layout.showGrid'], false); assert.equal(store.listArchives().length, 1); assert.equal(store.readArchive('baseline.bg').data.equals(baseline), true); assert.equal(store.verifyIntegrity().ok, true); store.close(); store = null
  } finally {
    if (aclDenied) { try { execFileSync('icacls', [path.join(dir, DB_FILE), '/remove:d', user], { stdio: 'pipe' }) } catch {} }
    try { store?.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('SET-10/4 archive guard and whole-artifact scan keep credentials out of DB/WAL/SHM/backups/exports while ordinary files stay plaintext and sync stays ciphertext', () => {
  const dir = temp(); const remote = temp(); let store
  try {
    const pem = ['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==', '-----END ' + 'OPENSSH PRIVATE KEY-----'].join('\n')
    const ghp = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'
    const sk = 'sk-' + 'ProjSecretAbCdEfGhIjKlMnOpQrSt'
    const password = 'Sup3r$ecretPassw0rd!'
    const bearer = 'Bearer ' + 'opaqueCredentialValue9876543210ABCDEF'
    store = openShellDockStore({ dataDir: dir, clock: clocks() })
    const beforeRejected = { archives: store.listArchives().length, audit: store.listAudit().length, revision: store.settingsSnapshot().revision }
    const attempts = [
      ['theme', 'Token leak', Buffer.from('theme body\npassword=' + password + '\nbackground:url(https://a.invalid/x)')],
      ['background', 'PEM leak', Buffer.from('header bytes\n' + pem + '\ntail')],
      ['theme', ghp, Buffer.from('kind metadata must be scanned too')],
      ['background', 'title token=' + ghp, Buffer.from('title metadata must be scanned too')],
      ['custom', 'Bearer leak', Buffer.from('Authorization: ' + bearer)],
    ]
    for (const [kind, title, data] of attempts) {
      const secret = data.includes(Buffer.from(pem)) ? pem : data.includes(Buffer.from(bearer)) ? bearer : data.includes(Buffer.from(password)) ? password : ghp
      assert.throws(() => store.storeArchive({ id: 'rejected', kind, title, data }), error => error instanceof SecretLeakError && error.code === 'SECRET_DETECTED' && error.total > 0 && !error.message.includes(secret) && !JSON.stringify(error.counts).includes(secret))
    }
    assert.equal(store.listArchives().length, beforeRejected.archives); assert.equal(store.listAudit().length, beforeRejected.audit); assert.equal(store.settingsSnapshot().revision, beforeRejected.revision)
    for (const [kind, title, data] of [['background', 'Benign bg', Buffer.alloc(75000, 0x23)], ['theme', 'Benign theme', Buffer.from('theme { color: green; }')]]) store.storeArchive({ id: 'clean.' + kind, kind, title, data, state: 'synced' })
    const b1 = store.backup()
    const recorded = store.recordAudit('audit.secret-attempt', { note: 'keep this visible', password, token: ghp, privateKey: pem, nested: { auth: bearer } })
    assert.ok(recorded.redactions >= 4); assert.equal(store.listAudit({ action: 'audit.secret-attempt' }).some(r => JSON.stringify(r.detail).includes('keep this visible')), true)
    store.storeArchive({ id: 'clean.theme', kind: 'theme', title: 'Benign theme v2', data: Buffer.from('theme { color: blue; }'), state: 'pending' })
    const b2 = store.backup(); assert.ok(store.listBackups().length >= 2)
    for (const format of ['json', 'text']) { const exported = store.exportAudit({ format, reject: true }); assert.equal(exported.clean, true); assert.equal(exported.redactions, 0); for (const secret of [pem, ghp, password, bearer]) assert.equal(exported.content.includes(secret), false) }
    assert.equal(store.verifyIntegrity().ok, true); store.close(); store = null

    const ordinary = {
      'work-copy.txt': Buffer.from('ORD_WORK_COPY_91ac\nlocal editable body\npassword=' + password + '\n'),
      'remote-real.bin': Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from('ORD_REMOTE_REAL_7d13\n' + ghp)]),
      'conflict-save.txt': Buffer.from('ORD_CONFLICT_COPY_b823\nconflict marker\n' + bearer + '\n'),
      'import-source.json': Buffer.from(JSON.stringify({ marker: 'ORD_IMPORT_SOURCE_4ce1', password, token: ghp })),
      'ip2region.xdb': Buffer.concat([Buffer.from('ORD_THIRD_PARTY_IP2REGION_0a7e'), Buffer.alloc(4096, 0x29), Buffer.from('\n' + sk)]),
    }
    for (const [name, bytes] of Object.entries(ordinary)) fs.writeFileSync(path.join(dir, name), bytes)
    // Storing files does not happen implicitly. The storage API only received explicit benign archives;
    // ordinary files remain independent, byte-identical and readable by their owner.
    for (const [name, bytes] of Object.entries(ordinary)) { const stat = fs.statSync(path.join(dir, name)); assert.equal(stat.isFile(), true); assert.equal(Buffer.compare(read(path.join(dir, name)), bytes), 0); assert.equal(scanSecrets(bytes).clean, false, 'fixtures intentionally look credential-bearing and must not be ingested or audited as DB content') }

    const artifacts = [path.join(dir, DB_FILE), path.join(dir, DB_FILE + '-wal'), path.join(dir, DB_FILE + '-shm'), ...fs.readdirSync(path.join(dir, 'backups')).filter(n => n.endsWith('.sqlite')).map(n => path.join(dir, 'backups', n))].filter(file => fs.existsSync(file))
    assert.ok(artifacts.filter(file => file.endsWith('.sqlite')).length >= 2, 'main DB and both backup files exist')
    for (const file of artifacts) {
      const raw = read(file); const scan = scanSecrets(raw); assert.equal(scan.clean, true, 'plaintext secret pattern in ' + path.basename(file) + ': ' + JSON.stringify(scan.counts))
      for (const secret of [pem, ghp, password, bearer, sk]) assert.equal(raw.includes(Buffer.from(secret)), false, path.basename(file) + ' leaked a credential')
      for (const marker of ['ORD_WORK_COPY_91ac', 'ORD_REMOTE_REAL_7d13', 'ORD_CONFLICT_COPY_b823', 'ORD_IMPORT_SOURCE_4ce1', 'ORD_THIRD_PARTY_IP2REGION_0a7e']) assert.equal(raw.includes(Buffer.from(marker)), false, path.basename(file) + ' ingested ordinary file content ' + marker)
    }
    assert.equal(b1.sha256.length, 64); assert.equal(b2.sha256.length, 64)

    // Whole-payload sync encryption: the only bytes placed at the remote path are the envelope.
    // This confirms confidentiality, not a selective SET-08 field allowlist or a network transport.
    const key = crypto.randomBytes(32); const aad = 'shelldock-set10-sync-test'; const plaintext = Buffer.from(JSON.stringify({ password, token: ghp, work: 'ORD_WORK_COPY_91ac', pem, bearer }))
    const envelope = encryptSyncPayload(plaintext, key, { aad }); const remoteFile = path.join(remote, 'shelldock-sync.enc'); fs.writeFileSync(remoteFile, envelope)
    const remoteBytes = read(remoteFile); const remoteText = remoteBytes.toString('utf8'); assert.equal(isSyncEnvelope(remoteText), true)
    assert.deepEqual(Object.keys(JSON.parse(remoteText)).sort(), ['aad', 'algorithm', 'ciphertext', 'format', 'nonce', 'tag', 'version'])
    for (const marker of [password, ghp, bearer, 'ORD_WORK_COPY_91ac', 'SQLite format 3', 'BEGIN OPENSSH PRIVATE KEY', key.toString('hex'), key.toString('base64')]) assert.equal(remoteText.includes(marker), false, 'remote ciphertext exposed ' + marker.slice(0, 18))
    assert.equal(decryptSyncPayload(remoteText, key, { aad }).equals(plaintext), true, 'the envelope is a decryptable whole payload; remote bytes still contain only ciphertext')
  } finally { try { store?.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }) }
})

test('SET-10/5 background/theme overwrite and removal reclaims only their blobs; quota pressure, rollback evidence and repeated compact keep recovery and disk bounded', () => {
  const dir = temp(); const dir2 = temp(); let store; let store2
  try {
    const chunk = 32768; store = openShellDockStore({ dataDir: dir, clock: clocks(), chunkSize: chunk })
    const make = (label, size) => Buffer.from((label + ':').padEnd(size, String.fromCharCode(0x61 + (label.length % 20) + (size % 7))))
    const bg1 = make('background-dark-v1', 98000), bg2 = make('background-dark-v2', 110000), bg3 = make('background-light-v3', 123000)
    store.storeArchive({ id: 'bg.switch', kind: 'background', title: 'Dark', data: bg1, state: 'synced' }); store.storeArchive({ id: 'bg.switch', kind: 'background', title: 'Dark richer', data: bg2, state: 'synced' }); store.storeArchive({ id: 'bg.switch', kind: 'background', title: 'Light', data: bg3, state: 'synced' })
    const theme1 = make('theme-neon-v1', 87000), theme2 = make('theme-neon-v2', 91000), keepPending = make('theme-pending-kept', 61000), keepConflict = make('theme-conflict-local', 63000), keepRollback = make('theme-rollback-kept', 55000)
    store.storeArchive({ id: 'theme.keep', kind: 'theme', title: 'Neon', data: theme1, state: 'synced' }); store.storeArchive({ id: 'theme.keep', kind: 'theme', title: 'Neon improved', data: theme2, state: 'synced' }); store.storeArchive({ id: 'theme.pending', kind: 'theme', title: 'Pending upload', data: keepPending, state: 'pending' }); store.storeArchive({ id: 'theme.conflict', kind: 'theme', title: 'Conflict copy', data: keepConflict, state: 'conflict' }); store.storeArchive({ id: 'theme.rollback', kind: 'theme', title: 'Rollback evidence', data: keepRollback, state: 'failed_rollback' })
    const othersBefore = store.listArchives().filter(r => r.id !== 'bg.switch').map(r => [r.id, r.version, r.kind, r.state, r.sha256])
    assert.ok(store.storageUsage().blobBytes >= bg1.length + bg2.length + bg3.length + theme1.length + theme2.length)
    const deletion = store.deleteArchive('bg.switch'); assert.equal(deletion.deletedArchives, 1); assert.ok(deletion.reclaimedBlobs >= 8, 'both background versions and partial tail chunks were reclaimed, got ' + deletion.reclaimedBlobs)
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM archives WHERE id='bg.switch'").get().n, 0); assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM archive_revisions WHERE archive_id='bg.switch'").get().n, 0); assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM archive_parts WHERE archive_id='bg.switch'").get().n, 0)
    for (const data of [bg1, bg2, bg3]) { assert.throws(() => store.readArchive('bg.switch'), e => e.code === 'ARCHIVE_NOT_FOUND'); for (let o = 0; o < data.length; o += chunk) { const part = data.subarray(o, o + chunk); assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs WHERE hash=?').get(sha(part)).n, 0, 'deleted background chunk still present') } }
    assert.deepEqual(store.listArchives().filter(r => r.id !== 'bg.switch').map(r => [r.id, r.version, r.kind, r.state, r.sha256]), othersBefore, 'removing a background leaves every theme and its metadata untouched')
    assert.equal(store.readArchive('theme.keep', 1).data.equals(theme1), true); assert.equal(store.readArchive('theme.keep', 2).data.equals(theme2), true); assert.equal(store.readArchive('theme.pending').data.equals(keepPending), true); assert.equal(store.readArchive('theme.conflict').data.equals(keepConflict), true); assert.equal(store.readArchive('theme.rollback').data.equals(keepRollback), true)
    const compactAfterDelete = store.compact(); assert.ok(compactAfterDelete.before > 0); assert.equal(compactAfterDelete.after, 0); assert.equal(walBytes(dir), 0, 'WAL is truncated after checkpoint'); assert.equal(store.verifyIntegrity().ok, true)
    store.close(); store = null;
    // Reopen to prove removal and reclaim are durable, not just hidden in this handle.
    store = openShellDockStore({ dataDir: dir, clock: clocks(), chunkSize: chunk }); assert.equal(store.listArchives().some(r => r.id === 'bg.switch'), false); assert.equal(store.readArchive('theme.keep').data.equals(theme2), true); assert.equal(store.verifyIntegrity().ok, true); store.close(); store = null

    // Larger pressure store: multi-version background/theme, protected pending/conflict/rollback, two snapshots.
    store2 = openShellDockStore({ dataDir: dir2, clock: clocks(), chunkSize: chunk })
    // Every synchronized edition has the same size, so replacing the latest revision with
    // a fresh one under a fixed quota is feasible while keeping the newest revision.
    const pressureData = (n, fill) => Buffer.alloc(70101, fill)
    const p1 = pressureData(1, 0x31), p2 = pressureData(2, 0x32), p3 = pressureData(3, 0x33)
    // theme.pressure has a newer synced revision: only its stale sync editions are phase-1 candidates.
    for (const [i, data] of [p1, p2, p3].entries()) store2.storeArchive({ id: 'theme.pressure', kind: 'theme', title: 'Press ' + (i + 1), data, state: 'synced' })
    const singleBg = Buffer.alloc(78000, 0x44), singleTheme = Buffer.alloc(76000, 0x45)
    store2.storeArchive({ id: 'background.whole', kind: 'background', title: 'Old wholly synced background', data: singleBg, state: 'synced' }); store2.storeArchive({ id: 'theme.whole', kind: 'theme', title: 'Old wholly synced theme', data: singleTheme, state: 'synced' })
    const pendingBg = Buffer.alloc(52000, 0x53), conflictTheme1 = Buffer.alloc(54000, 0x55), conflictTheme2 = Buffer.alloc(56000, 0x56), rollbackBg = Buffer.alloc(51000, 0x57)
    store2.storeArchive({ id: 'background.pending', kind: 'background', title: 'Pending background', data: pendingBg, state: 'pending' }); store2.storeArchive({ id: 'theme.conflict', kind: 'theme', title: 'Synced ancestor', data: conflictTheme1, state: 'synced' }); store2.storeArchive({ id: 'theme.conflict', kind: 'theme', title: 'Local conflict copy', data: conflictTheme2, state: 'conflict' }); store2.storeArchive({ id: 'background.rollback', kind: 'background', title: 'Rollback background', data: rollbackBg, state: 'failed_rollback' })
    const firstBackup = store2.backup(); store2.recordAudit('pressure.marker', { note: 'between snapshots' }); const secondBackup = store2.backup()
    assert.ok(verifyBackupFile(firstBackup.file).ok && verifyBackupFile(secondBackup.file).ok)
    const protectedBytes = pendingBg.length + rollbackBg.length + conflictTheme1.length + conflictTheme2.length
    const target = p3.length + protectedBytes + secondBackup.size
    store2.setQuota({ maxBytes: target, pruneBackups: true })
    const pressured = store2.enforceQuota()
    assert.equal(pressured.ok, true, 'protected revisions plus latest valid backup fit target'); assert.equal(pressured.after.withinQuota, true); assert.equal(pressured.after.accountedBytes, target)
    assert.deepEqual(pressured.evicted.archiveRevisions.map(r => [r.archiveId, r.version]).sort(), [['theme.pressure', 1], ['theme.pressure', 2]])
    assert.deepEqual(pressured.evicted.archives.map(a => a.id).sort(), ['background.whole', 'theme.whole'])
    assert.deepEqual(pressured.evicted.backups.map(b => b.id), [firstBackup.id]); assert.equal(pressured.evicted.backups[0].fileRemoved, true); assert.equal(fs.existsSync(firstBackup.file), false)
    assert.deepEqual(pressured.failures, []); assert.ok(pressured.reclaimedBlobs > 0)
    assert.equal(store2.listBackups().length, 1); assert.equal(store2.listBackups()[0].id, secondBackup.id); assert.equal(store2.listBackups()[0].verified, true); assert.equal(verifyBackupFile(secondBackup.file).ok, true)
    for (const [id, expected] of [['theme.pressure', p3], ['background.pending', pendingBg], ['background.rollback', rollbackBg]]) assert.equal(store2.readArchive(id).data.equals(expected), true, 'retained ' + id)
    assert.equal(store2.readArchive('theme.conflict', 1).data.equals(conflictTheme1), true, 'synced ancestor of conflict still needed'); assert.equal(store2.readArchive('theme.conflict', 2).data.equals(conflictTheme2), true, 'conflict copy retained'); assert.equal(store2.readArchive('theme.conflict').state, 'conflict')
    for (const id of ['background.whole', 'theme.whole']) assert.throws(() => store2.readArchive(id), e => e.code === 'ARCHIVE_NOT_FOUND'); for (const v of [1, 2]) assert.throws(() => store2.readArchive('theme.pressure', v), e => e.code === 'ARCHIVE_NOT_FOUND')
    assert.equal(store2.verifyIntegrity().ok, true); assert.equal(store2.listAudit({ action: 'quota.evict' }).length, 1)
    store2.compact(); assert.equal(walBytes(dir2), 0); const dbPath = path.join(dir2, DB_FILE)
    const sizes = [fs.statSync(dbPath).size]; let latest = p3; let latestVersion = 3
    // Simulate continuing synchronized theme edits under the same quota. Every new synced revision
    // makes the prior synced revision stale; quota must evict it, then checkpoint+freed-page reuse must stop linear file growth.
    const CYCLES = 9
    for (let round = 1; round <= CYCLES; round++) { latest = pressureData(100 + round, 0x41 + round); const stored = store2.storeArchive({ id: 'theme.pressure', kind: 'theme', title: 'Cycled ' + round, data: latest, state: 'synced' }); latestVersion = stored.version; assert.ok(store2.storageUsage().accountedBytes > target); const evicted = store2.enforceQuota(); assert.equal(evicted.ok, true, 'cycle ' + round + ' reasons ' + JSON.stringify(evicted.failures) + ' before ' + JSON.stringify(evicted.before) + ' after ' + JSON.stringify(evicted.after) + ' evicted ' + JSON.stringify(evicted.evicted) + ' target ' + target); assert.deepEqual(evicted.evicted.archiveRevisions.map(r => [r.archiveId, r.version]), [['theme.pressure', latestVersion - 1]]); assert.equal(evicted.evicted.archives.length, 0); assert.equal(evicted.evicted.backups.length, 0); assert.equal(evicted.after.accountedBytes, target); assert.equal(evicted.after.withinQuota, true); store2.compact(); assert.equal(walBytes(dir2), 0); sizes.push(fs.statSync(dbPath).size); assert.equal(store2.readArchive('theme.pressure').data.equals(latest), true); assert.equal(store2.readArchive('background.pending').data.equals(pendingBg), true); assert.equal(store2.readArchive('theme.conflict').data.equals(conflictTheme2), true); assert.equal(store2.readArchive('background.rollback').data.equals(rollbackBg), true) }
    assert.equal(latestVersion, 3 + CYCLES); assert.equal(store2.listBackups().length, 1); assert.equal(verifyBackupFile(secondBackup.file).ok, true)
    // Audit rows are allowed to consume a few pages, but megabytes of content churn must not yield megabytes of DB growth.
    assert.ok(sizes.at(-1) <= sizes[0] + 8 * 4096, 'main DB file grew linearly under pressure: ' + sizes.join(','))
    assert.ok(sizes.slice(-4).every(s => s <= sizes[0] + 8 * 4096), 'later cycles stabilize: ' + sizes.join(','))
    assert.equal(store2.verifyIntegrity().ok, true); const walInfo = store2.db.prepare('PRAGMA freelist_count').get().freelist_count; assert.equal(walInfo, 0); store2.close(); store2 = null
    // The retained newest valid backup remains selectable even after many quota cycles changed the primary.
    store2 = openShellDockStore({ dataDir: dir2, clock: clocks(), chunkSize: chunk }); assert.equal(store2.readArchive('theme.pressure').data.equals(latest), true); assert.equal(store2.verifyIntegrity().ok, true); store2.close(); store2 = null
  } finally { try { store?.close() } catch {} try { store2?.close() } catch {}; fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir2, { recursive: true, force: true }) }
})
