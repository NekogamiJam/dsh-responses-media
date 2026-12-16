import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaSession, sha } from '../attachments.js'
import { installTransport } from '../transport.js'

const baseURL = 'https://offline.invalid/v1'
const route = { provider: 'offline', model: 'synthetic', endpoint: sha(baseURL), audio: true, video: true }
const ffmpeg = createRequire(import.meta.url).resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe')
let dir, ref, bytes
before(async () => {
  dir = await mkdtemp(fileURLToPath(new URL('./replay-', import.meta.url)))
  const generate = (...args) => execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { windowsHide: true })
  const tone = 'sine=frequency=440:sample_rate=24000:duration=2'
  generate('-f', 'lavfi', '-i', tone, join(dir, 'tone.wav'))
  generate('-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2', '-f', 'lavfi', '-i', tone,
    '-c:v', 'mpeg4', '-c:a', 'aac', join(dir, 'clip.mp4'))
  bytes = await readFile(join(dir, 'tone.wav'))
  ref = { name: 'tone.wav', bytes: bytes.length, mediaType: 'audio/wav', attachmentId: `sha256:${sha(bytes)}` }
})
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

// Compare what reaches fetch, including the bytes, timestamps and placement of each block.
function prefix(previous, next) {
  assert.ok(next.length > previous.length)
  assert.equal(sha(JSON.stringify(next.slice(0, previous.length))), sha(JSON.stringify(previous)))
}
const blocks = (input, type) => input.flatMap(p => Array.isArray(p.content) ? p.content.filter(b => b.type === type) : [])
function noMedia(input) {
  assert.equal(blocks(input, 'input_audio').length, 0)
  assert.equal(blocks(input, 'input_image').length, 0)
}

function fixture(t) {
  const listeners = {}, messages = [], input = [], sent = [], disposers = []
  const signal = new AbortController().signal
  let pathAllowed = true
  const ctx = {
    on: (name, callback) => { listeners[name] = callback },
    effect: start => disposers.push(start()),
    agents: { get: () => ({ session: {} }) },
    get: key => ({ fs: { processPathFromHostPath: p => p,
      resolve: p => { if (!pathAllowed) throw new Error('Path permission revoked'); return p }, processPath: p => p },
      workingDirectory: { get: () => dir } })[key],
    llm: { fileRequestText: () => '[attachment]', resolveModelInfo: () => ({ inputModalities: ['image'] }) },
    attachments: { fileHostPath: () => join(dir, ref.name), readFileStream: () => createReadStream(join(dir, ref.name)) },
  }
  const session = new MediaSession(ctx, 'session-a', route)
  let turn = 0, seq = 0, active = true
  const previous = globalThis.fetch
  t.after(() => {
    try { for (const dispose of disposers.reverse()) dispose?.() } finally { globalThis.fetch = previous }
  })
  let accepted = true
  globalThis.fetch = async (_, init) => { sent.push(JSON.parse(init.body).input); return { ok: accepted } }
  installTransport(ctx, opts => opts.sessionId === 'session-a' && opts.model === route.model && session.prepare(opts, route, signal), () => active)
  function user(text, file = false) {
    const content = [{ type: 'text', text }]
    if (file) content.push({ type: 'file', attachment: ref })
    messages.push({ role: 'user', id: `u${++turn}`, source: { kind: 'user' }, content })
    input.push({ role: 'user', content: [{ type: 'input_text', text: text + (file ? '[attachment]' : '') }] })
  }
  async function select(path = 'tone.wav', modalities = ['audio'], start = 0, options = {}) {
    const args = { ...(typeof path === 'string' ? { path } : path), modalities, start_seconds: start, end_seconds: start + 1, fps: 2, ...options }
    const result = await session.execute(args, signal, messages)
    const id = `call_${++seq}`, argsText = JSON.stringify(args)
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', name: 'read_media', arguments: argsText, id }] },
      { role: 'tool', toolCallId: id, content: [{ type: 'text', text: result }] })
    input.push({ type: 'function_call', name: 'read_media', arguments: argsText, call_id: id },
      { type: 'function_call_output', call_id: id, output: result })
    return { id, receipt: JSON.parse(result) }
  }
  async function send({ fail = false, ok = true, reason = 'stop', beforeFetch, ...overrides } = {}) {
    accepted = ok
    const opts = { ...route, sessionId: 'session-a', messages, baseURL, signal, ...overrides }
    const stream = listeners['llm/stream'](opts, async function* () {
      listeners['llm-pi-ai/request-headers'](opts, new Headers(), () => new Headers())
      const body = JSON.stringify({ model: opts.model, input })
      await beforeFetch?.()
      await fetch(`${opts.baseURL}/responses`, { method: 'POST', body })
      if (fail) throw new Error('synthetic stream failure')
      yield { type: 'finish', reason: { kind: reason } }
    })
    for await (const chunk of stream) assert.equal(chunk.type, 'finish')
    return sent.at(-1)
  }
  return { session, messages, input, sent, user, select, send, idle: () => session.releaseClips(),
    revoke: () => { active = false }, revokePath: () => { pathAllowed = false } }
}

