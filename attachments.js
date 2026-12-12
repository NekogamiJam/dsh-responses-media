import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { decode, probe } from './media.js'
import { references, resolveReference, checkReference, readAudio, pathReference } from './references.js'

export const sha = value => createHash('sha256').update(value).digest('hex')
const MiB = 1024 ** 2
const maxAudio = 64 * MiB
const maxMedia = 80 * MiB
const maxDataURL = 50 * MiB
const isUser = message => message.role === 'user' && message.source?.kind === 'user'
const audioExt = /\.(mp3|wav|wave|m4a|weba|ogg|opus|flac|aac|oga|aiff?|ac3|amr|caf|wma)$/i
const videoExt = /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|m2ts|wmv|flv|ogv|3gp)$/i

function candidate({ name, mediaType = '' }, route) {
  if (audioExt.test(name)) return route.audio
  if (/\.(webm|mp4|mkv|ogg)$/i.test(name)) return route.audio || route.video
  if (videoExt.test(name)) return route.video
  return (route.audio && mediaType.startsWith('audio/')) || (route.video && mediaType.startsWith('video/'))
}

export function hasFiles(messages, route) {
  if (!route) return false
  if (messages.some(m => isUser(m) && m.content.some(b => b.type === 'file' && candidate(b.attachment, route)))) return true
  for (const ref of references(messages.findLast(isUser))) if (candidate(ref, route)) return true
  return false
}

async function verify(store, ref, signal, collect = false) {
  const hash = createHash('sha256')
  let length = 0
  const chunks = []
  for await (const chunk of store.readFileStream(ref, signal)) {
    signal.throwIfAborted()
    length += chunk.length
    if (length > ref.bytes) throw new Error('Media size mismatch')
    hash.update(chunk)
    if (collect) chunks.push(chunk)
  }
  if (length !== ref.bytes || `sha256:${hash.digest('hex')}` !== ref.attachmentId) throw new Error('Media verification failed')
  if (collect) return Buffer.concat(chunks, length)
}

function describe(item) {
  const { kind, duration, width, height, fps, hasAudio } = item.meta
  return { media_id: item.id, name: item.ref.name, kind, duration_seconds: duration, width, height, fps, has_audio: hasAudio }
}

// Only a matching model call and its successful DSH result can authorize replay.
function selections(messages, items) {
  const calls = new Map()
  const results = new Map()
  for (const msg of messages) {
    if (isUser(msg)) results.clear()
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call' && block.name === 'read_media') calls.set(block.id, block)
      }
    }
    if (msg.role !== 'tool' || msg.isError || !calls.has(msg.toolCallId)) continue
    const result = msg.content.find(b => b.type === 'text')?.text
    try {
      const receipt = JSON.parse(result)
      const args = JSON.parse(calls.get(msg.toolCallId).arguments)
      const item = items.get(receipt.media_id)
      if (args.path ? item?.ref.requestedPath !== args.path : args.media_id !== receipt.media_id) continue
      if (item && receipt.media_id === item.id && receipt.status === 'decoded') {
        results.set(msg.toolCallId, { item, args, result })
      }
    } catch { /* The result was pruned or replaced by DSH policy. */ }
  }
  return results
}

export class MediaSession {
  constructor(ctx, sessionId, route) {
    this.route = route
    this.controller = new AbortController()
    this.paths = new Map()
    this.ctx = ctx
    this.sessionId = sessionId
    this.checked = new Map()
    this.items = new Map()
    this.clips = new Map()
    this.cacheSize = 0
  }

  async inspect(ref, signal) {
    const store = this.ctx.attachments
    const path = store.fileHostPath(ref)
    if (!path) throw new Error('Media requires local DSH file storage')
    const { size, mtimeMs, ctimeMs } = await stat(path)
    const signature = `${size}/${mtimeMs}/${ctimeMs}`
    const cached = this.checked.get(ref.attachmentId)
    if (cached?.signature === signature && cached.path === path && ref.bytes === size) return cached
    await verify(store, ref, signal)
    const meta = await probe(path, signal)
    const item = { id: 'm_' + sha(`${this.sessionId}/${ref.attachmentId}`).slice(0, 24), ref, path, signature, meta }
    if (this.checked.size >= 128) this.checked.delete(this.checked.keys().next().value)
    this.checked.set(ref.attachmentId, item)
    return item
  }

  async inspectLocal(mention, signal) {
    const agent = this.ctx.agents.get(this.sessionId)
    const ref = await resolveReference(this.ctx, agent, mention, signal)
    const id = 'm_' + sha(JSON.stringify([this.sessionId, ref.token ?? ref.requestedPath, ref.path, ref.signature])).slice(0, 24)
    const cached = this.paths.get(id) ?? this.items.get(id)
    if (cached) return cached
    const meta = await probe(ref.path, signal)
    await checkReference(ref)
    return { id, ref, path: ref.path, meta }
  }

