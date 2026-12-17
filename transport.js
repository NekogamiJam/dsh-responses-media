import { AsyncLocalStorage } from 'node:async_hooks'
import { augment, sha } from './attachments.js'
import { hostedVideoSender } from './hosted-video.js'

export function endpoint(url) {
  return String(url ?? '').trim().split(/[?#]/, 1)[0].replace(/\/+$/, '')
}

// The pi-ai adapter prepares its headers inside the async iterator. Scope each
// iterator operation separately so callers consuming the stream do not inherit it.
async function* dispatch(storage, state, next) {
  const iterator = storage.run(state, () => next()[Symbol.asyncIterator]())
  try {
    while (true) {
      const result = await storage.run(state, () => iterator.next())
      if (state.error) throw state.error
      if (result.done) break
      if (!state.sent && !['error', 'aborted'].includes(result.value.reason?.kind)) {
        throw new Error('Responses Media: current adapter bypassed the media transport')
      }
      if (result.value.type === 'finish' && state.accepted && !state.signal.aborted &&
          ['stop', 'tool-calls', 'max-tokens'].includes(result.value.reason?.kind)) {
        state.session.ledger?.commit(state.generation, state.accepted)
      }
      yield result.value
    }
  } finally {
    await storage.run(state, () => iterator.return?.())
  }
}

export function installTransport(ctx, prepare, currentRoute) {
  const storage = new AsyncLocalStorage()
  let enabled = true
  ctx.on('llm/stream', (options, next) => {
    if (!options.sessionId || options.purpose || !options.messages) return next()
    const pending = prepare(options)
    if (!pending) return next()
    return (async function* () {
      const state = await pending
      if (!state.handles.size && !state.results.size) return yield* next()
      yield* dispatch(storage, state, next)
    })()
  }, { global: true })

  ctx.on('llm-pi-ai/request-headers', (request, configured, next) => {
    const state = storage.getStore()
    if (state && !request.purpose && request.sessionId === state.session.sessionId
      && request.provider === state.route.provider && request.model === state.route.model) {
      const base = endpoint(request.baseURL)
      if (!base || sha(base) !== state.route.endpoint) throw new Error('Responses Media: endpoint changed. Check model settings.')
      state.url = new URL(`${base}/responses`)
      state.configuredHeaders = [...new Headers(configured).keys()]
    }
    return next()
  }, { global: true })

  ctx.effect(() => {
    const previous = globalThis.fetch
    async function mediaFetch(input, init) {
      const state = enabled && storage.getStore()
      if (!state?.url) return previous(input, init)
      const request = input instanceof Request ? input : undefined
      const url = new URL(request?.url ?? input)
      if ((init?.method ?? request?.method)?.toUpperCase() !== 'POST' || url.origin !== state.url.origin
        || url.pathname !== state.url.pathname) return previous(input, init)
      if (!currentRoute(state.route)) throw new Error('Responses Media: media permissions changed')
      const raw = init?.body ?? await request?.clone().text()
      if (typeof raw !== 'string') throw new Error('Responses Media: unexpected request encoding')
      const body = JSON.parse(raw)
      if (body.model !== state.route.model) return previous(input, init)
      const headers = new Headers(init?.headers ?? request?.headers)
      if (state.route.nativeVideo) state.sendHosted = hostedVideoSender({
        url, signal: state.signal, sourceHeaders: headers, configuredHeaders: state.configuredHeaders,
        uploads: state.session.uploads, fetch: previous,
        currentRoute: () => currentRoute(state.route) && state.hostedEpoch === state.session.hostedEpoch,
        read: item => state.session.readHosted(item, state.signal),
        checkSource: item => state.session.hostedSourceAvailable(item, state.signal),
      })
      const amended = await augment(body, state).catch(error => {
        state.error = error
        throw error
      })
      headers.delete('content-length')
      state.signal.throwIfAborted()
      if (!currentRoute(state.route) || (state.route.nativeVideo && state.hostedEpoch !== state.session.hostedEpoch)) {
        throw new Error('Responses Media: media permissions or history changed')
      }
      state.sent = true
      state.accepted = undefined
      const candidates = state.sentBlocks
      const response = await previous(input, { ...init, headers, body: JSON.stringify(amended), redirect: 'error' })
      if (response.ok && currentRoute(state.route) && candidates === state.sentBlocks) state.accepted = candidates
      return response
    }
    globalThis.fetch = mediaFetch
    return () => {
      enabled = false
      if (globalThis.fetch === mediaFetch) globalThis.fetch = previous
      storage.disable()
    }
  }, 'Responses media transport')
}
