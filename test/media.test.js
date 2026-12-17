import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { MediaSession, augment, hasFiles } from '../attachments.js'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decode, probe } from '../media.js'

const require = createRequire(import.meta.url)
const ffmpeg = require.resolve('@ffmpeg-installer/win32-x64/ffmpeg.exe')
const ffprobe = require.resolve('@ffprobe-installer/win32-x64/ffprobe.exe')
let dir, movie, wave
const sine = 'sine=frequency=500:sample_rate=48000:duration=2'

function generate(...args) {
  execFileSync(ffmpeg, ['-nostdin', '-v', 'error', ...args], { windowsHide: true })
}

before(async () => {
  dir = await mkdtemp(fileURLToPath(new URL('./media-', import.meta.url)))
  movie = join(dir, 'movie')
  wave = join(dir, 'wave')
  generate('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=4',
    '-itsoffset', '1', '-f', 'lavfi', '-i', sine, '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'mp4', movie)
  generate('-f', 'lavfi', '-i', sine, '-ac', '2', '-f', 'wav', wave)
})
after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

const human = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const signal = new AbortController().signal
const local = {
  agents: { get: () => ({ session: {} }) },
  llm: { resolveModelInfo: () => ({ inputModalities: ['image'] }) },
  get: key => ({
    fs: { processPathFromHostPath: p => p, resolve: p => p, processPath: p => p },
    workingDirectory: { get: () => dir },
  })[key],
}

test('a path works without uploads, mentions or previous messages, then remains usable by ID', async () => {
  const route = { audio: true }
  const session = new MediaSession(local, 'direct', route)
  const info = JSON.parse(await session.execute({ path: movie }, signal, []))
  assert.equal(info.status, 'metadata')
  assert.equal(info.duration_seconds, 4)
  assert.equal(info.has_audio, true)
  assert.equal(session.clips.size, 0)
  const messages = [human('check the sound')]
  const args = { path: 'movie', start_seconds: 1, end_seconds: 2, modalities: ['frames', 'audio'] }
  const result = await session.execute(args, signal, messages)
  messages.push({ role: 'assistant', content: [{ type: 'tool-call', name: 'read_media', id: 'c2', arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: result }] })
  const state = await session.prepare({ messages }, route, signal)
  assert.equal(state.handles.size, 0)
  assert.equal(state.results.size, 1)
  const output = await augment({ input: [{ type: 'function_call_output', call_id: 'c2', output: result }] }, state)
  assert.deepEqual(output.input[1].content.map(b => b.type), ['input_text', 'input_text', 'input_image', 'input_text', 'input_audio'])
  session.releaseClips()
  messages.push(human('listen again'))
  assert.equal((await session.prepare({ messages }, route, signal)).results.size, 0)
  const followUp = { media_id: info.media_id, modalities: ['audio'], start_seconds: 1, end_seconds: 1.5 }
  assert.ok(JSON.parse(await session.execute(followUp, signal, messages)).audio)
  await assert.rejects(new MediaSession(local, 'other', route).execute(followUp, signal, []), /current conversation/)
})

test('model-selected paths reject incompatible reads and remote targets', async () => {
  const video = new MediaSession(local, 'v', { nativeVideo: true })
  const both = new MediaSession(local, 'both', { audio: true, nativeVideo: true })
  const audio = new MediaSession(local, 'a', { audio: true })
  await assert.rejects(video.execute({ path: wave }, signal), /Enable Audio/)
  await assert.rejects(both.execute({ path: movie, modalities: ['frames'] }, signal), /Use upload_video/)
  await assert.rejects(audio.execute({ path: movie, upload_video: true }, signal), /Enable Video/)
  await assert.rejects(both.execute({ path: movie, upload_video: true, end_seconds: 2 }, signal), /whole MP4/)
  assert.equal(JSON.parse(await audio.execute({ path: movie }, signal)).kind, 'video')
  assert.equal(JSON.parse(await audio.execute({ path: wave, modalities: [] }, signal)).kind, 'audio')
  assert.equal(JSON.parse(await audio.execute({ path: wave, modalities: ['audio'] }, signal)).audio, true)
  await assert.rejects(audio.execute({ path: 'https://example.test/a.mp4' }, signal), /local file path/)
  await assert.rejects(audio.execute({ path: movie, media_id: 'one' }, signal), /exactly one/)
  await assert.rejects(audio.execute({}, signal), /exactly one/)
})

test('Audio without Image can listen to a video, but cannot send any frames', async () => {
  const route = { audio: true }
  const ctx = { ...local, llm: { resolveModelInfo: () => ({ inputModalities: ['text'] }) } }
  const session = new MediaSession(ctx, 'no-image', route)
  const args = { path: movie, start_seconds: 1, end_seconds: 2, modalities: ['frames', 'audio'] }
  const result = await session.execute(args, signal)
  assert.equal(JSON.parse(result).frames_omitted, 'image_disabled')
  assert.deepEqual(JSON.parse(result).frames, [])
  const messages = [human('listen'), { role: 'assistant', content: [{ type: 'tool-call', name: 'read_media', id: 'listen', arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: 'listen', content: [{ type: 'text', text: result }] }]
  const state = await session.prepare({ messages }, route, signal)
  const body = await augment({ input: [{ type: 'function_call_output', call_id: 'listen', output: result }] }, state)
  assert.deepEqual(body.input.at(-1).content.filter(b => b.type !== 'input_text').map(b => b.type), ['input_audio'])
  await assert.rejects(session.execute({ ...args, modalities: ['frames'] }, signal), /Enable Image/)
})

test('only current explicit human @mentions trigger automatic local preparation', () => {
  const route = { video: true, audio: true }
  const example = human('请查看 @"C:\\Media\\星空：录像 20-04-01.mp4" 的画面')
  assert.ok(hasFiles([example], route))
  assert.ok(hasFiles([human('请看@film.mp4。')], route))
  assert.ok(!hasFiles([example, human('other request')], route))
  for (const value of ['a.wav', 'a@demo.wav', '@https://other/a.wav', '@\\\\server\\a.wav', '`@demo.wav`', '@C:\\a.txt:track.wav', '@con.mp4']) {
    assert.ok(!hasFiles([human(value)], route), value)
  }
  assert.ok(!hasFiles([{ ...example, source: { kind: 'relay' } }], route))
  assert.ok(!hasFiles([human('@note.wav')], { video: true }))
})

test('quoted Chinese local MP4 path gives metadata then native frames and audio in the same conversation', async () => {
  const file = join(dir, '录屏：音乐 20-04-01.mp4')
  await copyFile(movie, file)
  const msg = human(`观察 @"${file}" 的内容`)
  const session = new MediaSession(local, 'local-media')
  const messages = [msg]
  const route = { audio: true }
  const state = await session.prepare({ messages }, route, signal)
  const initial = { role: 'user', content: [{ type: 'input_text', text: msg.content[0].text }] }
  const first = await augment({ input: [initial] }, state)
  const wire = JSON.stringify(first)
  assert.ok(!wire.includes('base64') && !wire.includes('media-') && wire.includes('duration_seconds'))
  const [id] = session.items.keys()
  assert.ok(session.authorized(id, messages))
  assert.ok(!session.authorized(id, [...messages, human('other')]))
  const args = { media_id: id, start_seconds: 1, end_seconds: 3, modalities: ['frames', 'audio'] }
  const result = await session.execute(args, signal)
  messages.push({ role: 'assistant', content: [{ type: 'tool-call', name: 'read_media', id: 'c1', arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: result }] })
  const replay = await session.prepare({ messages }, route, signal)
  const answer = await augment({ input: [initial, { type: 'function_call_output', call_id: 'c1', output: result }] }, replay)
  const parts = answer.input.at(-1).content
  assert.equal(parts.filter(b => b.type === 'input_image').length, 2)
  assert.match(parts.at(-1).audio_url, /^data:audio\/wav;base64,/)
  await writeFile(file, 'changed')
  await assert.rejects(session.execute(args, signal), /changed/)
})

test('relative @ audio uses session working directory, preserves bytes, and respects host mapping', async () => {
  await copyFile(wave, join(dir, 'tone.wav'))
  const messages = [human('听 @tone.wav。')]
  const session = new MediaSession(local, 'audio')
  const state = await session.prepare({ messages }, { audio: true }, signal)
  const body = await augment({ input: [{ role: 'user', content: messages[0].content[0].text }] }, state)
  const audio = body.input[0].content.find(b => b.type === 'input_audio')
  assert.equal(audio.audio_url, `data:audio/wav;base64,${(await readFile(wave)).toString('base64')}`)
  const remote = new MediaSession({ ...local, get: key => key === 'fs' ? { processPathFromHostPath: () => undefined } : local.get(key) }, 'remote')
  await remote.prepare({ messages }, { audio: true }, signal)
  assert.equal(remote.items.size, 0)
})

test('extensionless MP4 preserves source frame times and delayed audio after a fractional seek', async () => {
  const meta = await probe(movie)
  assert.deepEqual(meta, { kind: 'video', width: 320, height: 180, fps: 10, duration: 4, hasAudio: true, mime: null })
  const { frames, audio, start, end } = await decode(movie, meta, {
    start_seconds: 0.35, end_seconds: 2.35, modalities: ['frames', 'audio'], fps: 2,
    max_edge: 80, crop: { x: 0.25, y: 0, width: 0.5, height: 0.5 },
  })
  assert.equal(start, 0.35)
  assert.equal(end, 2.35)
  assert.deepEqual(frames.map(f => Number(f.time.toFixed(5))), [0.4, 0.9, 1.4, 1.9])
  for (const frame of frames) {
    assert.equal(frame.bytes.readUInt16BE(), 0xffd8)
    assert.equal(frame.bytes.readUInt16BE(frame.bytes.length - 2), 0xffd9)
  }
  const size = execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'],
    { input: frames[0].bytes, windowsHide: true })
  assert.equal(size.toString().trim(), '80,45')
  assert.equal(audio.length, 44 + 2 * 48000)
  assert.ok(audio.subarray(44, 44 + 24000).every(b => !b))
  assert.ok(audio.subarray(44 + 36000, 44 + 48000).some(Boolean))
})

test('default sampling retains delayed video PTS and respects the requested end', async () => {
  const file = join(dir, 'late-video')
  generate('-f', 'lavfi', '-i', sine, '-itsoffset', '0.6', '-f', 'lavfi', '-i',
    'testsrc2=size=1280x720:rate=10:duration=2', '-vsync', '0', '-c:v', 'mpeg4', '-c:a', 'aac', '-f', 'mp4', file)
  const meta = await probe(file)
  const { frames } = await decode(file, meta, { modalities: ['frames'], end_seconds: 2 })
  assert.deepEqual(frames.map(f => f.time), [0.6, 1])
  const size = execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'],
    { input: frames[0].bytes, windowsHide: true })
  assert.equal(size.toString().trim(), '1024,576')
})

test('windows wholly outside the audio track produce silence', async () => {
  const meta = await probe(movie)
  for (const start of [0, 3.5]) {
    const { audio } = await decode(movie, meta, { modalities: ['audio'], start_seconds: start, end_seconds: start + 0.5 })
    assert.equal(audio.length, 24044)
    assert.ok(audio.subarray(44).every(byte => byte === 0))
  }
})

test('a full 64-frame window has no duplicate final frame and no audio', async () => {
  const file = join(dir, 'video-only')
  generate('-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=16:duration=8', '-c:v', 'mpeg4', '-f', 'mp4', file)
  const meta = await probe(file)
  assert.equal(meta.hasAudio, false)
  await assert.rejects(decode(file, meta, { modalities: ['audio'] }))
  const { frames, audio } = await decode(file, meta, { modalities: ['frames'], fps: 8 })
  assert.equal(audio, undefined)
  assert.deepEqual(frames.map(f => f.time), Array.from({ length: 64 }, (_, i) => i / 8))
})

test('explicit Astra defaults on short M4A use EOF in receipts and Responses playback', async () => {
  const path = join(dir, 'short.m4a')
  generate('-f', 'lavfi', '-i', sine, '-c:a', 'aac', path)
  const route = { audio: true }
  const session = new MediaSession(local, 'short', route)
  const args = { path, media_id: '', start_seconds: 0, end_seconds: 300, modalities: ['audio'],
    fps: 1, max_edge: 1024, crop: { height: 1, width: 1, x: 0, y: 0 } }
  const info = JSON.parse(await session.execute({ ...args, modalities: [] }, signal))
  const result = await session.execute(args, signal)
  const receipt = JSON.parse(result)
  assert.equal(receipt.end, info.duration_seconds)
  assert.equal(receipt.start, 0)
  assert.equal(receipt.audio, true)
  assert.deepEqual(receipt.frames, [])
  session.releaseClips()
  const messages = [human('listen'),
    { role: 'assistant', content: [{ type: 'tool-call', name: 'read_media', id: 'm4a', arguments: JSON.stringify(args) }] },
    { role: 'tool', toolCallId: 'm4a', content: [{ type: 'text', text: result }] }]
  const state = await session.prepare({ messages }, route, signal)
  const output = await augment({ input: [{ type: 'function_call_output', call_id: 'm4a', output: result }] }, state)
  const parts = output.input[1].content
  assert.equal(parts[1].text, `Audio 0–${receipt.end}s`)
  assert.equal(parts[2].type, 'input_audio')
  const wav = Buffer.from(parts[2].audio_url.split(',')[1], 'base64')
  assert.equal(wav.length, 44 + 2 * Math.round(receipt.end * 24000))
  assert.ok(wav.subarray(44).some(Boolean))
  const byId = await session.execute({ path: '', media_id: receipt.media_id, modalities: ['audio'] }, signal)
  assert.deepEqual(JSON.parse(byId), receipt)
})

test('clip to EOF before checking frame and audio budgets; reject invalid intervals', async () => {
  const meta = await probe(movie)
  const clip = await decode(movie, meta, { start_seconds: 1, end_seconds: 900, modalities: ['frames', 'audio'] })
  assert.equal(clip.end, meta.duration)
  assert.deepEqual(clip.frames.map(f => f.time), [1, 2, 3])
  for (const start_seconds of [-1, 4, 10, NaN]) {
    await assert.rejects(decode(movie, meta, { start_seconds, end_seconds: 300, modalities: ['audio'] }), /start_seconds.*< 4/)
  }
  for (const end_seconds of [0, 1, NaN, Infinity]) {
    await assert.rejects(decode(movie, meta, { start_seconds: 1, end_seconds, modalities: ['audio'] }), /Invalid end_seconds/)
  }
  await assert.rejects(decode(movie, { ...meta, duration: 301 }, { end_seconds: 900, modalities: ['audio'] }), /300 seconds/)
})

test('WAV input becomes a finite 24 kHz mono PCM WAV', async () => {
  const meta = await probe(wave)
  assert.deepEqual(meta, { kind: 'audio', width: 0, height: 0, fps: 0, duration: 2, hasAudio: true, mime: 'audio/wav' })
  const { frames, audio } = await decode(wave, meta, { modalities: ['audio'], start_seconds: 0.1, end_seconds: 0.6 })
  assert.deepEqual(frames, [])
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(audio.readUInt32LE(4), audio.length - 8)
  assert.equal(audio.readUInt16LE(22), 1)
  assert.equal(audio.readUInt32LE(24), 24000)
  assert.equal(audio.readUInt16LE(34), 16)
  assert.equal(audio.readUInt32LE(40), 24000)
  assert.ok(audio.subarray(44).some(Boolean))
})

test('detects supported direct audio formats without relying on suffixes', async () => {
  for (const [format, codec, mime] of [['mp4', 'aac', 'audio/mp4'], ['ogg', 'libopus', 'audio/ogg'],
    ['webm', 'libopus', 'audio/webm'], ['mp3', 'libmp3lame', 'audio/mpeg'], ['flac', 'flac', null]]) {
    const path = join(dir, `attachment-${format}`)
    generate('-f', 'lavfi', '-i', sine, '-c:a', codec, '-f', format, path)
    assert.equal((await probe(path)).mime, mime, format)
  }
})

test('rejects nonmedia, playlists, URL inputs and invalid requests', async () => {
  const file = join(dir, 'playlist.m3u8')
  await writeFile(file, '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nwave\n#EXT-X-ENDLIST\n')
  await assert.rejects(probe(file))
  await writeFile(file, 'plain text')
  await assert.rejects(probe(file))
  await assert.rejects(probe('https://example.org/a.mp4'), /local/)
  const meta = { ...await probe(movie), duration: 400 }
  for (const overrides of [{ fps: 9 }, { fps: NaN }, { max_edge: 2049 }, { end_seconds: 65 },
    { start_seconds: -1 }, { start_seconds: 2 }, { crop: { x: 0.9, y: 0, width: 0.5, height: 1 } },
    { modalities: ['audio'], end_seconds: 301 }, { modalities: ['other'] }]) {
    await assert.rejects(decode(movie, meta, { modalities: ['frames'], end_seconds: 2, ...overrides }))
  }
})

test('honors cancellation before probing and during decoding', async () => {
  const meta = await probe(movie)
  const controller = new AbortController()
  const result = decode(movie, meta, { modalities: ['frames'] }, controller.signal)
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(result, { name: 'AbortError' })
  await assert.rejects(probe(movie, controller.signal), { name: 'AbortError' })
})
