import test from 'node:test'
import assert from 'node:assert/strict'
import { parseOpenSSH } from '../src/host/import-openssh.js'
import { ImportError } from '../src/host/connection-import.js'

const file = (path, text) => ({ path, bytes: Buffer.from(text) })
const parse = (text, options = {}) => parseOpenSSH([file('config', text)], { username: 'local', home: '/home/local', ...options })
const valid = result => result.rows.filter(row => row.fields)

test('OpenSSH aliases, default values, case-insensitive keywords and first applicable values', () => {
  const result = parse(['User global', 'Host web db', 'HostName=%n.example.test', 'Port 2200', 'User ignored', 'Host *', 'Port 2222', 'IdentityFile none'].join('\n'))
  assert.equal(result.format, 'openssh')
  assert.deepEqual(valid(result).map(row => row.fields), ['web', 'db'].map(name => ({ name, address: name + '.example.test', port: 2200, username: 'global', folder: '', note: '', authType: 'password' })))
  const defaults = valid(parse('Host plain'))[0]
  assert.equal(defaults.fields.address, 'plain'); assert.equal(defaults.fields.port, 22); assert.equal(defaults.fields.username, 'local')
  assert.deepEqual(result.warnings, []); assert.equal(result.ignoredColumnCount, 0); assert.equal(result.secretColumnCount, 0)
})

test('wildcards and negation inherit settings without inventing wildcard connections', () => {
  const result = parse(['Host web* !web2', 'User alice', 'Host web1 web2 db', 'Port 2022', 'Host *', 'User fallback'].join('\n'))
  assert.deepEqual(valid(result).map(row => [row.fields.name, row.fields.username]), [['web1', 'alice'], ['web2', 'fallback'], ['db', 'fallback']])
  assert.equal(valid(parse('Host * !excluded\nUser remote')).length, 0)
  assert.equal(valid(parse('Host blocked !blocked')).length, 0)
})

test('quotes, escaped whitespace, comments and equals variants are parsed', () => {
  const result = parse(['hOsT = "web" db # ignored', 'HostName = "server.example.test"', 'User="remote"', 'IdentityFile "~/.ssh/key # one" # ignored', 'Port =22'].join('\n'))
  assert.equal(valid(result).length, 2)
  assert.equal(result.rows[0].fields.privateKeyPath, '/home/local/.ssh/key # one')
  assert.equal(result.rows[0].fields.note, '')
  assert.equal(result.rows[0].needsKey, true)
})

test('all supported identity tokens expand once without loading key contents', () => {
  const result = parse(['Host prod', 'HostName actual.test', 'User deploy', 'Port 2201', 'IdentityFile "%d/.ssh/%u/%h/%r/%n/%p/%%"', 'IdentityFile /ignored/key'].join('\n'))
  assert.equal(result.rows[0].fields.privateKeyPath, '/home/local/.ssh/local/actual.test/deploy/prod/2201/%')
  assert.equal(result.rows[0].fields.authType, 'privateKey')
  assert.equal(result.rows[0].needsKey, true)
  const unknown = valid(parse('Host one\nIdentityFile ~other/%x/${HOME}/%'))[0]
  assert.equal(unknown.fields.privateKeyPath, '~other/%x/${HOME}/%')
  assert.match(unknown.warnings.join(' '), /令牌/)
})

test('Include expands in upload order with sorted globs and nested relative paths', () => {
  const result = parseOpenSSH([
    file('config', 'Include team/*.conf\nHost final\nPort 2222'),
    file('team/b.conf', 'Host db\nPort 2202'),
    file('team/a.conf', 'Host web\nInclude ../common\nUser later'),
    file('common', 'User included\nHost web\nHostName included.test'),
    file('unused', 'Host should-not-appear'),
  ], { username: 'local' })
  assert.deepEqual(valid(result).map(row => row.fields.name), ['web', 'db', 'final'])
  assert.equal(result.rows[0].fields.username, 'included')
  assert.equal(result.rows[0].fields.address, 'included.test')
  assert.equal(result.rows[0].fields.folder, 'team')
  assert.equal(result.rows[0].source, 'team/a.conf'); assert.equal(result.rows[0].line, 1)
  assert.equal(result.rows[1].fields.port, 2202); assert.equal(result.rows[2].fields.port, 2222)
})

