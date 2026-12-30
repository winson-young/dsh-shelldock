import test from 'node:test'
import assert from 'node:assert/strict'
import { selectedRemotePath, pathActions, pathDraft } from '../src/client/file-link.js'
import { getFileBrowserController, disposeFilePane } from '../src/client/file-browser-model.js'

test('09.2 lookup treats selections literally and resolves relative to the reporting pane only', () => {
  assert.equal(selectedRemotePath(' /home/tester/log '), '/home/tester/log')
  assert.equal(selectedRemotePath("'../log dir/a.txt'", '/srv/app'), '/srv/log dir/a.txt')
  assert.equal(selectedRemotePath('./$(pwd)', '/tmp'), '/tmp/$(pwd)')
  assert.equal(selectedRemotePath('~/日志'), './日志')
  assert.equal(selectedRemotePath('~'), '.')
  for (const value of ['~user/path', 'https://example.com', '', 'relative', 'a\nb', '/bad\r', '/a\0', '/a\u202e', '/' + 'x'.repeat(4096)]) {
    assert.equal(selectedRemotePath(value), null)
  }
})

test('09.2 cd is only offered for one directory, never for files, broken links or mixed selections', () => {
  const folder = { name: 'log files', type: 'directory' }
  const file = { name: 'report.txt', type: 'file' }
  const link = { name: 'link', type: 'symlink', targetType: 'directory' }
  const menu = entries => pathActions('/srv', entries)
  const cd = entries => menu(entries).items.some(item => item.id === 'cd-path')
  assert.ok(cd([]) && cd([folder]) && cd([link]))
  assert.ok(!cd([file]) && !cd([folder, file]) && !cd([{ ...link, broken: true }]))
  assert.equal(pathDraft(menu([folder]).paths, true), "cd '/srv/log files'")
  assert.equal(pathDraft(menu([folder, file]).paths, false), "'/srv/log files' '/srv/report.txt'")
  assert.throws(() => pathDraft(['/one', '/two'], true))
  assert.throws(() => pathDraft(['/one\ntwo'], false))
  assert.throws(() => pathDraft(['relative'], true))
})

test('09.2 closing one pane releases its visits and does not invalidate siblings', async t => {
  const api = async url => ({ path: new URL(url, 'http://localhost').searchParams.get('path'), entries: [] })
  const pane = id => getFileBrowserController(api, 'isolated', id)
  const first = pane('p'), other = pane('other')
  t.after(() => { disposeFilePane('isolated', 'p'); other.dispose() })
  await first.navigate('/a'); await other.navigate('/b')
  disposeFilePane('isolated', 'p')
  assert.equal(await first.navigateSafe('/c'), false)
  assert.deepEqual(pane('p').getSnapshot().recentPaths, [])
  assert.equal(pane('other'), other); assert.equal(other.getSnapshot().path, '/b')
})
