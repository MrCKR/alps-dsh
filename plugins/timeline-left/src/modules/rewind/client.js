import { install as installClient } from '@rewind-upstream/client'
import styles from './styles.css'

export const name = 'my-dsh-rewind-client'
export const inject = ['slots', 'sessions', 'conversation']
export const HEADER_ACTIONS = 'conversation.session.header.actions'

/** The pinned install(ctx) owns the algorithm, HTTP protocol and commit listener.
 * Future host notification changes belong at that protocol boundary, not here.
 * Call install, not upstream apply (which leases a separate root-owned fiber).
 */
export function createInstallContext(ctx) {
  const slots = new Proxy(ctx.slots, {
    get(target, key) {
      if (key === 'register') return (options, component) => {
        if (options.name === HEADER_ACTIONS) {
          return target.inject(HEADER_ACTIONS, () => target.register(options, component))
        }
        return target.register(options, component)
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return new Proxy(ctx, {
    get(target, key) {
      if (key === 'slots') return slots
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function apply(ctx) {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.myDshRewind = ''
    style.textContent = styles
    document.head.append(style)
    return () => style.remove()
  }, 'rewind: local controls stylesheet')
  // Slot injections, command decorations and optional shortcut fibers belong to
  // this module's Cordis context. Their disposal unmounts Controls, whose React
  // effects release its observer, event subscription, handlers and timers.
  installClient(createInstallContext(ctx))
}
