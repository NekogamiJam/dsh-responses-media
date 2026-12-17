import { createRequire } from 'node:module'
import { join } from 'node:path'
import { MediaSession, hasFiles, sha } from './attachments.js'
import { endpoint, installTransport } from './transport.js'

// Resolve the host's own SDK so the plugin does not pull in a second DSH runtime.
const sdkRoot = process.env.DSH_INSTALL_DIR ?? (process.resourcesPath && join(process.resourcesPath, 'app.asar', 'dsh'))
const host = createRequire(sdkRoot ? join(sdkRoot, 'package.json') : process.argv[1] ?? import.meta.url)
const z = host('@deepseek-ai/schemastery')
const { defineTool } = host('@deepseek-ai/dsh-tools')
export const name = 'responses-media'
export const inject = ['llm', 'tools', 'agents', 'attachments', 'settings']
export const Config = z.object({
  routes: z.array(z.object({
    provider: z.string().required(), model: z.string().required(), endpoint: z.string().required(),
    audio: z.boolean().default(false), video: z.boolean().default(false), nativeVideo: z.boolean().default(false),
  })).default([]).volatile(),
})

const coordinate = { type: 'number', required: true }
function makeTool(execute) {
  return defineTool({
    name: 'read_media',
    description: 'Read local media by path or session media_id. With Audio enabled, return requested audio and, when Video is off and Image is enabled, video frames. With Video enabled, use upload_video for hosted video. Omit both to get metadata.',
    parameters: {
      path: { type: 'string', description: 'Local absolute or session-relative file path. Use either path or media_id.' },
      media_id: { type: 'string', description: 'ID returned by a metadata query or attachment. Omit when using path.' },
      upload_video: { type: 'boolean', description: 'Send the entire local MP4 to the configured provider for server-side video_read. Requires Video. Incompatible with segment options.' },
      start_seconds: { type: 'number', description: 'Inclusive start, default 0.' },
      end_seconds: { type: 'number', description: 'Exclusive end, defaults to file duration. Values beyond EOF are clipped to the actual duration before applying limits.' },
      modalities: { type: 'array', items: { type: 'string', enum: ['frames', 'audio'] } },
      repeat: { type: 'boolean', description: 'Send the media again even if the same version and selection are already present. Use only if a fresh playback is needed.' },
      fps: { type: 'number', description: 'Frames per second (>0 to 8). Default 1.' },
      max_edge: { type: 'integer', description: 'Maximum JPEG edge, default 1024, limit 2048.' },
      crop: { type: 'object', description: 'Optional normalized rectangle in [0,1], origin top left.',
        properties: { x: coordinate, y: coordinate, width: coordinate, height: coordinate }, additionalProperties: false },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute,
  })
}

export function apply(ctx, config) {
  const sessions = new Map()
  const stopped = new AbortController()
  const signalFor = signal => signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal
  const routeFor = selection => selection && config.routes.get().find(route =>
    route.model === selection.model && route.provider === selection.provider && (route.audio || route.nativeVideo))
  function sameRoute(route, active) {
    return !!active && active.provider === route.provider && active.model === route.model && active.endpoint === route.endpoint
      && active.audio === route.audio && !!active.nativeVideo === !!route.nativeVideo
  }
  function currentRoute(route) {
    return sameRoute(route, enabledRoute(route))
  }
  function matchesProfile(route) {
    const entry = ctx.llm.listConfigurableProviders().find(row => row.provider === route.provider)
    if (!entry) return false
    const namespace = ctx.settings.describe({ redactSecrets: true }).find(row => row.ns === entry.settingsNs)
    const profile = entry.settingsPath.reduce((obj, key) => obj?.[key], namespace?.value)
    const api = profile?.api ?? (route.provider === 'openai' ? 'openai-responses' : undefined)
    const base = endpoint(profile?.baseURL ?? entry.defaultBaseURL)
    return api === 'openai-responses' && !!base && sha(base) === route.endpoint
  }
  function enabledRoute(selection) {
    const route = routeFor(selection)
    return route && matchesProfile(route) ? route : undefined
  }

  function forget(id) {
    sessions.get(id)?.controller.abort(new Error('Media permissions changed'))
    sessions.delete(id)
  }

  function sessionFor(agent, route) {
    let session = sessions.get(agent.id)
    if (session && !sameRoute(session.route, route)) {
      forget(agent.id)
      session = undefined
    }
    if (!session) {
      session = new MediaSession(ctx, agent.id, route)
      sessions.set(agent.id, session)
    }
    return session
  }

  const tool = makeTool(async (args, exec) => {
    const agent = exec.agent
    const route = agent && enabledRoute(agent.model.current())
    if (!route) throw new Error('read_media is disabled for the current model or provider')
    if (exec.parent) throw new Error('Call read_media directly in Standard mode')
    if (exec.host) throw new Error('read_media only supports the local execution host')
    const session = sessionFor(agent, route)
    const signal = AbortSignal.any([signalFor(exec.signal), session.controller.signal])
    const result = await session.execute(args, signal, agent.session.deriveMessages())
    signal.throwIfAborted()
    if (!sameRoute(route, enabledRoute(agent.model.current()))) throw new Error('Media permissions changed')
    return result
  })

  let registry
  function refresh(agent) {
    if (!agent) return
    const route = enabledRoute(agent.model.current())
    const session = sessions.get(agent.id)
    if (session && !sameRoute(session.route, route)) forget(agent.id)
    registry?.set(agent, route ? [tool.name] : [])
  }
  if (typeof ctx.tools.include === 'function') {
    const { AgentToolRegistry } = host('@deepseek-ai/dsh-tools/pipeline')
    registry = new AgentToolRegistry()
    ctx.effect(() => registry.register(tool), 'Register read_media')
    ctx.tools.include(registry)
    for (const agent of ctx.agents.list()) refresh(agent)
    ctx.on('agent/created', ({ agent }) => { refresh(agent) }, { global: true })
    ctx.on('agent/inbox/claimed', ({ agent }) => { refresh(agent) }, { global: true })
  } else {
    ctx.tools.register(tool, { when: ({ agent, modelSelection }) => !!agent && !!enabledRoute(modelSelection) })
  }
  ctx.on('session/event', (session, event) => {
    if (event.surfaceOp && event.surfaceOp !== 'append') {
      const media = sessions.get(session.id)
      if (media) media.reconcile(session.deriveMessages())
    }
    if (event.type === 'model/selection' || event.type === 'request/header' || event.type === 'agent-preset/selected'
      || (event.surfaceOp && event.surfaceOp !== 'append')) refresh(ctx.agents.get(session.id))
  }, { global: true })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') {
      const session = sessions.get(agent.id)
      session?.releaseClips()
      session?.hostedIntents.clear()
    }
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => { forget(agent.id) }, { global: true })
  ctx.on('loader/volatile-update', () => {
    for (const agent of ctx.agents.list()) refresh(agent)
  }, { global: true })
  ctx.effect(() => ctx.settings.configure({ auto: false }), 'Use model card for media settings')
  ctx.effect(() => () => {
    stopped.abort()
    for (const id of sessions.keys()) forget(id)
  }, 'Release media sessions')

  installTransport(ctx, options => {
    const agent = ctx.agents.get(options.sessionId)
    if (!agent) return
    const route = enabledRoute(options)
    if (!route || !sameRoute(route, routeFor(agent.model.current()))) return
    // Only skip automatic attachment preparation. Tool availability is independent of messages.
    if (!sessions.has(agent.id) && !hasFiles(options.messages, route)) return
    const session = sessionFor(agent, route)
    const signal = AbortSignal.any([signalFor(options.signal), session.controller.signal])
    return session.prepare(options, route, signal)
  }, currentRoute)
}
