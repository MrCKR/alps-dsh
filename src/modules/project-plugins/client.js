import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { containCleanup, createProjectClientRuntime, requestProjectClient } from './client-runtime.js'

const GUIDE_ACTIONS = 'sidebar.right.tab.guide.actions'
const HEADER_ACTIONS = 'conversation.session.header.actions'
const LOCALE = 'alpsProjectPlugins'
const SESSION_SCOPED_SLOTS = new Set([
  // Right sidebar & deliverables
  'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'sidebar.right.tab.guide.entry',
  'sidebar.right.tab.menu.item', 'sidebar.right.tab.files.actions', 'sidebar.right.tab.document',
  'sidebar.right.tab.document.actions', 'sidebar.right.tab.document.action',
  'deliverables.file.actions', 'deliverables.review.file.actions',
  // Session header & panel
  'conversation.session.header.actions', 'conversation.session.header.utilities',
  'conversation.session.panel.activity.icon', 'conversation.session.panel.section',
  'conversation.session.panel.section.actions', 'conversation.session.panel.environment.row',
  'conversation.session.panel.activity.item.content', 'conversation.session.panel.activity.item.details',
  'conversation.session.panel.activity.item.actions', 'conversation.session.panel.activity.item.status',
  // Composer & input
  'conversation.input.left', 'conversation.input.right', 'conversation.input.overlay',
  'conversation.input.dock', 'conversation.composer.dock', 'conversation.input.model.options',
  'conversation.input.model.pane', 'conversation.input.placeholder', 'conversation.hero.options',
  'conversation.plan-review.actions',
  // Chat & toolviews
  'tool.call.toolview', 'conversation.chat.node', 'conversation.chat.commandview',
  'conversation.chat.turnTail', 'conversation.chat.assistant-actions',
  'conversation.chat.user-actions', 'conversation.chat.selection-actions',
  'conversation.chat.markdown.fence',
])
const FOREGROUND_ROOT_SLOTS = new Set([
  'shell.overlay',
  'sidebar.right.tab.guide.actions',
  'conversation.session.header.views.actions',
  'contextMenu.icon',
])
const BUILTIN_TOOLVIEW_KEYS = new Set([
  'apply_patch', 'ask_user_question', 'bash', 'pwsh', 'edit', 'write', 'read', 'read_image',
  'glob', 'grep', 'skill', 'subagent', 'subagent_fork', 'wait_agent', 'list_agents',
  'list_subagent_models', 'interrupt_agent', 'send_message', 'session_send_message',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search',
  'session_event_trace', 'todo_write', 'web_search', 'web_fetch', 'workflow', 'ralph',
  'present', 'cua', 'cua_run_code', 'run_code', 'cordis_inspect', 'cordis_inspect_list',
  'cordis_inspect_query', 'cordis_inspect_self', 'cordis_run', 'cordis_define', 'cordis_stop',
  'cordis_undefine', 'lsp', 'terminal_open', 'terminal_read', 'terminal_list', 'terminal_signal',
  'terminal_close', 'job_list', 'job_output', 'job_kill', 'create_goal', 'get_goal', 'update_goal',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_update', 'team_task_list',
  'generate_image', 'generate_images', 'edit_image', 'document_render', 'document_convert',
  'document_recalculate', 'office_render', 'office_convert', 'office_recalculate',
])

export const inject = ['modules', 'slots', 'sidebarRight', 'sidebarRightTabs', 'locale']

