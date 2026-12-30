import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilesTool, DeleteDialog, EditorConfirmDialog, productionFileNotice, getFileBrowserController } from '../src/client/file-browser.js';
import { ConflictDialog } from '../src/client/transfer-dialog.js';
import { getLanguage, setLanguage } from '../src/client/i18n.js';

const h = React.createElement;
const render = (component, props) => renderToStaticMarkup(h(component, { h, R: React, ...props }));
const production = { environmentKey: 'prod', environment: '生产', sessionName: '订单数据库' };
const api = async () => { throw Error('Rendering must never send a request'); };

test('08.2 file panel shows a compact textual production badge only for the explicit prod key', () => {
  const props = { api, sessionId: 'production-panel', notify() {} };
  const html = render(FilesTool, { ...props, ...production });
  assert.match(html, /class="xd-production-badge"[^>]*data-environment="prod"/);
  assert.ok(html.includes('>生产环境</span>'));
  for (const environmentKey of ['', 'test', 'dev', 'personal', 'PROD']) {
    assert.doesNotMatch(render(FilesTool, { ...props, ...production, environmentKey }), /xd-production-badge|xd-production-notice/);
  }
});

test('08.2 remote deletion retains existing confirmation and names production connection and target', async () => {
  const sessionId = 'production-delete';
  const controller = getFileBrowserController(async () => ({ ok: true, path: '/srv/orders', entries: [{ name: 'report.csv', type: 'file', size: 2 }] }), sessionId);
  await controller.navigate('/srv/orders');
  const job = { dir: '/srv/orders', names: ['report.csv'], rootPaths: ['/srv/orders/report.csv'], origin: controller.getSnapshot() };
  const props = { api, sessionId, controller, job, onClose() {}, onFinished() {} };
  const html = render(DeleteDialog, { ...props, ...production });
  assert.match(html, /id="xd-delete-production"/);
  assert.match(html, /生产环境/);
  assert.match(html, /订单数据库/);
  assert.ok(html.includes('远端目标：/srv/orders'));
  assert.match(html, /report.csv/);
  assert.match(html, /aria-describedby="xd-delete-desc xd-delete-production"/);
  assert.match(html, /xd-production-check/);
  assert.match(html, /xd-delete-confirm"[^>]*disabled/);
  assert.equal((html.match(/role="alertdialog"/g) || []).length, 1);
  assert.doesNotMatch(render(DeleteDialog, { ...props, ...production, environmentKey: 'test' }), /xd-production-notice|xd-delete-production/);
});

const session = { id: 'edit-prod', hostId: 'host-prod', remotePath: '/srv/orders/config.json', resolvedLinkTarget: '/srv/live/config.json', state: 'conflict', canFallback: true, dirty: true, local: { sha256: 'a'.repeat(64), size: 20 }, previousVersion: { id: 'backup-1', generation: 1, sha256: 'b'.repeat(64) } };

test('08.2 upload conflict and retry use the existing decision dialog with production context', () => {
  const conflicts = [{ path: '/srv/orders/config.json', sourceKind: 'file', targetKind: 'file', action: 'replace' }];
  const common = { conflicts, remoteDir: '/srv/orders', onChoose() { assert.fail('Rendering must not choose a policy'); }, onCancel() {} };
  for (const retry of [false, true]) {
    const contextNotice = productionFileNotice({ h, ...production, target: '/srv/orders', id: 'production-upload-test' });
    const html = render(ConflictDialog, { ...common, retry, direction: 'upload', contextNotice });
    assert.match(html, /xd-production-notice/);
    assert.ok(html.includes('远端目标：/srv/orders'));
    assert.match(html, /订单数据库/);
    assert.match(html, /aria-describedby="xd-conflict-notice xd-conflict-desc"/);
    assert.match(html, /xd-production-check/);
    assert.match(html, /<button[^>]*disabled[^>]*xd-conflict-overwrite/);
    assert.doesNotMatch(html, /<button[^>]*xd-conflict-skip[^>]*disabled/);
    assert.equal((html.match(/role="alertdialog"/g) || []).length, 1);
  }
  for (const environmentKey of ['', 'dev', 'test', 'personal']) {
    assert.equal(productionFileNotice({ h, ...production, environmentKey, target: '/srv/orders' }), null);
  }
  const download = render(ConflictDialog, { ...common, ...production, direction: 'download', destinationDir: 'C:/Downloads' });
  assert.doesNotMatch(download, /xd-production-notice|production-upload-test/);
});

const editor = (action, overrides = {}) => render(EditorConfirmDialog, { ...production, request: { action, session }, onCancel() {}, onConfirm() {}, ...overrides });

test('08.2 editor remote overwrite, recreate and fallback confirmations identify the actual remote target', () => {
  for (const action of ['overwrite', 'fallback']) {
    const html = editor(action);
    assert.match(html, /id="xd-editor-production"/);
    assert.ok(html.includes('远端目标：/srv/live/config.json'));
    assert.match(html, /订单数据库/);
    assert.match(html, /aria-describedby="xd-editor-confirm-path xd-editor-confirm-desc xd-editor-production"/);
    assert.match(html, /xd-production-check/);
    assert.match(html, /xd-editor-confirm-ok"[^>]*disabled/);
    assert.equal((html.match(/role="alertdialog"/g) || []).length, 1);
    assert.doesNotMatch(editor(action, { environmentKey: 'dev' }), /xd-production-notice|xd-editor-production/);
  }
  const recreated = editor('overwrite', { request: { action: 'overwrite', session: { ...session, conflict: { remoteMissing: true } } } });
  assert.match(recreated, /确认重新创建远端文件/);
  assert.match(recreated, /xd-production-notice/);
});

test('08.2 editor local reload, backup restore and clear operations never show a production write warning', () => {
  for (const action of ['reload', 'restoreBackup', 'clear']) {
    assert.doesNotMatch(editor(action), /xd-production-notice|xd-editor-production|xd-production-check/);
  }
});

test('08.2 production labels localize and remote paths remain escaped literal data', () => {
  const before = getLanguage();
  try {
    setLanguage('en');
    const html = editor('overwrite', { environment: 'Production', sessionName: '<orders>', request: { action: 'overwrite', session: { ...session, resolvedLinkTarget: '/srv/<config>{1}' } } });
    assert.ok(html.includes('<strong>Production</strong>'));
    assert.match(html, /Environment: Production/);
    assert.ok(html.includes('Remote target: /srv/&lt;config&gt;{1}'));
    assert.match(html, /&lt;orders&gt;/);
    assert.doesNotMatch(html, /生产环境|远端目标|<orders>/);
  } finally { setLanguage(before); }
});
