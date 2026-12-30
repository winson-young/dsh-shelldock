import test from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateRawSync } from 'node:zlib'
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openShellDockStore } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { templateText } from '../src/client/import-dialog.js'
import { parseBatch } from '../src/host/import-batch.js'

const marker = 'secret-SYNTHETIC-86'
const clean = value => assert.equal(JSON.stringify(value).includes(marker), false)
const upload = (source, files) => ({source, files:Object.entries(files).map(([path, text]) => ({ path, base64:Buffer.from(text).toString('base64') }))})
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sd-import-'))
  const store = openShellDockStore({dataDir}), records = new Map()
  const vault = { readRecord:key => records.get(key), deleteRecord:key => records.delete(key),
    async modifyRecord(key, update) { records.set(key, await update(records.get(key))) } }
  const service = createConnectionService({store, getCredentials:() => vault})
  t.after(async () => { await service.dispose(); store.close(); rmSync(dataDir, {recursive:true, force:true}) })
  const preview = raw => service.previewImport(raw)
  const commit = (raw, {token}, selected, savePasswords = false) => service.commitImport({...raw, token, selected, savePasswords})
  const catalog = () => service.bootstrap()
  return { service, store, records, vault, dataDir, preview, commit, catalog }
}
const session = '[Connection]\r\nProtocol=SSH\r\nHost=ops.test\r\n[Connection:Authentication]\r\nMethod=1\r\nUserName=zoe\r\nPassword=' + marker
function archive(name, content, method = 8) {
  const file = Buffer.from(name), bytes = Buffer.from(content), packed = method ? deflateRawSync(bytes) : bytes
  const header = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(method, 8)
  header.writeUInt32LE(crc32(bytes), 14); header.writeUInt32LE(packed.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(file.length, 26)
  central.writeUInt32LE(0x02014b50); header.copy(central, 6, 4, 30)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + file.length, 12); end.writeUInt32LE(header.length + file.length + packed.length, 16)
  return Buffer.concat([header, file, packed, central, file, end])
}
test('Xshell archive: nested paths, pending private keys, failed and non-SSH records stay separate', async t => {
  const { preview, commit, records, service, catalog } = fixture(t)
  const raw = upload('xshell', { 'North/export.xts':archive('Xshell/Sessions/中文/db.xsh', session),
    'Bad.xts':'bad', 'telnet.xsh':'[Connection]\nProtocol=Telnet', 'Other.xsh':session })
  const p = await preview(raw); clean(p)
  assert.deepEqual(p.rows.map(r => r.status), ['ready','invalid','skipped','duplicate'])
  assert.equal(p.rows[0].folderPath, 'North / 中文'); assert.match(p.rows[0].source, /export.xts.*db.xsh/)
  assert.equal((await catalog()).hosts.length, 0)
  const result = await commit(raw, p, [0], true); clean(result)
  assert.equal(result.counts.needsKey, 1); assert.equal(records.size, 0)
  const [host] = (await catalog()).hosts
  assert.equal(host.authType, 'privateKey'); assert.equal(host.privateKeyPath, ''); assert.equal(host.needsKey, true)
  await assert.rejects(service.connect({id:host.id}), {code:'PRIVATE_KEY_REQUIRED'})
  await assert.rejects(service.storePassphrase({id:host.id,baseRevision:1,passphrase:marker}), {code:'PRIVATE_KEY_REQUIRED'})
  assert.equal(records.size, 0)
})
test('XTS invalid members, flags, sizes, CRC and directory traversal are rejected without disk extraction', () => {
  const parse = bytes => parseBatch(upload('xshell', {'db.xts':bytes})).parsed.rows[0]
  assert.equal(parse(archive('db.xsh',session,0)).fields.name, 'db')
  for (const name of ['../x.xsh','/tmp/x.xsh','folder/../db.xsh','id.pem']) assert.ok(parse(archive(name,session)).invalid)
  for (const [offset, value] of [[8,1],[10,9],[16,0],[24,0xffffffff],[42,0xffffffff]]) {
    const bytes = archive('db.xsh',session), central = bytes.indexOf(Buffer.from([80,75,1,2]))
    bytes.writeUInt32LE(value, central + offset); assert.ok(parse(bytes).invalid)
  }
})
test('FinalShell: connection and folder map, no vault access, monitoring preference and global identity', async t => {
  const {preview,commit,records,catalog} = fixture(t)
  const raw = upload('finalshell', { 'conn/1/folder.json':JSON.stringify({id:'1',name:'Ops'}),
    'conn/1/s_connect_config.json':JSON.stringify({type:100,name:'Edge',user_name:'zoe',host:'EDGE.test',enable_monitor:false,password:marker}),
    'conn/2/r_connect_config.json':JSON.stringify({type:101,host:'win.test'}) })
  const p = await preview(raw); clean(p); assert.equal(p.rows[0].folderPath, 'Ops'); assert.equal(p.counts.skipped, 1)
  clean(await commit(raw, p, [0], true)); assert.equal(records.size, 0)
  const cat = await catalog(); clean(cat); assert.equal(cat.hosts[0].options.exec.enabled, false)
  const csv = await preview(upload('table',{'a.csv':'Host,User,Folder\nedge.test,zoe,Elsewhere\nedge.test,Zoe,Other'}))
  assert.deepEqual(csv.rows.map(r => r.status), ['existing','ready'])
})
test('ProxyJump maps aliases in either order, with no dangling edges after deselection or a cycle', async t => {
  const conf = 'Host web\n ProxyJump hub\nHost hub\nHost a\n ProxyJump b\nHost b\n ProxyJump a'
  for (const selected of [[0,1,2,3],[0]]) {
    const {preview,commit,catalog} = fixture(t), raw = upload('openssh', {config:conf})
    const p = await preview(raw); assert.equal(p.rows[0].jumpIndex, 1); assert.equal(p.rows[2].jumpIndex, undefined)
    const r = await commit(raw,p,selected); const cat = await catalog()
    assert.equal(cat.hosts.find(h => h.name === 'web').options.jump.hostId, r.imported[1]?.id || null)
    if (selected.length > 1) {
      const next = upload('openssh', {config:'Host second\n ProxyJump hub'}), q = await preview(next)
      assert.equal(q.rows[0].jumpId, r.imported[1].id); await commit(next,q,[0])
      assert.equal((await catalog()).hosts.find(h => h.name === 'second').options.jump.hostId, r.imported[1].id)
    }
  }
})
const secretTable = () => upload('table', {'a.csv':'Host,User,Password,Folder,Key\none,u," ' + marker + ' ",New,\ntwo,u,pw,New,\nthree,u,ignored,Other,~/.ssh/local'})
test('only explicit, selected table passwords reach secure records; preview binds original bytes', async t => {
  const {preview,commit,records,catalog,dataDir} = fixture(t), raw = secretTable(), p = await preview(raw)
  assert.deepEqual(p.rows.map(r => r.hasPassword),[true,true,false]); assert.equal(records.size,0); clean(p)
  const changed = upload('table',{'a.csv':'Host,User,Password\none,u,changed'})
  await assert.rejects(commit(changed,p,[0],true),{code:'IMPORT_SELECTION_STALE'}); assert.equal(records.size,0)
  const result = await commit(raw,p,[2,0],true); clean(result); assert.equal(result.counts.credentials,1)
  assert.deepEqual(result.imported.map(r => r.index), [0,2]); assert.equal(records.size,1)
  assert.equal([...records.values()][0].payload.secret, ' ' + marker + ' ')
  clean(await catalog())
  for (const f of readdirSync(dataDir).filter(f => f.includes('.db'))) assert.equal(readFileSync(join(dataDir,f)).includes(Buffer.from(marker)), false)
  const next = await preview(raw); await commit(raw,next,[1]); assert.equal(records.size,1)
})
test('rollback covers partial vault write and late SQLite failure', async t => {
  for (const sql of [false,true]) {
    const {preview,commit,records,vault,catalog,store} = fixture(t), raw = secretTable(), p = await preview(raw)
    if (sql) store.db.exec("CREATE TRIGGER stop_import BEFORE INSERT ON hosts WHEN new.name = 'two' BEGIN SELECT RAISE(ABORT,'test'); END")
    else { const write = vault.modifyRecord; vault.modifyRecord = async (...args) => { await write(...args); if (records.size > 1) throw Error(marker) } }
    await assert.rejects(commit(raw,p,[0,1],true), e => !e.message.includes(marker))
    assert.equal(records.size,0); assert.equal((await catalog()).hosts.length,0); assert.equal((await catalog()).folders.length,0)
  }
})
test('bilingual templates round trip, fallback username only fills blanks, invalid sources fail closed', async t => {
  const {preview} = fixture(t)
  for (const lang of ['zh-CN','en']) {
    const p = await preview(upload('table',{'servers.csv':templateText(lang)})); assert.equal(p.counts.ready,1); assert.equal(p.rows[0].username,'ops')
  }
  const raw = upload('table',{'list.csv':'Host\nweb\nroot@db'})
  assert.equal((await preview(raw)).counts.invalid,1)
  assert.deepEqual((await preview({...raw, defaultUsername:'admin'})).rows.map(r=>r.username), ['admin','root'])
  for (const path of ['/absolute','../config','bad\\config','dir//config']) await assert.rejects(preview(upload('openssh',{[path]:'Host x'})),{code:'INVALID_IMPORT'})
  await assert.rejects(preview({...raw,defaultConfig:true}),{code:'INVALID_IMPORT'})
})