for (const options of [{ ok: false }, { reason: 'error' }, { reason: 'aborted' }]) {
  test(`unconfirmed ${JSON.stringify(options)} cannot authorize an upload`, async t => {
    const f = fixture(t)
    f.user('first', true)
    await f.send(options)
    f.idle()
    f.user('later')
    noMedia(await f.send())
  })
}

test('repeated attachments retain their independent source positions', async t => {
  const f = fixture(t)
  f.user('first', true)
  const first = await f.send()
  f.idle()
  f.user('again', true)
  const next = await f.send()
  prefix(first, next)
  assert.equal(blocks(next, 'input_audio').length, 2)
  f.idle()
  f.user('new')
  prefix(next, await f.send())
})

test('repeating an @ reference does not rewrite the first historical occurrence', async t => {
  const f = fixture(t)
  f.user('one @tone.wav')
  await f.send()
  f.user('next')
  const previous = await f.send()
  f.user('again @tone.wav')
  const current = await f.send()
  prefix(previous, current)
  assert.equal(blocks(current, 'input_audio').length, 2)
})

test('surface changes keep intact selections without decode and revoke dropped identities', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  const first = await f.send()
  f.idle()
  f.user('continue')
  f.session.clip = () => assert.fail('unexpected historical decode')
  f.session.reconcile(f.messages)
  prefix(first, await f.send())
  f.session.reconcile([f.messages.at(-1)])
  assert.equal(f.session.paths.size, 0)
  noMedia(await f.send())
})

test('a missing wire call cannot move a snapshot or restore it on a later follow-up', async t => {
  const f = fixture(t)
  f.user('read')
  await f.select()
  await f.send()
  f.user('next')
  const [call] = f.input.splice(1, 1)
  noMedia(await f.send())
  f.input.splice(1, 0, call)
  noMedia(await f.send())
})

test('path reads preserve complete audio and video prefixes after idle and multiple follow-ups', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  const first = await f.send()
  assert.equal(blocks(first, 'input_audio').length, 1)
  await f.select('clip.mp4', ['frames', 'audio'], 1)
  const second = await f.send()
  prefix(first, second)
  assert.equal(blocks(second, 'input_audio').length, 2)
  assert.equal(blocks(second, 'input_image').length, 2)
  f.idle()
  f.user('continue')
  const third = await f.send()
  prefix(second, third)
  assert.equal(blocks(third, 'input_audio').length, 2)
  assert.equal(blocks(third, 'input_image').length, 2)
  assert.equal(sha(JSON.stringify(await f.send())), sha(JSON.stringify(third)))
  f.idle()
  f.user('continue')
  prefix(third, await f.send())
})

test('a previously sent upload stays at its original position, not on the newest message', async t => {
  const f = fixture(t)
  f.user('listen', true)
  const first = await f.send()
  const audio = blocks(first, 'input_audio')
  assert.equal(audio.length, 1)
  assert.ok(Buffer.from(audio[0].audio_url.split(',')[1], 'base64').equals(bytes))
  f.idle()
  f.user('continue')
  const second = await f.send()
  prefix(first, second)
  assert.equal(blocks(second, 'input_audio').length, 1)
  noMedia(second.slice(first.length))
})

