// Run with the host's Node runtime and DSH_INSTALL_DIR pointing at its SDK.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { sha } from '../attachments.js'
import { apply, Config } from '../index.js'

const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const sdk = name => host(`@deepseek-ai/${name}`)
const ctx = new (sdk('cordis').Context)()
const SystemPrompt = sdk('dsh-system-prompt').default
const promptConfig = { toolOrder: ['<unlisted-tools>'] }
new SystemPrompt(ctx, SystemPrompt.Config?.(promptConfig) ?? promptConfig)
new (sdk('dsh-tools').default)(ctx)
const newer = typeof ctx.tools.include === 'function'
sdk(newer ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native').apply(ctx, {})
const baseURL = 'https://mock.invalid/v1'
const profile = { api: 'openai-responses', baseURL }
const route = { provider: 'demo', model: 'enabled', endpoint: sha(baseURL), audio: true, video: true }
let selection = { provider: route.provider, model: route.model }
const agent = { id: 's', model: { current: () => selection }, session: { id: 's', deriveMessages: () => [] } }
function provide(key, value) {
  ctx.provide(key)
  ctx.set(key, value)
}
provide('agents', { list: () => [agent], get: id => id === agent.id ? agent : undefined })
const llm = sdk('dsh-llm')
const directory = [{ provider: route.provider, displayName: 'Demo', settingsNs: 'mock', settingsPath: [] }]
if (newer) {
  new llm.default(ctx)
  ctx.llm.registerConfigurableProviders(directory)
} else {
  provide('llm', { listConfigurableProviders: () => directory })
}
provide('settings', { configure: () => () => {}, describe: () => [{ ns: 'mock', value: profile }] })
apply(ctx, Config({ routes: [route,
  { ...route, model: 'hosted-only', audio: false, video: false, nativeVideo: true },
  { ...route, model: 'legacy-only', audio: false },
] }))
const signal = new AbortController().signal
async function lookup() {
  if (newer) return ctx.tools.getAll(agent).find(tool => tool.name === 'read_media')
  const step = await ctx.tools.resolve({ agent, modelSelection: selection, signal })
  try { return ctx.tools.get('read_media', agent, step) } finally { step.dispose() }
}
const initial = await lookup()
assert.ok(initial, 'empty session must offer read_media')
selection = { provider: 'demo', model: 'hosted-only' }
ctx.emit('session/event', agent.session, { type: 'model/selection', data: selection })
assert.ok(await lookup(), 'Video alone must offer read_media')
await assert.rejects(initial.execute({ path: 'other.mp4', upload_video: true }, { agent, signal, host: { id: 'remote' } }), /local execution host/)
for (const next of [
  { provider: 'demo', model: 'disabled' }, { provider: 'other', model: 'enabled' },
  { provider: 'demo', model: 'legacy-only' },
]) {
  selection = next
  ctx.emit('session/event', agent.session, { type: 'model/selection', data: selection })
  assert.equal(await lookup(), undefined)
  await assert.rejects(initial.execute({ path: 'missing.mp4' }, { agent, signal }), /disabled/)
}
selection = { provider: route.provider, model: route.model }
ctx.emit('session/event', agent.session, { type: 'request/header' })
assert.ok(await lookup())
profile.baseURL += '/changed'
ctx.emit('loader/volatile-update')
assert.equal(await lookup(), undefined)
await assert.rejects(initial.execute({ path: 'missing.mp4' }, { agent, signal }), /disabled/)
profile.baseURL = baseURL
profile.api = 'openai-completions'
ctx.emit('loader/volatile-update')
assert.equal(await lookup(), undefined)
profile.api = 'openai-responses'
ctx.emit('loader/volatile-update')
assert.ok(await lookup())
if (newer) {
  // The transport depends on immutable SDK identities before the adapter serializes them.
  const callId = 'call_demo|fc_demo'
  const messages = [
    llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
    llm.createAssistantMessage({ source: selection, content: [
      { type: 'tool-call', name: 'read_media', id: callId, arguments: '{}' },
    ] }),
    llm.createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: '{}' }] }),
    llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'notice' }] }),
  ]
  const ids = messages.map(m => m.id)
  assert.ok(ids.every(id => typeof id === 'string' && id.length > 0))
  assert.equal(new Set(ids).size, messages.length)
  let received
  class OfflineAdapter extends llm.LlmAdapter {
    async * stream(options) {
      received = options.messages
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter([route.provider], new OfflineAdapter())
  for await (const chunk of ctx.llm.stream({ ...selection, sessionId: agent.id, messages, signal })) {
    assert.notEqual(chunk.reason?.kind, 'error', chunk.reason?.failure?.message)
  }
  assert.deepEqual(received.map(m => m.id), ids)
  assert.deepEqual(received.map(m => m.source.kind), ['user', 'model', 'tool', 'runtime-context'])
  assert.equal(received[2].source.callId, callId)
  assert.equal(received[2].toolCallId, callId)
  console.log('passed: SDK message identities, sources, tool result and offline LLM dispatch')
}
console.log(sdk('dsh-tools/package.json').version, 'passed: empty session, switch, stale call, endpoint, API, restore')
