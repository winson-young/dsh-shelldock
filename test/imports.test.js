import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { openShellDockStore, DB_FILE } from '../src/host/storage.js'
import { createConnectionService } from '../src/host/connections.js'
import { createApiHandler } from '../src/host/api.js'
import { parseImportText, ImportError, MAX_IMPORT_ROWS } from '../src/host/connection-import.js'
const SECRET = 'IMPORT-SECRET-do-not-persist-7f91'
const PAIR = 'PAIR-SECRET-do-not-persist-4c20'
class MemoryCredentials { constructor(){ this.records=new Map(); this.writes=0 } async readRecord(k){ return this.records.has(k) ? structuredClone(this.records.get(k)) : undefined } async describeRecord(k){ const r=this.records.get(k); return { configured:!!r, ...(r ? {kind:r.kind} : {}), writable:true } } async modifyRecord(k,update){ const next=await update(this.records.has(k) ? structuredClone(this.records.get(k)) : undefined); if(next!==undefined) { this.writes++; this.records.set(k,structuredClone(next)) } } async deleteRecord(k){ this.records.delete(k) } }
function fixture(t, { random } = {}) { const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shelldock-import-')); const store=openShellDockStore({dataDir:dir}); const credentials=new MemoryCredentials(); const service=createConnectionService({store,getCredentials:()=>credentials,...(random ? {random} : {})}); t.after(async()=>{ await service.dispose(); store.close(); fs.rmSync(dir,{recursive:true,force:true}) }); return {dir,store,service,credentials} }
const post = (body, headers={}) => ({ method:'POST', headers:{ 'Content-Type':'application/json', ...headers }, body:JSON.stringify(body) })
function apiFixture(t, service, store) { const handler=createApiHandler({store,connections:service}); const server=http.createServer((req,res)=>handler(req,res)); t.after(()=>new Promise(resolve=>{ handler.dispose(); server.closeAllConnections?.(); server.close(resolve) })); return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}/shelldock/api`))) }

test('import parser supports quoted CSV, TSV autodetection and JSON without returning secret columns', () => {
  const csv='\uFEFFName,Address,Port,Username,Note,Folder,Password,Unused\r\nAlice,127.0.0.1,2222,alice,"first, line\nsecond ""quoted"" line",Prod/Main,'+SECRET+',ignored\r\n\r\nBob,127.0.0.2,,bob,,,,'
  const parsed=parseImportText({filename:'hosts.csv',text:csv})
  assert.equal(parsed.format,'csv'); assert.equal(parsed.rows.length,2); assert.equal(parsed.secretColumnCount,1); assert.equal(parsed.ignoredColumnCount,1); assert.equal(parsed.rows[0].fields.note,'first, line\nsecond "quoted" line'); assert.equal(parsed.rows[1].fields.port,''); assert.equal(JSON.stringify(parsed).includes(SECRET),false); assert.equal('Password' in parsed.rows[0].fields,false)
  const tsv=parseImportText({filename:'notes.txt',text:'名称\t地址\t用户名\t分组\nTSV\t::1\troot\t组/子组'}); assert.equal(tsv.format,'tsv'); assert.equal(tsv.rows[0].fields.username,'root')
  const json=parseImportText({filename:'backup.json',text:JSON.stringify({hosts:[{host:'sftp.example.test',label:'JSON Host',user:'jane',port:2022,folder:'A/B',passphrase:PAIR,mystery:'discard'}]})}); assert.equal(json.format,'json'); assert.equal(json.rows[0].fields.name,'JSON Host'); assert.equal(json.rows[0].fields.username,'jane'); assert.equal(json.rows[0].fields.address,'sftp.example.test'); assert.equal(json.secretColumnCount,1); assert.equal(json.ignoredColumnCount,1); assert.equal(JSON.stringify(json).includes(PAIR),false)
  assert.throws(()=>parseImportText({filename:'bad.csv',text:'Name,Address\nOnly,127.0.0.1'}),e=>e instanceof ImportError && e.code==='IMPORT_FORMAT_ERROR')
  assert.throws(()=>parseImportText({filename:'bad.csv',text:'Name,Address,Username\n"unterminated,127.0.0.1,a'}),e=>e.code==='IMPORT_PARSE_ERROR')
  assert.throws(()=>parseImportText({filename:'bad.csv',text:'Name,Name,Address,Username\na,b,c,d'}),e=>e.code==='IMPORT_FORMAT_ERROR')
  assert.throws(()=>parseImportText({filename:'empty.csv',text:'Name,Address,Username\n'}),e=>e.code==='IMPORT_EMPTY')
  const atLimit=Array.from({length:MAX_IMPORT_ROWS+1},(_,i)=>`N${i},127.0.0.${i},u`).join('\n'); assert.throws(()=>parseImportText({filename:'many.csv',text:'Name,Address,Username\n'+atLimit}),e=>e.code==='IMPORT_TOO_MANY_ROWS')
  assert.throws(()=>parseImportText({filename:'big.csv',text:'a'.repeat(2*1024*1024+1)}),e=>e.code==='IMPORT_TOO_LARGE')
})

test('preview is read-only, resolves existing folders case-insensitively, and imports only selected valid rows atomically', async t => {
  const {dir,store,service,credentials}=fixture(t); const existing=await service.saveFolder({name:'Existing'}); const prod=await service.saveFolder({name:'Prod',parentId:existing.id}); const taken=await service.saveHost({name:'Taken',address:'127.0.0.9',username:'keep',authType:'password',credential:{mode:'none'},folderId:existing.id}); const baseline=await service.bootstrap()
  const header='Name,Address,Port,Username,Note,Folder,AuthType,PrivateKeyPath,Password,Unknown'; const rows=[
    `New One,127.0.0.1,2200,alice,"note, with comma",existing/prod,password,,${SECRET},x`,
    'Taken,127.0.0.9,22,other,replacement,Existing,password,,bad,x',
    `new one,127.0.0.3,2201,bob,duplicate,EXISTING/PROD,password,,${SECRET},x`,
    `Nested,2001:db8::10,,carol,,existing/New Team/Deep,password,,${SECRET},x`,
    'BadPort,127.0.0.4,70000,dave,,,password,,bad,x',
    'Private,127.0.0.5,,erin,"line one\nline two",,privateKey,/home/erin/.ssh/id_ed25519,,\n'.replace('\\n",','\n",'),
    'Missing Key,127.0.0.6,22,frank,,,privateKey,,,x',
    'Wrong Address,127.0.0.7 bad,22,gina,,,password,,,x']; const text=header+'\n'+rows.join('\n'); const request={filename:'team.csv',text}
  const preview=await service.previewImport(request); assert.deepEqual(preview.counts,{total:8,ready:3,existing:1,duplicate:1,invalid:3,newFolders:2}); assert.equal(preview.rows[0].folderPath,'existing / prod'); assert.equal(preview.rows[3].folderPath,'existing / New Team / Deep'); assert.deepEqual(preview.rows[3].newFolderNames,['New Team','Deep']); assert.match(preview.rows[1].error,/同名连接/); assert.match(preview.rows[4].error,/端口/); assert.match(preview.rows[6].error,/私钥文件路径/); assert.match(preview.warnings.join(' '),/秘密|密码|凭据/); assert.equal(JSON.stringify(preview).includes(SECRET),false)
  assert.deepEqual(await service.bootstrap(),baseline); assert.equal(credentials.writes,0); assert.equal(credentials.records.size,0)
  await assert.rejects(service.commitImport({...request,selected:[]}),{code:'IMPORT_EMPTY_SELECTION'}); await assert.rejects(service.commitImport({...request,selected:[0,0]}),{code:'INVALID_IMPORT_SELECTION'}); await assert.rejects(service.commitImport({...request,selected:[0,1]}),{code:'IMPORT_SELECTION_STALE',status:409}); await assert.rejects(service.commitImport({...request,selected:[4]}),{code:'IMPORT_SELECTION_STALE'}); assert.deepEqual(await service.bootstrap(),baseline)
  const result=await service.commitImport({...request,selected:[5,0,3]}); assert.equal(result.importedCount,3); assert.equal(result.createdFolders.length,2); assert.equal(result.credentialsImported,false); assert.equal(credentials.writes,0); assert.equal(credentials.records.size,0)
  const after=await service.bootstrap(); assert.equal(after.hosts.length,4); assert.equal(after.folders.length,4); const one=after.hosts.find(h=>h.name==='New One'); const nested=after.hosts.find(h=>h.name==='Nested'); const priv=after.hosts.find(h=>h.name==='Private'); const team=after.folders.find(f=>f.name==='New Team'); const deep=after.folders.find(f=>f.name==='Deep'); assert.equal(one.folderId,prod.id); assert.equal(one.note,'note, with comma'); assert.equal(one.authType,'password'); assert.deepEqual(one.options,{terminal:{encoding:'inherit',term:'inherit',backspace:'inherit',deleteSend:'inherit',keepaliveSeconds:'inherit'},jump:{hostId:null},proxy:{mode:'direct'},exec:{enabled:true}}); assert.equal(one.credential.configured,false); assert.equal(team.parentId,existing.id); assert.equal(deep.parentId,team.id); assert.equal(nested.folderId,deep.id); assert.equal(nested.port,22); assert.equal(priv.authType,'privateKey'); assert.equal(priv.privateKeyPath,'/home/erin/.ssh/id_ed25519'); assert.equal(priv.note,'line one\nline two'); assert.equal(priv.folderId,null); assert.deepEqual(after.hosts.find(h=>h.name==='Taken'),baseline.hosts.find(h=>h.name==='Taken'))
  const importedOrder=after.hosts.filter(h=>h.folderId===prod.id).sort((a,b)=>a.sortOrder-b.sortOrder).map(h=>h.name); assert.ok(importedOrder.includes('New One'))
  const again=await service.previewImport(request); assert.deepEqual(again.counts,{total:8,ready:0,existing:5,duplicate:0,invalid:3,newFolders:0}); await assert.rejects(service.commitImport({...request,selected:[0]}),{code:'IMPORT_SELECTION_STALE'}); assert.equal((await service.bootstrap()).hosts.length,4)
  for (const file of [DB_FILE,DB_FILE+'-wal']) { const filePath=path.join(dir,file); if(fs.existsSync(filePath)){ const bytes=fs.readFileSync(filePath); assert.equal(bytes.includes(Buffer.from(SECRET)),false); assert.equal(bytes.includes(Buffer.from(PAIR)),false) } }
})

test('import commit rolls back newly created folders and hosts after a late storage failure', async t => {
  let calls=0; const fixed='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'; const {service}=fixture(t,{random:()=>{ calls++; return fixed }}); const text='名称,地址,用户名,文件夹\nFirst,127.0.0.1,a,新目录\nSecond,127.0.0.2,b,新目录'; const p=await service.previewImport({filename:'rollback.csv',text}); assert.equal(p.counts.ready,2); assert.equal(p.counts.newFolders,1); assert.ok(calls===0)
  await assert.rejects(service.commitImport({filename:'rollback.csv',text,selected:[0,1]})); const catalog=await service.bootstrap(); assert.equal(catalog.folders.length,0); assert.equal(catalog.hosts.length,0); assert.ok(calls>=3)
})

test('import detects a same-name host added between preview and commit and refuses overwrite', async t => {
  const {service}=fixture(t); const request={filename:'hosts.json',text:JSON.stringify([{name:'Racer',address:'127.0.0.1',username:'a',folder:'New/Race'},{name:'Other',address:'127.0.0.2',username:'b',folder:'New'}])}; const p=await service.previewImport(request); assert.equal(p.counts.ready,2); assert.equal(p.counts.newFolders,2)
  // A saved folder/host appearing before commit invalidates the staged choice; nothing from the import is written.
  const other=await service.saveFolder({name:'New'}); const race=await service.saveFolder({name:'Race',parentId:other.id}); await service.saveHost({name:'racer',address:'127.0.0.8',username:'winner',authType:'password',credential:{mode:'none'},folderId:race.id}); const before=await service.bootstrap(); await assert.rejects(service.commitImport({...request,selected:[0,1]}),{code:'IMPORT_SELECTION_STALE',status:409}); assert.deepEqual(await service.bootstrap(),before); assert.equal(before.hosts.length,1); assert.equal(before.hosts[0].address,'127.0.0.8')
})

test('HTTP import preview and commit return metadata only, persist, and reject malformed requests', async t => {
  const {store,service,credentials}=fixture(t); const base=await apiFixture(t,service,store); const filename='remote.json', text=JSON.stringify([{name:'HTTP Imported',host:'127.0.0.10',port:2202,user:'http-user',group:'Imported Group',password:SECRET}])
  let response=await fetch(base+'/imports/preview',post({filename,text})); let body=await response.json(); assert.equal(response.status,200); assert.equal(body.counts.ready,1); assert.equal(JSON.stringify(body).includes(SECRET),false); assert.equal((await (await fetch(base+'/catalog')).json()).hosts.length,0)
  response=await fetch(base+'/imports/preview',{method:'POST',headers:{'Content-Type':'text/plain'},body:'text'}); assert.equal(response.status,415)
  response=await fetch(base+'/imports/preview',post({filename,text:'{}'})); assert.equal(response.status,422); body=await response.json(); assert.equal(body.error.code,'IMPORT_PARSE_ERROR')
  response=await fetch(base+'/imports/commit',post({filename,text})); assert.equal(response.status,400); assert.equal((await response.json()).error.code,'IMPORT_EMPTY_SELECTION')
  response=await fetch(base+'/imports/commit',post({filename,text,selected:[1]})); assert.equal(response.status,409); assert.equal((await response.json()).error.code,'IMPORT_SELECTION_STALE')
  response=await fetch(base+'/imports/commit',post({filename,text,selected:[0]})); body=await response.json(); assert.equal(response.status,200); assert.equal(body.result.importedCount,1); assert.equal(JSON.stringify(body).includes(SECRET),false)
  const catalog=await (await fetch(base+'/catalog')).json(); assert.equal(catalog.hosts.length,1); assert.equal(catalog.hosts[0].name,'HTTP Imported'); assert.equal(catalog.hosts[0].folderId,catalog.folders[0].id); assert.equal(catalog.hosts[0].credential.configured,false); assert.equal(credentials.records.size,0); assert.equal(JSON.stringify(catalog).includes(SECRET),false)
})

test('preview counts and commit creates only missing ancestors required by selected ready rows', async t => {
  const { dir, store, service, credentials } = fixture(t)
  const header = 'Name,Address,Port,Username,Folder'
  const text = [header, 'Later Deep,127.0.0.1,2201,alice,Keep/Shared/Deep', 'Shared Root,127.0.0.2,2202,bob,Keep/Shared', 'Unselected Only,127.0.0.3,2203,carol,Unselected/Branch', 'Invalid Port,127.0.0.4,70000,dave,Bad/Path'].join('\n')
  const request = { filename:'selected-folders.csv', text }
  const preview = await service.previewImport(request)
  assert.deepEqual(preview.counts, { total:4, ready:3, existing:0, duplicate:0, invalid:1, newFolders:5 })
  assert.deepEqual(preview.rows[0].newFolderNames, ['Keep','Shared','Deep'], 'a later row lists all missing ancestors even though an earlier row reserved their path')
  assert.deepEqual(preview.rows[1].newFolderNames, ['Keep','Shared'])
  assert.deepEqual(preview.rows[2].newFolderNames, ['Unselected','Branch'])
  assert.equal(Object.hasOwn(preview.rows[0], 'folderRefs'), false, 'internal dependency refs stay out of preview API')
  const first = await service.commitImport({ ...request, selected:[0] })
  assert.equal(first.importedCount, 1); assert.deepEqual(first.createdFolders.map(row => row.name), ['Keep','Shared','Deep']); assert.equal(first.counts.newFolders, 5, 'global hinted count is not claimed as actual created folders')
  let data = await service.bootstrap(); const byName = Object.fromEntries(data.folders.map(row => [row.name,row])); assert.deepEqual(Object.keys(byName).sort(), ['Deep','Keep','Shared']); assert.equal(byName.Shared.parentId, byName.Keep.id); assert.equal(byName.Deep.parentId, byName.Shared.id); assert.equal(data.hosts.length, 1)
  assert.equal(credentials.records.size, 0)
  const next = await service.previewImport(request)
  assert.deepEqual(next.counts, { total:4, ready:2, existing:1, duplicate:0, invalid:1, newFolders:2 })
  assert.equal(next.rows[0].status, 'existing'); assert.deepEqual(next.rows[1].newFolderNames, []); assert.deepEqual(next.rows[2].newFolderNames, ['Unselected','Branch'])
  const second = await service.commitImport({ ...request, selected:[2] })
  assert.equal(second.importedCount, 1); assert.deepEqual(second.createdFolders.map(row => row.name), ['Unselected','Branch'])
  data = await service.bootstrap(); const afterSecond = Object.fromEntries(data.folders.map(row => [row.name,row])); assert.deepEqual(Object.keys(afterSecond).sort(), ['Branch','Deep','Keep','Shared','Unselected']); assert.equal(afterSecond.Branch.parentId, afterSecond.Unselected.id); assert.equal(data.hosts.length, 2)
  for (const forbidden of ['Bad','Path']) assert.equal(data.folders.some(row => row.name === forbidden), false)
  assert.deepEqual(await service.previewImport(request).then(value => value.counts), { total:4, ready:1, existing:2, duplicate:0, invalid:1, newFolders:0 })
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM folders WHERE name LIKE 'Bad%' OR name='Path'").get().n, 0)
})
