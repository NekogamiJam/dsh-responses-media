// Run with the host's Node runtime and DSH_INSTALL_DIR pointing at its SDK.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { sha } from '../attachments.js'
import { apply, Config } from '../index.js'

const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const sdk = name => host(`@deepseek-ai/${name}`)
const ctx = new (sdk('cordis').Context)()
new (sdk('dsh-system-prompt').default)(ctx, { toolOrder: ['<unlisted-tools>'] })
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
provide('llm', { listConfigurableProviders: () => [{ provider: route.provider, settingsNs: 'mock', settingsPath: [] }] })
provide('settings', { configure: () => () => {}, describe: () => [{ ns: 'mock', value: profile }] })
apply(ctx, Config({ routes: [route] }))
const signal = new AbortController().signal
async function lookup() {
  if (newer) return ctx.tools.getAll(agent).find(tool => tool.name === 'read_media')
  const step = await ctx.tools.resolve({ agent, modelSelection: selection, signal })
  try { return ctx.tools.get('read_media', agent, step) } finally { step.dispose() }
}
const initial = await lookup()
assert.ok(initial, 'empty session must offer read_media')
for (const next of [{ provider: 'demo', model: 'disabled' }, { provider: 'other', model: 'enabled' }]) {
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
console.log(sdk('dsh-tools/package.json').version, 'passed: empty session, switch, stale call, endpoint, API, restore')