test('historical @ snapshots match upload bytes without reopening or granting ID access', async t => {
  const f = fixture(t)
  f.user('listen @tone.wav')
  const first = await f.send()
  assert.ok(Buffer.from(blocks(first, 'input_audio')[0].audio_url.split(',')[1], 'base64').equals(bytes))
  const [media_id] = f.session.items.keys()
  await f.select({ media_id })
  const selected = await f.send()
  assert.equal(blocks(selected, 'input_audio').length, 2)
  f.idle()
  f.user('continue')
  f.session.inspectLocal = () => assert.fail('reopened reference')
  f.session.clip = () => assert.fail('decoded historical selection')
  prefix(selected, await f.send())
  await assert.rejects(f.select({ media_id }), /current conversation/)
  f.session.ledger.expires = Date.now() - 1
  noMedia(await f.send())
})

test('quoted @ video retains metadata and a selected audiovisual batch until source removal', async t => {
  const f = fixture(t)
  f.user('see @"clip.mp4"')
  const initial = await f.send()
  noMedia(initial)
  const [media_id] = f.session.items.keys()
  await f.select({ media_id }, ['frames', 'audio'])
  const selected = await f.send()
  prefix(initial, selected)
  assert.equal(blocks(selected, 'input_image').length, 2)
  f.idle()
  f.user('continue')
  f.session.reconcile(f.messages)
  prefix(selected, await f.send())
  f.messages.shift(); f.input.shift()
  f.session.reconcile(f.messages)
  noMedia(await f.send())
  assert.equal(f.session.ledger.records.size, 0)
})

test('an edited historical @ file replays its confirmed version; code examples never acquire a snapshot', async t => {
  const f = fixture(t)
  await appendFile(join(dir, 'modified.wav'), bytes)
  f.user('example `@modified.wav` then @modified.wav')
  const first = await f.send()
  assert.ok(first[0].content[0].text.includes('`@modified.wav`'))
  assert.equal(blocks(first, 'input_audio').length, 1)
  f.idle()
  await appendFile(join(dir, 'modified.wav'), Buffer.alloc(32))
  f.user('next')
  prefix(first, await f.send())
  assert.equal(f.session.ledger.records.size, 1)
})

test('an HTTP success followed by a failed stream does not authorize replay', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  await assert.rejects(f.send({ fail: true }), /synthetic stream failure/)
  assert.equal(blocks(f.sent[0], 'input_audio').length, 1)
  f.idle()
  f.user('continue')
  noMedia(await f.send())
})

test('an unrelated session, model or auxiliary request never receives prior selections', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  assert.equal(blocks(await f.send(), 'input_audio').length, 1)
  f.idle()
  f.user('continue')
  noMedia(await f.send({ sessionId: 'branch-b' }))
  noMedia(await f.send({ model: 'other' }))
  noMedia(await f.send({ purpose: 'summary' }))
  const before = f.sent.length
  await assert.rejects(f.send({ baseURL: 'https://different.invalid/v1' }), /endpoint changed/i)
  f.revoke()
  await assert.rejects(f.send(), /permissions changed/i)
  assert.equal(f.sent.length, before)
})

test('pruning the tool receipt makes the old selection ineligible', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  assert.equal(blocks(await f.send(), 'input_audio').length, 1)
  f.idle()
  f.messages.pop()
  f.input.pop()
  f.user('continue')
  noMedia(await f.send())
})

function recoveryHint(input, callId) {
  const [hint] = blocks(input, 'input_text').filter(b => b.text.startsWith(`read_media ${callId}:`))
  assert.match(hint?.text ?? '', /omitted.*read_media with the original path, not the old media_id/)
}

