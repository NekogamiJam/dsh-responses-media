import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MediaSession, hasFiles, sha } from '../attachments.js'
import { installTransport } from '../transport.js'

const official = 'https://api.openai.com/v1'
const routeFor = (baseURL, flags = {}) => ({ provider: 'demo', model: 'gpt-6.3-astra', endpoint: sha(baseURL), audio: true, nativeVideo: true, ...flags })
const text = text => ({ type: 'input_text', text })
const ffmpeg = createRequire(import.meta.url).resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe')
let dir, path, bytes, ref
before(async () => {
  dir = await mkdtemp(fileURLToPath(new URL('./hosted-', import.meta.url)))
  path = join(dir, 'synthetic.mp4')
  execFileSync(ffmpeg, ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=4:duration=1', '-c:v', 'mpeg4', path], { windowsHide: true })
  bytes = await readFile(path)
  ref = { name: 'synthetic.mp4', bytes: bytes.length, mediaType: 'video/mp4', attachmentId: `sha256:${sha(bytes)}` }
})
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

function fixture(t, { baseURL = official, flags, filesStatus = 200, responseStatus = 200, configured = {}, denyRead = false } = {}) {
  const route = routeFor(baseURL, flags)
  const handlers = {}, cleanups = [], files = [], sent = [], messages = [], input = []
  const controller = new AbortController()
  let allowed = true
  const ctx = {
    on(name, callback) { handlers[name] = callback }, effect(start) { cleanups.push(start()) },
    agents: { get: () => ({ session: {} }) },
    get: key => ({ fs: { processPathFromHostPath: p => p, resolve: p => p, processPath: p => p,
      readBytes: async (p, _signal, max) => {
        if (denyRead) throw new Error('Filesystem read denied')
        const data = await readFile(p)
        assert.ok(data.length <= max)
        return data
      } }, workingDirectory: { get: () => dir } })[key],
    llm: { fileRequestText: () => '[attachment:synthetic]', resolveModelInfo: () => ({ inputModalities: ['text', 'image', 'audio'] }) },
    attachments: { fileHostPath: () => path, readFileStream: () => createReadStream(path) },
  }
  const session = new MediaSession(ctx, 's', route)
  const previous = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target === `${baseURL}/files`) {
      const form = init.body
      files.push({ target, init, bytes: Buffer.from(await form.get('file').arrayBuffer()) })
      return Response.json({ id: `file-mock${files.length}` }, { status: filesStatus })
    }
    assert.equal(target, `${baseURL}/responses`)
    sent.push(JSON.parse(init.body))
    return Response.json({ error: 'Unsupported tool type: video_read' }, { status: responseStatus })
  }
  t.after(() => {
    for (const dispose of cleanups.reverse()) dispose?.()
    globalThis.fetch = previous
  })
  installTransport(ctx, options => hasFiles(options.messages, route) || session.uploads.size || session.paths.size
    ? session.prepare(options, route, controller.signal) : undefined, () => allowed)
  function user(question, attachment = false, source = 'user') {
    const content = [{ type: 'text', text: question }]
    if (attachment) content.push({ type: 'file', attachment: ref })
    messages.push({ role: 'user', id: `u${messages.length}`, source: { kind: source }, content })
    input.push({ role: 'user', content: [text(question + (attachment ? '[attachment:synthetic]' : ''))] })
  }
  function assistant() {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: 'A successful answer.' }] })
    input.push({ role: 'assistant', content: [{ type: 'output_text', text: 'A successful answer.' }] })
  }
  async function chooseVideo(args = { path: 'synthetic.mp4', upload_video: true }) {
    const result = await session.execute(args, controller.signal, messages)
    const id = `call_${messages.length}`
    const call = { id, name: 'read_media', arguments: JSON.stringify(args) }
    messages.push({ role: 'assistant', content: [{ type: 'tool-call', ...call }] },
      { role: 'tool', toolCallId: id, content: [{ type: 'text', text: result }] })
    input.push({ type: 'function_call', name: call.name, arguments: call.arguments, call_id: id },
      { type: 'function_call_output', call_id: id, output: result })
    return JSON.parse(result)
  }
  async function send({ project = 'proj-1', beforeFetch, wireInput = input, tools } = {}) {
    const options = { ...route, sessionId: 's', messages, baseURL, signal: controller.signal }
    const stream = handlers['llm/stream'](options, async function* () {
      const headers = new Headers({ Authorization: 'Bearer offline-test', 'OpenAI-Project': project, Cookie: 'not-forwarded', 'X-Surprise': 'not-forwarded', ...configured })
      handlers['llm-pi-ai/request-headers'](options, new Headers(configured), () => headers)
      await beforeFetch?.()
      const response = await fetch(`${baseURL}/responses`, { method: 'POST', headers, body: JSON.stringify({ model: options.model, input: wireInput, tools }) })
      if (!response.ok) throw new Error((await response.json()).error)
      yield { type: 'finish', reason: { kind: 'stop' } }
    })
    for await (const chunk of stream) assert.equal(chunk.type, 'finish')
    return sent.at(-1)
  }
  return { files, sent, messages, input, session, user, assistant, chooseVideo, send, revoke: () => { allowed = false } }
}

