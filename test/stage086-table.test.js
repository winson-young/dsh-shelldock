import test from 'node:test'
import assert from 'node:assert/strict'
import iconv from 'iconv-lite'
import { parseTables } from '../src/host/import-table.js'
import { ImportError } from '../src/host/connection-import.js'

const file = (text, path = 'team/servers.csv') => ({ path, bytes: Buffer.from(text) })
const parse = (text, options) => parseTables([file(text)], options)

test('table: English and Chinese template headers, defaults and nested folders', () => {
  const english = parse('name,host,port,username,password,private key,folder,notes\nExample,example.test,22,user,,,Team/Development,Example host\n')
  assert.equal(english.format, 'table')
  assert.deepEqual(english.rows[0].fields, { name: 'Example', address: 'example.test', port: 22, username: 'user', folder: 'Team/Development', note: 'Example host', authType: 'password' })
  const chinese = parse('名称,主机,端口,用户名,密码,私钥文件,文件夹,备注\n, server.test , , ,,, 团队 \\ 开发 ,说明\n')
  assert.deepEqual(chinese.rows[0].fields, { name: 'server.test', address: 'server.test', port: 22, username: '', folder: '团队/开发', note: '说明', authType: 'password' })
})

test('table: choose delimiter using host headers despite misleading title punctuation', () => {
  for (const separator of [',', ';', '\t']) {
    const result = parse(['Report;with;many;columns,and,commas', [' HOST_NAME ', 'User Name', 'p-ort'].join(separator), ['example.test', 'alice', '2222'].join(separator)].join('\n'))
    assert.equal(result.rows[0].fields.address, 'example.test')
    assert.equal(result.rows[0].fields.username, 'alice')
    assert.equal(result.rows[0].fields.port, 2222)
    assert.equal(result.rows[0].line, 3)
  }
})

test('table: explicit sep directive and physical line numbers', () => {
  const result = parse('\uFEFFsep=;\r\nReport\r\nHOST;login;notes\r\na.test;alice;"line one\r\nline two"\r\n\r\nb.test;bob;done')
  assert.deepEqual(result.rows.map(row => row.line), [4, 7])
  assert.equal(result.rows[0].fields.note, 'line one\r\nline two')
  assert.match(parse('sep=|\nhost|user\na.test|alice').rows[0].invalid, /sep=/)
})

test('table: BOM UTF-8, UTF-16LE, UTF-16BE and GBK decode in memory', () => {
  const text = '名称,主机,用户名\n测试,a.test,用户'
  const buffers = [Buffer.from('\uFEFF' + text), Buffer.from('\uFEFF' + text, 'utf16le'), Buffer.from('\uFEFF' + text, 'utf16le').swap16(), iconv.encode(text, 'gbk')]
  for (const bytes of buffers) {
    const result = parseTables([{ path: 'servers.csv', bytes }])
    assert.equal(result.rows[0].fields.name, '测试')
    assert.equal(result.rows[0].fields.username, '用户')
  }
})

test('table: first ten physical lines find headers but line eleven does not', () => {
  assert.equal(parse('\n'.repeat(9) + 'host\na.test').rows[0].fields.address, 'a.test')
  const rejected = parse('\n'.repeat(10) + 'host\na.test')
  assert.equal(rejected.rows.length, 1)
  assert.match(rejected.rows[0].invalid, /前十行/)
  const missing = parse('name,password,unknown-secret-header\na,PRIVATE-SENTINEL,PRIVATE-SENTINEL')
  assert.match(missing.rows[0].invalid, /主机列/)
  assert.doesNotMatch(JSON.stringify(missing), /PRIVATE-SENTINEL|unknown-secret-header/)
})

test('table: hostname port, bracketed IPv6, raw IPv6 and explicit identity override', () => {
  const result = parse('host,port,user\nalice@a.test:2222,,\nbob@[2001:db8::1]:2200,,\ncarol@c.test:2201,2022,dan\n2001:db8::2,,')
  assert.deepEqual(result.rows.map(row => [row.fields.address, row.fields.port, row.fields.username]), [['a.test', 2222, 'alice'], ['2001:db8::1', 2200, 'bob'], ['c.test', 2022, 'dan'], ['2001:db8::2', 22, '']])
})