test('same-turn overwrite preserves the captured version; a fresh path adds a new version', async t => {
  const f = fixture(t)
  const name = 'mix.wav'
  await writeFile(join(dir, name), bytes)
  f.user('listen to the mix and inspect the video')
  const old = await f.select(name)
  await f.select('clip.mp4', ['frames', 'audio'])
  const before = await f.send()
  const oldAudio = blocks(before, 'input_audio')
  // Replace the recording with a different valid signal: same WAV, silent PCM.
  const replacement = Buffer.from(bytes)
  const data = replacement.indexOf(Buffer.from('data'))
  assert.ok(data > 0)
  replacement.fill(0, data + 8)
  await writeFile(join(dir, name), replacement)
  assert.deepEqual(await f.send(), before)
  assert.equal(f.session.ledger.records.size, 2)
  await assert.rejects(f.select({ media_id: old.receipt.media_id }), /changed/)
  const fresh = await f.select(name)
  assert.notEqual(fresh.receipt.media_id, old.receipt.media_id)
  const continued = await f.send()
  prefix(before, continued)
  assert.deepEqual(blocks(continued, 'input_audio').slice(0, 2), oldAudio)
  const newClip = Buffer.from(blocks(continued, 'input_audio')[2].audio_url.split(',')[1], 'base64')
  assert.ok(newClip.subarray(44).every(byte => byte === 0))
})

test('deleting a local file before the first continuation does not break the request', async t => {
  const f = fixture(t)
  const name = 'removed.wav'
  await writeFile(join(dir, name), bytes)
  f.user('inspect')
  const old = await f.select(name)
  await rm(join(dir, name))
  const wire = await f.send()
  noMedia(wire)
  recoveryHint(wire, old.id)
  assert.equal(f.session.ledger.records.size, 0)
})

test('same-turn @ reference does not automatically open the replacement, even after retry', async t => {
  const f = fixture(t)
  const name = 'mention-mix.wav'
  await writeFile(join(dir, name), bytes)
  f.user(`listen @${name}`)
  assert.equal(blocks(await f.send(), 'input_audio').length, 1)
  const [media_id] = f.session.items.keys()
  const old = await f.select({ media_id })
  const prior = await f.send()
  assert.equal(blocks(prior, 'input_audio').length, 2)
  await appendFile(join(dir, name), Buffer.alloc(32))
  f.session.inspectLocal = () => assert.fail('automatically reopened changed @ reference')
  assert.deepEqual(await f.send(), prior)
  assert.deepEqual(await f.send(), prior)
  await assert.rejects(f.select({ media_id }), /changed/)
  await rm(join(dir, name))
  const wire = await f.send()
  noMedia(wire)
  recoveryHint(wire, old.id)
  assert.match(wire[0].content.at(-1).text, /previous bytes were omitted/)
  assert.equal(f.session.ledger.records.size, 0)
})

test('cross-turn snapshot preserves the captured prefix after overwrite and stops after removal', async t => {
  const f = fixture(t)
  const name = 'changed.wav'
  await appendFile(join(dir, name), bytes)
  f.user('inspect')
  const old = await f.select(name)
  const first = await f.send()
  assert.equal(blocks(first, 'input_audio').length, 1)
  f.idle()
  await appendFile(join(dir, name), Buffer.alloc(32))
  f.user('continue')
  prefix(first, await f.send())
  await rm(join(dir, name))
  const wire = await f.send()
  noMedia(wire)
  recoveryHint(wire, old.id)
  assert.equal(f.session.ledger.records.size, 0)
  await writeFile(join(dir, name), bytes)
  noMedia(await f.send())
})

test('a file removed after preparing an @ reference is replaced by a hint at fetch', async t => {
  const f = fixture(t)
  const name = 'removed-before-upload.wav'
  await writeFile(join(dir, name), bytes)
  f.user(`listen @${name}`)
  const wire = await f.send({ beforeFetch: () => rm(join(dir, name)) })
  noMedia(wire)
  assert.match(wire[0].content.at(-1).text, /previous bytes were omitted/)
  assert.equal(f.session.ledger.records.size, 0)
})

test('a revoked path loses its confirmed snapshot without breaking model dispatch', async t => {
  const f = fixture(t)
  f.user('inspect')
  const old = await f.select()
  assert.equal(blocks(await f.send(), 'input_audio').length, 1)
  f.idle()
  f.revokePath()
  f.user('continue')
  const wire = await f.send()
  noMedia(wire)
  recoveryHint(wire, old.id)
  assert.equal(f.session.ledger.records.size, 0)
})

