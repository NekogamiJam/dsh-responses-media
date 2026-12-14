import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ReplayLedger, limits } from '../replay.js'
import { decodePlan } from '../media.js'
const audio = size => ({ clip: { size, frames: [], audio: Buffer.alloc(size) } })
const admit = (ledger, entries) => ledger.commit(ledger.begin(new Set(entries.map(([key]) => key))), new Map(entries))

test('bounded snapshots, stable resident priority, exact bytes, expiry and stale completion', () => {
  const ledger = new ReplayLedger()
  const entry = audio(limits.bytes)
  admit(ledger, [['a', entry], ['b', audio(1)]])
  assert.deepEqual([...ledger.records.keys()], ['a'])
  const held = ledger.records.get('a')
  entry.clip.audio[0] = 2
  assert.equal(held.clip.audio[0], 0)
  admit(ledger, [['b', audio(1)], ['a', audio(limits.bytes)]])
  assert.equal(ledger.records.get('a'), held)
  const stale = ledger.begin(new Set(['a']))
  ledger.expires = Date.now() - 1
  ledger.begin(new Set(['a']))
  ledger.commit(stale, new Map([['a', entry]]))
  assert.equal(ledger.records.size, 0)
  admit(ledger, [['big', audio(limits.bytes + 1)]])
  assert.equal(ledger.bytes, 0)
})

test('32 records and 32 frames are independent limits; no partial selection', () => {
  const ledger = new ReplayLedger()
  admit(ledger, Array.from({ length: 33 }, (_, n) => [n, audio(1)]))
  assert.equal(ledger.records.size, 32)
  const video = n => ({ clip: { size: n, frames: Array.from({ length: n }, (_, time) => ({ time, bytes: Buffer.from('x') })) } })
  admit(ledger, [['video', video(32)], ['extra', video(1)], ['audio', audio(1)]])
  assert.deepEqual([...ledger.records.keys()], ['video', 'audio'])
  ledger.clear()
})

test('64 MiB global eviction drops the least recently used session', () => {
  const entry = audio(limits.bytes)
  const ledgers = Array.from({ length: 9 }, () => new ReplayLedger())
  for (const l of ledgers.slice(0, 8)) admit(l, [['key', entry]])
  ledgers[0].touch()
  admit(ledgers[8], [['key', entry]])
  assert.equal(ledgers[1].bytes, 0)
  assert.equal(ledgers[0].bytes, limits.bytes)
  assert.equal(ledgers.reduce((n, l) => n + l.bytes, 0), limits.global)
  for (const l of ledgers) l.clear()
})

test('effective decode plans normalize EOF, path/ID and irrelevant frame args, not invalid ranges', () => {
  const meta = { duration: 2, hasAudio: true }
  assert.deepEqual(decodePlan(meta, { media_id: 'a', modalities: ['audio'] }),
    decodePlan(meta, { path: 'x', end_seconds: 300, fps: 1, max_edge: 1024, modalities: ['audio'] }))
  assert.throws(() => decodePlan(meta, { start_seconds: 2, modalities: ['audio'] }), /start_seconds/)
})