test('an endpoint created after preview invalidates the batch even in another folder', async t => {
  const {service, preview, commit, records, catalog} = fixture(t)
  const raw = secretTable(), p = await preview(raw)
  await service.saveHost({name:'renamed',address:'ONE.',username:'u',authType:'password',credential:{mode:'none'}})
  await assert.rejects(commit(raw,p,[0,1],true), {code:'IMPORT_SELECTION_STALE'})
  assert.equal(records.size,0); assert.equal((await catalog()).hosts.length,1)
  assert.equal((await preview(raw)).rows[0].status,'existing')
})
test('selected OpenSSH entry cannot amplify token expansions without bound', () => {
  const text = 'Host web\nUser ' + 'a'.repeat(120) + '\nIdentityFile ' + '%r'.repeat(300)
  assert.throws(() => parseBatch(upload('openssh',{config:text})), {code:'IMPORT_COMPLEXITY_LIMIT'})
})
test('catalogue changes during secure writes are rechecked and credentials removed', async t => {
  const {preview,commit,records,vault,catalog,store} = fixture(t)
  const raw = secretTable(), p = await preview(raw), write = vault.modifyRecord
  vault.modifyRecord = async (...args) => {
    await write(...args)
    store.db.prepare(`INSERT INTO folders(id,name,name_key,parent_id,sort_order,revision,created_at,updated_at)
      VALUES(?, 'New','new',NULL,0,1,?,?)`).run('72e36f0b-5e2f-471c-97e4-bb4b6238f065',new Date().toISOString(),new Date().toISOString())
  }
  await assert.rejects(commit(raw,p,[0],true),{code:'IMPORT_SELECTION_STALE'})
  assert.equal(records.size,0); assert.equal((await catalog()).hosts.length,0)
  assert.deepEqual((await catalog()).folders.map(f=>f.name),['New'])
})
