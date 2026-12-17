import { createHash } from 'node:crypto'

const lifetime = 3600
const maxFiles = 16
export const maxHostedVideoBytes = 64 * 1024 ** 2
let uploading = false

function filesURL(responses) {
  const url = new URL(responses)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.pathname.endsWith('/responses')) {
    throw new Error('Responses Media: expected an HTTP Responses endpoint without credentials in the URL.')
  }
  url.pathname = url.pathname.slice(0, -'/responses'.length) + '/files'
  return url
}

const authNames = ['authorization', 'api-key', 'x-api-key', 'openai-organization', 'openai-project']
const excluded = /^(host|content-.*|accept.*|cookie2?|connection|keep-alive|proxy-.*|transfer-encoding|te|trailer|upgrade|expect|range|origin|referer|sec-.*)$/i
function headersForUpload(source, configured) {
  const sourceHeaders = new Headers(source)
  const headers = new Headers()
  for (const key of new Set([...authNames, ...configured])) {
    if (excluded.test(key)) continue
    const value = sourceHeaders.get(key)
    if (value) headers.set(key, value)
  }
  return headers
}

// Only a bound user input or a matched successful tool result can upload.
// The cache owns neither source bytes nor credentials.
export function hostedVideoSender({ url, sourceHeaders, configuredHeaders = [], signal, uploads, currentRoute, fetch, read, checkSource }) {
  return async ({ item, key, current, canUpload }) => {
    if (!key) throw new Error('Responses Media: cannot verify the message that authorized this video.')
    const target = filesURL(url)
    const headers = headersForUpload(sourceHeaders, configuredHeaders)
    const scope = createHash('sha256').update(JSON.stringify([String(target), [...headers]])).digest('hex')
    const source = JSON.stringify([item.id, item.signature])
    const done = id => ({ type: 'input_video_reference', execution: 'server', file_id: id })
    const saved = uploads.get(key)
    if (saved && saved.scope === scope && saved.source === source && saved.expires > Date.now() + 30_000) {
      if (!await checkSource(item)) {
        uploads.delete(key)
        if (!current) return
        throw new Error('Responses Media: hosted video source is no longer available. Attach it again.')
      }
      signal.throwIfAborted()
      if (!currentRoute()) throw new Error('Responses Media: media permissions changed')
      return done(saved.id)
    }
    if (!canUpload) return
    if (saved) throw new Error('Responses Media: the hosted video reference changed or expired. Attach the MP4 again.')
    if (!/\.mp4$/i.test(item.ref.name)) throw new Error('Responses Media: hosted video currently accepts .mp4 files only.')
    if (!Number.isSafeInteger(item.ref.bytes) || item.ref.bytes <= 0 || item.ref.bytes > maxHostedVideoBytes) {
      throw new Error('Responses Media: hosted video must be a non-empty MP4 of at most 64 MiB.')
    }
    for (const [id, entry] of uploads) if (entry.expires <= Date.now()) uploads.delete(id)
    if (!uploads.has(key) && uploads.size >= maxFiles) throw new Error('Responses Media: this session has reached its 16 hosted video limit.')
    if (uploading) throw new Error('Responses Media: another hosted video is uploading. Try again after it finishes.')
    signal.throwIfAborted()
    if (!currentRoute()) throw new Error('Responses Media: media permissions changed')
    uploading = true
    try {
      const bytes = await read(item, signal)
      signal.throwIfAborted()
      if (!currentRoute()) throw new Error('Responses Media: media permissions changed')
      const data = new FormData()
      data.set('purpose', 'user_data')
      data.set('expires_after[anchor]', 'created_at')
      data.set('expires_after[seconds]', String(lifetime))
      data.set('file', new Blob([bytes], { type: 'video/mp4' }), 'video.mp4')
      const expires = Date.now() + lifetime * 1000
      let response
      try {
        response = await fetch(String(target), { method: 'POST', headers, body: data, signal, redirect: 'error' })
      } catch (error) {
        signal.throwIfAborted()
        throw new Error('Responses Media: could not reach the configured Files API for hosted video.', { cause: error })
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Responses Media: the configured Files API rejected the hosted video upload (HTTP ${response.status}).`)
      }
      const result = await response.json().catch(() => undefined)
      signal.throwIfAborted()
      if (!currentRoute()) throw new Error('Responses Media: media permissions changed')
      if (typeof result?.id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(result.id)) {
        throw new Error('Responses Media: the configured Files API returned no usable video file ID.')
      }
      const expiry = Number.isFinite(result.expires_at) ? Math.min(expires, result.expires_at * 1000) : expires
      if (expiry <= Date.now() + 30_000) throw new Error('Responses Media: the OpenAI file ID is already expiring.')
      uploads.set(key, { id: result.id, source, scope, expires: expiry, item: item.ref.token ? item : undefined })
      return done(result.id)
    } finally {
      uploading = false
    }
  }
}
