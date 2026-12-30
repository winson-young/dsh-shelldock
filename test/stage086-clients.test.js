import test from 'node:test'
import assert from 'node:assert/strict'
import iconv from 'iconv-lite'
import { parseClientSessions } from '../src/host/import-clients.js'

const file = (path, text) => ({ path, bytes:Buffer.from(text) })
const json = (path, value) => file(path, JSON.stringify(value))
const xs = (extra = '') => '[CONNECTION]\r\nHost=example.org\r\nPort=2222\r\n' + extra
const fs = (extra = {}) => ({ type:100, host:'example.org', name:'服务器', user_name:'ops', ...extra })

test('Xshell UTF-16 and GBK preserve SSH identity and uploaded hierarchy', () => {
  const content = xs('Protocol=SSH2\r\n[CONNECTION:AUTHENTICATION]\r\nUserName=运维\r\nMethod=0\r\n[SESSION]\r\nDescription=备注')
  const result = parseClientSessions([
    {path:'Xshell/Sessions/生产/北京.xsh', bytes:Buffer.concat([Buffer.from([255,254]), Buffer.from(content, 'utf16le')])},
    {path:'Sessions/测试/上海.xsh', bytes:iconv.encode(content, 'gbk')},
  ], 'xshell')
  assert.equal(result.rows.length, 2)
  for (const row of result.rows) { assert.equal(row.fields.username, '运维'); assert.equal(row.fields.note, '备注'); assert.equal(row.fields.port, 2222); assert.equal(row.line, 2) }
  assert.equal(result.rows[0].fields.folder, '生产'); assert.equal(result.rows[1].fields.folder, '测试')
  assert.equal(result.rows[0].fields.name, '北京')
})

test('Xshell defaults, public keys, non-SSH and unsupported exports are explicit', () => {
  const result = parseClientSessions([
    file('default.xsh', '[CONNECTION]\nHost=example.org'),
    file('key.xsh', xs('[CONNECTION:AUTHENTICATION]\nMethod=1\nUserName=root\nUserKey=PRIVATE_SENTINEL')) ,
    file('telnet.xsh', xs('Protocol=TELNET')) ,
    file('bundle.xts', 'SECRET_EXPORT'),
    file('other.json', 'SECRET_OTHER'),
  ], 'xshell')
  assert.equal(result.rows.length, 4)
  assert.equal(result.rows[0].fields.port, 22); assert.equal(result.rows[0].fields.username, '')
  assert.equal(result.rows[1].fields.authType, 'privateKey'); assert.equal(result.rows[1].needsKey, true)
  assert.equal(result.rows[1].fields.privateKeyPath, undefined)
  assert.match(result.rows[2].skip, /非 SSH/); assert.match(result.rows[3].invalid, /原始 .xsh/)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL|SECRET_EXPORT|SECRET_OTHER/)
})

test('FinalShell imports only metadata and maps disabled monitor to disabled exec', () => {
  const result = parseClientSessions([json('conn/a_connect_config.json', fs({port:'2200',authentication_type:2,enable_monitor:false,password:'SECRET_PASSWORD',private_key:'SECRET_KEY',proxy:'SECRET_PROXY',create_time:123,unknown:'SECRET_UNKNOWN',remark:'常用'}))], 'finalshell')
  const row = result.rows[0]
  assert.deepEqual(row.fields, {name:'服务器',address:'example.org',port:2200,username:'ops',folder:'',note:'常用',authType:'privateKey',execEnabled:false})
  assert.equal(row.needsKey, true)
  assert.doesNotMatch(JSON.stringify(result), /SECRET_|create_time|123/)
  assert.match(row.warnings.join('；'), /重新选择私钥/)
  assert.equal(result.secretColumnCount, 0); assert.equal(result.ignoredColumnCount, 0)
})

test('FinalShell absent fields default without inventing username or exec flags', () => {
  const rows = parseClientSessions([json('a_connect_config.json',{host:'a'}),json('b_connect_config.json',fs({authentication_type:1})),json('c_connect_config.json',fs({auth_type:0,monitor:'0'})),json('d_connect_config.json',fs({type:101}))], 'finalshell').rows
  assert.equal(rows[0].fields.username, ''); assert.equal(rows[0].fields.port, 22); assert.equal(rows[0].fields.authType, 'password')
  assert.equal(rows[0].fields.execEnabled, undefined); assert.equal(rows[1].fields.authType, 'password'); assert.equal(rows[2].fields.execEnabled, false)
  assert.match(rows[3].skip, /非 SSH/)
})

test('FinalShell folder IDs, parent IDs, and folder.json directory labels map correctly', () => {
  const rows = parseClientSessions([
    json('FinalShell/conn/folder.json', {folders:[{id:'p',name:'生产'},{id:'c',name:'北京',parent_id:'p'}]}),
    json('FinalShell/conn/c/a_connect_config.json',fs({parent_id:'c'})),
    json('other/conn/opaque/folder.json',{id:'d',name:'测试'}),
    json('other/conn/opaque/b_connect_config.json',fs()),
  ], 'finalshell').rows
  assert.equal(rows[0].fields.folder, '生产/北京'); assert.equal(rows[1].fields.folder, '测试')
})

