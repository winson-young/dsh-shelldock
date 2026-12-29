// Stage 07.5 quality replay: real Chromium + ShellDock host services + a real POSIX SSH endpoint.
// Prerequisite: a reachable SSH fixture (default 127.0.0.1:22222, root/quality) with bash, vim, top, htop, tmux, xxd, iconv.
// Usage: node test/browser/verify-stage07-quality.mjs  (SD07_REPORT=path writes JSON evidence; SD07_REQUIRE=1 makes an unreachable endpoint fail instead of SKIP;
//   SD07_SOAK_MINUTES>0 runs an optional soak sampling loop; SD07_LATENCY_N overrides the 100-sample input latency run.)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { openQualityHarness, sleep, until, percentile, connectable } from './stage07-fixture.mjs'
import iconv from 'iconv-lite'

const env = process.env
const host = env.SD07_HOST || '127.0.0.1'
const port = Number(env.SD07_PORT || 22222)
const container = env.SD07_CONTAINER || 'sd-07-5-tui'
if (!(await connectable(host, port))) {
  console.log('SKIP stage07-quality: SSH quality endpoint ' + host + ':' + port + ' is not reachable (start the fixture container or set SD07_HOST/SD07_PORT).')
  process.exit(env.SD07_REQUIRE === '1' ? 1 : 0)
}
const h = await openQualityHarness({ host, port })
const page = h.page
const cdp = h.cdp
const activePane = () => page.locator('.sd-pane[data-focused="true"]').first()
const focus = async p => { await p.locator('.xd-term-screen').first().click({ position: { x: 36, y: 16 } }); await sleep(90) }
const press = key => page.keyboard.press(key)
const runCmd = async (cmd, p = activePane(), delay = 1) => { await focus(p); await page.keyboard.type(cmd, { delay }); await page.keyboard.press('Enter') }
const runText = async (text, p = activePane()) => { await focus(p); await page.keyboard.insertText(text); await sleep(50); await page.keyboard.press('Enter') }
const echoCmd = name => 'echo ' + name.slice(0, -2) + "'" + name.slice(-2) + "'"
const waitMark = async (name, p = activePane(), timeout = 15000) => until(async () => (await h.linesOf(p)).some(line => line.includes(name)), 'marker ' + name + ' rendered', timeout)
const waitOut = async (name, p = activePane(), timeout = 15000) => until(async () => (await h.linesOf(p)).some(line => line.trim() === name), 'output line ' + name + ' rendered', timeout)
const mark = async (name, p = activePane(), timeout = 15000) => { await runCmd(echoCmd(name), p); await waitMark(name, p, timeout); return name }
const noErrors = async () => assert.deepEqual(h.pageErrors, [], 'no page errors: ' + h.pageErrors.join(' | '))
const inputData = () => page.evaluate(() => window.__q7.inputData.slice())
const clearInputs = () => page.evaluate(() => { window.__q7.inputData.length = 0; window.__q7.keys.length = 0; window.__q7.sends.length = 0; window.__q7.resizes.length = 0 })

const checks = []
let failed = 0
const contextOf = async (extra) => {
  const pane = page.locator('.sd-pane[data-focused="true"]').first()
  const lines = await h.linesOf(pane).catch(() => [])
  let preedit = null
  try { preedit = await imeInfo(pane) } catch {}
  let terminal = null
  try { terminal = (await h.openTerminals()).map(t => ({ terminalId: t.terminalId, cols: t.cols, rows: t.rows, encoding: t.encoding, seq: t.seq })) } catch {}
  return { viewport: page.viewportSize(), focusedPane: await pane.getAttribute('data-pane-id').catch(() => null), paneCount: await page.locator('.sd-pane').count(), pane: await h.paneEls.count(), encoding: terminal?.[0]?.encoding ?? null, terminals: terminal, preedit, tail: lines.slice(-40).join('\n'), pageErrors: h.pageErrors.slice(), ...extra }
}
const report = async (name, fn) => {
  const started = Date.now()
  try {
    await fn()
    checks.push({ name, ok: true, ms: Date.now() - started })
    console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)')
  } catch (error) {
    failed += 1
    const context = await contextOf({ error: String(error && error.message || error) }).catch(e => ({ error: String(error), contextError: String(e) }))
    checks.push({ name, ok: false, ms: Date.now() - started, context })
    console.log('FAIL ' + name + ': ' + (error && error.message || error))
    await recover()
  }
}
const recover = async () => {
  try {
    const dialog = page.getByRole('dialog', { name: '选项中心' })
    if (await dialog.count()) { await dialog.getByRole('button', { name: '关闭选项中心' }).click().catch(() => {}); await dialog.getByRole('button', { name: '取消' }).click().catch(() => {}) }
    const pane = activePane()
    if (await pane.count()) {
      await focus(pane).catch(() => {})
      // Never type recovery text blindly: stray ':' / ':qa!' would be sent to the
      // shell and corrupt every later check. Escape leaves TUI modes, Ctrl+C
      // abandons the current line, and Enter only submits the now-empty line.
      for (let i = 0; i < 2; i++) { await press('Escape').catch(() => {}); await sleep(80) }
      for (let i = 0; i < 3; i++) { await press('Control+c').catch(() => {}); await sleep(140) }
      await press('Enter').catch(() => {}); await sleep(250)
    }
  } catch {}
}

