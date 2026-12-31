import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  // This is the immutable evidence for the published 1.1.1 artifact.
  assert.equal(evidence.pluginVersion, '1.1.1')
  assert.deepEqual(evidence.supportedVersions, supported)
  for (const version of evidence.publishedVersions) assert.equal(accepts(version), supported.includes(version), version)
})

test('DSH: missing auth contracts and unreviewed future releases stay excluded', () => {
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.5', '0.2.3', '0.3.0-rc.6', '0.3.0', '0.4.0-alpha.4', '0.4.0-rc.3', '0.4.0', '0.4.1-alpha.2', '0.4.1', '0.5.0-rc.1', '1.0.0']) {
    assert.equal(accepts(version), false, version)
  }
})

test('DSH: every supported release retains source, Host and Client evidence for published 1.1.1', () => {
  for (const version of supported) {
    const row = evidence.rows.find(row => row.version === version)
    assert.ok(row?.supported && row.host?.passed && row.host.runtimeMatchesDeclaredRanges, version)
    assert.ok(Object.values(row.facts).every(value => value === true), version)
    for (const check of ['moduleRegistration', 'sidebar', 'main', 'restoreActivePanel', 'selectionSubscription', 'unload']) assert.equal(row.client[check], true, version + ': ' + check)
    for (const source of Object.values(row.evidence)) assert.ok(source.archiveIntegrityVerified && source.registryIntegrity === 'sha512-' + source.downloadedArchiveSha512, version)
  }
  // Never rewrite release fingerprints just because a later working-tree build changes.
  assert.deepEqual(evidence.pluginFiles, {
    'index.js': '0b583e44d18ffdf40e8e18ce75620728a0abd54e6d1366ed8895210d11b71888',
    'client.js': '3a605438c7e391eda5f7ede5fe8a05058bc735f97c5dc70e1470a1c0b88fb000',
  })
})
