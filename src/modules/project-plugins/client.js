import { createElement as h, useSyncExternalStore } from 'react'
import { containCleanup, createProjectClientRuntime, requestProjectClient } from './client-runtime.js'

const GUIDE_ACTIONS = 'sidebar.right.tab.guide.actions'
const LOCALE = 'alpsProjectPlugins'
const SCOPED_SERVICES = ['sidebarRightTabs', 'sidebarRight', 'slots']
const SESSION_SLOTS = new Set([
  'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'sidebar.right.tab.guide.entry',
  'sidebar.right.tab.menu.item',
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

/** Restrict native registrations to the selected session and collect immediate removers. */
export function createSessionClientServices({ sidebarRightTabs, sidebarRight, slots }, owner) {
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
  return {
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
        if (!SESSION_SLOTS.has(slot)) throw new Error(`Project plug-ins cannot inject ${slot} in this Client version.`)
        // Cordis distinguishes generator effects by callback type. Preserve it.
        const guarded = Object.prototype.toString.call(install) === '[object GeneratorFunction]'
          ? function* () { if (owner.active()) yield* install() }
          : () => owner.active() ? install() : () => {}
        return own(slots.inject(slot, guarded))
      }),
      register: guard((options, Component) => {
        if (!SESSION_SLOTS.has(options.name)) throw new Error(`Project plug-ins cannot register ${options.name} in this Client version.`)
        function SessionOwnedComponent(props) {
          return owner.active() && props.sessionId === owner.sessionId ? h(Component, props) : null
        }
        return own(slots.register(options, SessionOwnedComponent))
      }),
    }),
    withdraw() {
      return Promise.all([...registrations].reverse().map(dispose =>
        containCleanup(dispose, error => console.error('Project plug-in registration cleanup failed', error))))
    },
  }
}

function mountWithNativeContext(ctx, plugin, owner) {
  const services = createSessionClientServices(ctx, owner)
  const isolated = SCOPED_SERVICES.reduce((scope, name) => scope.isolate(name), ctx)
  const { withdraw } = services
  let child
  const scope = isolated.plugin({
    name: `alps-dsh/project-client-scope/${owner.client.id}`,
    apply(scoped) {
      for (const name of SCOPED_SERVICES) scoped.provide(name, services[name])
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
    refresh: '重新加载项目插件',
    loading: '正在加载项目插件…', error: '项目插件加载失败',
  },
  en: {
    refresh: 'Reload project plug-ins',
    loading: 'Loading project plug-ins…', error: 'Could not load project plug-ins',
  },
}

export function apply(ctx) {
  const browserWindow = globalThis.window
  if (!browserWindow?.document || !browserWindow.__ModuleLoader__) return
  const selected = ctx.sidebarRight.mounted
  const runtime = createProjectClientRuntime({
    request: (payload, signal) => requestProjectClient(browserWindow.fetch.bind(browserWindow), browserWindow.document.baseURI, payload, signal),
    modules: ctx.modules, browserWindow, selected,
    mount: (plugin, owner) => mountWithNativeContext(ctx, plugin, owner),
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
  ctx.effect(() => ctx.slots.inject(GUIDE_ACTIONS, () => ctx.slots.register({
    name: GUIDE_ACTIONS, id: 'alps-dsh-project-plugin-actions', locale: LOCALE,
  }, ProjectPlugInActions)), 'project plug-ins: guide actions')
}