test('table: quoted password stays exact and only the callback receives it', () => {
  const secrets = new WeakMap()
  const secret = '  SECRET,"quoted"\r\nnext  '
  const escaped = '"' + secret.replaceAll('"', '""') + '"'
  const result = parse('host,password,notes\na.test,' + escaped + ',ok\nb.test,   ,ok\nc.test,"",ok', { onPassword: (row, password) => secrets.set(row, password) })
  assert.equal(secrets.get(result.rows[0]), secret)
  assert.equal(secrets.get(result.rows[1]), '   ')
  assert.equal(secrets.has(result.rows[2]), false)
  assert.deepEqual(result.rows.map(row => row.line), [2, 4, 5])
  assert.doesNotMatch(JSON.stringify(result), /SECRET|quoted|password":/)
  assert.equal(result.secretColumnCount, 1)
})

test('table: private keys override passwords without reading local files', () => {
  let called = 0
  const result = parse('host,key,password,auth type\na.test,C:\\keys\\id_ed25519,DO-NOT-USE,password\nb.test,,DO-NOT-USE,public key', { onPassword: () => called++ })
  assert.equal(called, 0)
  assert.equal(result.rows[0].fields.privateKeyPath, 'C:\\keys\\id_ed25519')
  assert.ok(result.rows.every(row => row.needsKey && row.fields.authType === 'privateKey'))
  assert.match(result.rows[1].warnings[0], /重新选择/)
  assert.doesNotMatch(JSON.stringify(result), /DO-NOT-USE/)
})

test('table: private key contents and passphrases never become returned fields', () => {
  let called = 0
  const result = parse('host,private key,password,passphrase,私钥内容,unknown\na.test,"-----BEGIN PRIVATE KEY-----\nKEY-SENTINEL\n-----END PRIVATE KEY-----",PASSWORD-SENTINEL,PHRASE-SENTINEL,KEY-SENTINEL,UNKNOWN-SENTINEL', { onPassword: () => called++ })
  assert.equal(called, 0)
  assert.match(result.rows[0].invalid, /不能填写私钥内容/)
  assert.equal(result.secretColumnCount, 3)
  assert.equal(result.ignoredColumnCount, 1)
  assert.match(result.warnings[0], /已忽略/)
  assert.doesNotMatch(JSON.stringify(result), /SENTINEL|BEGIN|END/)
  assert.match(parse('host,password\na.test,PASSWORD-SENTINEL').rows[0].warnings[0], /密码已忽略/)
})

test('table: non-SSH is skipped and repeated header is never a host', () => {
  const result = parse('host,protocol,user\na.test,SSH2,alice\nb.test,Telnet,bob\nhost,protocol,user\n,,,,\nc.test,,carol')
  assert.equal(result.rows[0].fields.address, 'a.test')
  assert.match(result.rows[1].skip, /非 SSH/)
  assert.match(result.rows[2].skip, /重复表头/)
  assert.equal(result.rows[3].fields.address, 'c.test')
})

test('table: bad rows report fixed reasons, preserving subsequent valid rows', () => {
  const result = parse('host,port,user,password\na.test,0,u,PASSWORD-SENTINEL\na.test,65536,u,PASSWORD-SENTINEL\n,22,u,PASSWORD-SENTINEL\n[bad-ip],22,u,PASSWORD-SENTINEL\na.test,22,"u"extra,PASSWORD-SENTINEL\na.test,22,u,PASSWORD-SENTINEL,EXTRA-SENTINEL\nvalid.test,22,u,')
  assert.equal(result.rows.length, 7)
  assert.ok(result.rows.slice(0, 6).every(row => row.invalid && !row.fields))
  assert.equal(result.rows[6].fields.address, 'valid.test')
  assert.doesNotMatch(JSON.stringify(result), /SENTINEL|bad-ip|extra/)
  assert.match(parse('host,note\na.test,"unfinished').rows[0].invalid, /未闭合/)
})

test('table: duplicate mapped fields reject the file before receiving any passwords', () => {
  let called = 0
  const result = parse('host,hostname,password\na.test,b.test,SECRET', { onPassword: () => called++ })
  assert.equal(called, 0)
  assert.equal(result.rows.length, 1)
  assert.match(result.rows[0].invalid, /重复字段/)
})

test('table: invalid folder and authentication are fixed row failures', () => {
  const result = parse('host,folder,auth\na.test,a/../b,password\nb.test,a//b,password\nc.test,a/b,UNKNOWN-SENTINEL')
  assert.ok(result.rows.every(row => row.invalid))
  assert.doesNotMatch(JSON.stringify(result), /UNKNOWN-SENTINEL/)
})

test('table: aggregate row limit stops after first unconsumed row across files', () => {
  const first = 'host\n' + Array.from({ length: 9999 }, (_, n) => 'host' + n + '.test').join('\n')
  const result = parseTables([file(first), file('host,password\nlast.test,OK\nunread.test,NEVER-RECEIVED\nmore.test,NEVER-RECEIVED', 'other.csv')], { onPassword: (row, password) => assert.equal(password, 'OK') })
  assert.equal(result.rows.length, 10001)
  assert.equal(result.rows[9999].fields.address, 'last.test')
  assert.deepEqual(result.rows[10000], { source: 'other.csv', line: 3, invalid: '超过 10000 行上限；本行及后续内容未读取' })
})

test('table: aggregate 10 MiB limit is validated before any callbacks', () => {
  let called = 0
  assert.throws(() => parseTables([file('host,password\na.test,SECRET'), { path: 'large.csv', bytes: Buffer.alloc(10 * 1024 * 1024) }], { onPassword: () => called++ }), error => error instanceof ImportError && error.code === 'IMPORT_TOO_LARGE' && error.status === 413)
  assert.equal(called, 0)
})

test('table: bounded cell and column counts produce safe failures', () => {
  assert.match(parse('host,note\na.test,' + 'x'.repeat(65537)).rows[0].invalid, /65536/)
  assert.match(parse('host\na.test,' + 'x,'.repeat(256)).rows[0].invalid, /256/)
})

test('table: workbooks are explicitly unsupported by this text parser', () => {
  for (const extension of ['xlsx', 'xls', 'ods', 'xlsm', 'xlsb']) {
    const result = parseTables([file('host\na.test', 'source.' + extension)])
    assert.match(result.rows[0].invalid, /另存为 CSV 或 TSV/)
  }
})

test('table: source paths and buffers are validated without external access', () => {
  for (const path of ['../source.csv', '/source.csv', 'C:/source.csv', 'a/./source.csv', 'a\nsource.csv']) assert.throws(() => parseTables([file('host\na.test', path)]), { code: 'INVALID_IMPORT' })
  assert.throws(() => parseTables([{ path: 'a.csv', bytes: 'host\na.test' }]), { code: 'INVALID_IMPORT' })
  assert.throws(() => parseTables([]), { code: 'INVALID_IMPORT' })
})
