import { open, stat } from 'node:fs/promises'
import { basename, isAbsolute, normalize, resolve } from 'node:path'

// Optional shorthand for automatically preparing user-supplied media.
// Skip Markdown code examples. Quoted paths preserve Windows separators and spaces.
const tokens = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\r\n]*`|(?<![\w.@\\/])@(?:"([^"\r\n]+)"|([^\s"`<>|?*，。；！？、（）【】「」,;()\[\]]+))/gu

function validPath(path) {
  if (!path || /^[\\/]{2}/.test(path)) return false
  if (/[:\x00-\x1f<>|?*]/.test(path.replace(/^[A-Za-z]:[\\/]/, ''))) return false
  if (/^[\\/]/.test(path) && process.platform === 'win32') return false
  if (/(?:^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(path)) return false
  return true
}

export function pathReference(path) {
  if (!validPath(path)) throw new Error('Use an absolute or relative local file path without @ or quotes')
  return { name: basename(path), path }
}

export function* references(message, locate) {
  if (message?.role !== 'user' || message.source?.kind !== 'user') return
  const seen = new Set()
  for (const block of message.content) {
    if (block.type !== 'text') continue
    for (const match of block.text.matchAll(tokens)) {
      const [token, quoted, bare] = match
      const path = quoted ?? bare?.replace(/[.!]+$/, '')
      if (!validPath(path) || seen.has(token)) continue
      seen.add(token)
      const ref = { token: quoted ? token : '@' + path, path, name: basename(path) }
      locate?.(ref.token, block, match.index)
      yield ref
    }
  }
}

function fingerprint(info) {
  if (!info.isFile() || info.size <= 0) throw new Error('Expected a local media file')
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join('/')
}

export async function resolveReference(ctx, agent, mention, signal) {
  const fs = ctx.get('fs')
  const cwd = isAbsolute(mention.path) ? undefined : ctx.get('workingDirectory')?.get(agent.session)
  if (!isAbsolute(mention.path) && !cwd) throw new Error('Missing session working directory')
  const local = resolve(cwd ?? '', mention.path)
  if (/^[\\/]{2}/.test(local) || fs?.processPathFromHostPath(local) !== local) throw new Error('Local filesystem required')
  const target = await fs.resolve(local, { signal })
  const path = fs.processPath(target)
  if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || fs.processPathFromHostPath(path) !== normalize(path)) {
    throw new Error('Unsupported media location')
  }
  const info = await stat(path)
  return { ...mention, path, bytes: info.size, signature: fingerprint(info) }
}

export async function checkReference(ref) {
  if (fingerprint(await stat(ref.path)) !== ref.signature) throw new Error('Referenced media changed. Read the path again.')
}

// Direct audio alone is buffered. Video is seeked in place by the decoder.
export async function readAudio(ref, signal) {
  const file = await open(ref.path, 'r')
  try {
    const bytes = Buffer.alloc(ref.bytes)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset)
      if (!bytesRead) throw new Error('Referenced audio was truncated')
      offset += bytesRead
    }
    if (fingerprint(await file.stat()) !== ref.signature) throw new Error('Referenced audio changed')
    return bytes
  } finally {
    await file.close()
  }
}
