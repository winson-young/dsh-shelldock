import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import semver from 'semver'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
const evidence = JSON.parse(readFileSync(new URL('../docs/evidence/dsh-compatibility-1.1.1.json', import.meta.url), 'utf8'))
const supported = ["0.2.3-alpha.1","0.2.3-alpha.2","0.2.3-alpha.3","0.2.3-alpha.4","0.3.0-alpha.1","0.3.0-rc.1","0.3.0-rc.2","0.3.0-rc.3","0.3.0-rc.4","0.3.0-rc.5","0.4.0-alpha.1","0.4.0-alpha.2","0.4.0-alpha.3","0.4.0-rc.1","0.4.0-rc.2","0.4.1-alpha.1"]
// Match the official dsh-app-boot checker, including prereleases.
const accepts = version => semver.satisfies(version, manifest.engines.dsh, { includePrerelease: true })

test('DSH: manifest, lock and reviewed version list agree', () => {
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(lock.packages[''].engines.dsh, manifest.engines.dsh)
  assert.equal(evidence.pluginVersion, manifest.version)
  assert.deepEqual(evidence.supportedVersions, supported)
  for (const version of evidence.publishedVersions) assert.equal(accepts(version), supported.includes(version), version)
})

test('DSH: missing auth contracts and unreviewed future releases stay excluded', () => {
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.5', '0.2.3', '0.3.0-rc.6', '0.3.0', '0.4.0-alpha.4', '0.4.0-rc.3', '0.4.0', '0.4.1-alpha.2', '0.4.1', '0.5.0-rc.1', '1.0.0']) {
    assert.equal(accepts(version), false, version)
  }
})

test('DSH: every supported release has source, Host and Client evidence for this artifact', () => {
  for (const version of supported) {
    const row = evidence.rows.find(row => row.version === version)
    assert.ok(row?.supported && row.host?.passed && row.host.runtimeMatchesDeclaredRanges, version)
    assert.ok(Object.values(row.facts).every(value => value === true), version)
    for (const check of ['moduleRegistration', 'sidebar', 'main', 'restoreActivePanel', 'selectionSubscription', 'unload']) assert.equal(row.client[check], true, version + ': ' + check)
    for (const source of Object.values(row.evidence)) assert.ok(source.archiveIntegrityVerified && source.registryIntegrity === 'sha512-' + source.downloadedArchiveSha512, version)
  }
  for (const [file, sha256] of Object.entries(evidence.pluginFiles)) {
    assert.equal(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest('hex'), sha256, file)
  }
})
