import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'

test('DSH: manifest and lock agree on supported 0.3.x and 0.4.x hosts', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  const range = manifest.engines.dsh
  assert.equal(lock.packages[''].engines.dsh, range)
  // Match dsh-app-boot's evaluatePluginCompatibility, including prereleases.
  const accepts = version => semver.satisfies(version, range, { includePrerelease: true })
  for (const version of ['0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.4.0-rc.1', '0.4.0', '0.4.1', '0.4.99']) {
    assert.ok(accepts(version), `expected support for DSH ${version}`)
  }
  for (const version of ['0.2.9', '0.3.0-rc.3', '0.4.0-alpha.3', '0.5.0-rc.1', '0.5.0', '1.0.0']) {
    assert.ok(!accepts(version), `unexpected support for DSH ${version}`)
  }
})