const reference = (file_id = 'file-mock1') => ({ type: 'input_video_reference', execution: 'server', file_id })
const serverTool = { type: 'video_read', execution: 'server' }

test('direct OpenAI hosted video uploads exact MP4 once and reuses its reference in place on retry and follow-up', async t => {
  const f = fixture(t, { flags: { audio: false } })
  const ordinaryTool = { type: 'function', name: 'another_tool' }
  f.user('Check the video. ', true)
  const first = await f.send({ tools: [ordinaryTool] })
  assert.deepEqual(first.input[0].content, [text('Check the video. '), reference()])
  assert.deepEqual(first.tools, [ordinaryTool, serverTool])
  assert.deepEqual(first, await f.send({ tools: [ordinaryTool, serverTool] }))
  assert.equal(f.files.length, 1)
  const { init } = f.files[0]
  assert.deepEqual(f.files[0].bytes, bytes)
  assert.equal(init.body.get('purpose'), 'user_data')
  assert.equal(init.body.get('expires_after[anchor]'), 'created_at')
  assert.equal(init.body.get('expires_after[seconds]'), '3600')
  assert.equal(init.body.get('file').name, 'video.mp4')
  assert.equal(init.redirect, 'error')
  assert.deepEqual([...init.headers], [['authorization', 'Bearer offline-test'], ['openai-project', 'proj-1']])
  f.assistant()
  f.user('And then?')
  assert.deepEqual((await f.send()).input[0], first.input[0])
  assert.equal(f.files.length, 1)
  const changedProject = await f.send({ project: 'proj-other' })
  assert.match(changedProject.input[0].content[1].text, /reference unavailable/)
  assert.equal(changedProject.tools, undefined)
  assert.equal(f.files.length, 1)
})

test('a compatible relay and arbitrary model receive hosted video at the configured API prefix', async t => {
  const f = fixture(t, { baseURL: 'https://relay.invalid/custom/v1', flags: { model: 'other-video-model' }, configured: { 'X-Relay-Auth': 'relay-key' } })
  f.user('Read this. ', true)
  const body = await f.send()
  assert.equal(body.model, 'other-video-model')
  assert.deepEqual(body.tools, [serverTool])
  assert.deepEqual(body.input[0].content.at(-1), reference())
  assert.equal(f.files[0].target, 'https://relay.invalid/custom/v1/files')
  assert.equal(f.files[0].init.headers.get('x-relay-auth'), 'relay-key')
  assert.equal(f.files[0].init.headers.get('x-surprise'), null)
})

test('an incompatible relay reports its actual video_read rejection without frame fallback', async t => {
  const f = fixture(t, { baseURL: 'https://relay.invalid/v1', responseStatus: 400 })
  f.user('Read this. ', true)
  await assert.rejects(f.send(), /Unsupported tool type: video_read/)
  assert.deepEqual([f.files.length, f.sent.length], [1, 1])
  assert.deepEqual(f.sent[0].input[0].content.at(-1), reference())
  assert.ok(!JSON.stringify(f.sent[0]).includes('input_image'))
})

