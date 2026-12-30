import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Filters, MarkControls, emptyFilter, markText } from '../src/client/host-directory.js'
import { getLanguage, setLanguage } from '../src/client/i18n.js'
import { collectTags, matchMark, normalizeMarks, parseTags } from '../src/client/host-marks.js'

test('MARKS: normalize Unicode, separators, whitespace and case duplicates', () => {
  assert.deepEqual(parseTags('  ＡＰＩ,api，数据库, ,ＥＤＧＥ,edge, Café,Café  '), {
    tags: ['API', '数据库', 'EDGE', 'Café'], error: null,
  })
  assert.deepEqual(parseTags(' , ，　'), { tags: [], error: null })
  assert.deepEqual(parseTags('客户 A,🌊服务器'), { tags: ['客户 A', '🌊服务器'], error: null })
})

test('MARKS: limits count unique normalized tags and Unicode code points', () => {
  const dozen = Array.from({ length: 12 }, (_, i) => `tag-${i}`)
  assert.deepEqual(parseTags([...dozen, 'TAG-0'].join(',')), { tags: dozen, error: null })
  assert.deepEqual(parseTags([...dozen, 'extra'].join(',')), { tags: [], error: 'count' })
  assert.deepEqual(parseTags('🌊'.repeat(24)), { tags: ['🌊'.repeat(24)], error: null })
  assert.deepEqual(parseTags('valid,' + '🌊'.repeat(25)), { tags: [], error: 'length' })
  assert.equal(parseTags('㍿'.repeat(7)).error, 'length')
})

