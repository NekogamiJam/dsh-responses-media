window.__ModuleLoader__.load({
  id: 'dsh-responses-media',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const namespace = 'responses-media'
    const slot = 'settings.models.provider-card'
    const protocol = 'openai-responses'
    const recovery = new Map()
    const copy = {
      en: {
        audio: 'Audio', nativeVideo: 'Video',
        audioHelp: 'Direct audio and local read_media. Extracting frames also requires Image.',
        videoHelp: 'Allows the model to send entire local MP4 files to this provider for server-side video_read. Requires provider support; no automatic fallback.',
        failed: 'Could not load media settings. Reopen the provider to retry.',
        unsaved: 'Media settings were not saved. Reopen the provider to review the draft.',
        pending: 'Saving media settings…', retry: 'Retry', cancel: 'Cancel',
        fallback: 'Media for saved models', save: 'Save media settings', saved: 'Media settings saved.',
      },
      zh: {
        audio: '音频', nativeVideo: '视频',
        audioHelp: '原声直传和本地 read_media 工具；抽帧还需开启图片。',
        videoHelp: '允许模型把本机完整 MP4 发给此线路，由服务端读取。是否支持取决于上游；失败不自动抽帧。',
        failed: '无法加载媒体设置，请重新打开提供商后重试。',
        unsaved: '媒体选项未保存，重新打开提供商可查看草稿。',
        pending: '正在保存媒体选项…', retry: '重试', cancel: '取消',
        fallback: '已保存模型的媒体设置', save: '保存媒体设置', saved: '媒体设置已保存。',
      },
    }

    function normalize(url) {
      return (url ?? '').trim().split(/[?#]/, 1)[0].replace(/\/+$/, '')
    }

    async function digest(url) {
      if (!url) return ''
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url))
      return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
    }

    async function readSettings(settings, entry) {
      const response = await settings.describe()
      if (!response.ok) throw new Error('settings.describe')
      const view = name => response.value.namespaces.find(item => item.ns === name)
      const media = view(namespace)
      const adapter = view(entry.settingsNs)
      if (!media || !adapter) throw new Error('Missing settings namespace')
      // 0.3 can address a provider directly with an empty settings path.
      const atPath = value => entry.settingsPath.reduce((node, key) => node?.[key], value) ?? {}
      const profile = atPath(adapter.value)
      const openai = entry.provider === 'openai'
      const base = atPath(adapter.base).baseURL ?? entry.defaultBaseURL ?? (openai ? 'https://api.openai.com/v1' : '')
      const url = normalize(profile.baseURL ?? base)
      const routes = media.value?.routes ?? []
      if (!Array.isArray(routes)) throw new Error('Invalid media routes')
      const endpoint = await digest(url)
      const selected = new Map(routes.filter(route => route.provider === entry.provider && route.endpoint === endpoint)
        .map(route => [route.model, route]))
      return {
        api: profile.api ?? (openai ? protocol : undefined), base, url, endpoint, routes, selected,
        models: profile.models ?? [], defaultInput: profile.defaultInput,
        writable: response.value.writable, revision: media.revision,
      }
    }

    async function save(settings, entry, changes, url, before) {
      const current = await readSettings(settings, entry)
      if (!current.writable || current.api !== protocol || current.url !== url) throw new Error('Provider changed')
      const ids = new Set(current.models.map(row => row.id))
      const routes = current.routes.filter(route => route.provider !== entry.provider ||
        (route.endpoint === current.endpoint && ids.has(route.model) && !changes.has(route.model)))
      for (const [model, flags] of changes) {
        if (!current.models.some(item => item.id === model)) throw new Error('Model changed')
        const initial = before.url === url ? before.selected.get(model) : undefined
        const latest = current.selected.get(model)
        const merged = {}
        for (const key of ['audio', 'nativeVideo']) {
          const edited = !!flags[key] !== !!initial?.[key]
          merged[key] = edited ? !!flags[key] : !!latest?.[key]
        }
        if (merged.audio || merged.nativeVideo) {
          routes.push({ provider: entry.provider, model, ...merged, endpoint: current.endpoint })
        }
      }
      if (JSON.stringify(routes) === JSON.stringify(current.routes)) return
      const result = await settings.mutate(namespace, [{ op: 'set', path: ['routes'], value: routes }], current.revision)
      if (!result.ok) throw new Error('settings.mutate')
    }

    function Choices({ t, flags, disabled, onChange, labelClass, control }) {
      function choice(key, help) {
        const input = h('input', {
          type: 'checkbox', disabled, checked: flags[key] === true,
          'aria-description': t(help),
          onChange: event => onChange({ audio: !!flags.audio, nativeVideo: !!flags.nativeVideo, [key]: event.target.checked }),
        })
        const check = control ? h('span', { className: control.wrapper }, input,
          h('span', { className: control.mark, 'aria-hidden': true },
            h('svg', { viewBox: '0 0 12 12', width: 12, height: 12 },
              h('path', { d: 'M2 6l2.5 2.5L10 3', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6 }))),
          h('span', { className: control.dash, 'aria-hidden': true })) : input
        return h('label', { className: labelClass, title: t(help), 'data-responses-media': '' }, check, h('span', null, t(key)))
      }
      return h(React.Fragment, null, choice('audio', 'audioHelp'), choice('nativeVideo', 'videoHelp'),
        flags.nativeVideo && h('small', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('videoHelp')))
    }

    // Use the host's translated labels and structural boundaries, never generated CSS selectors.
    function field(root, selector, label) {
      return Array.from(root.querySelectorAll(selector)).find(node => node.getAttribute('aria-label') === label)
    }

    function inspectRow(row, native) {
      const id = Array.from(row.querySelectorAll('input[type="text"]')).find(input =>
        input.getAttribute('aria-label')?.startsWith(`${native('modelId')} `))
      const group = Array.from(row.querySelectorAll('fieldset')).find(node =>
        node.querySelector('legend')?.textContent === native('modelInputTypes'))
      const target = group?.querySelector(':scope > div')
      const labels = target?.querySelectorAll(':scope > label:not([data-responses-media])')
      if (!id || labels?.length !== 2 || labels[0].textContent !== native('modelInputText') ||
          labels[1].textContent !== native('modelInputImage')) return null
      const image = labels[1].querySelector('input[type="checkbox"]')
      const text = labels[0].querySelector('input[type="checkbox"]')
      if (!image || !text) return null
      const wrap = image.parentElement
      const control = wrap.tagName === 'SPAN' && wrap.children.length === 3 ? {
        wrapper: wrap.className, mark: wrap.children[1].className, dash: wrap.children[2].className,
      } : undefined
      return { model: id.value.trim(), target, image: image.checked, labelClass: labels[0].className, control,
        disabled: id.disabled || (text.disabled && image.disabled) }
    }

    function Provider({ entry, settings, t, native }) {
      const anchor = React.useRef(null)
      const [controls, setControls] = React.useState(null)
      const [message, setMessage] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      // Only the acknowledgement of this provider's Apply owns our inline feedback.
      React.useLayoutEffect(() => {
        if (!notice) return
        const list = anchor.current.closest('li')?.parentElement
        const label = notice.node.firstChild
        const check = () => {
          if (list?.previousElementSibling !== notice.node || label !== notice.node.firstChild || label?.textContent !== notice.text) {
            setNotice(false)
          }
        }
        // Keep React's portal root separate from the host-owned text node.
        notice.node.append(notice.target)
        const watcher = new MutationObserver(check)
        if (list?.parentElement) watcher.observe(list.parentElement, { childList: true })
        watcher.observe(notice.node, { childList: true, characterData: true, subtree: true })
        check()
        return () => { watcher.disconnect(); notice.target.remove() }
      }, [notice])
      const retry = React.useRef(null)
      const latest = React.useRef(entry)
      latest.current = entry

      React.useEffect(() => {
        const card = anchor.current.closest('li')
        if (!card || card.parentElement?.tagName !== 'UL') return
        const list = card.parentElement
        let alive = true
        let editor
        let snapshot
        let pending
        let waiting
        let deadline
        let writing = false
        const drafts = new Map()
        const fallback = new Map()

        function stopWaiting() {
          clearTimeout(deadline)
          pending?.disconnect()
          pending = undefined
        }

        function retain(task) {
          recovery.set(entry.provider, task)
          if (alive) setMessage('unsaved')
        }

        async function commit(changes, url, before = snapshot) {
          const task = { changes, url, before, confirmed: true }
          writing = true
          setMessage('pending')
          try {
            await save(settings, latest.current, changes, url, before)
            recovery.delete(entry.provider)
            if (!alive) return
            setMessage('saved')
            if (editor) {
              snapshot = await readSettings(settings, latest.current)
              fallback.clear()
            }
          } catch {
            retain(task)
          } finally {
            writing = false
            if (alive) refresh()
          }
        }

        retry.current = () => {
          const task = recovery.get(entry.provider)
          if (task?.confirmed && !writing) void commit(task.changes, task.url, task.before)
        }
        if (recovery.has(entry.provider)) setMessage('unsaved')

        function address() {
          const api = field(card, 'select', native('customApi'))?.value ?? snapshot.api
          return { api, url: editor.tagName === 'INPUT' ? normalize(editor.value || snapshot.base) : snapshot.url }
        }

        function refresh() {
          if (!alive) return
          const input = field(card, 'input[type="text"]', native('baseUrl'))
            ?? Array.from(card.querySelectorAll('button')).find(button => button.textContent.trim() === native('apply'))
          if (input !== editor) {
            editor = input
            snapshot = undefined
            drafts.clear()
            fallback.clear()
            setControls(null)
            if (editor) {
              stopWaiting()
              setNotice(null)
              setMessage('')
              readSettings(settings, latest.current).then(value => {
                if (!alive || input !== editor) return
                snapshot = value
                const task = recovery.get(entry.provider)
                if (task?.url === value.url) {
                  for (const [model, flags] of task.changes) fallback.set(model, flags)
                  setMessage('unsaved')
                }
                refresh()
              }).catch(() => { if (alive && input === editor) setMessage('failed') })
            }
          }
          if (!snapshot || !editor) return
          const { api, url } = address()
          if (api !== protocol) {
            setControls(null)
            return
          }
          const disabled = writing || !snapshot.writable || editor.disabled
          const portals = []
          const keys = new Set()
          let unknown = false
          const rows = card.querySelectorAll('[data-row-key]')
          for (const row of rows) {
            const key = row.dataset.rowKey
            keys.add(key)
            if (row.querySelector('button[aria-expanded="false"]') && !row.querySelector('fieldset')) continue
            const info = inspectRow(row, native)
            if (!info) {
              unknown = true
              continue
            }
            const { model, target, labelClass } = info
            if (!drafts.has(key) && fallback.has(model) && snapshot.url === url) {
              drafts.set(key, { ...fallback.get(model), model, url })
            }
            const draft = drafts.get(key)
            if (draft && (draft.model !== model || draft.url !== url)) drafts.delete(key)
            const saved = url === snapshot.url ? snapshot.selected.get(model) : undefined
            const flags = drafts.get(key) ?? saved ?? {}
            portals.push(createPortal(h(Choices, {
              t, flags, labelClass, control: info.control, disabled: disabled || info.disabled || !model,
              onChange(next) {
                drafts.set(key, { model, url, ...next })
                refresh()
              },
            }), target, key))
          }
          for (const key of drafts.keys()) if (!keys.has(key)) drafts.delete(key)
          // Unknown markup gets its own explicit save, scoped to previously saved models only.
          if ((unknown || !keys.size) && snapshot.api === protocol && snapshot.url === url && snapshot.models.length) {
            portals.push(h('fieldset', { key: 'fallback', disabled }, h('legend', null, t('fallback')),
              snapshot.models.map(model => h('div', { key: model.id, style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                model.id, h(Choices, {
                  t, flags: fallback.get(model.id) ?? snapshot.selected.get(model.id) ?? {},
                  onChange(next) { fallback.set(model.id, next); refresh() },
                }))),
              h('button', { type: 'button', disabled: disabled || !fallback.size,
                onClick: () => commit(new Map(fallback), url) }, t('save')),
              h('button', { type: 'button', disabled: disabled || !fallback.size,
                onClick: () => { fallback.clear(); refresh() } }, t('cancel'))))
          }
          setControls(portals)
        }

        function onClick(event) {
          const button = event.target.closest('button')
          if (!button || anchor.current.contains(button)) return
          stopWaiting()
          waiting = undefined
          if (button.textContent.trim() === native('cancel')) {
            recovery.delete(entry.provider)
            setMessage('')
          }
          if (!snapshot || !editor || button.textContent.trim() !== native('apply') || button.disabled) return
          refresh()
          const { api, url } = address()
          const changes = new Map()
          for (const draft of drafts.values()) if (draft.url === url) changes.set(draft.model, draft)
          if (api !== protocol || (!changes.size && !snapshot.selected.size)) return
          waiting = { changes, url, before: snapshot, confirmed: false }
          deadline = setTimeout(() => {
            stopWaiting()
            if (waiting && !card.contains(submitted)) retain(waiting)
            waiting = undefined
          }, 30000)
          // Both versions close the editor before reloading the directory. Only the newly
          // inserted status immediately preceding this list confirms a successful Apply.
          const previous = list.previousElementSibling
          const submitted = editor
          pending = new MutationObserver(() => {
            const notice = list.previousElementSibling
            if (card.contains(submitted) || notice === previous || !notice?.matches('p[role="status"][aria-live="polite"]')) return
            const { provider, displayName } = latest.current
            const label = displayName === provider ? provider : `${displayName} (${provider})`
            stopWaiting()
            const task = waiting
            waiting = undefined
            if (notice.textContent === native('savedProvider').replace('{provider}', () => label)) {
              setNotice({ node: notice, text: notice.textContent, target: notice.ownerDocument.createElement('span') })
              void commit(changes, url, task.before)
            } else retain(task)
          })
          pending.observe(list.parentElement, { childList: true })
        }

        const observer = new MutationObserver(refresh)
        observer.observe(card, { subtree: true, childList: true, attributes: true,
          attributeFilter: ['disabled', 'aria-expanded', 'aria-label', 'data-row-key', 'value'] })
        card.addEventListener('input', refresh)
        card.addEventListener('change', refresh)
        card.addEventListener('click', onClick, true)
        refresh()
        return () => {
          alive = false
          if (waiting && waiting.changes.size) retain(waiting)
          observer.disconnect()
          stopWaiting()
          card.removeEventListener('input', refresh)
          card.removeEventListener('change', refresh)
          card.removeEventListener('click', onClick, true)
        }
      }, [entry.provider, native, settings, t])

      const progress = message === 'saved' || message === 'pending'
      // null: standalone fallback editor; false: host has dismissed this save.
      const inline = progress && notice !== null
      const feedback = inline ? notice && createPortal(h('span', {
        style: { marginInlineStart: 8, color: message === 'saved' ? 'inherit' : 'var(--dsw-alias-label-secondary)' },
      }, t(message)), notice.target) : message && h('span', {
        role: progress ? 'status' : 'alert',
        style: { fontSize: 12, lineHeight: '18px', color: message === 'saved'
          ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)' },
      }, t(message), message === 'unsaved' && recovery.get(entry.provider)?.confirmed &&
        h('button', { type: 'button', onClick: () => retry.current?.() }, t('retry')))
      return h('div', { ref: anchor, style: { display: 'contents' } }, controls, feedback)
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, copy), 'responses-media translations')
        ctx.effect(() => () => recovery.clear(), 'Discard unsaved media drafts')
        const settingsKey = 'remote:settings'
        const legacyKey = 'remote.settings'
        function register(child, settings) {
          const native = child.locale.bind('settings.models')
          const t = child.locale.bind(namespace)
          child.slots.inject(slot, () => child.slots.register({ name: slot, key: 'llm-pi-ai', locale: namespace },
            ({ provider, configured }) => configured && provider?.provider
              ? h(Provider, { key: provider.provider, entry: provider, settings, t, native }) : null))
        }
        ctx.inject([settingsKey], child => register(child, child.get(settingsKey)))
        ctx.inject([legacyKey], child => {
          // Alpha aliases the dotted key to the colon key; do not mount twice.
          if (!child.get(settingsKey)) register(child, child.get(legacyKey))
        })
      },
    }
  },
})