function withMethods(service, overrides) {
  return new Proxy(service, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key]
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function mergeSignals(ownerSignal, callerSignal) {
  if (!ownerSignal) return callerSignal
  if (!callerSignal) return ownerSignal
  if (typeof AbortSignal?.any === 'function') return AbortSignal.any([ownerSignal, callerSignal])
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (ownerSignal.aborted || callerSignal.aborted) controller.abort()
  else {
    ownerSignal.addEventListener('abort', onAbort, { once: true })
    callerSignal.addEventListener('abort', onAbort, { once: true })
  }
  return controller.signal
}

function isAllowedSlot(slot) {
  return SESSION_SCOPED_SLOTS.has(slot) || FOREGROUND_ROOT_SLOTS.has(slot)
}

/** Restrict native registrations to the selected session and collect immediate removers. */
export function createSessionClientServices(
  { sidebarRightTabs, sidebarRight, slots, locale, shortcuts, contextMenus, theme, layout, uiConversation },
  owner,
  transport,
) {
  const registrations = new Set()
  function own(dispose) {
    const remove = () => {
      if (!registrations.delete(remove)) return
      return dispose()
    }
    registrations.add(remove)
    return remove
  }
  const refuse = () => { throw new Error('This project plug-in session is no longer active.') }
  function guard(fn) {
    return (...args) => owner.active() ? fn(...args) : refuse()
  }
  const checkKind = kind => {
    if (sidebarRightTabs.get(kind)) throw new Error(`A tab kind named ${kind} is already active in this page.`)
  }
  const readAsset = guard((path, options = {}) => {
    if (!transport?.request) throw new Error('Project plug-in transport is unavailable.')
    if (!owner.client?.bundleId || !owner.client?.bundleRevision) {
      throw new Error('Project plug-in bundle identity is unavailable.')
    }
    return transport.request({
      action: 'asset',
      sessionId: owner.sessionId,
      bundleId: owner.client.bundleId,
      revision: owner.client.bundleRevision,
      path,
    }, mergeSignals(owner.signal, options?.signal))
  })
  const projectPlugin = Object.freeze({
    sessionId: owner.sessionId,
    bundleId: owner.client?.bundleId,
    packageName: owner.client?.id,
    revision: owner.client?.bundleRevision,
    call: guard(async (method, params, options = {}) => {
      if (!transport?.request) throw new Error('Project plug-in transport is unavailable.')
      if (!owner.client?.bundleId) throw new Error('Project plug-in bundle identity is unavailable.')
      const payload = {
        action: 'call',
        sessionId: owner.sessionId,
        bundleId: owner.client.bundleId,
        method,
        ...(params !== undefined ? { params } : {}),
      }
      const response = await transport.request(payload, mergeSignals(owner.signal, options?.signal))
      return response?.result
    }),
    readAsset,
    assetUrl: guard(async (path, options = {}) => {
      const asset = await readAsset(path, options)
      if (asset?.encoding === 'base64') return `data:${asset.mimeType};base64,${asset.data}`
      return `data:${asset.mimeType};charset=utf-8,${encodeURIComponent(asset?.data ?? '')}`
    }),
    on: guard((event, listener) => {
      if (typeof event !== 'string' || !event || typeof listener !== 'function') {
        throw new Error('Expected an event name and listener function.')
      }
      if (typeof owner.onEvent !== 'function') return () => {}
      return own(owner.onEvent(event, listener))
    }),
  })
  const services = {
    sidebarRightTabs: withMethods(sidebarRightTabs, {
      register: guard(definition => {
        checkKind(definition.kind)
        return own(sidebarRightTabs.register({
          ...definition,
          canOpen(address) {
            if (!owner.active()) return false
            // Native file resource addresses carry their Session in the path.
            const match = /^dsh-resource:\/\/[^/]+\/session\/([^/]+)(?:\/|$)/.exec(address)
            if (match && match[1] !== encodeURIComponent(owner.sessionId)) return false
            return definition.canOpen?.(address) ?? true
          },
        }))
      }),
    }),
    sidebarRight: withMethods(sidebarRight, Object.fromEntries(
      ['openTab', 'openResource', 'close', 'hide', 'focus', 'split', 'float', 'dock', 'toggleExpanded',
        'toggleFullscreen', 'registerCloseHandler'].map(method => [method,
        guard((...args) => {
          const value = sidebarRight[method](...args)
          return method === 'registerCloseHandler' ? own(value) : value
        }),
      ]).concat(['openResourceIn', 'closeIn'].map(method => [method,
        guard((sessionId, ...args) => {
          if (sessionId !== owner.sessionId) return refuse()
          return sidebarRight[method](sessionId, ...args)
        }),
      ])),
    )),
    slots: withMethods(slots, {
      inject: guard((slot, install) => {
        if (!isAllowedSlot(slot)) throw new Error(`Project plug-ins cannot inject ${slot} in this Client version.`)
        // Cordis distinguishes generator effects by callback type. Preserve it.
        const guarded = Object.prototype.toString.call(install) === '[object GeneratorFunction]'
          ? function* () { if (owner.active()) yield* install() }
          : () => owner.active() ? install() : () => {}
        return own(slots.inject(slot, guarded))
      }),
      register: guard((options, Component) => {
        if (!isAllowedSlot(options?.name)) throw new Error(`Project plug-ins cannot register ${options?.name} in this Client version.`)
        if (options.name === 'tool.call.toolview' && BUILTIN_TOOLVIEW_KEYS.has(options.key)) {
          throw new Error(`Project plug-ins cannot override built-in tool view "${options.key}".`)
        }
        const wrappedOptions = typeof options.select === 'function'
          ? {
            ...options,
            select: (ownerProps, ...rest) => (
              owner.active() && (!ownerProps?.sessionId || ownerProps.sessionId === owner.sessionId)
                ? options.select(ownerProps, ...rest)
                : null
            ),
          }
          : options
        if (Component === undefined) return own(slots.register(wrappedOptions))
        if (FOREGROUND_ROOT_SLOTS.has(options.name)) {
          function ForegroundOwnedComponent(props) {
            return owner.active() ? h(Component, props?.sessionId ? props : { ...props, sessionId: owner.sessionId }) : null
          }
          return own(slots.register(wrappedOptions, ForegroundOwnedComponent))
        }
        function SessionOwnedComponent(props) {
          return owner.active() && props.sessionId === owner.sessionId ? h(Component, props) : null
        }
        return own(slots.register(wrappedOptions, SessionOwnedComponent))
      }),
    }),
    projectPlugin,
    ...(locale ? {
      locale: withMethods(locale, {
        register: guard((...args) => own(locale.register(...args))),
      }),
    } : {}),
    ...(shortcuts ? {
      shortcuts: withMethods(shortcuts, {
        register: guard(command => own(shortcuts.register({
          ...command,
          resolve: contextArg => owner.active()
            ? command.resolve(contextArg)
            : { status: 'blocked', reason: 'This project plug-in session is not active.' },
        }))),
      }),
    } : {}),
    ...(contextMenus ? {
      contextMenus: withMethods(contextMenus, {
        register: guard(contribution => own(contextMenus.register({
          ...contribution,
          resolve: (target, ...rest) => {
            if (!owner.active()) return []
            if (target?.sessionId && target.sessionId !== owner.sessionId) return []
            return contribution.resolve(target, ...rest)
          },
        }))),
        notify: guard((...args) => contextMenus.notify(...args)),
      }),
    } : {}),
    ...(theme ? {
      theme: withMethods(theme, {
        overrideTokens: guard((source, tokens) => own(theme.overrideTokens(
          `alps-project:${owner.client?.id ?? 'plugin'}:${source}`, tokens,
        ))),
        register: guard(definition => own(theme.register(definition))),
        setTheme: () => { throw new Error('Project plug-ins cannot change global theme preferences; use theme.overrideTokens().') },
        setFontSize: () => { throw new Error('Project plug-ins cannot change global font preferences.') },
      }),
    } : {}),
    ...(layout ? {
      layout: withMethods(layout, {
        openRightbar: guard((...args) => layout.openRightbar(...args)),
        closeRightbar: guard((...args) => layout.closeRightbar(...args)),
        toggleSidebar: guard((...args) => layout.toggleSidebar(...args)),
        selectPanel: guard((...args) => layout.selectPanel(...args)),
      }),
    } : {}),
    ...(uiConversation ? {
      uiConversation: withMethods(uiConversation, Object.fromEntries(
        ['events', 'views', 'groups', 'userText', 'interactions']
          .filter(key => uiConversation[key] && typeof uiConversation[key].register === 'function')
          .map(key => [key, withMethods(uiConversation[key], {
            register: guard((...args) => own(uiConversation[key].register(...args))),
          })]),
      )),
    } : {}),
    withdraw() {
      return Promise.all([...registrations].reverse().map(dispose =>
        containCleanup(dispose, error => console.error('Project plug-in registration cleanup failed', error))))
    },
  }
  return services
}

function mountWithNativeContext(ctx, plugin, owner, transport) {
  const optService = name => typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  const services = createSessionClientServices({
    sidebarRightTabs: ctx.sidebarRightTabs,
    sidebarRight: ctx.sidebarRight,
    slots: ctx.slots,
    locale: optService('locale'),
    shortcuts: optService('shortcuts'),
    contextMenus: optService('contextMenus'),
    theme: optService('theme'),
    layout: optService('layout'),
    uiConversation: optService('uiConversation'),
  }, owner, transport)
  const provideNames = Object.keys(services).filter(name => name !== 'withdraw')
  const isolated = provideNames.reduce((scope, name) => scope.isolate(name), ctx)
  const { withdraw } = services
  let child
  const scope = isolated.plugin({
    name: `alps-dsh/project-client-scope/${owner.client.id}`,
    apply(scoped) {
      for (const name of provideNames) scoped.provide(name, services[name])
      child = scoped.plugin(plugin)
    },
  })
  return {
    ready: (async () => {
      await scope
      await child
    })(),
    withdraw,
    async dispose() {
      withdraw()
      await scope.dispose()
    },
  }
}

const dictionaries = {
  zh: {
    title: '项目级插件',
    refresh: '重新加载项目插件',
    reload: '重新加载',
    hotReload: '自动热重载',
    loading: '正在加载项目插件…',
    error: '项目插件加载失败',
    toggleOn: '启用项目插件',
    toggleOff: '停用项目插件',
    empty: '当前工作区没有检测到项目插件',
    hostBadge: 'Host',
    clientBadge: 'Client',
  },
  en: {
    title: 'Project plug-ins',
    refresh: 'Reload project plug-ins',
    reload: 'Reload',
    hotReload: 'Hot reload',
    loading: 'Loading project plug-ins…',
    error: 'Could not load project plug-ins',
    toggleOn: 'Enable project plug-in',
    toggleOff: 'Disable project plug-in',
    empty: 'No project plug-ins detected in this workspace',
    hostBadge: 'Host',
    clientBadge: 'Client',
  },
}

function resolveLang(localeService) {
  const raw = localeService?.getSnapshot?.()?.locale ?? localeService?.getLocale?.()?.locale ?? ''
  return String(raw).toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function localizedText(bundle, field, lang) {
  const primary = bundle.locales?.[lang]?.[field]
  if (primary) return primary
  const fallback = bundle.locales?.[lang === 'zh' ? 'en' : 'zh']?.[field]
  if (fallback) return fallback
  return bundle[field]
}

function PlugIcon() {
  return h('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M6 2.5v3M10 2.5v3' }),
  h('path', { d: 'M4.5 5.5h7v2a3.5 3.5 0 0 1-7 0v-2Z' }),
  h('path', { d: 'M8 11v2.5' }))
}

