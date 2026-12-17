import { createHash, randomUUID } from 'node:crypto'
import { maxHostedVideoBytes } from './hosted-video.js'
import { stat } from 'node:fs/promises'
import { ReplayLedger } from './replay.js'
import { decode, decodePlan, probe, MediaBudgetError } from './media.js'
import { references, resolveReference, checkReference, checkReplaySource, readReferenceBytes, pathReference, StaleMediaError } from './references.js'

const staleHint = 'Media changed or is unavailable; the previous bytes were omitted. If still needed and no newer read covers it, call read_media with the original path, not the old media_id; otherwise continue.'
const attachmentHint = 'Attachment could not be verified or is unavailable. Its bytes were omitted. Continue with other inputs; ask for a new attachment only if needed.'
class StaleAttachmentError extends StaleMediaError {
  constructor(cause) { super(cause, attachmentHint) }
}
const recoverableFileError = error => ['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error?.code)
const attachmentSignature = ({ size, mtimeMs, ctimeMs }) => `${size}/${mtimeMs}/${ctimeMs}`

export const sha = value => createHash('sha256').update(value).digest('hex')
const MiB = 1024 ** 2
const maxAudio = 64 * MiB
const maxMedia = 80 * MiB
const maxDataURL = 50 * MiB
const isUser = message => message.role === 'user' && message.source?.kind === 'user'
const audioExt = /\.(mp3|wav|wave|m4a|weba|ogg|opus|flac|aac|oga|aiff?|ac3|amr|caf|wma)$/i
const videoExt = /\.(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|m2ts|wmv|flv|ogv|3gp)$/i

const hosted = (item, route) => item.meta.kind === 'video' && route.nativeVideo === true
const supported = (item, route) => route.audio || hosted(item, route)

function candidate({ name, mediaType = '' }, route) {
  if (mediaType.startsWith('video/')) return route.nativeVideo || route.audio
  if (/\.(webm|mp4|mkv|ogg)$/i.test(name)) return route.audio || route.nativeVideo
  if (videoExt.test(name)) return route.nativeVideo || route.audio
  return route.audio && (audioExt.test(name) || mediaType.startsWith('audio/'))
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
  try {
    for await (const chunk of store.readFileStream(ref, signal)) {
      signal.throwIfAborted()
      length += chunk.length
      if (length > ref.bytes) throw new StaleAttachmentError()
      hash.update(chunk)
      if (collect) chunks.push(chunk)
    }
  } catch (error) {
    signal.throwIfAborted()
    if (recoverableFileError(error)) throw new StaleAttachmentError(error)
    throw error
  }
  if (length !== ref.bytes || `sha256:${hash.digest('hex')}` !== ref.attachmentId) throw new StaleAttachmentError()
  if (collect) return Buffer.concat(chunks, length)
}

function describe(item) {
  const { kind, duration, width, height, fps, hasAudio } = item.meta
  return { media_id: item.id, name: item.ref.name, kind, duration_seconds: duration, width, height, fps, has_audio: hasAudio }
}

function fileKey(msg, position, handle, item) {
  return msg.id == null ? undefined : sha(JSON.stringify(['file', msg.id, position, handle, item.id, item.signature]))
}

function mentionKey(msg, token) {
  return msg.id == null ? undefined : sha(JSON.stringify(['mention', msg.id, token]))
}

// Only a matching model call and its successful DSH result can authorize replay.
function selections(messages, items, lastUser, ledger, visible, liveIds, snapshots = new Map(), media) {
  const origins = new Map()
  const calls = new Map()
  const results = new Map()
  let owner = -1
  for (const [index, msg] of messages.entries()) {
    if (isUser(msg)) {
      owner = index
      for (const block of msg.content) if (block.type === 'file') origins.set(block.attachment.attachmentId, msg.id)
      calls.clear()
    }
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
      const historical = owner !== lastUser || owner < 0
      let item = items.get(receipt.media_id)
      if (historical && (!item || item.ref.token)) item = snapshots.get(messages[owner]?.id)?.get(receipt.media_id)
      if (args.path ? item?.ref.requestedPath !== args.path : args.media_id !== receipt.media_id) continue
      if (item?.ref.attachmentId && !origins.has(item.ref.attachmentId)) continue
      const native = receipt.status === 'hosted' && args.upload_video === true && item && hosted(item, media?.route ?? {})
      if (item && (native || ['metadata', 'decoded'].includes(receipt.status))) liveIds?.add(item.id)
      if (item && receipt.media_id === item.id && (native || receipt.status === 'decoded')) {
        const source = messages[owner]?.id
        const parent = item.ref.token && owner >= 0 ? mentionKey(messages[owner], item.ref.token) : undefined
        const key = source != null ? sha(JSON.stringify(['tool', source, msg.toolCallId,
          calls.get(msg.toolCallId).arguments, result, item.signature, origins.get(item.ref.attachmentId), parent])) : undefined
        if (key) visible.add(key)
        if (native) {
          const authorized = media.hostedIntents.get(receipt.intent) === item.id
          const canUpload = !historical && authorized
          if (key && (canUpload || media.uploads.has(key))) {
            results.set(msg.toolCallId, { item, args, result, key, historical, parent, owner, native: true, canUpload })
          }
          continue
        }
        const clipArgs = receipt.frames_omitted === 'image_disabled' ? { ...args, modalities: ['audio'] } : args
        if (!historical || ledger.records.has(key)) results.set(msg.toolCallId, { item, args: clipArgs, result, key, historical, parent, owner })
      }
    } catch { /* The result was pruned or replaced by DSH policy. */ }
  }
  return results
}