  authorized(id, messages) {
    const ref = this.items.get(id)?.ref
    if (!ref) return false
    if (this.paths.has(id)) return true
    if (ref.token) {
      for (const mention of references(messages.findLast(isUser))) if (ref.token === mention.token) return true
      return false
    }
    return messages.some(m => isUser(m) && m.content.some(b =>
      b.type === 'file' && b.attachment.attachmentId === ref.attachmentId))
  }

  async prepare(options, route, signal) {
    const items = new Map(this.paths)
    const handles = new Map()
    const lastUser = options.messages.findLastIndex(isUser)
    for (const [index, msg] of options.messages.entries()) {
      if (!isUser(msg)) continue
      for (const block of msg.content) {
        if (block.type !== 'file' || !candidate(block.attachment, route)) continue
        const ref = block.attachment
        const handle = this.ctx.llm.fileRequestText(ref)
        let item
        try {
          item = await this.inspect(ref, signal)
        } catch {
          signal.throwIfAborted()
          handles.set(handle, { error: `Cannot verify or decode ${JSON.stringify(ref.name)}. Check the file or attach it again.` })
          continue
        }
        if (!route[item.meta.kind]) continue
        items.set(item.id, item)
        handles.set(handle, { item, current: index === lastUser })
      }
    }
    for (const mention of references(options.messages[lastUser])) {
      if (!candidate(mention, route)) continue
      try {
        const item = await this.inspectLocal(mention, signal)
        if (!route[item.meta.kind]) continue
        items.set(item.id, item)
        handles.set(mention.token, { item, current: true })
      } catch {
        signal.throwIfAborted()
        handles.set(mention.token, { error: `Cannot open local media ${JSON.stringify(mention.name)}. Check its path or attach the file.` })
      }
    }
    if (route.video && [...handles.values()].some(entry => entry.item?.meta.kind === 'video')) {
      const model = await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      if (!model.inputModalities?.includes('image')) {
        for (const [handle, entry] of handles) {
          if (entry.item?.meta.kind !== 'video') continue
          items.delete(entry.item.id)
          handles.set(handle, { error: 'Responses Media: enable Image input for video' })
        }
      }
    }
    this.items = items
    this.route = route
    const results = selections(options.messages, items)
    if (!results.size) this.releaseClips()
    return { handles, results, signal, route, session: this }
  }

  releaseClips() {
    this.cacheSize = 0
    this.clips.clear()
  }

  async clip(item, args, signal) {
    if (item.ref.signature) await checkReference(item.ref)
    const key = JSON.stringify([item.id, args])
    const cached = this.clips.get(key)
    if (cached) return cached
    if (!item.ref.signature && await this.inspect(item.ref, signal) !== item) throw new Error('Attachment changed. Retry the request.')
    const clip = await decode(item.path, item.meta, args, signal)
    if (item.ref.signature) await checkReference(item.ref)
    const size = clip.frames.reduce((total, frame) => total + frame.bytes.length, clip.audio?.length ?? 0)
    if (size > maxMedia) throw new Error('Selected media exceeds 80 MiB. Reduce the duration, frame rate or frame size.')
    if (this.clips.has(key)) return this.clips.get(key)
    while (this.clips.size && this.cacheSize + size > maxMedia) {
      const [old, value] = this.clips.entries().next().value
      this.cacheSize -= value.size
      this.clips.delete(old)
    }
    clip.size = size
    this.cacheSize += size
    this.clips.set(key, clip)
    return clip
  }

  async execute(args, signal, messages) {
    if (Boolean(args.path) === Boolean(args.media_id)) throw new Error('Provide exactly one of path or media_id')
    signal.throwIfAborted()
    let item
    if (args.path) {
      const local = pathReference(args.path)
      item = await this.inspectLocal({ ...local, requestedPath: args.path }, signal)
    } else {
      item = this.items.get(args.media_id)
      if (!item || (messages && !this.authorized(item.id, messages))) {
        throw new Error('Select a media_id from the current conversation or use path')
      }
      if (item.ref.signature) await checkReference(item.ref)
    }
    const kind = item.meta.kind
    if (!this.route?.[kind]) throw new Error(`The current model has ${kind} input disabled`)
    if (kind === 'video') {
      const model = await this.ctx.llm.resolveModelInfo(this.route.provider, this.route.model, signal)
      if (!model.inputModalities?.includes('image')) throw new Error('Responses Media: enable Image input for video')
    }
    signal.throwIfAborted()
    if (args.path) {
      // Keep path IDs across follow-ups without retaining any decoded bytes when idle.
      if (!this.paths.has(item.id) && this.paths.size >= 128) {
        const oldest = this.paths.keys().next().value
        this.paths.delete(oldest)
        this.items.delete(oldest)
      }
      this.paths.set(item.id, item)
      this.items.set(item.id, item)
    }
    if (!args.modalities?.length) return JSON.stringify({ status: 'metadata', ...describe(item) })
    const clip = await this.clip(item, args, signal)
    return JSON.stringify({ status: 'decoded', media_id: item.id, start: clip.start, end: clip.end,
      frames: clip.frames.map(frame => frame.time), audio: !!clip.audio })
  }
}