const meta = {
  schema: 1, generatedAt: new Date().toISOString(),
  commit: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } catch { return null } })(),
  dirty: (() => { try { return execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0 } catch { return null } })(),
  node: process.version, platform: os.platform() + ' ' + os.release() + ' ' + os.arch(),
  cpu: os.cpus()[0]?.model, cores: os.cpus().length, totalMemoryMiB: Math.round(os.totalmem() / 1048576),
  sshEndpoint: host + ':' + port, hostName: h.hostName,
  viewport: page.viewportSize(), deviceScaleFactor: await page.evaluate(() => window.devicePixelRatio),
  locale: await page.evaluate(() => navigator.language),
}
const metrics = { inputLatency: {} }
const soak = (metrics.soakSamples = [])

async function imeInfo(p) {
  return p.evaluate(el => {
    const s = el.querySelector('[data-testid="terminal-preedit"]')
    const cap = el.querySelector('.xd-term-capture')
    const paneR = el.closest('.sd-pane').getBoundingClientRect()
    const capOpacity = cap ? getComputedStyle(cap).opacity : null
    if (!s) return { present: false, captureValue: cap ? cap.value : null, captureOpacity: capOpacity }
    const cs = getComputedStyle(s); const r = s.getBoundingClientRect()
    return { present: true, text: s.textContent, opacity: cs.opacity, visibility: cs.visibility, display: cs.display, background: cs.backgroundColor, color: cs.color, x: r.x, y: r.y, w: r.width, h: r.height, inPane: r.x >= paneR.x - 1 && r.top >= paneR.top - 1 && r.right <= paneR.right + 1 && r.bottom <= paneR.bottom + 1 && r.width > 10 && r.height > 10, captureValue: cap ? cap.value : null, captureOpacity: capOpacity }
  })
}
const waitPreedit = (text, p = activePane()) => until(async () => { const info = await imeInfo(p); return info.present && info.text === text }, 'preedit shows ' + text)
const imeSet = text => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
const imeCommit = text => cdp.send('Input.insertText', { text })
// Escape during composition: the key is owned by the IME, which then closes the composition with empty data.
const esc = async () => { await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }) }