export class MediaSession {
  constructor(ctx, sessionId, route) {
    this.route = route
    this.controller = new AbortController()
    this.ledger = new ReplayLedger()
    this.uploads = new Map()
    this.hostedIntents = new Map()
    this.hostedEpoch = 0
    this.controller.signal.addEventListener('abort', () => {
      this.ledger.clear()
      this.uploads.clear()
      this.hostedIntents.clear()
      this.releaseClips()
      this.paths.clear()
      this.currentMentions.clear()
      this.items.clear()
      this.checked.clear()
    }, { once: true })
    this.paths = new Map()
    this.mentionOwner = undefined
    this.currentMentions = new Map()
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
    const info = await stat(path)
    const signature = attachmentSignature(info)
    const cached = this.checked.get(ref.attachmentId)
    if (cached?.signature === signature && cached.path === path && info.isFile() && ref.bytes === info.size) return cached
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

  async checkReplay(item, signal) {
    if (item.ref.signature) return checkReplaySource(this.ctx, this.ctx.agents.get(this.sessionId), item.ref, signal)
    const path = this.ctx.attachments.fileHostPath(item.ref)
    if (!path || path !== item.path) throw new StaleAttachmentError()
    const info = await stat(path).catch(error => {
      if (recoverableFileError(error)) throw new StaleAttachmentError(error)
      throw error
    })
    signal.throwIfAborted()
    if (!info.isFile() || attachmentSignature(info) !== item.signature) throw new StaleAttachmentError()
  }

  async readHosted(item, signal) {
    if (item.ref.signature) {
      const agent = this.ctx.agents.get(this.sessionId)
      const source = await resolveReference(this.ctx, agent, { path: item.ref.sourcePath }, signal)
      if (source.path !== item.ref.path || source.canonical !== item.ref.canonical || source.signature !== item.ref.signature) {
        throw new StaleMediaError()
      }
      const fs = this.ctx.get('fs')
      if (typeof fs?.readBytes !== 'function') throw new Error('This DSH file provider cannot read original media bytes for hosted video')
      const bytes = await fs.readBytes(source.target, signal, Math.min(item.ref.bytes, maxHostedVideoBytes))
      if (bytes.length !== item.ref.bytes) throw new StaleMediaError()
      await checkReference(source)
      return bytes
    }
    return verify(this.ctx.attachments, item.ref, signal, true)
  }

  async hostedSourceAvailable(item, signal) {
    try {
      if (item.ref.signature) {
        const source = await resolveReference(this.ctx, this.ctx.agents.get(this.sessionId), { path: item.ref.sourcePath }, signal)
        if (source.signature !== item.ref.signature || source.canonical !== item.ref.canonical) return false
      }
      await this.checkReplay(item, signal)
      return true
    } catch {
      signal.throwIfAborted()
      return false
    }
  }

  async prepare(options, route, signal) {
    const hostedEpoch = this.hostedEpoch
    const items = new Map(this.paths)
    const handles = new Map()
    const occurrences = new Map()
    const visible = new Set()
    const register = (handle, entry) => {
      handles.set(handle, entry)
      if (!occurrences.has(handle)) occurrences.set(handle, [])
      occurrences.get(handle).push(entry)
      if (entry.key) visible.add(entry.key)
    }
    const lastUser = options.messages.findLastIndex(isUser)
    const canUpload = !options.messages.slice(lastUser + 1).some(msg => msg.role === 'assistant' || msg.role === 'tool')
    const owner = options.messages[lastUser]?.id ?? options.messages[lastUser]
    if (owner !== this.mentionOwner) {
      this.mentionOwner = owner
      this.currentMentions.clear()
    }
    for (const [index, msg] of options.messages.entries()) {
      if (!isUser(msg)) continue
      for (const [position, block] of msg.content.entries()) {
        if (block.type !== 'file' || !candidate(block.attachment, route)) continue
        const ref = block.attachment
        const handle = this.ctx.llm.fileRequestText(ref)
        let item
        try {
          item = await this.inspect(ref, signal)
        } catch {
          signal.throwIfAborted()
          register(handle, { error: `Cannot verify or decode ${JSON.stringify(ref.name)}. Check the file or attach it again.` })
          continue
        }
        if (!supported(item, route)) continue
        const key = fileKey(msg, position, handle, item)
        const native = hosted(item, route)
        if (!native) items.set(item.id, item)
        register(handle, { item, current: index === lastUser, native, canUpload: index === lastUser && canUpload, key })
      }
    }
    const snapshots = new Map()
    const mentions = new Map()
    for (const [index, msg] of options.messages.entries()) {
      if (!isUser(msg)) continue
      for (const mention of references(msg)) {
        if (!candidate(mention, route)) continue
        const { token } = mention
        const key = mentionKey(msg, token)
        const current = index === lastUser
        const entry = { key, current }
        // Keep empty slots so a later occurrence cannot take over an old message.
        if (!mentions.has(token)) mentions.set(token, [])
        mentions.get(token).push(entry)
        try {
          const upload = route.nativeVideo ? this.uploads.get(key) : undefined
          const record = this.ledger.records.get(key)
          const snapshot = record?.mention && supported(record.mention, route) && Date.now() < this.ledger.expires ? record : undefined
          if (current) {
            const item = this.currentMentions.get(token) ?? upload?.item ?? snapshot?.mention ?? await this.inspectLocal(mention, signal)
            if (!supported(item, route)) continue
            this.currentMentions.set(token, item)
            entry.native = hosted(item, route)
            entry.canUpload = canUpload
            if (!entry.native) {
              items.set(item.id, item)
              if (snapshot?.mention.id === item.id) await this.checkReplay(item, signal)
              else await checkReference(item.ref)
            }
            entry.item = item
          } else if (upload?.item) {
            entry.item = upload.item
            entry.native = true
          } else {
            if (!snapshot) continue
            await this.checkReplay(snapshot.mention, signal)
            entry.item = snapshot.mention
            if (!snapshots.has(msg.id)) snapshots.set(msg.id, new Map())
            snapshots.get(msg.id).set(entry.item.id, entry.item)
          }
          if (key) visible.add(key)
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof StaleMediaError) entry.error = staleHint
          else if (!current) continue
          else entry.error = `Cannot open local media ${JSON.stringify(mention.name)}. Check its path or attach the file.`
        }
        handles.set(token, entry)
      }
    }
    this.items = items
    this.route = route
    const results = selections(options.messages, items, lastUser, this.ledger, visible, undefined, snapshots, this)
    const wantsFrames = [...results.values()].some(r => r.args.modalities?.includes('frames'))
    const framesAllowed = !wantsFrames || !!(await this.ctx.llm.resolveModelInfo(route.provider, route.model, signal)).inputModalities?.includes('image')
    for (const key of this.uploads.keys()) if (!visible.has(key)) this.uploads.delete(key)
    const generation = this.ledger.begin(visible)
    if (![...results.values()].some(r => !r.historical)) this.releaseClips()
    return { handles, occurrences, mentions, results, signal, route, session: this, generation, framesAllowed, hostedEpoch }
  }

