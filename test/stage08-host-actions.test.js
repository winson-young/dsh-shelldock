import test from 'node:test'
import assert from 'node:assert/strict'
import { copyChain } from '../src/client/host-actions.js'
import { lifecycleMarks } from '../src/client/host-directory.js'

test('08.4 copy previews freeze the ordered active chain and reject broken routes', () => {
  const gateway = { id:'edge' }
  const host = { id:'db', options:{ jump:{ hostId:'edge' } } }
  assert.deepEqual(copyChain(host, [gateway, host]), [host, gateway])
  assert.equal(copyChain(host, [host]), null)
  assert.equal(copyChain(host, [host, { ...gateway, deletedAt:'then' }]), null)
  assert.equal(copyChain(host, [host, { ...gateway, options:{ jump:{hostId:'db'} } }]), null)
})

test('08.4 copies independent labels and preserves production guards on still-running shells after purge', () => {
  const marks = { edge:{env:'prod', tags:['team'], favorite:true}, db:{env:'test', tags:[], favorite:false} }
  const copy = lifecycleMarks(marks, 'clone', { copies:[{ sourceId:'edge', id:'a' }, { sourceId:'db', id:'b' }] })
  assert.deepEqual(copy.a, marks.edge)
  assert.notEqual(copy.a.tags, marks.edge.tags)
  assert.deepEqual(copy.b, marks.db)
  const after = lifecycleMarks(lifecycleMarks(copy, 'purge', {id:'edge'}), 'purge', {id:'db'})
  assert.deepEqual(after.edge, { env:'prod', favorite:false, tags:[] })
  assert.equal(after.db, undefined)
  assert.deepEqual(after.a, marks.edge)
})
