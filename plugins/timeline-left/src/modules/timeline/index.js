import React from 'react'
import { NS } from './constants.js'
import { zh, en } from './locales.js'
import { createTimelineSource } from './session-source.js'
import { createFilePreview } from './file-preview.js'
import { RunTimelinePanel } from './TimelineView.js'

const h = React.createElement
export const inject = ['slots', 'sessions', 'uiSession', 'locale', 'sidebarRight', 'sidebarRightTabs']

/** One independent module: the parent mounts/disposes its Cordis fiber. */
export function apply(ctx) {
  const timeline = createTimelineSource(ctx)
  ctx.effect(() => () => timeline.dispose(), 'timeline: session subscriptions')
  ctx.slots.provideRoot({ hooks: { runTimeline: timeline.source } })
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'timeline: dictionary')
  const openRecord = createFilePreview(ctx, timeline)
  function Layer(props) {
    const model = props.useRunTimeline(value => value)
    const known = model?.sessionId !== undefined
    return h('div', { className: 'dshrt-frame' },
      known ? h(RunTimelinePanel, { key: 'timeline:' + model.sessionId, model, t: props.t,
        hero: props.hero === true, loadOlder: timeline.loadOlder, openRecord }) : null,
      props.children,
    )
  }
  ctx.slots.inject('conversation.hero.frame', () => ctx.slots.register({
    name: 'conversation.hero.frame', id: 'run-timeline', order: -40, locale: NS,
  }, Layer))
}