  reconcile(messages) {
    this.hostedEpoch++
    // A replace can remove one receipt without affecting other turns. Do not
    // scan paths, probe files or restore anything based on a summary.
    const ids = new Set()
    const visible = new Set()
    const snapshots = new Map()
    for (const msg of messages) {
      if (!isUser(msg)) continue
      for (const { token } of references(msg)) {
        const key = mentionKey(msg, token)
        if (this.uploads.has(key)) visible.add(key)
        const item = this.ledger.records.get(key)?.mention
        if (!item) continue
        visible.add(key)
        if (!snapshots.has(msg.id)) snapshots.set(msg.id, new Map())
        snapshots.get(msg.id).set(item.id, item)
      }
      msg.content.forEach((block, position) => {
        if (block.type !== 'file') return
        const item = this.checked.get(block.attachment.attachmentId)
        if (item) visible.add(fileKey(msg, position, this.ctx.llm.fileRequestText(block.attachment), item))
      })
    }
    selections(messages, this.items, messages.findLastIndex(isUser), this.ledger, visible, ids, snapshots, this)
    this.hostedIntents.clear()
    for (const id of this.paths.keys()) if (!ids.has(id)) {
      this.paths.delete(id)
      this.items.delete(id)
    }
    for (const key of this.uploads.keys()) if (!visible.has(key)) this.uploads.delete(key)
    this.ledger.begin(visible)
    this.releaseClips()
  }

