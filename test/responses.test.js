import test from 'node:test'
import assert from 'node:assert/strict'
import { augment, hasFiles, MediaSession, sha } from '../attachments.js'
import { installTransport } from '../transport.js'

const signal = new AbortController().signal
const route = { provider: 'muze', model: 'astra', endpoint: sha('https://example.test/v1'), audio: true, video: true }
const text = value => ({ type: 'input_text', text: value })
const user = (...content) => ({ role: 'user', content })
const audio = Buffer.from('fixture')
const meta = { kind: 'audio', mime: 'audio/wav', duration: 5, hasAudio: true }
const ref = { name: 'a.wav', bytes: audio.length, attachmentId: `sha256:${sha(audio)}` }
const item = { id: 'one', ref, meta }
const file = { type: 'file', attachment: ref }
const message = { ...user(file), source: { kind: 'user' } }
const store = { async *readFileStream() { yield audio } }
function request(entry) {
  return { session: { sessionId: 's', ctx: { attachments: store } }, handles: new Map([['[file]', entry]]), results: new Map(), signal, route }
}

test('only real user attachments qualify and route flags are independent', () => {
  assert.equal(hasFiles([message], route), true)
  assert.equal(hasFiles([{ ...message, source: { kind: 'system-prompt' } }], route), false)
  assert.equal(hasFiles([message], { ...route, audio: false }), false)
  assert.equal(hasFiles([user(text('a.wav'))], route), false)
  assert.equal(hasFiles([message], undefined), false)
})

test('merged and separate handles, history, deduplication, exact retry bytes', async () => {
  const body = { input: [user(text('old[file]')), user(text('ask'), text('[file]'))] }
  const state = request({ item, current: true })
  const first = await augment(body, state)
  assert.deepEqual(first, await augment(body, state))
  assert.equal(first.input[0].content.length, 2)
  assert.equal(first.input[1].content.at(-1).audio_url, `data:audio/wav;base64,${audio.toString('base64')}`)
  assert.equal(body.input[0].content[0].text, 'old[file]')
  assert.equal(JSON.stringify(body).includes('base64'), false)
})

test('long, oversized, converted and historical files remain metadata only', async () => {
  for (const entry of [
    { item: { ...item, meta: { ...meta, duration: 1201 } }, current: true },
    { item: { ...item, ref: { ...ref, bytes: 40 * 1024 ** 2 } }, current: true },
    { item: { ...item, meta: { ...meta, mime: null } }, current: true },
    { item, current: false },
  ]) {
    const output = await augment({ input: [user(text('[file]'))] }, request(entry))
    assert.equal(output.input[0].content.length, 1)
    assert.match(output.input[0].content[0].text, /read_media/)
  }
})

test('verify digest before transmission and reject cross-session selection', async () => {
  const changed = { ...item, ref: { ...ref, attachmentId: 'sha256:' + 'a'.repeat(64) } }
  const output = await augment({ input: [user(text('continue'), text('[file]'))] }, request({ item: changed, current: true }))
  assert.equal(output.input[0].content[0].text, 'continue')
  assert.match(output.input[0].content[1].text, /could not be verified/)
  assert.ok(output.input[0].content.every(part => part.type !== 'input_audio'))
  const other = new MediaSession({}, 'other', route)
  await assert.rejects(other.execute({ media_id: item.id }, signal), /current conversation/)
})

test('multiple tool calls preserve order, pair normalized IDs, skip replaced receipts', async () => {
  const state = request({ item })
  state.session.clip = async (_, args) => ({ start: args.start, end: args.start + 1, size: 1, frames: [{ time: args.start, bytes: Buffer.from('X') }] })
  const outputs = ['call_a_fc_1', 'call_b', 'call_c'].map(call_id => ({ type: 'function_call_output', call_id, output: 'decoded' }))
  const names = ['call_a|fc_1', 'call_b|fc_2', 'call_c']
  names.forEach((name, start) => state.results.set(name, { item, args: { start }, result: start === 2 ? 'redacted' : 'decoded' }))
  const result = await augment({ input: [user(text('[file]')), ...outputs] }, state)
  assert.deepEqual(result.input.slice(1,4), outputs)
  assert.equal(result.input.length, 5)
  const returned = result.input[4].content
  assert.equal(returned.filter(b => b.type === 'input_image').length, 2)
  assert.match(returned[0].text, /call_a/)
  assert.match(returned[3].text, /call_b/)
})

test('a successful path-only read injects media with zero attachment handles', async () => {
  const original = globalThis.fetch
  const listeners = {}
  const ctx = { on: (name, fn) => { listeners[name] = fn }, effect: start => start() }
  const state = request({ item })
  state.handles.clear()
  state.results.set('file_call', { item, args: { path: 'sample.wav' }, result: 'decoded' })
  state.session.clip = async () => ({ start: 0, end: 1, size: audio.length, frames: [], audio })
  let sent
  try {
    globalThis.fetch = async (_, init) => { sent = JSON.parse(init.body); return new Response() }
    installTransport(ctx, () => state, () => true)
    const options = { ...route, sessionId: 's', messages: [], baseURL: 'https://example.test/v1' }
    const stream = listeners['llm/stream'](options, async function* () {
      listeners['llm-pi-ai/request-headers'](options, new Headers(), () => new Headers())
      const body = { model: 'astra', input: [{ type: 'function_call_output', call_id: 'file_call', output: 'decoded' }] }
      await fetch(`${options.baseURL}/responses`, { method: 'POST', body: JSON.stringify(body) })
      yield { type: 'finish' }
    })
    for await (const chunk of stream) assert.equal(chunk.type, 'finish')
    assert.equal(sent.input.at(-1).content.at(-1).audio_url, `data:audio/wav;base64,${audio.toString('base64')}`)
  } finally { globalThis.fetch = original }
})

test('no media reaches an unrelated route, background call or concurrent session, and disposal restores prior fetch', async () => {
  const original = globalThis.fetch
  const records = []
  const proxy = async (url, init) => { records.push({ url, body: JSON.parse(init.body) }); return new Response() }
  globalThis.fetch = proxy
  const listeners = {}
  let dispose
  const ctx = { on: (event, handler) => { listeners[event] = handler }, effect: start => { dispose = start() } }
  const baseURL = 'https://example.test/v1'
  try {
    installTransport(ctx, opts => opts.sessionId === 's' && request({ item, current: true }), () => true)
    async function run(sessionId, purpose) {
      const options = { ...route, sessionId, purpose, messages: [message], baseURL }
      const stream = listeners['llm/stream'](options, async function* () {
        listeners['llm-pi-ai/request-headers'](options, new Headers(), () => new Headers())
        const init = { method: 'POST', body: JSON.stringify({ sessionId, purpose, model: route.model, input: [user(text('[file]'))] }) }
        await Promise.all([fetch(`${baseURL}/responses`, init), fetch('https://other.test/v1/responses', init)])
        yield { type: 'finish' }
      })
      for await (const chunk of stream) assert.equal(chunk.type, 'finish')
    }
    await Promise.all([run('s'), run('unrelated'), run('s','summary')])
    assert.equal(records.length, 6)
    const injected = records.filter(r => r.body.input[0].content.some(p => p.type === 'input_audio'))
    assert.equal(injected.length, 1)
    assert.equal(injected[0].url, `${baseURL}/responses`)
    assert.equal(injected[0].body.sessionId, 's')
    assert.equal(injected[0].body.purpose, undefined)
    dispose()
    assert.equal(globalThis.fetch, proxy)
  } finally { globalThis.fetch = original }
})