test('effective same-turn selection deduplicates without moving its first block and can be repeated', async t => {
  const f = fixture(t)
  f.user('listen')
  const first = await f.select('tone.wav', ['audio'], 1)
  const initial = await f.send()
  const second = await f.select({ media_id: first.receipt.media_id }, ['audio'], 1, { end_seconds: 99, fps: 7 })
  const deduped = await f.send()
  prefix(initial, deduped)
  assert.equal(blocks(deduped, 'input_audio').length, 1)
  assert.ok(blocks(deduped, 'input_text').some(b => b.text.includes(`${second.id}: Same media version and selection as read_media ${first.id}`)))
  await f.select('tone.wav', ['audio'], 1, { repeat: true })
  const repeated = await f.send()
  prefix(deduped, repeated)
  assert.equal(blocks(repeated, 'input_audio').length, 2)
  f.idle()
  f.user('continue')
  prefix(repeated, await f.send())
  await f.select('tone.wav', ['audio'], 1)
  assert.equal(blocks(await f.send(), 'input_audio').length, 3) // different real user turn
})

test('an alias cannot refer to a block missing from the actual wire input', async t => {
  const f = fixture(t)
  f.user('inspect')
  const first = await f.select()
  await f.send()
  const alias = await f.select()
  assert.equal(blocks(await f.send(), 'input_audio').length, 1)
  f.input.splice(1, 2) // DSH still presents the call in messages, but the adapter omits it.
  const fallback = await f.send()
  assert.equal(blocks(fallback, 'input_audio').length, 1)
  const labels = blocks(fallback, 'input_text').map(b => b.text)
  assert.ok(labels.some(text => text.startsWith(`read_media ${alias.id},`)))
  assert.ok(labels.every(text => !text.includes(first.id)))
})

test('aggregate frame budget drops complete older payloads and their aliases without resurrecting them', async t => {
  const f = fixture(t)
  f.user('sample several ranges')
  // Use small buffers to exercise the real per-request frame cap offline.
  const requested = []
  f.session.clip = async (_, args) => {
    const start = args.start_seconds
    requested.push(start)
    return { start, end: args.end_seconds, frames: Array.from({ length: 50 }, (_, n) => ({ time: start + n / 100, bytes: Buffer.from('frame') })), size: 250 }
  }
  const first = await f.select('clip.mp4', ['frames'])
  const duplicate = await f.select('clip.mp4', ['frames'])
  await f.select('clip.mp4', ['frames'], 0.25)
  assert.equal(blocks(await f.send(), 'input_image').length, 100)
  await f.select('clip.mp4', ['frames'], 0.5)
  const limited = await f.send()
  assert.equal(blocks(limited, 'input_image').length, 100)
  for (const call of [first.id, duplicate.id]) {
    assert.ok(blocks(limited, 'input_text').some(b => b.text.startsWith(`read_media ${call}: Media omitted for request size`)))
  }
  assert.equal(limited.filter(p => p.type === 'function_call_output').length, 4)
  requested.length = 0
  assert.deepEqual(await f.send(), limited)
  assert.ok(!requested.includes(0))
})

test('per-selection frame budget returns an actionable tool receipt without opening a decoder', async t => {
  const f = fixture(t)
  f.user('inspect')
  const metadata = await f.select('clip.mp4', [])
  const item = f.session.items.get(metadata.receipt.media_id)
  item.meta.duration = 20 // Simulate longer metadata without generating a large fixture.
  const result = await f.select({ media_id: item.id }, ['frames'], 0, { end_seconds: 20, fps: 8 })
  assert.equal(result.receipt.status, 'omitted')
  assert.match(result.receipt.reason, /shorter interval or lower fps/)
  noMedia(await f.send())
})

test('an unrelated decoder error is not disguised as stale media', async t => {
  const f = fixture(t)
  f.user('inspect')
  await f.select()
  f.session.clip = () => { throw new Error('synthetic decoder failure') }
  await assert.rejects(f.send(), /synthetic decoder failure/)
  assert.equal(f.sent.length, 0)
})
