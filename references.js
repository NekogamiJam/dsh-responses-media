import { open, realpath, stat } from 'node:fs/promises'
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
  const canonical = await realpath(path)
  if (!isAbsolute(canonical) || /^[\\/]{2}/.test(canonical) || fs.processPathFromHostPath(canonical) !== normalize(canonical)) {
    throw new Error('Unsupported media location')
  }
  const info = await stat(path)
  return { ...mention, sourcePath: local, path, canonical, target, bytes: info.size, signature: fingerprint(info) }
}

export async function checkReplaySource(ctx, agent, ref, signal) {
  // Revalidate the original local mapping and permission without reading the
  // replacement. Historical bytes represent the file at the time of the read.
  try {
    const source = await resolveReference(ctx, agent, { path: ref.sourcePath }, signal)
    if (source.path !== ref.path || source.canonical !== ref.canonical) throw new StaleMediaError()
    // On Windows access(R_OK) may not check the ACL. Open only to check that
    // the source is readable; no bytes are read from the current version.
    const file = await open(source.path, 'r')
    try {
      validateReference(source, await file.stat())
      await checkReference(source)
      signal.throwIfAborted()
    } finally {
      await file.close()
    }
  } catch (error) {
    signal.throwIfAborted()
    throw new StaleMediaError(error)
  }
}

export class StaleMediaError extends Error {
  constructor(cause, message = 'Referenced media changed or is no longer available. Read the path again.') {
    super(message, { cause })
  }
}

function validateReference(ref, info) {
  if (!info.isFile() || info.size <= 0 || fingerprint(info) !== ref.signature) throw new StaleMediaError()
}

function rethrowFileError(error) {
  if (['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error?.code)) throw new StaleMediaError(error)
  throw error
}

export async function checkReference(ref) {
  if (await realpath(ref.path).catch(rethrowFileError) !== ref.canonical) throw new StaleMediaError()
  validateReference(ref, await stat(ref.path).catch(rethrowFileError))
}

// Both callers enforce their byte limits before capturing a verified original.
export async function readReferenceBytes(ref, signal) {
  const file = await open(ref.path, 'r').catch(rethrowFileError)
  try {
    validateReference(ref, await file.stat())
    const bytes = Buffer.alloc(ref.bytes)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset)
      if (!bytesRead) throw new StaleMediaError()
      offset += bytesRead
    }
    validateReference(ref, await file.stat())
    await checkReference(ref)
    return bytes
  } finally {
    await file.close()
  }
}