function badgeStyle(accent = false) {
  return {
    fontSize: 10,
    lineHeight: '14px',
    padding: '1px 5px',
    borderRadius: 4,
    border: `1px solid ${accent ? 'var(--dsw-alias-brand-primary, var(--dsw-alias-border-l2))' : 'var(--dsw-alias-border-l2)'}`,
    color: accent ? 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-secondary))' : 'var(--dsw-alias-label-secondary)',
    background: 'transparent',
    whiteSpace: 'nowrap',
  }
}

export function apply(ctx) {
  const browserWindow = globalThis.window
  if (!browserWindow?.document || !browserWindow.__ModuleLoader__) return
  const selected = ctx.sidebarRight.mounted
  const transport = {
    request: (payload, signal) => requestProjectClient(
      browserWindow.fetch.bind(browserWindow), browserWindow.document.baseURI, payload, signal,
    ),
  }
  const runtime = createProjectClientRuntime({
    request: transport.request,
    modules: ctx.modules,
    browserWindow,
    selected,
    autoWatch: true,
    mount: (plugin, owner) => mountWithNativeContext(ctx, plugin, owner, transport),
    logger: error => console.error('Project plug-in client:', error),
  })
  ctx.effect(() => () => runtime.dispose(), 'project plug-ins: native Client lifecycle')
  ctx.effect(() => ctx.locale.register(LOCALE, dictionaries), 'project plug-ins: locale')

  function ProjectPlugInActions({ onDismiss, t }) {
    const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    if (!snapshot.sessionId || snapshot.sessionId !== selected.getSnapshot()) return null
    const reload = () => {
      void runtime.refresh(snapshot)
      onDismiss()
    }
    const button = h('button', {
      type: 'button', role: 'menuitem', onClick: reload,
      style: {
        width: '100%', border: 0, background: 'transparent', textAlign: 'start', padding: '8px 12px',
        color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', font: 'inherit',
      },
    }, t('refresh'))
    if (snapshot.status === 'loading') return h('span', { role: 'status' }, t('loading'))
    const errors = snapshot.errors ?? []
    if (snapshot.status === 'unavailable') return null
    return h('div', null,
      snapshot.message && h('div', { role: 'status' }, snapshot.message),
      snapshot.status === 'error' && !snapshot.message && h('div', { role: 'status' }, t('error')),
      ...errors.map(error => h('div', { key: error.id, role: 'status' }, `${error.id} · ${error.message}`)),
      button)
  }

  function ProjectPluginsHeaderAction({ sessionId, t }) {
    const snapshot = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot)
    const [open, setOpen] = useState(false)
    const [position, setPosition] = useState(null)
    const [busyId, setBusyId] = useState(null)
    const [toggleError, setToggleError] = useState(null)
    const buttonRef = useRef(null)
    const popoverRef = useRef(null)

    useEffect(() => {
      setOpen(false)
      setToggleError(null)
    }, [sessionId])

    useEffect(() => {
      if (!open) return
      const updatePosition = () => {
        const rect = buttonRef.current?.getBoundingClientRect()
        if (!rect) return
        const vw = browserWindow.innerWidth || 1024
        const vh = browserWindow.innerHeight || 768
        const width = Math.min(360, Math.max(240, vw - 16))
        const left = Math.max(8, Math.min(rect.right - width, vw - width - 8))
        const top = Math.min(rect.bottom + 6, Math.max(8, vh - 120))
        const maxHeight = Math.max(160, vh - top - 12)
        setPosition({ left, top, width, maxHeight })
      }
      updatePosition()
      const onKeyDown = event => {
        if (event.key === 'Escape') setOpen(false)
      }
      const onMouseDown = event => {
        const target = event.target
        if (popoverRef.current?.contains(target) || buttonRef.current?.contains(target)) return
        setOpen(false)
      }
      browserWindow.addEventListener('keydown', onKeyDown)
      browserWindow.addEventListener('mousedown', onMouseDown)
      browserWindow.addEventListener('resize', updatePosition)
      return () => {
        browserWindow.removeEventListener('keydown', onKeyDown)
        browserWindow.removeEventListener('mousedown', onMouseDown)
        browserWindow.removeEventListener('resize', updatePosition)
      }
    }, [open])

    if (!sessionId || sessionId !== selected.getSnapshot()) return null
    const bundles = snapshot.bundles ?? []
    const errors = snapshot.errors ?? []
    const hasError = snapshot.status === 'error' || Boolean(snapshot.message) || errors.length > 0
    if (snapshot.status === 'unavailable') return null
    if (snapshot.status === 'ready' && bundles.length === 0 && !hasError) return null
    if (snapshot.status === 'loading' && bundles.length === 0 && !hasError) return null

    const enabledCount = bundles.filter(bundle => bundle.enabled !== false).length
    const countLabel = enabledCount === bundles.length ? String(enabledCount) : `${enabledCount}/${bundles.length}`
    const lang = resolveLang(ctx.locale)
    const errorById = new Map(errors.map(error => [error.id, error.message]))

    const handleToggle = async (bundle) => {
      if (busyId) return
      setBusyId(bundle.id)
      setToggleError(null)
      try {
        await runtime.toggle(bundle.id, bundle.enabled === false)
      } catch (error) {
        setToggleError(error instanceof Error ? error.message : String(error))
      } finally {
        setBusyId(null)
      }
    }

    const popover = open && position && createPortal(
      h('div', {
        ref: popoverRef,
        role: 'dialog',
        'aria-label': t('title'),
        style: {
          position: 'fixed',
          top: position.top,
          left: position.left,
          width: position.width,
          maxHeight: position.maxHeight,
          overflowY: 'auto',
          zIndex: 1000,
          borderRadius: 10,
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base))',
          boxShadow: '0 8px 28px rgba(0, 0, 0, 0.24)',
          color: 'var(--dsw-alias-label-primary)',
          padding: 12,
          fontSize: 12,
          lineHeight: '18px',
        },
      },
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 8, paddingBottom: 10, marginBottom: 10,
          borderBottom: '1px solid var(--dsw-alias-border-l1, var(--dsw-alias-border-l2))',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h(PlugIcon),
        h('span', { style: { fontWeight: 600, fontSize: 13 } }, t('title')),
        h('span', { style: badgeStyle(true) }, t('hotReload'))),
      h('button', {
        type: 'button',
        onClick: () => { setToggleError(null); void runtime.refresh(snapshot) },
        style: {
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-label-primary)',
          borderRadius: 6,
          padding: '3px 8px',
          font: 'inherit',
          fontSize: 11,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      }, t('reload'))),
      (snapshot.message || snapshot.status === 'error') && h('div', {
        role: 'alert',
        style: {
          padding: '8px 10px',
          marginBottom: 10,
          borderRadius: 6,
          border: '1px solid var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l2))',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          fontSize: 11,
        },
      }, snapshot.message || t('error')),
      toggleError && h('div', {
        role: 'alert',
        style: {
          padding: '6px 10px',
          marginBottom: 10,
          borderRadius: 6,
          border: '1px solid var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l2))',
          color: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
          fontSize: 11,
        },
      }, toggleError),
      bundles.length === 0
        ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', padding: '6px 2px' } }, t('empty'))
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          ...bundles.map(bundle => {
            const enabled = bundle.enabled !== false
            const title = localizedText(bundle, 'title', lang) || bundle.name
            const description = localizedText(bundle, 'description', lang)
            const clientError = errorById.get(bundle.client?.id ?? bundle.name)
            const hasHost = bundle.hasHost ?? false
            const hasClient = bundle.hasClient ?? Boolean(bundle.client)
            return h('div', {
              key: bundle.id,
              style: {
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 10,
                padding: '8px 10px',
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-layer-1, transparent)',
                opacity: enabled ? 1 : 0.72,
              },
            },
            h('div', { style: { minWidth: 0, flex: 1 } },
              h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 } },
                h('span', { style: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' } }, title),
                bundle.version && h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))' } }, `v${bundle.version}`),
                hasHost && h('span', { style: badgeStyle(false) }, t('hostBadge')),
                hasClient && h('span', { style: badgeStyle(false) }, t('clientBadge'))),
              title !== bundle.name && h('div', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', marginTop: 1 },
              }, bundle.name),
              description && h('div', {
                style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 4, wordBreak: 'break-word' },
              }, description),
              clientError && h('div', {
                role: 'status',
                style: {
                  fontSize: 11,
                  color: 'var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary))',
                  marginTop: 4,
                  wordBreak: 'break-word',
                },
              }, clientError)),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': enabled,
              'aria-label': `${enabled ? t('toggleOff') : t('toggleOn')}: ${title}`,
              disabled: busyId === bundle.id,
              onClick: () => { void handleToggle(bundle) },
              style: {
                position: 'relative',
                flexShrink: 0,
                width: 32,
                height: 18,
                padding: 2,
                marginTop: 2,
                borderRadius: 9,
                border: '1px solid var(--dsw-alias-border-l2)',
                background: enabled ? 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))' : 'var(--dsw-alias-bg-layer-2, transparent)',
                cursor: busyId === bundle.id ? 'wait' : 'pointer',
                transition: 'background 120ms ease',
              },
            },
            h('span', {
              style: {
                display: 'block',
                width: 12,
                height: 12,
                borderRadius: '50%',
                background: 'var(--dsw-alias-bg-base, #fff)',
                transform: enabled ? 'translateX(14px)' : 'translateX(0)',
                transition: 'transform 120ms ease',
              },
            })))
          }))),
      browserWindow.document.body,
    )

    return h('div', { style: { display: 'inline-flex', alignItems: 'center' } },
      h('button', {
        ref: buttonRef,
        type: 'button',
        'aria-haspopup': 'dialog',
        'aria-expanded': open,
        'aria-label': t('title'),
        title: t('title'),
        onClick: () => setOpen(value => !value),
        style: {
          position: 'relative',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 26,
          padding: '0 8px',
          borderRadius: 6,
          border: '1px solid var(--dsw-alias-border-l2)',
          background: open ? 'var(--dsw-alias-bg-layer-2, transparent)' : 'transparent',
          color: 'var(--dsw-alias-label-primary)',
          font: 'inherit',
          fontSize: 12,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      },
      h(PlugIcon),
      h('span', null, countLabel),
      hasError && h('span', {
        'aria-hidden': true,
        style: {
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: 'var(--dsw-alias-state-error-primary, #e5484d)',
        },
      })),
      popover)
  }

  ctx.effect(() => ctx.slots.inject(GUIDE_ACTIONS, () => ctx.slots.register({
    name: GUIDE_ACTIONS, id: 'alps-dsh-project-plugin-actions', locale: LOCALE,
  }, ProjectPlugInActions)), 'project plug-ins: guide actions')
  ctx.effect(() => ctx.slots.inject(HEADER_ACTIONS, () => ctx.slots.register({
    name: HEADER_ACTIONS, id: 'alps-dsh-project-plugins-header', order: 90, locale: LOCALE,
  }, ProjectPluginsHeaderAction)), 'project plug-ins: header action')
}
