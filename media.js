import { spawn } from 'node:child_process'
import { open, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(import.meta.url)
const rate = 24000
export class MediaBudgetError extends Error {}
const formats = 'mov,matroska,webm,avi,asf,mpeg,mpegts,flv,ogg,mp3,wav,aac,flac,aiff,ac3,amr,caf,w64,wv,ape'

async function localFile(path) {
  if (typeof path !== 'string' || !path || /^(?![a-z]:[\\/])[a-z][\w+.-]*:/i.test(path)) {
    throw new Error('Expected a local media file')
  }
  const file = resolve(path)
  if (/^[\\/]{2}/.test(file) || !(await stat(file)).isFile()) throw new Error('Expected a local regular file')
  return file
}

function inputArgs(file) {
  return ['-protocol_whitelist', 'file', '-format_whitelist', formats, '-i', file]
}

// Share two slots across conversations so a parallel tool batch cannot launch
// an unbounded number of decoders. A cancelled waiter never starts a process.
const waiters = new Set()
let active = 0
async function run(tool, args, limit, signal) {
  signal?.throwIfAborted()
  if (active >= 2) {
    await new Promise((resolve, reject) => {
      function admit() {
        waiters.delete(admit)
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      function cancel() {
        waiters.delete(admit)
        reject(signal.reason)
      }
      waiters.add(admit)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  } else active++
  try {
    return await runProcess(tool, args, limit, signal)
  } finally {
    const next = waiters.values().next().value
    if (next) next()
    else active--
  }
}

function runProcess(tool, args, limit, signal) {
  signal?.throwIfAborted()
  let exe
  try {
    exe = require.resolve(`@${tool}-installer/win32-x64/${tool}.exe`)
  } catch (cause) {
    if (cause.code !== 'MODULE_NOT_FOUND') throw cause
    throw new Error(`Responses Media: ${tool} dependency is unavailable. Restart DSH Desktop after switching plugin sources. If this persists, reinstall dsh-responses-media and its Windows x64 dependencies.`, { cause })
  }
  return new Promise((accept, reject) => {
    const child = spawn(exe, ['-hide_banner', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = []
    let size = 0
    let log = ''
    let failure
    function stop(error) {
      failure ??= error
      child.kill()
    }
    const abort = () => stop(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => stop(new Error(`${tool} timed out`)), tool === 'ffprobe' ? 15000 : 90000)
    child.on('error', error => { failure ??= error })
    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > limit) stop(new MediaBudgetError('Decoded media exceeds byte limit. Request a shorter interval, lower fps, or smaller max_edge.'))
      else output.push(chunk)
    })
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (log.length > 512 * 1024) stop(new Error('Media diagnostics exceed limit'))
      else log += chunk
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`${tool} failed: ${log.trim().slice(-600)}`))
      else accept({ bytes: Buffer.concat(output, size), log })
    })
  })
}

async function directMime(file, format, codec) {
  const handle = await open(file, 'r')
  const header = Buffer.alloc(256)
  try {
    await handle.read(header, 0, header.length, 0)
  } finally {
    await handle.close()
  }
  const signature = header.toString('latin1')
  if (format === 'wav' && /^pcm_(u8|s16le|s24le|s32le)$/.test(codec) && signature.startsWith('RIFF') && signature.slice(8, 12) === 'WAVE') return 'audio/wav'
  if (format === 'mp3' && codec === 'mp3') return 'audio/mpeg'
  if (format === 'mov' && ['aac', 'alac'].includes(codec) && /^ftyp(M4A |isom|iso2|mp4[12])/.test(signature.slice(4))) return 'audio/mp4'
  if (['opus', 'vorbis'].includes(codec)) {
    if (format === 'ogg' && signature.startsWith('OggS')) return 'audio/ogg'
    if (format === 'matroska' && signature.includes('\x42\x82\x84webm')) return 'audio/webm'
  }
  return null
}

function frameRate(value) {
  const [num, den] = (value || '').split('/').map(Number)
  return den && num > 0 ? num / den : 0
}

export async function probe(path, signal) {
  signal?.throwIfAborted()
  const file = await localFile(path)
  const fields = [
    'format=format_name,duration',
    'stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels',
    'stream_disposition=attached_pic',
    'stream_side_data=rotation',
  ].join(':')
  const { bytes } = await run('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries', fields, ...inputArgs(file)], 256 * 1024, signal)
  const { streams, format } = JSON.parse(bytes)
  const duration = Number(format.duration)
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.find(s => s.codec_type === 'audio')
  if ((!video && !audio) || !Number.isFinite(duration) || duration <= 0) throw new Error('Expected audio or video with finite duration')
  if (audio && (!audio.codec_name || !(audio.sample_rate > 0 && audio.channels > 0))) throw new Error('Invalid audio track')
  let width = video?.width || 0
  let height = video?.height || 0
  if (video && (!video.codec_name || !width || !height || width * height > 4096 * 4096 * 2)) throw new Error('Invalid or oversized video track')
  if (video?.side_data_list?.some(s => Math.abs(s.rotation) % 180 === 90)) [width, height] = [height, width]
  const mime = !video && streams.length === 1
    ? await directMime(file, format.format_name.split(',')[0], audio.codec_name)
    : null
  const fps = frameRate(video?.avg_frame_rate) || frameRate(video?.r_frame_rate)
  signal?.throwIfAborted()
  return { kind: video ? 'video' : 'audio', duration, width, height, fps, hasAudio: Boolean(audio), mime }
}

