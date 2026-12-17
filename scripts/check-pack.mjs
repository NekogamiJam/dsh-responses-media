import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
const manifest = json('package.json')
const [pack] = json(process.argv[2])
assert.equal(manifest.name, 'dsh-responses-media')
assert.equal(manifest.repository.url, 'git+https://github.com/NekogamiJam/dsh-responses-media.git')
assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
assert.equal(manifest.publishConfig.access, 'public')
assert.equal(pack.filename, `${manifest.name}-${manifest.version}.tgz`)
const expected = [
  'LICENSE', 'README.md', 'README.en-US.md', 'TESTING.zh-CN.md', 'package.json',
  'attachments.js', 'client.js', 'hosted-video.js', 'index.js', 'media.js', 'replay.js', 'references.js', 'transport.js',
  'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json',
]
assert.deepEqual(pack.files.map(file => file.path).sort(), expected.sort())
for (const locale of ['zh', 'en']) assert(json(`locale/${locale}.json`).meta.description)
console.log(pack.filename, pack.integrity)
