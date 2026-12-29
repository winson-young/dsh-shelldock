import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';

// Isolated browser harness: emulates only the documented slot/layout contracts. Not the DSH GUI.
const entries = new Map();
const subscriptions = new Set();
let activePanel = null;
const panelInfo = { getSnapshot: () => ({ activePanelId: activePanel }), subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn); } };
const lifecycle = [];
const ctx = {
  slots: {
    register(options, component) { entries.set(options.name + ':' + (options.key ?? options.id ?? ''), { options, component }); return () => entries.delete(options.name + ':' + (options.key ?? options.id ?? '')); },
    inject(name, factory) {
      if (!name) throw new Error('missing slot name');
      const product = factory();
      if (product && typeof product.next === 'function') { let step = product.next(); while (!step.done) step = product.next(step.value); }
    },
  },
  layout: {
    panelInfo,
    selectPanel(id) { if (id !== null && !entries.has('main:' + id)) throw new Error('main panel not registered: ' + id); activePanel = id; for (const fn of subscriptions) fn(); },
  },
  effect(fn, label) { const dispose = fn(); lifecycle.push({ dispose, label }); return dispose; },
};
function MockDshShell() {
  const active = useSyncExternalStore(panelInfo.subscribe, () => activePanel);
  const panel = entries.get('sidebar.panellist:shelldock');
  const main = active ? entries.get('main:' + active) : null;
  const Icon = panel?.component; const Main = main?.component;
  return <div style={{ display: 'flex', height: '100vh', background: '#111827', color: '#dce7f4', fontFamily: 'system-ui' }}>
    <aside data-testid="mock-dsh-sidebar" style={{ width: '210px', padding: '18px 12px', display: 'flex', flexDirection: 'column', gap: '8px', background: '#172033' }}>
      <strong style={{ padding: '8px', fontSize: '13px' }}>隔离验证宿主 · 非 DSH</strong>
      <div style={{ fontSize: '11px', padding: '8px', color: '#9fb2cb' }}>模拟侧栏 / 主区域插槽</div>
      <button type="button" data-testid="open-shelldock" onClick={() => ctx.layout.selectPanel('shelldock')} style={{ display: 'flex', gap: '10px', alignItems: 'center', padding: '12px', border: '1px solid #41617e', borderRadius: '8px', color: 'inherit', background: active === 'shelldock' ? '#124d4b' : 'transparent', cursor: 'pointer' }}>{Icon ? <Icon size={18}/> : null}<span>{panel?.options.label}</span></button>
      <button type="button" data-testid="open-chat" onClick={() => ctx.layout.selectPanel(null)} style={{ padding: '12px', border: '0', color: active === null ? '#5ae0d0' : '#9fb2cb', background: 'transparent', textAlign: 'left', cursor: 'pointer' }}>模拟 AI 对话</button>
      <div style={{ marginTop: 'auto', padding: '8px', fontSize: '11px', color: '#9fb2cb' }}>常规底部入口（模拟）</div>
    </aside>
    <main style={{ flex: 1, minWidth: 0, overflow: 'hidden' }} data-testid="mock-dsh-main">{Main ? <Main /> : <div style={{ padding: '36px' }} data-testid="mock-conversation">模拟 Conversation（未使用真实 DSH 会话服务）</div>}</main>
  </div>;
}
window.__harness = { start({ landing = 'workbench' } = {}) {
  // Most suites exercise the dashboard directly. A landing test may request 'welcome'.
  window.sessionStorage.setItem('shelldock.view', landing);
  window.__ModuleLoader__ = { load(def) { if (def.id !== '@local/shelldock') throw new Error('unexpected module'); const mod = def.factory(name => { if (name === 'react') return React; throw new Error('unknown module ' + name); }); if (!mod.inject.includes('layout') || !mod.inject.includes('slots')) throw new Error('declared injections missing'); mod.apply(ctx); window.__module = mod; } }; const script = document.createElement('script'); script.src = '/client.js'; script.onload = () => createRoot(document.getElementById('root')).render(<MockDshShell/>); document.head.appendChild(script); }, entries, ctx, lifecycle };