function frameFilter(meta, fps, edge, crop, duration) {
  if (!(Number.isFinite(fps) && fps > 0 && fps <= 8)) throw new Error('Use fps in (0, 8]')
  if (Math.ceil(duration * fps - 1e-9) > 64) throw new MediaBudgetError('At most 64 frames. Request a shorter interval or lower fps.')
  if (!Number.isInteger(edge) || edge < 1 || edge > 2048) throw new Error('max_edge must be an integer from 1 to 2048')
  // Select the first source frame in each requested interval. Preserve its PTS even for variable frame rates.
  const filters = ['settb=AVTB', `trim=start=0:end=${duration.toFixed(6)}`,
    `select='isnan(prev_selected_t)+gt(floor(t*${fps}),floor(prev_selected_t*${fps}))'`, 'showinfo']
  let { width, height } = meta
  if (crop !== undefined) {
    const { x, y, width: w, height: h } = crop ?? {}
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1 || y + h > 1) throw new Error('Expected normalized crop within the frame')
    const left = Math.floor(x * width)
    const top = Math.floor(y * height)
    width = Math.ceil((x + w) * width) - left
    height = Math.ceil((y + h) * height) - top
    filters.push(`crop=${width}:${height}:${left}:${top}:exact=1`)
  }
  const scale = Math.min(1, edge / Math.max(width, height))
  filters.push(`scale=${Math.max(1, Math.round(width * scale))}:${Math.max(1, Math.round(height * scale))}`)
  return filters.join(',')
}

function framesFrom({ bytes, log }, start) {
  const frames = []
  let offset = 0
  for (const match of log.matchAll(/\[Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)/g)) {
    const end = bytes.indexOf(Buffer.from([0xff, 0xd9]), offset)
    if (end < 0 || bytes.readUInt16BE(offset) !== 0xffd8) throw new Error('Invalid decoded JPEG')
    frames.push({ time: start + Number(match[1]) / 1e6, bytes: bytes.subarray(offset, end + 2) })
    offset = end + 2
  }
  if (offset !== bytes.length || !frames.length) throw new Error('No timestamped frames found in this interval')
  return frames
}

function wav(pcm, samples) {
  // Zero-fill the rest of the requested interval if the audio track ends early.
  const bytes = Buffer.alloc(44 + samples * 2)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(samples * 2, 40)
  pcm.copy(bytes, 44)
  return bytes
}

export function decodePlan(meta, args) {
  const { start_seconds: start = 0, end_seconds: requestedEnd = meta.duration, modalities, fps = 1, max_edge: edge = 1024, crop } = args
  if (!Number.isFinite(start) || start < 0 || start >= meta.duration) {
    throw new Error(`Invalid start_seconds: ${start}. Choose 0 <= start_seconds < ${meta.duration} (media duration in seconds).`)
  }
  if (!Number.isFinite(requestedEnd) || requestedEnd <= start) {
    throw new Error(`Invalid end_seconds: ${requestedEnd}. Choose a finite end_seconds greater than ${start} or omit it to read to ${meta.duration} seconds.`)
  }
  // Apply both audio and frame budgets to the portion that exists on disk.
  const end = Math.min(requestedEnd, meta.duration)
  if (!Array.isArray(modalities) || !modalities.length || modalities.some(m => !['audio', 'frames'].includes(m))) throw new Error('Invalid modalities')
  const duration = end - start
  const audio = modalities.includes('audio')
  const frames = modalities.includes('frames')
  if (audio && !meta.hasAudio) throw new Error('Audio requires an audio track')
  if (audio && duration > 300) throw new MediaBudgetError('Audio is limited to at most 300 seconds. Request a shorter interval.')
  if (frames && meta.kind !== 'video') throw new Error('Frames require video')
  return { start, end, duration, frames, audio, filter: frames && frameFilter(meta, fps, edge, crop, duration) }
}

export async function decode(path, meta, args, signal) {
  signal?.throwIfAborted()
  const { start, end, duration, frames, audio, filter } = decodePlan(meta, args)
  const file = await localFile(path)
  const input = ['-nostdin', '-nostats', '-threads', '2', '-ss', start.toFixed(6), '-t', duration.toFixed(6), ...inputArgs(file)]
  const result = { frames: [], start, end }
  if (frames) {
    const jpeg = await run('ffmpeg', [...input, '-map', '0:V:0', '-vf', filter, '-vsync', '0', '-frames:v', '64',
      '-threads', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1'], 48 * 1024 * 1024, signal)
    result.frames = framesFrom(jpeg, start)
  }
  if (audio) {
    const samples = Math.round(duration * rate)
    // ffmpeg rebases input timestamps to the seek point. Fill leading gaps and preserve late starts.
    const { bytes } = await run('ffmpeg', ['-v', 'error', ...input, '-map', '0:a:0', '-af',
      `aresample=${rate}:async=1:first_pts=0,atrim=end_sample=${samples}`, '-ac', '1', '-f', 's16le', 'pipe:1'], samples * 2, signal)
    result.audio = wav(bytes, samples)
  }
  return result
}