test('legacy Video never authorizes upload; Audio alone keeps local metadata and extraction', async t => {
  const f = fixture(t, { flags: { nativeVideo: false, video: true } })
  f.user('Read this. ', true)
  const body = await f.send()
  assert.match(body.input[0].content.at(-1).text, /Use read_media/)
  assert.equal(f.files.length, 0)
  assert.equal(body.tools, undefined)
  assert.equal(hasFiles(f.messages, { audio: false, video: true }), false)
})

test('no upload on mismatched wire anchor, conflicting built-in tool or revoked route', async t => {
  const f = fixture(t)
  f.user('Read this. ', true)
  await assert.rejects(f.send({ wireInput: [{ role: 'user', content: [text('wrong position')] }] }), /original user message/)
  await assert.rejects(f.send({ tools: [{ type: 'video_read', execution: 'client' }] }), /conflicting/)
  await assert.rejects(f.send({ beforeFetch: f.revoke }), /permissions changed/)
  assert.deepEqual([f.files.length, f.sent.length], [0, 0])
})

test('history revoked after snapshot preparation does not upload', async t => {
  const f = fixture(t)
  f.user('Read before rewind', true)
  await assert.rejects(f.send({ beforeFetch: () => f.session.reconcile([]) }), /permissions changed/)
  assert.deepEqual([f.files.length, f.sent.length], [0, 0])
})

test('explicit local @ MP4 works; missing or expired history is never opened and reuploaded', async t => {
  const local = join(dir, 'quoted clip.mp4')
  await writeFile(local, bytes)
  const f = fixture(t)
  f.user('Check @"quoted clip.mp4" please.')
  const first = await f.send()
  assert.deepEqual(first.input[0].content, [text('Check '), reference(), text(' please.')])
  assert.equal(f.files.length, 1)
  f.assistant()
  f.user('Follow-up')
  assert.deepEqual((await f.send()).input[0], first.input[0])
  for (const saved of f.session.uploads.values()) saved.expires = 0
  assert.match((await f.send()).input[0].content[1].text, /reference unavailable/)
  assert.equal(f.files.length, 1)
  f.session.reconcile(f.messages.slice(-1))
  assert.equal(f.session.uploads.size, 0)
})

test('previous user video without upload and runtime-only pseudo attachments cannot cause a new upload', async t => {
  const f = fixture(t)
  f.user('Video from prior history', true)
  f.assistant()
  f.user('Current follow-up')
  await f.send()
  f.user('Runtime-only', true, 'runtime-context')
  // The non-human duplicate makes mapping ambiguous rather than uploadable.
  await f.send()
  assert.equal(f.files.length, 0)
})

test('a successful tool receipt lets the model choose a local MP4 without an attachment', async t => {
  const f = fixture(t, { baseURL: 'https://relay.invalid/v1', flags: { audio: false } })
  f.user('Inspect the video in this workspace')
  const receipt = await f.chooseVideo()
  assert.equal(receipt.status, 'hosted')
  assert.equal(f.files.length, 0)
  const forged = f.input.map(part => part.type === 'function_call' ? { ...part, arguments: '{"path":"different.mp4","upload_video":true}' } : part)
  await f.send({ wireInput: forged })
  assert.equal(f.files.length, 0)
  const body = await f.send()
  assert.deepEqual(body.input.at(-2), f.input.at(-1))
  assert.deepEqual(body.input.at(-1), { role: 'user', content: [reference()] })
  assert.deepEqual(body.tools, [serverTool])
  f.session.hostedIntents.clear()
  f.assistant()
  f.user('Review it again')
  assert.deepEqual((await f.send()).input.slice(0, body.input.length), body.input)
  assert.equal(f.files.length, 1)
})

test('a denial from the filesystem prevents any file upload', async t => {
  const f = fixture(t, { denyRead: true })
  f.user('Inspect the local file')
  await f.chooseVideo()
  await assert.rejects(f.send(), /Filesystem read denied/)
  assert.deepEqual([f.files.length, f.sent.length], [0, 0])
})

test('a failed Files request is reported without sending an inference request', async t => {
  const f = fixture(t, { baseURL: 'https://relay.invalid/v1', filesStatus: 404 })
  f.user('Check the video. ', true)
  await assert.rejects(f.send(), /Files API rejected.*HTTP 404/)
  assert.equal(f.files.length, 1)
  assert.equal(f.sent.length, 0)
  assert.equal(f.session.uploads.size, 0)
})
