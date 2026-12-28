import test from 'node:test'
import assert from 'node:assert/strict'
import { FILE_ICON_STYLE, fileIconKind } from '../src/client/file-icons.js'

test('file icons distinguish special names, mixed-case extensions and multipart suffixes', () => {
  const cases = {
    'README.pdf': 'pdf', 'README.zip': 'archive', 'README': 'readme',
    '.env.production': 'config', 'Nginx.CONF': 'config', 'service.yaml': 'config', 'Dockerfile.dev': 'container',
    'docker-compose.override.yml': 'container', 'README.zh-CN.md': 'readme', 'intro.md': 'markdown',
    '.gitignore': 'git', 'package.json': 'package', 'package-lock.json': 'lock', 'other.JSON': 'json',
    '.bashrc': 'shell', 'worker.sh': 'shell', 'deploy.ps1': 'shell', 'index.blade.php': 'php',
    'index.d.ts': 'typescript', 'app.mjs': 'javascript', 'Login.VUE': 'vue', 'main.py': 'python',
    '访问.log.3': 'log', '访问.log.3.gz': 'archive', '数据 2026.TAR.GZ': 'archive', 'docs.PDF': 'pdf',
    '照片.JpG': 'image', 'data.sqlite3': 'database', 'server.key': 'key', 'report.xlsx': 'sheet',
    'plain': 'file', 'toString': 'file', 'name.__proto__': 'file', 'name.': 'file',
  }
  for (const [name, kind] of Object.entries(cases)) {
    assert.equal(fileIconKind(name, 'file'), kind, name)
    assert.ok(FILE_ICON_STYLE.includes(`[data-file-icon="${kind}"]`), name)
  }
})

test('file icons never infer the kind of a folder or link from a suffix', () => {
  assert.equal(fileIconKind('code.js', 'directory'), 'folder')
  assert.equal(fileIconKind('code.js', 'symlink'), 'link')
  assert.equal(fileIconKind('code.js', 'symlink', true), 'broken')
  assert.equal(fileIconKind('notes.txt', 'file', true), 'broken')
  assert.equal(fileIconKind('name" onclick="test.bin', 'file'), 'binary')
  assert.doesNotMatch(FILE_ICON_STYLE, /onclick|url\(["']?https?:/i)
})
