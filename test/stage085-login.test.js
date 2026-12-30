import test from 'node:test'
import assert from 'node:assert/strict'
import { COMMANDS_KEY, RETURN_KEY, DEFAULT_COMMANDS, loadCommands, saveCommands, loginChoices, readAppendReturn, saveAppendReturn, watchCommands, loginPayload, runLoginOnce } from '../src/client/login-command.js'
import { terminalWriter } from '../src/client/terminal-view.js'

function browser() {
  const win = new EventTarget(), values = new Map()
  win.localStorage = { getItem:key => values.get(key) ?? null, setItem:(key,value) => values.set(key,value) }
  return { win, values }
}
const cmd = {id:'fixture-login', name:'初始化', command:'cd /srv'}
const cr = String.fromCharCode(13), lf = String.fromCharCode(10)
const args = (win, overrides = {}) => ({ state:{}, sessionId:'s1', paneId:'primary', commandId:cmd.id, write:async()=>true, isCurrent:()=>true, win, ...overrides })

test('08.5 old quick commands gain stable IDs before host references are offered; labels never stand in for IDs', () => {
  const {win,values} = browser()
  values.set(COMMANDS_KEY, JSON.stringify([{name:'same',command:'one'}, {name:'same',command:'two'}]))
  const first = loadCommands(win)
  assert.notEqual(first[0].id, first[1].id)
  assert.deepEqual(loadCommands(win), first)
  const second = browser(); second.values.set(COMMANDS_KEY, values.get(COMMANDS_KEY))
  assert.deepEqual(loadCommands(second.win), first)
  assert.deepEqual(loginChoices(win), first.map(({id,name})=>({id,name})))
  assert.equal(JSON.stringify(loginChoices(win)).includes('command'),false)
  saveCommands([first[1]],win)
  assert.equal(loadCommands(win)[0].id,first[1].id)
  saveCommands([{name:'same', command:'one'}],win)
  assert.notEqual(loadCommands(win)[0].id,first[0].id)
})

test('08.5 defaults have stable IDs, deletion persists, malformed libraries fail closed', () => {
  const {win,values} = browser()
  assert.deepEqual(loadCommands(win),DEFAULT_COMMANDS)
  saveCommands([],win)
  assert.deepEqual(loginChoices(win),[])
  values.set(COMMANDS_KEY,'broken')
  assert.deepEqual(loadCommands(win),[])
  assert.throws(()=>loadCommands(win,true))
  values.set(COMMANDS_KEY,JSON.stringify([{...cmd,id:{}},{...cmd,id:'duplicate'},{...cmd,id:'duplicate'}]))
  const rows=loadCommands(win)
  assert.equal(new Set(rows.map(c=>c.id)).size,3)
  assert.ok(rows.every(c=>typeof c.id==='string'))
  values.set(COMMANDS_KEY,JSON.stringify([{name:'legacy',command:'cd /srv'}]))
  win.localStorage.setItem=()=>{throw Error('unavailable')}
  assert.throws(()=>loadCommands(win,true))
})

test('08.5 per-line returns preserve CRLF/multiline content and omit only the final enter when disabled', () => {
  assert.equal(loginPayload('cd /srv'+lf+'pwd',true),'cd /srv'+cr+'pwd'+cr)
  assert.equal(loginPayload('cd /srv'+cr+lf+'pwd',false),'cd /srv'+cr+'pwd')
  assert.equal(loginPayload('pwd'+lf,true),'pwd'+cr)
  assert.equal(loginPayload('pwd'+lf,false),'pwd')
  for(const bad of ['', '   ', String.fromCharCode(27)+'[2J','a'.repeat(2001)]) assert.equal(loginPayload(bad,true),null)
  const {win}=browser()
  assert.equal(readAppendReturn(win),true)
  saveAppendReturn(false,win)
  assert.equal(readAppendReturn(win),false)
})

test('08.5 command and return changes notify this page and other windows; detach removes listeners', () => {
  const {win}=browser(); let calls=0
  const off=watchCommands(()=>calls++,win)
  saveCommands([cmd],win);saveAppendReturn(false,win)
  assert.equal(calls,2)
  const e=new Event('storage');Object.defineProperty(e,'key',{value:COMMANDS_KEY});win.dispatchEvent(e)
  assert.equal(calls,3)
  const unrelated=new Event('storage');Object.defineProperty(unrelated,'key',{value:'other'});win.dispatchEvent(unrelated)
  assert.equal(calls,3)
  off();saveAppendReturn(true,win);win.dispatchEvent(e)
  assert.equal(calls,3)
})

test('08.5 login targets the nominated pane once per SSH session, not output/remount/split; reconnect can send again', async () => {
  const {win}=browser();saveCommands([cmd],win)
  const state={}, sent=[]
  const a=args(win,{state,loginPaneId:'left',paneId:'right',write:async data=>{sent.push(data);return true}})
  assert.equal(await runLoginOnce(a),false)
  assert.deepEqual(state,{})
  assert.equal(await runLoginOnce({...a,paneId:'left'}),true)
  assert.equal(await runLoginOnce({...a,paneId:'left'}),false)
  assert.equal(await runLoginOnce({...a,paneId:'left',sessionId:'s2'}),true)
  assert.deepEqual(sent,['cd /srv'+cr,'cd /srv'+cr])
})

test('08.5 missing/deleted command warns without body or fallback, including a new command with the same name', async () => {
  const {win}=browser();saveCommands([{...cmd,id:'different'}],win)
  const warnings=[]
  assert.equal(await runLoginOnce(args(win,{write:assert.fail,notify:message=>warnings.push(message)})),false)
  assert.equal(warnings.length,1)
  assert.ok(!warnings[0].includes('cd /srv'))
  saveCommands([],win)
  assert.equal(await runLoginOnce(args(win,{write:assert.fail})),false)
})

test('08.5 queued login rechecks command deletion and transport ownership immediately before sending', async () => {
  for(const change of ['delete','replace','return','connection']) {
    const {win}=browser();saveCommands([cmd],win)
    const gate=Promise.withResolvers(), sent=[];let current=true
    const write=terminalWriter(async(_,req)=>{sent.push(req.body.data);await gate.promise},'t',()=>current,assert.fail)
    const first=write('preceding');await Promise.resolve()
    const state={}
    const pending=runLoginOnce(args(win,{state,write,isCurrent:()=>current}))
    if(change==='delete')saveCommands([],win)
    if(change==='replace')saveCommands([{...cmd,command:'different'}],win)
    if(change==='return')saveAppendReturn(false,win)
    if(change==='connection')current=false
    gate.resolve();await first
    assert.equal(await pending,false,change)
    assert.deepEqual(sent,['preceding'],change)
    assert.equal(await runLoginOnce(args(win,{state,write})),false,change)
  }
})

test('08.5 failed or uncertain login delivery is never replayed; disabled/missing host settings send nothing', async () => {
  const {win}=browser();saveCommands([cmd],win)
  const state={},warnings=[];let count=0
  const a=args(win,{state,write:async()=>{count++;throw Error('lost reply')},notify:m=>warnings.push(m)})
  assert.equal(await runLoginOnce(a),false)
  assert.equal(await runLoginOnce(a),false)
  assert.equal(count,1);assert.equal(warnings.length,1)
  assert.equal(await runLoginOnce(args(win,{commandId:null,write:assert.fail})),false)
  assert.equal(await runLoginOnce(args(win,{isCurrent:()=>false,write:assert.fail})),false)
})