try {
  await h.connectViaQuick()
  await sleep(400)
  await focus(activePane())
  await noErrors()
  meta.browser = await h.browser.version()

  await report('Q7-ENV baseline SSH terminal opens and echoes', async () => {
    const terms = await h.openTerminals()
    assert.equal(terms.length, 1, 'one open terminal after connecting')
    meta.initialTerminal = terms[0]
    const p = activePane()
    await mark('Q7BOOT', p)
    const lines = await h.linesOf(p)
    assert.ok(lines.some(line => line.includes('Q7BOOT')), 'echo output rendered')
    assert.equal(lines.filter(line => /^Q7BOOT$/.test(line)).length, 1, 'marker line appears exactly once')
    await runCmd('printf "Q7ENVA:%s\\n" "$(uname -srm)"; tmux -V; htop --version | head -1; vim --version | head -1; echo Q7ENVEN\'D\'', p)
    await waitMark('Q7ENVEND', p)
    const screenLines = await h.linesOf(p)
    const endIdx = screenLines.lastIndexOf('Q7ENVEND')
    assert.ok(endIdx > 0, 'environment block ends at its marker')
    const envLines = screenLines.slice(Math.max(0, endIdx - 8), endIdx).filter(Boolean)
    const envLine = envLines.join(' | ')
    metrics.remote = envLines
    assert.ok(envLine.includes('Linux'), 'remote is Linux: ' + envLine)
    assert.ok(envLine.includes('tmux'), 'remote has tmux: ' + envLine)
    assert.ok(envLine.includes('htop'), 'remote has htop: ' + envLine)
    assert.ok(envLine.includes('VIM'), 'remote has vim: ' + envLine)
    await noErrors()
  })

  await report('Q7-IME1 composition shows a visible preedit and commits once', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('zhong')
    await waitPreedit('zhong', p)
    const info = await imeInfo(p)
    assert.equal(info.opacity, '1', 'preedit is opaque')
    assert.equal(info.visibility, 'visible', 'preedit is visible')
    assert.ok(info.display === 'block' || info.display === 'inline-block', 'preedit display: ' + info.display)
    assert.ok(info.w > 10 && info.h > 10, 'preedit has real geometry: ' + JSON.stringify(info))
    assert.ok(info.inPane, 'preedit lies within the pane: ' + JSON.stringify(info))
    assert.ok(info.background && info.background !== 'rgba(0, 0, 0, 0)', 'preedit has a background: ' + info.background)
    assert.equal(info.captureOpacity, '0', 'hidden capture stays invisible')
    assert.equal(info.captureValue, 'zhong', 'the hidden capture only holds the draft')
    await imeCommit('echo Q7IME1OK')
    await sleep(80)
    await press('Enter')
    await waitOut('Q7IME1OK', p)
    const data = await inputData()
    assert.equal(data.filter(d => d && d.includes('Q7IME1OK')).length, 1, 'the composed command is sent exactly once: ' + JSON.stringify(data))
    assert.ok(!data.some(d => d === 'zhong'), 'raw draft never reaches the shell: ' + JSON.stringify(data))
    const after = await imeInfo(p)
    assert.equal(after.present, false, 'preedit disappears after commit')
    assert.equal(after.captureValue, '', 'capture is cleared after commit')
    await noErrors()
  })

  await report('Q7-IME2 composition update replaces the preedit and commits the update', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('ni'); await waitPreedit('ni', p)
    await imeSet('nihao'); await waitPreedit('nihao', p)
    const info = await imeInfo(p)
    assert.equal(info.text, 'nihao')
    assert.ok(info.inPane, 'updated preedit stays in pane')
    await imeCommit('echo Q7IME2OK'); await sleep(80); await press('Enter')
    await waitOut('Q7IME2OK', p)
    const data = await inputData()
    assert.equal(data.filter(d => d && d.includes('Q7IME2OK')).length, 1, 'update commit sent once: ' + JSON.stringify(data))
    assert.ok(!data.some(d => d === 'ni' || d === 'nihao'), 'intermediate drafts not sent: ' + JSON.stringify(data))
    assert.equal((await imeInfo(p)).present, false)
    await noErrors()
  })

  await report('Q7-IME3 Escape cancels composition without sending it', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('zhong'); await waitPreedit('zhong', p)
    await esc(); await sleep(120)
    assert.equal((await imeInfo(p)).present, false, 'Escape removes the preedit')
    await press('Enter'); await sleep(250)
    let data = await inputData()
    assert.ok(!data.some(d => d === 'zhong'), 'cancelled draft never sent: ' + JSON.stringify(data))
    const lines = await h.linesOf(p)
    assert.ok(!lines.some(line => line.includes('zhong')), 'cancelled draft never echoed by the shell')
    await mark('Q7IME3OK', p)
    data = await inputData()
    assert.ok(!data.some(d => d === 'zhong'), 'no delayed send of cancelled draft')
    const info = await imeInfo(p)
    assert.equal(info.present, false); assert.equal(info.captureValue, '')
    await noErrors()
  })

  await report('Q7-IME4 blur cancels composition without sending a draft', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('zhong'); await waitPreedit('zhong', p)
    await page.evaluate(() => document.activeElement && document.activeElement.blur && document.activeElement.blur())
    await sleep(150)
    assert.equal((await imeInfo(p)).present, false, 'blur removes the preedit')
    let data = await inputData()
    assert.ok(!data.some(d => d === 'zhong' || (d && d.includes('zhong'))), 'blur never committed the draft: ' + JSON.stringify(data))
    await focus(p)
    await mark('Q7IME4OK', p)
    const lines = await h.linesOf(p)
    assert.ok(!lines.some(line => /^zhong$/.test(line.trim()) || line.includes('sh: zhong')), 'shell never ran the draft')
    await noErrors()
  })

  await report('Q7-IME5 committing Chinese text keeps the characters intact', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('zhongwen')
    await imeCommit('echo 中文Q7IME5O'); await sleep(90)
    await press("K"); await press('Enter')
    await waitOut('中文Q7IME5OK', p)
    const lines = await h.linesOf(p)
    const out = lines.find(line => line.trim() === '中文Q7IME5OK')
    assert.ok(out, 'Chinese output line rendered: ' + JSON.stringify(lines.slice(-6)))
    const data = await inputData()
    assert.ok(data.some(d => d && d.includes('中文')), 'Chinese text reached the shell: ' + JSON.stringify(data))
    assert.ok(!data.some(d => d === 'zhongwen'), 'draft itself not sent')
    assert.equal((await imeInfo(p)).present, false)
    await noErrors()
  })

  await report('Q7-IME6 two consecutive commits keep one send per composition', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await imeSet('hao'); await waitPreedit('hao', p); await imeCommit('echo Q7IME6A'); await sleep(120); await press('Enter')
    await waitOut('Q7IME6A', p)
    await imeSet('hao'); await waitPreedit('hao', p); await imeCommit('echo Q7IME6O'); await sleep(120); await press('K'); await press('Enter')
    await waitOut('Q7IME6OK', p)
    const data = await inputData()
    assert.equal(data.filter(d => d && d.includes('Q7IME6A')).length, 1, 'first commit sent once: ' + JSON.stringify(data))
    assert.equal(data.filter(d => d && d.includes('Q7IME6O')).length, 1, 'second commit sent once: ' + JSON.stringify(data))
    assert.ok(!data.some(d => d === 'hao'), 'draft never sent: ' + JSON.stringify(data))
    assert.equal((await h.linesOf(p)).filter(line => line.trim() === 'Q7IME6A').length, 1, 'first output once')
    await noErrors()
  })

  await report('Q7-WIDE wide characters and Emoji echo intact', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    const text = 'Q7WIDEOK_中文_全角ＡＢＣ_😀_🇨🇳_👩🏽‍💻_❤️_1️⃣'
    await page.keyboard.insertText('echo ' + text)
    await sleep(120); await press('Enter')
    await until(async () => (await h.linesOf(p)).some(line => line.includes('Q7WIDEOK_中文')), 'wide output rendered')
    const lines = await h.linesOf(p)
    const out = lines.find(line => line.includes('Q7WIDEOK_中文'))
    assert.ok(out, 'wide output line exists')
    assert.ok(out.includes(text), 'wide text echoed intact: ' + JSON.stringify(out))
    assert.ok(!out.includes('\uFFFD') && !out.includes('�'), 'no replacement character: ' + JSON.stringify(out))
    await noErrors()
  })

  await report('Q7-VIM Vim insert mode round-trips Chinese and Emoji', async () => {
    const p = activePane()
    await runCmd('rm -f /tmp/q7-vim.txt; vim -u NONE -N -n /tmp/q7-vim.txt', p)
    await until(async () => (await h.linesOf(p)).some(line => line.includes('q7-vim.txt')), 'vim opens the file', 10000)
    await sleep(250)
    await press('i'); await sleep(120)
    await page.keyboard.insertText('A中😀B'); await sleep(250)
    await press('Escape'); await sleep(200)
    await page.keyboard.type(':wq', { delay: 25 }); await press('Enter'); await sleep(350)
    await waitMark('Q7VIMOK', p, 1000).catch(() => {})
    await runCmd(echoCmd('Q7VIMOK'), p); await waitMark('Q7VIMOK', p)
    await runCmd('xxd -p /tmp/q7-vim.txt', p); await sleep(300)
    const lines = await h.linesOf(p)
    const hex = lines.filter(line => /^[0-9a-f]+$/.test(line)).join('')
    assert.ok(hex.startsWith('41e4b8adf09f9880420a'), 'vim file bytes are UTF-8 A中😀B newline: ' + hex)
    await noErrors()
  })

  await report('Q7-TOP top renders and q returns to a usable shell', async () => {
    const p = activePane()
    await runCmd('top -d 1', p)
    await until(async () => { const lines = await h.linesOf(p); return lines.some(line => /PID|%Cpu|Mem:/.test(line)) }, 'top appears', 8000)
    const topText = (await h.linesOf(p)).slice(-8).join(' | ')
    metrics.topSample = topText.slice(0, 300)
    await sleep(1200)
    await press('q'); await sleep(500)
    await runCmd(echoCmd('Q7TOPOK'), p); await waitMark('Q7TOPOK', p)
    await noErrors()
  })

  await report('Q7-HTOP htop renders and q returns to a usable shell', async () => {
    const p = activePane()
    await runCmd('htop -d 10', p)
    await until(async () => { const lines = await h.linesOf(p); return lines.some(line => /PID|CPU|Memory/.test(line)) }, 'htop appears', 10000)
    metrics.htopSample = (await h.linesOf(p)).slice(-8).join(' | ').slice(0, 300)
    await sleep(1000)
    await press('q'); await sleep(600)
    await runCmd(echoCmd('Q7HTOPOK'), p); await waitMark('Q7HTOPOK', p)
    await noErrors()
  })

  await report('Q7-TMUX tmux runs, survives resize, accepts input and detaches cleanly', async () => {
    const p = activePane()
    // A server left behind by an interrupted run would make new-session fail with
    // 'duplicate session' and silently turn every later check into plain-shell input.
    await runCmd('tmux kill-server 2>/dev/null; true', p); await sleep(300)
    await runCmd('tmux new-session -s q7', p)
    await until(async () => (await h.linesOf(p)).some(line => /\[q7\]/.test(line)), 'tmux session q7 bar appears', 8000)
    await sleep(350)
    await page.keyboard.insertText("echo 中文Q7TMUXO'K'"); await sleep(200); await press('Enter')
    await waitOut('中文Q7TMUXOK', p, 8000)
    const readTmuxSize = async () => {
      await runCmd("tmux display-message -p 'TMUXSIZE=#{pane_width}x#{pane_height}'", p); await sleep(450)
      const hits = (await h.linesOf(p)).filter(line => line.startsWith('TMUXSIZE='))
      return hits.length ? hits[hits.length - 1].slice(9) : null
    }
    const waitTmuxSize = async (prev, timeout = 8000) => {
      const deadline = Date.now() + timeout; let last = null
      for (;;) { last = await readTmuxSize(); if (last && last !== prev) return last; if (Date.now() >= deadline) return last; await sleep(200) }
    }
    metrics.tmuxSize = await readTmuxSize()
    assert.ok(/^\d+x\d+$/.test(metrics.tmuxSize || ''), 'tmux reports its pane size: ' + JSON.stringify((await h.linesOf(p)).slice(-8)))
    const [tw, th] = metrics.tmuxSize.split('x').map(Number)
    const beforeTerm = (await h.openTerminals())[0]
    assert.ok(tw > 20 && th > 5 && tw <= beforeTerm.cols && th <= beforeTerm.rows, 'tmux pane fits inside the PTY: ' + metrics.tmuxSize + ' vs ' + beforeTerm.cols + 'x' + beforeTerm.rows)
    await page.setViewportSize({ width: 1180, height: 800 })
    await until(async () => { const t = (await h.openTerminals())[0]; return t && (t.cols !== beforeTerm.cols || t.rows !== beforeTerm.rows) }, 'PTY resized with the window', 8000)
    metrics.tmuxSizeAfter = await waitTmuxSize(metrics.tmuxSize, 9000)
    await sleep(500)
    const afterTerm = (await h.openTerminals())[0]
    metrics.tmuxPty = { before: { cols: beforeTerm.cols, rows: beforeTerm.rows }, after: { cols: afterTerm.cols, rows: afterTerm.rows } }
    await page.setViewportSize({ width: 1600, height: 1000 })
    await until(async () => { const t = (await h.openTerminals())[0]; return t && t.cols === beforeTerm.cols && t.rows === beforeTerm.rows }, 'PTY geometry restored', 8000)
    await sleep(500)
    assert.ok(afterTerm.cols !== beforeTerm.cols || afterTerm.rows !== beforeTerm.rows, 'PTY geometry followed the smaller window: ' + JSON.stringify(metrics.tmuxPty))
    assert.ok(metrics.tmuxSizeAfter !== metrics.tmuxSize, 'tmux reflowed after window resize: ' + metrics.tmuxSize + ' -> ' + metrics.tmuxSizeAfter)
    await press('Control+b'); await sleep(120); await press('d'); await sleep(600)
    await runCmd(echoCmd('Q7TMUXDONE'), p); await waitMark('Q7TMUXDONE', p, 6000)
    await runCmd('tmux has-session -t q7 2>/dev/null; echo q7detached=$?', p); await sleep(300)
    const after = await h.linesOf(p)
    assert.ok(after.some(line => line.includes('q7detached=0')), 'session survives detach: ' + JSON.stringify(after.slice(-4)))
    await runCmd('tmux kill-session -t q7', p); await sleep(250)
    await noErrors()
  })

  await report('Q7-FAST 40000 lines render, then input, Ctrl+C cancellation and new input work', async () => {
    const p = activePane()
    let started = Date.now()
    await runCmd("seq 1 40000; echo Q7FASTO'K'", p)
    await waitMark('Q7FASTOK', p, 40000)
    metrics.fastMs = Date.now() - started
    const lines = await h.linesOf(p)
    assert.ok(lines.some(line => line.trim() === '40000'), 'last seq line rendered near the tail')
    assert.ok(lines.some(line => line.trim() === 'Q7FASTOK'), 'marker rendered after 40000 lines')
    await mark('Q7AFTERFAST', p, 6000)
    await runCmd('while :; do echo Q7FLOOD; sleep 0.01; done', p)
    await until(async () => (await h.linesOf(p)).some(line => line.trim() === 'Q7FLOOD'), 'flood output begins', 6000)
    const stillTyping = await page.keyboard.type('echo ', { delay: 12 })
    await sleep(150)
    await press('Control+c'); await sleep(350)
    await press('Control+c'); await sleep(200)
    await mark('Q7AFTERFLOOD', p, 10000)
    assert.equal(await page.locator('.sd-pane').count(), 1, 'still a single pane after load')
    await noErrors()
  })

  await report('Q7-REFLOW viewport resize reflows history with wide characters and restores', async () => {
    const p = activePane()
    await focus(p); await clearInputs()
    await runText("echo 中文😀_Q7REFLOW_BEFO'RE'", p); await waitMark('Q7REFLOW_BEFORE', p)
    const t0 = (await h.openTerminals())[0]
    await page.setViewportSize({ width: 1120, height: 720 })
    await until(async () => { const t = await h.openTerminals(); const r = await page.evaluate(() => window.__q7.resizes.length); return t[0] && (t[0].cols !== t0.cols || t[0].rows !== t0.rows) && r > 0 }, 'resize request applied to PTY', 8000)
    await sleep(600)
    const mid = (await h.openTerminals())[0]
    metrics.resize = { before: { cols: t0.cols, rows: t0.rows }, after: { cols: mid.cols, rows: mid.rows }, requests: await page.evaluate(() => window.__q7.resizes.slice()) }
    await mark('Q7REFLOWDONE', p, 6000)
    const text = await h.screenText(p)
    assert.ok(text.includes('中文😀_Q7REFLOW_BEFORE'), 'wide history survives reflow: ' + JSON.stringify(text.slice(-400)))
    assert.ok(!text.includes('�'), 'no replacement character after reflow')
    await page.setViewportSize({ width: 1600, height: 1000 })
    await until(async () => { const t = await h.openTerminals(); return t[0] && t[0].cols === t0.cols && t[0].rows === t0.rows }, 'original PTY size restored', 8000)
    await sleep(500)
    const restored = (await h.openTerminals())[0]
    assert.equal(restored.cols, t0.cols); assert.equal(restored.rows, t0.rows)
    await mark('Q7REFLOWRESTORED', p, 6000)
    await noErrors()
  })

  const N = Math.max(100, Number(env.SD07_LATENCY_N || 0) || 100)
  const LIMIT = Number(env.SD07_LATENCY_LIMIT || 30)

  const setEncoding = async enc => {
    await page.getByRole('button', { name: '选项中心', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '选项中心' })
    await dialog.waitFor({ state: 'visible' })
    await dialog.locator('#sd-tab-terminal').click()
    await dialog.locator('[id="sd-control-terminal.encoding"]').selectOption(enc)
    await dialog.getByRole('button', { name: '应用并保存' }).click()
    await until(async () => (await dialog.locator('.sd-modal-message').innerText().catch(() => '')).includes('已保存并提交'), 'encoding setting saved', 10000)
    await dialog.getByRole('button', { name: '关闭选项中心' }).click()
    await until(async () => (await page.getByRole('dialog', { name: '选项中心' }).count()) === 0, 'settings dialog closed', 5000)
    await sleep(250)
  }
  const reconnectTab = async () => {
    await h.tabRows.first().click({ button: 'right' })
    const menu = page.locator('.sd-tab-menu[role="menu"]')
    await menu.waitFor({ state: 'visible', timeout: 5000 })
    await menu.locator('[data-menu-action="reconnect"]').click()
  }
  const readHexFrom = async (p, marker) => {
    const lines = await h.linesOf(p)
    const idx = lines.lastIndexOf(marker)
    if (idx < 0) return ''
    const out = []
    for (let i = idx - 1; i >= 0; i--) { const l = lines[i].trim(); if (/^[0-9a-f]+$/.test(l)) out.unshift(l); else break }
    return out.join('')
  }
  const measureInput = async (label, p, n, interrupt = true) => {
    await focus(p)
    if (interrupt) { await page.keyboard.press('Control+c'); await sleep(180) }
    await page.evaluate(() => { window.__q7.keys.length = 0; window.__q7.sends.length = 0 })
    await sleep(80)
    const text = Array.from({ length: n }, (_, i) => 'abcdefghijklmnopqrstuvwxyz'[i % 26]).join('')
    const started = performance.now()
    await page.keyboard.type(text, { delay: 35 })
    const waited = await until(async () => (await page.evaluate(() => window.__q7.sends.length)) >= n, label + ' input sends', 30000).then(() => true).catch(() => false)
    const elapsed = +(performance.now() - started).toFixed(1)
    const sample = await page.evaluate(() => ({ keys: window.__q7.keys.slice(), sends: window.__q7.sends.slice() }))
    await page.keyboard.press('Control+c'); await sleep(150)
    const paired = Math.min(n, sample.keys.length, sample.sends.length)
    const pairs = []; let timeouts = 0
    for (let i = 0; i < paired; i++) { const d = +(sample.sends[i] - sample.keys[i]).toFixed(2); if (d > 1000) timeouts += 1; else pairs.push(d) }
    pairs.sort((a, b) => a - b)
    const stats = { samples: pairs.length, timeouts, failures: Math.max(0, n - paired) + Math.max(0, sample.sends.length - sample.keys.length), p50Ms: pairs.length ? +percentile(pairs, 0.5).toFixed(2) : null, p95Ms: pairs.length ? +percentile(pairs, 0.95).toFixed(2) : null, maxMs: pairs.length ? pairs[pairs.length - 1] : null, limitMs: LIMIT, wallMs: elapsed, keysCaptured: sample.keys.length, sendsObserved: sample.sends.length, partsMs: pairs.map(v => +v.toFixed(2)) }
    metrics.inputLatency[label] = stats
    assert.ok(waited, label + ': all input sends observed ' + JSON.stringify({ ...stats, partsMs: undefined }))
    assert.equal(sample.keys.length, n, label + ': key events captured ' + sample.keys.length + '/' + n)
    assert.equal(sample.sends.length, n, label + ': input requests sent ' + sample.sends.length + '/' + n)
    assert.equal(timeouts, 0, label + ': timed-out inputs ' + timeouts)
    assert.ok(stats.p95Ms <= LIMIT, label + ': input P95 ' + stats.p95Ms + 'ms exceeds ' + LIMIT + 'ms')
    return stats
  }

  await report('Q7-LATENCY-IDLE keyboard to local input request P50/P95/' + N + ' samples', async () => {
    const stats = await measureInput('idleShell', activePane(), N)
    console.log('  latency idle P50=' + stats.p50Ms + 'ms P95=' + stats.p95Ms + 'ms max=' + stats.maxMs + 'ms')
    await mark('Q7LATENCYIDLE', activePane())
    await noErrors()
  })

  await report('Q7-GB18030 UTF-8 and GB18030 input/output round-trip across reconnect', async () => {
    const p = activePane()
    const before = (await h.openTerminals())[0]
    await setEncoding('gb18030')
    await reconnectTab()
    await until(async () => { const t = await h.openTerminals(); return t.length === 1 && t[0].encoding === 'gb18030' && t[0].terminalId !== before.terminalId }, 'gb18030 terminal reconnected', 30000)
    await sleep(900)
    const termGB = (await h.openTerminals())[0]
    assert.equal(termGB.encoding, 'gb18030', 'terminal encoding metadata')
    await focus(p)
    await mark('Q7GBREADY', p, 20000)
    await runCmd('rm -f /tmp/q7-gb-input.bin; cat > /tmp/q7-gb-input.bin', p)
    await sleep(400)
    await page.keyboard.insertText('中文GB')
    await sleep(250)
    // Canonical tty: the first ^D flushes the pending line to cat, the second sends EOF.
    await press('Control+d'); await sleep(250); await press('Control+d'); await sleep(400)
    await runCmd("xxd -p /tmp/q7-gb-input.bin; echo Q7GBINHE'X'", p)
    await waitMark('Q7GBINHEX', p)
    const inHex = await readHexFrom(p, 'Q7GBINHEX')
    metrics.gb18030 = { terminalId: termGB.terminalId, encoding: termGB.encoding, inputHex: inHex, expectedInputHex: 'd6d0cec44742', inputDecoded: inHex }
    assert.equal(inHex, 'd6d0cec44742', 'typed Chinese and ASCII reached the remote file as GB18030 bytes: ' + inHex)
    const gbBytes = iconv.encode('中文😀GB', 'gb18030')
    const octal = Array.from(gbBytes).map(b => String.fromCharCode(92) + b.toString(8).padStart(3, '0')).join('')
    metrics.gb18030.inputNodeDecoded = iconv.decode(Buffer.from(inHex, 'hex'), 'gb18030')
    assert.equal(metrics.gb18030.inputNodeDecoded, '中文GB', 'bytes decode as GB18030 back to the typed text')
    metrics.gb18030.outputBytes = gbBytes.toString('hex')
    await runCmd("printf '" + octal + "\\n'", p)
    await until(async () => (await h.linesOf(p)).some(line => line.includes('中文😀GB')), 'GB18030 output decoded and rendered', 8000)
    const outLine = (await h.linesOf(p)).find(line => line.includes('中文😀GB'))
    assert.ok(outLine && outLine.includes('中文😀GB'), 'GB18030 bytes appeared as Chinese and Emoji: ' + JSON.stringify(outLine))
    await mark('Q7GBOUT', p)
    await setEncoding('utf-8')
    await reconnectTab()
    await until(async () => { const t = await h.openTerminals(); return t.length === 1 && t[0].encoding === 'utf-8' && t[0].terminalId !== termGB.terminalId }, 'utf-8 terminal reconnected', 30000)
    await sleep(900)
    await focus(p)
    await runText("echo 已恢复UTF8_Q7UTF8BA'CK'", p)
    await waitMark('Q7UTF8BACK', p, 15000)
    assert.equal((await h.openTerminals())[0].encoding, 'utf-8')
    await noErrors()
  })

  await report('Q7-DISCONNECT real sshd drop keeps screen, inline reconnect restores a working shell', async () => {
    const p = activePane()
    await mark('Q7DROPBEFORE', p)
    const old = (await h.openTerminals())[0]
    execFileSync('docker', ['exec', container, 'pkill', '-f', 'sshd-session: root@pts'], { encoding: 'utf8' })
    await until(async () => (await h.openTerminals()).length === 0, 'server-side drop observed by the host', 20000)
    await sleep(700)
    const tail = (await h.linesOf(p).catch(() => [])).join('\n')
    metrics.disconnect = { oldTerminalId: old.terminalId, tabStatus: await h.tabRows.first().getAttribute('data-tab-status').catch(() => null), tailBefore: tail.slice(-260) }
    assert.ok(tail.includes('Q7DROPBEFORE'), 'scrollback retained after the drop: ' + JSON.stringify(tail.slice(-300)))
    const inline = p.getByRole('button', { name: '重新连接' })
    await sleep(500)
    const inlineCount = await inline.count()
    metrics.disconnect.inlineReconnectButton = inlineCount
    if (inlineCount) await inline.first().click()
    else await reconnectTab()
    await until(async () => { const t = await h.openTerminals(); return t.length === 1 && t[0].state === 'open' && t[0].terminalId !== old.terminalId }, 'a new terminal after reconnect', 30000)
    await sleep(1000)
    await focus(p)
    await mark('Q7RECONNECT', p, 20000)
    await mark('Q7AFTERRECONNECT', p, 20000)
    metrics.disconnect.newTerminalId = (await h.openTerminals())[0].terminalId
    await noErrors()
  })

  await report('Q7-MULTI 10 sessions with one 4-pane streaming layout stays responsive', async () => {
    const connectStart = Date.now()
    while ((await h.openTerminals()).length < 10) { await h.connectViaQuick(); await sleep(120) }
    await until(async () => (await h.tabRows.count()) === 10, 'ten session tabs', 15000)
    metrics.multi = { connectNineMs: Date.now() - connectStart, sessions: await h.sessionCount(), tabs: await h.tabRows.count(), terminalsBeforeSplit: (await h.openTerminals()).length }
    await sleep(600)
    const clickSplit = async action => {
      const inActive = activePane().locator('[data-pane-action="' + action + '"]')
      if (await inActive.count()) await inActive.first().click()
      else await page.locator('[data-pane-action="' + action + '"]:visible').first().click()
    }
    const start9 = (await h.openTerminals()).length
    await clickSplit('split-right'); await until(async () => (await h.paneEls.count()) === 2 && (await h.openTerminals()).length === start9 + 1, 'second pane opens a terminal', 20000)
    await clickSplit('split-down'); await until(async () => (await h.paneEls.count()) === 3 && (await h.openTerminals()).length === start9 + 2, 'third pane opens a terminal', 20000)
    await clickSplit('split-down'); await until(async () => (await h.paneEls.count()) === 4 && (await h.openTerminals()).length === start9 + 3, 'fourth pane opens a terminal', 20000)
    await until(async () => { for (let i = 0; i < 4; i++) { const lines = await h.linesOf(h.paneEls.nth(i)); if (!lines.some(l => l.includes('#'))) return false } return true }, 'four shells show prompts', 30000)
    await sleep(700)
    const panes = i => h.paneEls.nth(i)
    for (let i = 0; i < 4; i++) await runCmd('while :; do echo Q7S' + i + 'X; sleep 0.02; done', panes(i))
    await until(async () => { for (let i = 0; i < 4; i++) { if (!(await h.linesOf(panes(i))).some(l => l.trim() === 'Q7S' + i + 'X')) return false } return true }, 'all four panes stream output', 15000)
    const seqOf = async () => Object.fromEntries((await h.openTerminals()).map(t => [t.terminalId, Number(t.seq) || 0]))
    const seq0 = await seqOf(); await sleep(1500); const seq1 = await seqOf()
    const seqDelta = {}; for (const [id, v] of Object.entries(seq0)) seqDelta[id] = (seq1[id] || 0) - v
    const grew = Object.values(seqDelta).filter(v => v > 0).length
    metrics.multi.seqDeltaPer1_5s = seqDelta
    metrics.multi.streamingTerminals = grew
    metrics.multi.panes = await h.paneEls.count()
    metrics.multi.terminals = (await h.openTerminals()).length
    metrics.multi.sessionsDuringLoad = await h.sessionCount()
    metrics.multi.tabsDuringLoad = await h.tabRows.count()
    assert.equal(metrics.multi.panes, 4, 'four split panes in the active tab')
    assert.equal(metrics.multi.tabsDuringLoad, 10, 'ten session tabs remain')
    assert.ok(metrics.multi.terminals >= 13, 'ten base shells plus three extra split shells: ' + metrics.multi.terminals)
    assert.ok(grew >= 4, 'four streaming panes keep producing output (seq grew): ' + JSON.stringify(seqDelta))
    const loadStats = await measureInput('fourPaneFlood', panes(0), N, false)
    console.log('  latency under 4-pane flood P50=' + loadStats.p50Ms + 'ms P95=' + loadStats.p95Ms + 'ms max=' + loadStats.maxMs + 'ms')
    const switchMs = []
    for (let k = 1; k <= 6; k++) { const idx = k % 4; const t0 = performance.now(); await focus(panes(idx)); await until(async () => (await panes(idx).getAttribute('data-focused')) === 'true', 'pane ' + idx + ' focused', 3000); switchMs.push(+(performance.now() - t0).toFixed(2)) }
    metrics.multi.paneSwitchMs = switchMs
    metrics.multi.focusedPane = await activePane().getAttribute('data-pane-id')
    let okPanes = 0
    for (let i = 0; i < 4; i++) { await focus(panes(i)); await press('Control+c'); await sleep(200); await press('Control+c'); await sleep(120); await mark('Q7S' + i + 'OK', panes(i), 12000); okPanes += 1 }
    metrics.multi.panesAcceptingInputAfterFlood = okPanes
    assert.equal(okPanes, 4, 'all four panes accepted input again after Ctrl+C')
    await mark('Q7INPUTOK', panes(0), 12000)
    await noErrors()
  })

  const soakMinutes = Number(env.SD07_SOAK_MINUTES || 0)
  if (soakMinutes > 0) {
    await report('Q7-SOAK ' + soakMinutes + ' minute stability under 10 sessions and a flooding pane', async () => {
      const p = activePane()
      await focus(p)
      await runCmd('while :; do echo Q7SOAKX; sleep 0.05; done', p, 2)
      await sleep(600)
      const intervalMs = Math.min(60000, Math.max(500, Math.round(soakMinutes * 60000 / 12)))
      const started = Date.now(); const endAt = started + soakMinutes * 60000
      let lastCpu = process.cpuUsage(); let lastMs = Date.now()
      await h.cdp.send('Performance.enable').catch(() => {})
      const rendererHeap = async () => { try { const m = await h.cdp.send('Performance.getMetrics'); return +(((m.metrics.find(x => x.name === 'JSHeapUsedSize') || {}).value || 0) / 1048576).toFixed(1) } catch { return null } }
      while (Date.now() < endAt) {
        await sleep(Math.min(intervalMs, Math.max(0, endAt - Date.now())))
        const nowMs = Date.now(); const cpu = process.cpuUsage(lastCpu); const cpuPercent = +((cpu.user + cpu.system) / 1000 / Math.max(1, nowMs - lastMs) * 100).toFixed(1); lastCpu = process.cpuUsage(); lastMs = nowMs
        const mem = process.memoryUsage(); const terms = await h.openTerminals(); const seqTotal = terms.reduce((n, t) => n + (Number(t.seq) || 0), 0)
        let probeP95Ms = null; let probePairs = 0
        try {
          await page.evaluate(() => { window.__q7.keys.length = 0; window.__q7.sends.length = 0 })
          await page.keyboard.type('soakprobe', { delay: 25 }); await sleep(450)
          const s = await page.evaluate(() => ({ keys: window.__q7.keys.slice(), sends: window.__q7.sends.slice() }))
          const pairs = []; for (let i = 0; i < Math.min(8, s.keys.length, s.sends.length); i++) pairs.push(+(s.sends[i] - s.keys[i]).toFixed(2))
          pairs.sort((a, b) => a - b); probePairs = pairs.length; probeP95Ms = pairs.length ? percentile(pairs, 0.95) : null
        } catch (error) { probeP95Ms = 'probe-error: ' + (error && error.message || error) }
        soak.push({ at: new Date(nowMs).toISOString(), elapsedSec: +((nowMs - started) / 1000).toFixed(1), rssMiB: +(mem.rss / 1048576).toFixed(1), heapUsedMiB: +(mem.heapUsed / 1048576).toFixed(1), nodeCpuPercent: cpuPercent, terminals: terms.length, sessions: await h.sessionCount(), seqTotal, activeHandles: process._getActiveHandles().length, activeRequests: process._getActiveRequests().length, rendererHeapMiB: await rendererHeap(), probeSamples: probePairs, probeP95Ms, pageErrors: h.pageErrors.length })
        console.log('  soak t=' + ((nowMs - started) / 1000).toFixed(0) + 's rss=' + (mem.rss / 1048576).toFixed(1) + 'MiB cpu=' + cpuPercent + '% probeP95=' + probeP95Ms + 'ms')
      }
      await page.keyboard.press('Control+c'); await sleep(250); await page.keyboard.press('Control+c'); await sleep(150)
      await mark('Q7SOAKEND', p, 15000)
      assert.equal(h.pageErrors.length, 0, 'no page errors during soak')
      assert.ok(soak.length >= 2, 'soak produced samples: ' + soak.length)
      metrics.soak = { minutesRequested: soakMinutes, intervalMs, samples: soak.length }
      await noErrors()
    })
  }

} catch (error) {
  failed += 1
  console.error('FATAL stage07-quality harness error: ' + (error && error.stack || error))
  try { checks.push({ name: 'Q7-HARNESS', ok: false, ms: 0, context: await contextOf({ error: String(error && error.message || error) }) }) } catch {}
} finally {
  const passed = checks.filter(c => c.ok).length
  const failedCount = checks.filter(c => !c.ok).length
  const evidence = { schema: 1, generatedAt: new Date().toISOString(), meta, metrics, checks, soak, totals: { checks: checks.length, passed, failed: failedCount, inputLatencySamples: Object.fromEntries(Object.entries(metrics.inputLatency || {}).map(([k, v]) => [k, v.samples])) } }
  const reportPath = env.SD07_REPORT || '.tmp-stage07-quality/report.json'
  try {
    const { resolve, dirname } = await import('node:path')
    const out = resolve(reportPath)
    fs.mkdirSync(dirname(out), { recursive: true })
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2))
    console.log('REPORT ' + out)
  } catch (error) { failed += 1; console.error('Cannot write evidence report: ' + error) }
  console.log('SUMMARY ' + passed + ' passed, ' + failedCount + ' failed, evidence at ' + reportPath)
  try { await h.close() } catch (error) { console.error('close error: ' + error) }
  process.exit(failedCount || failed ? 1 : 0)
}