const text = value => ({ type: 'input_text', text: value })
const audio = (mime, bytes) => ({ type: 'input_audio', audio_url: `data:${mime};base64,${bytes.toString('base64')}` })

export async function augment(body, state) {
  const { handles, results, session, signal } = state
  if (!Array.isArray(body.input)) throw new Error('Expected a Responses input array')
  const replacements = new Map()
  const inserted = new Map()
  let audioSize = 0
  let total = 0
  let frames = 0
  // Reserve space for the latest selections first, keeping tool outputs in order.
  for (const [callId, { item, args, result }] of [...results].reverse()) {
    // pi-ai serializes call|item differently for named OpenAI and custom routes.
    const aliases = [callId, callId.split('|')[0], callId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64).replace(/_+$/, '')]
    const output = body.input.find(part => part.type === 'function_call_output' && aliases.includes(part.call_id) && !inserted.has(part))
    if (!output) continue
    const visible = typeof output.output === 'string' ? output.output : output.output?.find(b => b.type === 'input_text')?.text
    if (visible !== result) continue
    const clip = await session.clip(item, args, signal)
    const soundSize = clip.audio?.length ?? 0
    if (audioSize + soundSize > maxAudio || total + clip.size > maxMedia || frames + clip.frames.length > 128) {
      inserted.set(output, [text(`Call ${callId} omitted for request size. Read a smaller segment if needed.`)])
      continue
    }
    total += clip.size
    audioSize += soundSize
    frames += clip.frames.length
    const parts = [text(`read_media ${callId}, ${item.id}, ${clip.start}–${clip.end} seconds`)]
    for (const frame of clip.frames) {
      parts.push(text(`${item.id} @ ${frame.time}s`), { type: 'input_image', image_url: `data:image/jpeg;base64,${frame.bytes.toString('base64')}`, detail: 'auto' })
    }
    if (clip.audio) parts.push(text(`Audio ${clip.start}–${clip.end}s`), audio('audio/wav', clip.audio))
    inserted.set(output, parts)
  }
  // rc.5 flattens adjacent text blocks including file handles. rc.1 keeps
  // them distinct. Split only exact handles already verified by the session.
  const orderedHandles = [...handles.keys()].sort((a, b) => b.length - a.length)
  const messages = !handles.size ? body.input : body.input.map(message => {
    if (message.role !== 'user' || !(Array.isArray(message.content) || typeof message.content === 'string')) return message
    const original = typeof message.content === 'string' ? [text(message.content)] : message.content
    const content = original.flatMap(block => {
      if (block.type !== 'input_text' || handles.has(block.text)) return [block]
      let pieces = [block.text]
      for (const handle of orderedHandles) {
        if (!block.text.includes(handle)) continue
        pieces = pieces.flatMap(piece => handles.has(piece) ? [piece]
          : piece.split(handle).flatMap((s, i) => i ? [handle, s] : [s]))
      }
      return pieces.length > 1 ? pieces.filter(Boolean).map(text) : [block]
    })
    return { ...message, content }
  })
  const seen = new Set()
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const part of [...message.content].reverse()) {
      if (part.type !== 'input_text') continue
      const entry = handles.get(part.text)
      if (!entry) continue
      if (entry.error) { replacements.set(part, [text(entry.error)]); continue }
      const { item, current } = entry
      const { ref, meta } = item
      const label = JSON.stringify(describe(item))
      const inline = current && meta.kind === 'audio' && meta.mime && meta.duration <= 1200 && !seen.has(item.id)
        && 4 * Math.ceil(ref.bytes / 3) + meta.mime.length + 13 <= maxDataURL
        && audioSize + ref.bytes <= maxAudio && total + ref.bytes <= maxMedia
      if (inline) {
        const bytes = ref.token ? await readAudio(ref, signal) : await verify(session.ctx.attachments, ref, signal, true)
        audioSize += bytes.length
        total += bytes.length
        replacements.set(part, [text(label), audio(meta.mime, bytes)])
      } else {
        replacements.set(part, [text(`${label}\nUse read_media to inspect specific time ranges of this attachment.`)])
      }
      seen.add(item.id)
    }
  }
  if (handles.size && !replacements.size) throw new Error('DSH media attachment mapping failed')
  const input = []
  const pending = []
  for (const [i, part] of messages.entries()) {
    if (part.role === 'user' && Array.isArray(part.content)) {
      input.push({ ...part, content: part.content.flatMap(block => replacements.get(block) ?? [block]) })
    } else input.push(part)
    if (inserted.has(part)) pending.push(...inserted.get(part))
    if (pending.length && body.input[i + 1]?.type !== 'function_call_output') {
      input.push({ role: 'user', content: pending.splice(0) })
    }
  }
  return { ...body, input }
}