test('MARKS: reject control, bidi and malformed characters before trimming', () => {
  for (const character of ['\0', '\t', '\n', '\r', '\u007f', '\u0085', '\u061c', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\ud800']) {
    assert.deepEqual(parseTags(character + 'tag'), { tags: [], error: 'invalid' })
    assert.deepEqual(parseTags('tag' + character), { tags: [], error: 'invalid' })
  }
  for (const value of [undefined, null, 2, [], {}, true]) assert.equal(parseTags(value).error, 'invalid')
})

test('MARKS: migrate old records and remove empty or malformed marks', () => {
  const source = {
    favorite: { favorite: true },
    environment: { env: 'prod' },
    personal: { favorite: false, env: 'personal', extra: 'discard' },
    empty: {}, wrong: { favorite: 'true', env: 'PROD', tags: [42, null, {}, ''] },
    array: [], string: 'prod', nil: null,
  }
  assert.deepEqual(normalizeMarks(source), {
    favorite: { favorite: true, env: '', tags: [] },
    environment: { favorite: false, env: 'prod', tags: [] },
    personal: { favorite: false, env: 'personal', tags: [] },
  })
  for (const value of [undefined, null, false, 0, '', 'broken JSON', []]) assert.deepEqual(normalizeMarks(value), {})
  for (const env of ['dev', 'test', 'prod', 'personal']) assert.equal(normalizeMarks({ h: { env } }).h.env, env)
})

test('MARKS: salvage valid stored tags, cap unique tags and avoid mutating input', () => {
  const raw = [' ＡＰＩ ', 'api', null, 'bad\n', 'x'.repeat(25), 'a,b', 'a，b', '数据库']
  const original = [...raw]
  const normalized = normalizeMarks({ h: { tags: raw }, string: { tags: ' edge，API,api ' } })
  assert.deepEqual(normalized, {
    h: { favorite: false, env: '', tags: ['API', '数据库'] },
    string: { favorite: false, env: '', tags: ['edge', 'API'] },
  })
  assert.deepEqual(raw, original)
  normalized.h.tags.push('new')
  assert.deepEqual(raw, original)
  const many = Array.from({ length: 15 }, (_, i) => `tag-${i}`)
  assert.deepEqual(normalizeMarks({ h: { tags: many } }).h.tags, many.slice(0, 12))
  assert.deepEqual(normalizeMarks(normalized), normalized)
})

test('MARKS: ignore inherited records and fields without special host-ID setters', () => {
  const source = Object.assign(Object.create({ inherited: { favorite: true } }), { own: { env: 'test' } })
  source.fields = Object.create({ favorite: true, env: 'prod', tags: ['fake'] })
  assert.deepEqual(Object.keys(normalizeMarks(source)), ['own'])
  const special = normalizeMarks(JSON.parse('{"__proto__":{"favorite":true},"constructor":{"tags":["valid"]}}'))
  assert.equal(Object.getPrototypeOf(special), Object.prototype)
  assert.equal(Object.hasOwn(special, '__proto__'), true)
  assert.deepEqual(special.__proto__, { favorite: true, env: '', tags: [] })
  assert.deepEqual(special.constructor, { favorite: false, env: '', tags: ['valid'] })
  assert.equal({}.favorite, undefined)
})

test('MARKS: filter favorite, environment and complete tag with AND semantics', () => {
  const mark = { favorite: true, env: 'prod', tags: ['API', '数据库'] }
  assert.equal(matchMark(mark, { favorite: true, env: 'prod', tag: ' ａｐｉ ' }), true)
  assert.equal(matchMark(mark, { favorite: true, env: 'test', tag: 'api' }), false)
  assert.equal(matchMark({ ...mark, favorite: false }, { favorite: true, env: 'prod', tag: 'API' }), false)
  assert.equal(matchMark(mark, { favorite: false, env: '', tag: 'ap' }), false)
  assert.equal(matchMark(mark, { favorite: false, env: '', tag: '' }), true)
  assert.equal(matchMark(mark, { tag: 'API,数据库' }), false)
  assert.equal(matchMark(mark, { tag: 'API\n' }), false)
  assert.equal(matchMark(mark, { tag: {} }), false)
  assert.equal(matchMark(mark, { env: 'unknown' }), false)
})

test('MARKS: none means no environment even with favorites or tags', () => {
  assert.equal(matchMark({ favorite: true, tags: ['API'] }, { favorite: true, env: 'none', tag: 'api' }), true)
  assert.equal(matchMark({ env: 'prod' }, { env: 'none' }), false)
  assert.equal(matchMark({ env: 'invalid' }, { env: 'none' }), true)
  assert.equal(matchMark(undefined, { env: 'none' }), true)
  assert.equal(matchMark(null, {}), true)
  assert.equal(matchMark([], null), true)
  assert.equal(matchMark(undefined, { favorite: true }), false)
  assert.equal(matchMark(undefined, { tag: 'api' }), false)
})

test('MARKS: collect only live host tags, deduplicate case and sort names', () => {
  const hosts = [{ id: 'a' }, { id: 'b', deletedAt: null }, { id: 'c', deletedAt: '2026-12-30' }, null, {}, { id: 'missing' }]
  const marks = {
    a: { tags: ['Zulu', 'API', 'database'] }, b: { tags: ['api', 'Backend', 'ＤＡＴＡＢＡＳＥ'] },
    c: { tags: ['deleted'] }, orphan: { tags: ['orphan'] },
  }
  assert.deepEqual(collectTags(hosts, marks), ['API', 'Backend', 'database', 'Zulu'])
  assert.deepEqual(collectTags([{ id: 'inherited' }], Object.create({ inherited: { tags: ['fake'] } })), [])
  assert.deepEqual(collectTags(hosts, null), [])
  assert.deepEqual(collectTags(null, marks), [])
  assert.deepEqual(collectTags({}, marks), [])
})

test('08.2 directory combines all words across groups, marks and fields without modifying the saved host', () => {
  let registration
  const window = { navigator:{ language:'zh-CN' }, __ModuleLoader__:{ load(entry) { registration = entry } } }
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window })
  const { matchesDirectory, hostDescription } = registration.factory(() => React).__test
  const folders = [{ id:'root', name:'华东' }, { id:'leaf', parentId:'root', name:'机房' }]
  const host = Object.freeze({ id:'h', name:'Orders', address:'2001:db8::1', port:2222, username:'ops', folderId:'leaf', note:'蓝鲸业务' })
  const mark = { favorite:true, env:'prod', tags:['API','财务'] }
  const filter = { favorite:true, env:'prod', tag:'api' }
  const words = '华东 机房 orders 生产 蓝鲸 ops 2222 财务 ＡＰＩ'
  assert.ok(matchesDirectory(host, folders, mark, words, filter))
  assert.ok(!matchesDirectory(host, folders, mark, words + ' 缺失', filter))
  assert.ok(!matchesDirectory(host, folders, mark, words, { ...filter, tag:'ap' }))
  assert.ok(!matchesDirectory(host, folders, undefined, '', filter))
  assert.ok(matchesDirectory(host, folders, undefined, '', emptyFilter))
  const hint = hostDescription(host, mark)
  for (const text of ['ops@[2001:db8::1]:2222', '生产环境', host.note, '财务']) assert.ok(hint.includes(text))
})

test('08.2 local marks remain literal data and a collapsed filter exposes every active condition', () => {
  const old = getLanguage()
  try {
    setLanguage('en')
    const host = { id:'h', name:'Orders' }, mark = { favorite:true, env:'prod', tags:['<API>'] }
    const props = { R:React, host, hosts:[host], marks:{ h:mark } }
    const filters = renderToStaticMarkup(React.createElement(Filters, { ...props, filter:{ favorite:true, env:'prod', tag:'<API>' } }))
    assert.ok(filters.includes('Favorites only · Production · &lt;API&gt;'))
    assert.ok(filters.includes('Clear filters'))
    const controls = renderToStaticMarkup(React.createElement(MarkControls, props))
    assert.ok(controls.includes('Remove favorite · Orders'))
    assert.ok(controls.includes('Edit server tags · Orders'))
    assert.ok(controls.includes('&lt;API&gt;'))
    assert.equal(markText(mark, true), 'Favorites · <API>')
  } finally { setLanguage(old) }
})