test('FinalShell folder mappings are scoped by uploaded conn root and cycles fall back', () => {
  const result = parseClientSessions([
    json('one/conn/folder.json',[{id:'a',name:'一'}]),
    json('two/conn/folder.json',[{id:'a',name:'二'}]),
    json('one/conn/x_connect_config.json',fs({parent_id:'a'})),
    json('two/conn/x_connect_config.json',fs({parent_id:'a'})),
    json('cycle/conn/folder.json',[{id:'a',name:'循环',parent_id:'a'}]),
    json('cycle/conn/original/x_connect_config.json',fs({parent_id:'a'})),
  ], 'finalshell')
  assert.equal(result.rows[0].fields.folder, '一'); assert.equal(result.rows[1].fields.folder, '二')
  assert.equal(result.rows[2].fields.folder, 'original'); assert.match(result.rows[2].warnings.join('；'), /映射/)
})

test('malformed files, unknown auth and bad fields become fixed errors without raw values', () => {
  const result = parseClientSessions([
    file('broken_connect_config.json','{SECRET_BROKEN'),
    json('bad_connect_config.json',fs({port:'SECRET_PORT'})),
    json('auth_connect_config.json',fs({auth_type:999})),
    json('monitor_connect_config.json',fs({monitor:'SECRET_MONITOR'})),
    json('object_connect_config.json',fs({name:{secret:'SECRET_NAME'}})),
    file('folder.json','SECRET_FOLDER'),
  ], 'finalshell')
  assert.equal(result.rows.length, 5); assert.ok(result.rows.every(row => row.invalid && row.line === 1))
  assert.doesNotMatch(JSON.stringify(result), /SECRET_|999/)
  assert.equal(result.warnings.length, 1)
})

test('Xshell ignores unknown sections and secret fields, but rejects duplicate identity', () => {
  const result = parseClientSessions([file('a.xsh',xs('[EVIL]\nHost=SECRET_HOST\n[CONNECTION:AUTHENTICATION]\nPassword=SECRET_PASSWORD\nUserName=ops\nMethod=0')),file('b.xsh',xs('HOST=SECRET_DUPLICATE'))], 'xshell')
  assert.equal(result.rows[0].fields.address, 'example.org'); assert.equal(result.rows[0].fields.username, 'ops')
  assert.match(result.rows[1].invalid, /重复/); assert.doesNotMatch(JSON.stringify(result), /SECRET_/)
})

test('input validation and total byte ceiling fail before decoding', () => {
  assert.throws(() => parseClientSessions([{path:'../a.xsh',bytes:Buffer.alloc(0)}], 'xshell'), {code:'INVALID_IMPORT'})
  assert.throws(() => parseClientSessions([file('a.xsh',''),file('a.xsh','')], 'xshell'), {code:'INVALID_IMPORT'})
  assert.throws(() => parseClientSessions([{path:'a.xsh',bytes:Buffer.alloc(10 * 1024 * 1024 + 1)}], 'xshell'), {code:'IMPORT_TOO_LARGE'})
  assert.throws(() => parseClientSessions([], 'other'), {code:'INVALID_IMPORT'})
})

test('session limit retains 10000 results and the first unprocessed failure', () => {
  const files = Array.from({length:10002}, (_, i) => file(`${i}.xsh`, '[CONNECTION]\nHost=example.org'))
  const result = parseClientSessions(files, 'xshell')
  assert.equal(result.rows.length, 10001); assert.equal(result.rows[9999].fields.address, 'example.org')
  assert.equal(result.rows[10000].source, '10000.xsh'); assert.match(result.rows[10000].invalid, /10000/)
})

test('Xshell supports mixed-case authentication sections and explicit username aliases', () => {
  const content = xs('[Connection:Authentication]\n用户名=运维')
  const rows = parseClientSessions([
    {path:'utf16be.xsh',bytes:iconv.encode(content, 'utf16-be', {addBOM:true})},
    file('direct.xsh',xs('UserName=ops')),
    file('utf8.xsh','\ufeff' + xs('[Connection:Authentication]\nUserName=admin')),
  ], 'xshell').rows
  assert.equal(rows[0].fields.username, '运维'); assert.equal(rows[1].fields.username, 'ops'); assert.equal(rows[2].fields.username, 'admin')
})

test('invalid folder records do not partially rename imported directories', () => {
  const result = parseClientSessions([
    json('conn/folder.json',[{id:'a',name:'不应用'},{id:'b',name:{invalid:true}}]),
    json('conn/a/a_connect_config.json', fs({parent_id:'a'})),
  ], 'finalshell')
  assert.equal(result.rows[0].fields.folder, 'a'); assert.equal(result.warnings.length, 1)
})
