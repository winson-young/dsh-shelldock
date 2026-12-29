import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject, name } from '../index.js'
import { SHELLDOCK_API_PREFIX } from '../src/host/api.js'
import { SCHEMA_VERSION } from '../src/host/storage.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
async function health(handler) {
  let status, text
  await handler({ method: 'GET', url: SHELLDOCK_API_PREFIX + '/health' }, { destroyed: false, writableEnded: false, writeHead(value) { status = value }, end(value) { text = value } })
  return { status, data: JSON.parse(text) }
}

test('host entry registers one authenticated route and owns the store lifetime', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelldock-host-'))
  const env = { SHELLDOCK_DATA_DIR: process.env.SHELLDOCK_DATA_DIR }
  process.env.SHELLDOCK_DATA_DIR = dir
  t.after(() => { if (env.SHELLDOCK_DATA_DIR === undefined) delete process.env.SHELLDOCK_DATA_DIR; else process.env.SHELLDOCK_DATA_DIR = env.SHELLDOCK_DATA_DIR; fs.rmSync(dir, { recursive: true, force: true }) })
  assert.deepEqual(inject, ['webServer'])
  assert.equal(name, 'shelldock')
  let route; const disposers = []; let disposed = false
  const ctx = {
    logger: { warn() {} },
    webServer: { register(value) { route = value; return () => { disposed = true } } },
    effect(fn, label) { assert.equal(typeof fn, 'function'); assert.equal(typeof label, 'string'); const dispose = fn(); assert.equal(typeof dispose, 'function'); disposers.push(dispose); return dispose },
  }
  apply(ctx)
  assert.equal(disposers.length, 1)
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/shelldock/api')
  assert.equal(route.auth, 'required')
  assert.equal(typeof route.handler, 'function')
  assert.equal(fs.existsSync(path.join(dir, 'shelldock.db')), true)
  assert.deepEqual(await health(route.handler), { status: 200, data: { ok: true, service: 'shelldock', schemaVersion: SCHEMA_VERSION, ready: true } })
  assert.equal(disposed, false)
  disposers[0]()
  assert.equal(disposed, true)
  assert.equal((await health(route.handler)).data.ready, false)
})

test('manifest links local entry points and required client injections', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/shelldock')
  assert.equal(pkg.type, 'module')
  for (const relative of [pkg.exports['.'], pkg.exports['./client'], pkg.exports['./icon'], pkg.dsh.bundle.patch, './locale/zh.json', './locale/en.json']) {
    assert.equal(fs.existsSync(path.resolve(root, relative)), true, relative)
  }
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual([...pkg.dsh.client.inject], ['@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-ui-sidebar'])
  assert.match(fs.readFileSync(path.join(root, pkg.dsh.bundle.patch), 'utf8'), /- insert:\s+- id: shelldock\s+name: '@local\/shelldock'/)
  for (const lang of ['zh', 'en']) assert.ok(JSON.parse(fs.readFileSync(path.join(root, 'locale', lang + '.json'), 'utf8')).meta.title)
})
