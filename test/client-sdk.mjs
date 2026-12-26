// Exercise the client bundle's settings dependency with the selected DSH Cordis SDK.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { version } = host('@deepseek-ai/dsh-tools/package.json')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const { evaluatePluginCompatibility } = host('@deepseek-ai/dsh-app-boot')
assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
for (const supported of ['0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.99']) {
  assert.equal(evaluatePluginCompatibility(manifest, {}, supported), undefined, `must allow DSH ${supported}`)
}
for (const excluded of ['0.2.3-alpha.1', '0.4.0-alpha.3', '0.4.0-beta.1', '0.4.0-rc.0', '0.5.0-alpha.1', '0.5.0']) {
  assert.ok(evaluatePluginCompatibility(manifest, {}, excluded), `must not allow DSH ${excluded}`)
}
const key = version.startsWith('0.4.') ? 'remote:settings' : 'remote.settings'
const slot = 'settings.models.provider-card'
const provider = { provider: 'demo' }
let client
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
runInNewContext(source, { window: { __ModuleLoader__: { load(bundle) {
  const modules = { react: { createElement: (_type, props) => props }, 'react-dom': {} }
  client = bundle.factory(name => modules[name])
} } } })

const ctx = new Context()
const give = (name, value) => {
  ctx.provide(name)
  ctx.set(name, value)
}
const registrations = []
give('slots', {
  inject(name, add) { assert.equal(name, slot); return add() },
  register(options, render) {
    assert.equal(options.name, slot)
    assert.equal(options.key, 'llm-pi-ai')
    registrations.push(render)
  },
})
give('locale', { register: () => () => {}, bind: () => value => value })
give('remote', {})
ctx.plugin(client)
await setImmediate()
assert.equal(registrations.length, 0, 'wait for the settings namespace')
const settings = { describe() {}, mutate() {} }
give(key, settings)
await setImmediate()
assert.equal(registrations.length, 1, 'mount exactly once even if both spellings resolve')
assert.equal(registrations[0]({ provider, configured: false }), null)
assert.equal(registrations[0]({ provider, configured: true }).settings, settings)
console.log(`${version} passed: provider slot waits for ${key} and mounts once`)