test('Include only affects matching Host contexts and does not leak inner Host state', () => {
  const result = parseOpenSSH([file('config', 'Host web\nInclude settings\nPort 2200\nHost db'), file('settings', 'User included\nHost other\nUser wrong')], { username: 'local' })
  assert.deepEqual(valid(result).map(row => [row.fields.name, row.fields.username, row.fields.port]), [['web', 'included', 2200], ['db', 'local', 22]])
})

test('entry selection is explicit and defaults to config, then first upload', () => {
  const files = [file('other', 'Host other'), file('config', 'Host default')]
  assert.equal(valid(parseOpenSSH(files))[0].fields.name, 'default')
  assert.equal(valid(parseOpenSSH(files, { entry: 'other' }))[0].fields.name, 'other')
  assert.equal(valid(parseOpenSSH([files[0]]))[0].fields.name, 'other')
  assert.throws(() => parseOpenSSH(files, { entry: 'absent' }), { code: 'INVALID_IMPORT' })
})

test('absolute, escaping and missing Include paths never access host files', () => {
  const result = parse(['Include /etc/ssh/ssh_config', 'Include ../../outside', 'Include missing', 'Host safe'].join('\n'))
  assert.equal(valid(result).length, 1)
  assert.match(result.warnings.join(' '), /上传文件/)
  const mapped = parseOpenSSH([file('config', 'Include ~/.ssh/team\nHost end'), file('team', 'Host uploaded')], { home: '/home/local' })
  assert.deepEqual(valid(mapped).map(row => row.fields.name), ['uploaded', 'end'])
})

test('Match and dangerous directives are inert and never return their raw contents', () => {
  const secret = 'DO_NOT_RETURN_SECRET_9481'
  const result = parse(['Host safe', 'ProxyCommand echo ' + secret, 'LocalCommand ' + secret, 'CertificateFile ' + secret, 'UnknownField ' + secret, 'Match exec "' + secret, 'User wrong', 'Include untrusted', 'Host next'].join('\n'))
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.deepEqual(valid(result).map(row => row.fields.username), ['local', 'local'])
  assert.match(result.warnings.join(' '), /Match/)
  assert.match(result.rows[0].warnings.join(' '), /不会执行/)
  assert.equal(result.rows[0].fields.note, '')
})

test('ProxyJump outputs only the last plain alias and never resolves dependencies', () => {
  const result = parse('Host target\nProxyJump first,last')
  assert.equal(result.rows[0].jumpAlias, 'last'); assert.match(result.rows[0].warnings.join(' '), /最后一跳/)
  for (const jump of ['user@jump', 'jump:2222', 'ssh://jump', '[::1]:22', 'none']) {
    const row = valid(parse('Host target\nProxyJump ' + jump))[0]
    assert.equal(Object.hasOwn(row, 'jumpAlias'), false)
  }
})

test('syntax failures have real line numbers, redact text and invalidate affected identities', () => {
  const secret = 'BAD_QUOTE_SECRET'
  const result = parse('Host one\nUser "' + secret + '\nHost two\nPort 70000\nHost three')
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.ok(result.rows.some(row => row.invalid && row.line === 2 && /引号/.test(row.invalid)))
  assert.ok(result.rows.some(row => row.invalid && row.line === 3 && /端口/.test(row.invalid)))
  assert.deepEqual(valid(result).map(row => row.fields.name), ['three'])
})

test('cycles and depth limits become fixed failures while valid metadata remains available', () => {
  const cyclic = parseOpenSSH([file('config', 'Include next\nHost root'), file('next', 'Include config\nHost child')])
  assert.ok(cyclic.rows.some(row => /循环/.test(row.invalid || '')))
  const chain = Array.from({ length: 17 }, (_, i) => file(i ? 'f' + i : 'config', (i < 16 ? 'Include f' + (i + 1) + '\n' : '') + 'Host h' + i))
  const deep = parseOpenSSH(chain)
  assert.ok(deep.rows.some(row => /16 层/.test(row.invalid || '')))
  assert.equal(valid(deep).length, 16)
})

test('256 include visits and 10000 physical lines are bounded and report the first unread location', () => {
  const many = parseOpenSSH([file('config', 'Include part\n'.repeat(256) + 'Host root'), file('part', 'Host child')])
  assert.ok(many.rows.some(row => /256 文件/.test(row.invalid || '')))
  const lines = parse('Host one\n' + '# ignored\n'.repeat(9999) + 'Host unread')
  assert.equal(valid(lines).length, 1)
  assert.ok(lines.rows.some(row => row.line === 10001 && /10000 行/.test(row.invalid || '')))
})

