// Actual Desktop SDK + pi-ai request and SSE parsing, without contacting OpenAI.
// Run with ELECTRON_RUN_AS_NODE=1 and the host's DSH_INSTALL_DIR.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha } from '../attachments.js'
import { installTransport } from '../transport.js'

const root = process.env.DSH_INSTALL_DIR
const host = createRequire(join(root, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const llm = host('@deepseek-ai/dsh-llm')
const { PiAiAdapter } = host('@deepseek-ai/dsh-llm-pi-ai')
const providerModule = resolve(root, '../../@earendil-works/pi-ai/dist/providers/openai.js')
const { openaiProvider } = await import(pathToFileURL(providerModule).href)
const provider = openaiProvider()
const baseURL = 'https://api.openai.com/v1'
const route = { provider: provider.id, model: 'gpt-6.3-astra', endpoint: sha(baseURL), nativeVideo: true }
const original = provider.getModels().find(m => m.id === route.model) ?? provider.getModels().find(m => m.api === 'openai-responses' && m.input.includes('image'))
assert.ok(original)
const model = { ...original, id: route.model, baseUrl: baseURL, reasoning: false }
const piProvider = { ...provider, getModels: () => [model], getModel: id => id === model.id ? model : undefined }
const profile = { piProvider, transport: 'sse', streamIdleTimeoutMs: 5000, configuredMaxTokens: new Map(), modelErrors: new Map() }
const profiles = new Map([[route.provider, profile]])
const ctx = new Context()
new llm.default(ctx)
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'offline-placeholder', auth: { credentials: {}, authContext: {} },
  prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers) })
ctx.llm.registerAdapter([route.provider], adapter)
const message = llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Review the synthetic @clip.mp4.' }] })
const originalFetch = globalThis.fetch
const bytes = Buffer.from('mock original video bytes')
const fire = []
try {
  globalThis.fetch = async (input, init) => {
    const url = String(input.url ?? input)
    fire.push(url)
    if (url === `${baseURL}/files`) {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer offline-placeholder')
      assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()), bytes)
      return Response.json({ id: 'file-test' })
    }
    assert.equal(url, `${baseURL}/responses`)
    const body = JSON.parse(init.body ?? await input.text())
    assert.deepEqual(body.tools, [{ type: 'video_read', execution: 'server' }])
    assert.deepEqual(body.input[0].content.find(b => b.type === 'input_video_reference'), { type: 'input_video_reference', execution: 'server', file_id: 'file-test' })
    const call = { id: 'vrc_1', type: 'video_read_call', execution: 'server', status: 'completed', call_id: 'call_1' }
    const read = { id: 'vrco_1', type: 'video_read_call_output', execution: 'server', status: 'completed', call_id: 'call_1', output: { frames: [] } }
    const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hosted analysis complete.', annotations: [] }] }
    const response = { id: 'resp_1', object: 'response', status: 'completed', created_at: 0, model: route.model, output: [call, read, item], usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } }
    const events = [call, read, item].flatMap((value, output_index) => [
      { type: 'response.output_item.added', output_index, item: value === item ? { ...item, status: 'in_progress', content: [] } : value },
      ...value === item ? [{ type: 'response.content_part.added', item_id: item.id, output_index, content_index: 0, part: { ...item.content[0], text: '' } },
        { type: 'response.output_text.delta', item_id: item.id, output_index, content_index: 0, delta: item.content[0].text }] : [],
      { type: 'response.output_item.done', output_index, item: value },
    ])
    events.push({ type: 'response.completed', response })
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  const session = { sessionId: 'video-smoke', uploads: new Map(), readHosted: async () => bytes }
  const entry = { item: { id: 'stable', ref: { name: 'clip.mp4', bytes: bytes.length } }, native: true, key: 'user-anchor', current: true, canUpload: true }
  installTransport(ctx, options => ({ session, route, signal: options.signal, handles: new Map([['@clip.mp4', entry]]), mentions: new Map([['@clip.mp4', [entry]]]), results: new Map() }), () => true)
  let finish
  for await (const chunk of ctx.llm.stream({ ...route, sessionId: session.sessionId, messages: [message], signal: new AbortController().signal })) {
    assert.notEqual(chunk.reason?.kind, 'error', chunk.reason?.failure?.message)
    assert.notEqual(chunk.reason?.kind, 'tool-calls', 'server tools must not be dispatched locally')
    if (chunk.type === 'finish') finish = chunk.reason?.kind
  }
  assert.equal(finish, 'stop')
  assert.deepEqual(fire, [`${baseURL}/files`, `${baseURL}/responses`])
  console.log('passed: production pi-ai / Files upload → hosted video reference → server-tool SSE → normal finish (offline)')
} finally {
  globalThis.fetch = originalFetch
}