  releaseClips() {
    this.cacheSize = 0
    this.clips.clear()
  }

  async clip(item, args, signal) {
    if (item.ref.signature) await checkReference(item.ref)
    else await this.checkReplay(item, signal)
    const key = JSON.stringify([item.id, decodePlan(item.meta, args)])
    const cached = this.clips.get(key)
    if (cached) return cached
    const clip = await decode(item.path, item.meta, args, signal).catch(async error => {
      signal.throwIfAborted()
      if (item.ref.signature) await checkReference(item.ref)
      else await this.checkReplay(item, signal)
      throw error
    })
    if (item.ref.signature) await checkReference(item.ref)
    else await this.checkReplay(item, signal)
    const size = clip.frames.reduce((total, frame) => total + frame.bytes.length, clip.audio?.length ?? 0)
    if (size > maxMedia) throw new MediaBudgetError('Selected media exceeds 80 MiB. Reduce the duration, frame rate or frame size.')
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
    if (!this.route?.audio && !this.route?.nativeVideo) throw new Error('Enable Audio or Video to use read_media')
    if (args.upload_video && !this.route.nativeVideo) throw new Error('Enable Video to send an original MP4')
    if (args.upload_video && ['start_seconds', 'end_seconds', 'modalities', 'fps', 'max_edge', 'crop', 'repeat'].some(key => args[key] !== undefined)) {
      throw new Error('upload_video sends the whole MP4; omit segment and repeat options')
    }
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
    const native = hosted(item, this.route)
    if (args.upload_video && (!native || !/\.mp4$/i.test(item.ref.name) || item.ref.bytes > maxHostedVideoBytes)) {
      throw new Error('upload_video needs a local MP4 video of at most 64 MiB')
    }
    if (!native && !this.route.audio) throw new Error('Enable Audio to read audio files or extract clips locally')
    if (native && args.modalities?.length) throw new Error('Use upload_video for hosted video, or turn Video off to extract clips locally')
    let framesOmitted
    if (args.modalities?.includes('frames')) {
      if (item.meta.kind !== 'video') throw new Error('Frames require video')
      const model = await this.ctx.llm.resolveModelInfo(this.route.provider, this.route.model, signal)
      if (!model.inputModalities?.includes('image')) {
        if (!args.modalities.includes('audio')) throw new Error('Enable Image to read video frames; Audio alone can read the sound track.')
        framesOmitted = 'image_disabled'
        args = { ...args, modalities: ['audio'] }
      }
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
    if (args.upload_video) {
      const intent = randomUUID()
      if (this.hostedIntents.size >= 32) this.hostedIntents.delete(this.hostedIntents.keys().next().value)
      this.hostedIntents.set(intent, item.id)
      return JSON.stringify({ status: 'hosted', intent, ...describe(item) })
    }
    if (!args.modalities?.length) return JSON.stringify({ status: 'metadata', ...describe(item) })
    let clip
    try { clip = await this.clip(item, args, signal) } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof MediaBudgetError)) throw error
      return JSON.stringify({ status: 'omitted', media_id: item.id, reason: error.message })
    }
    return JSON.stringify({ status: 'decoded', media_id: item.id, start: clip.start, end: clip.end,
      frames: clip.frames.map(frame => frame.time), audio: !!clip.audio,
      ...(framesOmitted && { frames_omitted: framesOmitted }) })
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
  const deferred = []
  const sent = state.sentBlocks = new Map()
  const records = session.ledger?.records
  const currentTools = [], historicalTools = [], hostedTools = []
  const livePayloads = [], aliasesByKey = new Map()
  const originals = new Map(), sentOriginals = new Map()
  const emptyClip = { frames: [], size: 0 }
  const budgetHint = 'Media omitted for request size. If still needed, request a shorter interval, lower fps, or smaller max_edge.'
  const fits = (sound, bytes, count) => audioSize + sound <= maxAudio && total + bytes <= maxMedia && frames + count <= 128
  for (const [callId, { item, args, result, key, historical, parent, owner, native, canUpload }] of results) {
    // pi-ai serializes call|item differently for named OpenAI and custom routes.
    const aliases = [callId, callId.split('|')[0], callId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64).replace(/_+$/, '')]
    const outputs = body.input.filter(part => part.type === 'function_call_output' && aliases.includes(part.call_id))
    const [output] = outputs
    if (outputs.length !== 1 || inserted.has(output)) continue
    const wireCalls = body.input.filter(part => part.type === 'function_call' && aliases.includes(part.call_id))
    const call = wireCalls[0]
    const paired = wireCalls.length === 1 && call.name === 'read_media' && body.input.indexOf(call) < body.input.indexOf(output)
    if (historical && !paired) continue
    const visible = typeof output.output === 'string' ? output.output : output.output?.find(b => b.type === 'input_text')?.text
    if (visible !== result) continue
    if (native) {
      let wireArgs
      try { wireArgs = JSON.parse(call?.arguments) } catch { /* unmapped */ }
      if (!paired || wireArgs?.upload_video !== true || wireArgs.path !== args.path || wireArgs.media_id !== args.media_id) continue
      inserted.set(output, [])
      hostedTools.push([output, { item, key, current: !historical, canUpload }, parent])
      continue
    }
    const index = body.input.indexOf(output)
    let last = index
    while (body.input[last + 1]?.type === 'function_call_output') last++
    const anchor = sha(JSON.stringify([call?.call_id, call?.arguments, output.call_id, body.input[last].call_id]))
    const record = paired && records?.get(key)
    const identity = paired && key && JSON.stringify([owner, item.id, item.signature, decodePlan(item.meta, args)])
    inserted.set(output, [])
    const hint = message => inserted.set(output, [text(`read_media ${callId}: ${message}`)])
    function omitBudget(captured) {
      hint(budgetHint)
      if (key && paired) sent.set(key, captured ?? { clip: emptyClip, anchor, parent, omission: true })
    }
    function insert(clip, captured) {
      const soundSize = clip.audio?.length ?? 0
      const frameCount = clip.frames.length
      if (!historical && soundSize <= maxAudio && clip.size <= maxMedia && frameCount <= 128) {
        while (!fits(soundSize, clip.size, frameCount) && livePayloads.length) {
          const oldest = livePayloads.shift()
          audioSize -= oldest.sound
          total -= oldest.bytes
          frames -= oldest.frames
          oldest.omit()
        }
      }
      if (!fits(soundSize, clip.size, frameCount)) return omitBudget()
      total += clip.size
      audioSize += soundSize
      frames += clip.frames.length
      const parts = [text(`read_media ${callId}, ${item.id}, ${clip.start}–${clip.end} seconds`)]
      for (const frame of clip.frames) {
        parts.push(text(`${item.id} @ ${frame.time}s`), { type: 'input_image', image_url: `data:image/jpeg;base64,${frame.bytes.toString('base64')}`, detail: 'auto' })
      }
      if (clip.audio) parts.push(text(`Audio ${clip.start}–${clip.end}s`), audio('audio/wav', clip.audio))
      inserted.set(output, parts)
      if (key && paired) sent.set(key, captured ?? { clip, anchor, parent })
      const original = identity && (soundSize || frameCount) ? { key, callId, identity } : undefined
      if (original) {
        sentOriginals.set(key, original)
        if (!originals.has(identity)) originals.set(identity, original)
      }
      if (!historical) livePayloads.push({ sound: soundSize, bytes: clip.size, frames: frameCount, omit() {
        if (original) {
          sentOriginals.delete(key)
          if (originals.get(identity) === original) {
            const replacement = [...sentOriginals.values()].find(other => other.identity === identity)
            if (replacement) originals.set(identity, replacement)
            else originals.delete(identity)
          }
          for (const drop of aliasesByKey.get(key) ?? []) drop()
          aliasesByKey.delete(key)
        }
        omitBudget()
      } })
    }
    function alias(original, captured) {
      hint(`Same media version and selection as read_media ${original.callId}; use the media blocks already provided for that call.`)
      sent.set(key, captured ?? { clip: emptyClip, anchor, parent, duplicateOf: original.key })
      if (!aliasesByKey.has(original.key)) aliasesByKey.set(original.key, [])
      aliasesByKey.get(original.key).push(omitBudget)
    }
    async function run() {
      try {
        if (parent && !(historical ? sent.has(parent) : boundParents.has(parent))) return
        if (state.framesAllowed === false && args.modalities?.includes('frames')) {
          return hint('Image input is now disabled. Request only audio to read the sound track.')
        }
        if (record) {
          if (record.anchor !== anchor) return
          if (record.omission) return omitBudget(record)
          await session.checkReplay(item, signal)
          if (!record.duplicateOf) return insert(record.clip, record)
          const original = sentOriginals.get(record.duplicateOf)
          if (original && original.identity === identity) return alias(original, record)
          if (historical) return
          // The original is no longer present on this wire. Apply normal live
          // authorization and budget instead of emitting a dangling reference.
        } else if (historical) return
        const original = identity && originals.get(identity)
        if (original && !args.repeat && !record) {
          if (item.ref.signature) await checkReference(item.ref)
          else await session.checkReplay(item, signal)
          return alias(original)
        }
        insert(await session.clip(item, args, signal))
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof StaleMediaError) hint(error instanceof StaleAttachmentError ? attachmentHint : staleHint)
        else if (error instanceof MediaBudgetError) hint(error.message)
        else throw error
      }
    }
    ;(historical ? historicalTools : currentTools).push({ index, run })
  }
  // rc.5 flattens adjacent text blocks including file handles. rc.1 keeps
  // them distinct. Split only exact handles already verified by the session.
  const bound = new Map()
  const projected = new Map()
  const locations = new Map()
  if (state.mentions?.size) for (const msg of body.input) {
    if (msg.role !== 'user') continue
    const original = typeof msg.content === 'string' ? [text(msg.content)] : msg.content
    if (!Array.isArray(original)) continue
    projected.set(msg, original)
    const content = original.map(b => b.type === 'input_text' ? { type: 'text', text: b.text, original: b } : b)
    const locate = (token, block, offset) => {
      if (!state.mentions.has(token)) return
      if (!locations.has(token)) locations.set(token, [])
      locations.get(token).push({ block: block.original, offset })
    }
    Array.from(references({ role: 'user', source: { kind: 'user' }, content }, locate))
  }
  const splits = new Map()
  for (const [token, points] of locations) {
    const entries = state.mentions.get(token)
    if (points.length !== entries.length) continue // ambiguous projection; never guess
    points.forEach(({ block, offset }, i) => {
      const entry = entries[i]
      if (!entry.item && !entry.error) return
      if (!entry.current && !entry.native && !entry.error && !records?.has(entry.key)) return
      if (!splits.has(block)) splits.set(block, [])
      splits.get(block).push({ offset, token, entry })
    })
  }
  const orderedHandles = [...handles.keys()].filter(h => !state.mentions?.has(h)).sort((a, b) => b.length - a.length)
  const messages = !handles.size ? body.input : body.input.map(message => {
    if (message.role !== 'user' || !(Array.isArray(message.content) || typeof message.content === 'string')) return message
    const original = projected.get(message) ?? (typeof message.content === 'string' ? [text(message.content)] : message.content)
    if (!orderedHandles.length && !original.some(b => splits.has(b))) return message
    const content = original.flatMap(block => {
      if (!splits.has(block)) return [block]
      let start = 0
      const parts = []
      for (const { offset, token, entry } of splits.get(block).sort((a, b) => a.offset - b.offset)) {
        if (offset > start) parts.push(text(block.text.slice(start, offset)))
        const part = text(token)
        bound.set(part, entry)
        parts.push(part)
        start = offset + token.length
      }
      if (start < block.text.length) parts.push(text(block.text.slice(start)))
      return parts
    }).flatMap(block => {
      if (block.type !== 'input_text' || bound.has(block) || handles.has(block.text)) return [block]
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
  for (const [handle, entries] of state.occurrences ?? []) {
    const matches = messages.flatMap(m => m.role === 'user' && Array.isArray(m.content)
      ? m.content.filter(b => b.type === 'input_text' && b.text === handle) : [])
    if (matches.length === entries.length) matches.forEach((part, i) => bound.set(part, entries[i]))
    else for (const part of matches) bound.set(part, { error: 'Ambiguous attachment. Attach it again.' })
  }
  const boundParents = new Set([...bound.values()].map(entry => entry.key).filter(Boolean))
  const nativeEntries = [...bound].filter(([, entry]) => entry.native)
  const matched = new Set(nativeEntries.map(([, entry]) => entry))
  const expected = [...(state.occurrences?.values() ?? []), ...(state.mentions?.values() ?? [])].flat()
  if (expected.some(entry => entry.native && entry.current && !matched.has(entry))) {
    throw new Error('Responses Media: could not map the hosted video to its original user message. Attach it again.')
  }
  let hostedReference = false
  if (nativeEntries.length || hostedTools.length) {
    if (!state.sendHosted) throw new Error('Responses Media: hosted video requires the HTTP Responses transport.')
    if (body.tools !== undefined && !Array.isArray(body.tools)) throw new Error('Responses Media: unexpected tools format')
    if (body.tools?.some(tool => tool.type === 'video_read' && tool.execution !== 'server')) {
      throw new Error('Responses Media: conflicting video_read execution mode.')
    }
    for (const [part, entry] of nativeEntries) {
      const reference = await state.sendHosted(entry)
      hostedReference ||= !!reference
      replacements.set(part, reference ? [reference] : [text('Hosted video reference unavailable. Attach the MP4 again if needed.')])
    }
    for (const [output, entry, parent] of hostedTools) {
      if (parent && !boundParents.has(parent)) continue
      const reference = await state.sendHosted(entry)
      hostedReference ||= !!reference
      inserted.set(output, reference ? [reference] : [text('Hosted video reference unavailable. Call read_media again if needed.')])
    }
  }
  const runTools = async queue => {
    for (const { run } of queue.sort((a, b) => a.index - b.index)) await run()
  }
  // Live selections reserve request budget before historical snapshots. In
  // each group, only an earlier media block actually inserted here can be reused.
  await runTools(currentTools)
  const seen = new Set()
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const part of [...message.content].reverse()) {
      if (part.type !== 'input_text') continue
      if (state.mentions?.has(part.text) && !bound.has(part)) continue
      const entry = bound.get(part) ?? handles.get(part.text)
      if (!entry || entry.native) continue
      if (entry.error) { replacements.set(part, [text(entry.error === staleHint ? `${part.text}\n${staleHint}` : entry.error)]); continue }
      const { item, current } = entry
      const { ref, meta } = item
      const label = JSON.stringify(describe(item))
      if (ref.token && current && records?.get(entry.key)?.mention?.id === item.id) {
        const snapshot = records.get(entry.key)
        try {
          await session.checkReplay(item, signal)
        } catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof StaleMediaError)) throw error
          replacements.set(part, [text(`${part.text}\n${staleHint}`)])
          continue
        }
        const bytes = snapshot.clip.audio
        if (bytes && audioSize + bytes.length <= maxAudio && total + bytes.length <= maxMedia) {
          audioSize += bytes.length
          total += bytes.length
          replacements.set(part, [text(label), audio(meta.mime, bytes)])
          sent.set(entry.key, snapshot)
        } else {
          replacements.set(part, [text(`${label}\nUse read_media to inspect specific time ranges of this attachment.`)])
          if (!bytes) sent.set(entry.key, snapshot)
        }
        seen.add(item.id)
        continue
      }
      const inline = current && meta.kind === 'audio' && meta.mime && meta.duration <= 1200 && !seen.has(item.id)
        && 4 * Math.ceil(ref.bytes / 3) + meta.mime.length + 13 <= maxDataURL
        && audioSize + ref.bytes <= maxAudio && total + ref.bytes <= maxMedia
      if (inline) {
        let bytes
        try {
          bytes = ref.token ? await readReferenceBytes(ref, signal) : await verify(session.ctx.attachments, ref, signal, true)
        } catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof StaleMediaError)) throw error
          replacements.set(part, [text(error instanceof StaleAttachmentError ? attachmentHint : `${part.text}\n${staleHint}`)])
          continue
        }
        audioSize += bytes.length
        total += bytes.length
        replacements.set(part, [text(label), audio(meta.mime, bytes)])
        if (entry.key) sent.set(entry.key, { label, mention: ref.token ? item : undefined, clip: { audio: bytes, size: bytes.length, frames: [] } })
      } else {
        replacements.set(part, [text(`${label}\nUse read_media to inspect specific time ranges of this attachment.`)])
        if (current && ref.token && entry.key) sent.set(entry.key, { label, mention: item, clip: { size: 0, frames: [] } })
        if (!current && entry.key) deferred.unshift(async () => {
          const record = records?.get(entry.key)
          if (!record || record.label !== label) return
          try { await session.checkReplay(item, signal) } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof StaleMediaError)) throw error
            replacements.set(part, [text(error instanceof StaleAttachmentError ? attachmentHint : `${part.text}\n${staleHint}`)])
            return
          }
          if (!record.clip.audio) {
            sent.set(entry.key, record)
            return
          }
          if (audioSize + ref.bytes > maxAudio || total + ref.bytes > maxMedia) return
          total += ref.bytes
          audioSize += ref.bytes
          replacements.set(part, [text(label), audio(meta.mime, record.clip.audio)])
          sent.set(entry.key, record)
        })
      }
      seen.add(item.id)
    }
  }
  for (const replay of deferred) await replay()
  await runTools(historicalTools)
  if (handles.size && !replacements.size && [...handles.values()].some(entry => entry.current !== false)) {
    throw new Error('DSH media attachment mapping failed')
  }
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
  const tools = hostedReference && !body.tools?.some(tool => tool.type === 'video_read')
    ? [...(body.tools ?? []), { type: 'video_read', execution: 'server' }] : body.tools
  return { ...body, input, ...(tools && { tools }) }
}