test('metadata decoding supports UTF-8 BOM, UTF-16 and GBK without changing source lines', () => {
  const text = 'Host web\nUser 用户'
  const bom = parseOpenSSH([{ path: 'config', bytes: Buffer.from('\ufeff' + text) }])
  assert.equal(valid(bom)[0].fields.username, '用户')
  const utf16 = parseOpenSSH([{ path: 'config', bytes: Buffer.from('\ufeff' + text, 'utf16le') }])
  assert.equal(valid(utf16)[0].fields.username, '用户')
  const gbk = parseOpenSSH([{ path: 'config', bytes: Buffer.concat([Buffer.from('Host web\nUser '), Buffer.from([0xd3, 0xc3, 0xbb, 0xa7])]) }])
  assert.equal(valid(gbk)[0].fields.username, '用户')
})

test('invalid input paths and total byte size are rejected with fixed ImportError text', () => {
  assert.throws(() => parseOpenSSH([]), e => e instanceof ImportError && e.code === 'IMPORT_EMPTY')
  for (const path of ['/etc/config', '../config', 'C:/config']) assert.throws(() => parseOpenSSH([file(path, 'Host a')]), { code: 'INVALID_IMPORT' })
  assert.throws(() => parseOpenSSH([file('config', 'Host a'), file('./config', 'Host b')]), { code: 'INVALID_IMPORT' })
  assert.throws(() => parseOpenSSH([{ path: 'config', bytes: Buffer.alloc(10 * 1024 * 1024 + 1) }]), { code: 'IMPORT_TOO_LARGE' })
})

test('large explicit Host sets use indexed matching and preserve first occurrence order', () => {
  const result = parse(Array.from({ length: 3000 }, (_, i) => 'Host host' + i + '\nPort 22').join('\n'))
  assert.equal(valid(result).length, 3000)
  assert.equal(result.rows[2999].fields.name, 'host2999')
})

test('Include glob character classes and negated classes stay within their path segments', () => {
  const result = parseOpenSSH([file('config', 'Include group/[ab]?.conf\nInclude group/[!ab].conf'), file('group/a1.conf', 'Host one'), file('group/b2.conf', 'Host two'), file('group/c.conf', 'Host three'), file('group/sub/a1.conf', 'Host hidden')])
  assert.deepEqual(valid(result).map(row => row.fields.name), ['one', 'two', 'three'])
})

test('a host only mentioned in an inactive include reports its actual reachable source', () => {
  const result = parseOpenSSH([file('config', 'Host web\nInclude hidden\nHost first\nHost db'), file('hidden', 'Host db')])
  assert.deepEqual(valid(result).map(row => row.fields.name), ['web', 'first', 'db'])
  assert.equal(result.rows[2].source, 'config'); assert.equal(result.rows[2].line, 4)
})

test('repeated includes are bounded by total expanded statements', () => {
  const result = parseOpenSSH([file('config', 'Include part\n'.repeat(200)), file('part', 'Host child\n' + 'User local\n'.repeat(100))])
  assert.ok(result.rows.some(row => /包含展开超过 10000 行/.test(row.invalid || '')))
})

test('adversarial wildcard work is bounded without using a generated regular expression', () => {
  const text = Array.from({ length: 2500 }, (_, i) => 'Host target' + i).join('\n') + '\n' + 'Host *missing*\nUser ignored\n'.repeat(300)
  assert.throws(() => parse(text), { code: 'IMPORT_COMPLEXITY_LIMIT' })
})

test('physical line limits count Include content at its insertion point', () => {
  const result = parseOpenSSH([file('config', 'Include first\n' + '# filler\n'.repeat(9998) + 'Host unread'), file('first', 'Host included')])
  assert.deepEqual(valid(result).map(row => row.fields.name), ['included'])
  assert.ok(result.rows.some(row => row.invalid && row.source === 'config' && row.line === 10000))
})

test('home-root Include mapping is anchored to the entry and not the current nested file', () => {
  const result = parseOpenSSH([file('config', 'Include team/hosts'), file('team/hosts', 'Include ~/.ssh/shared'), file('shared', 'Host correct')], { home: '/home/local' })
  assert.equal(valid(result)[0].fields.name, 'correct')
})
