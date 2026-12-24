/** Pure non-crossing callout geometry and summary helpers for the vector Chromecast remote diagram. */
import { DEFAULT_BINDINGS } from '../contract.js'

export const CALLOUT_GROUPS = Object.freeze([
  // Left 6 callouts (leader lines terminate at x=4 inside 296x468 center SVG)
  Object.freeze({ id: 'dpad_ud', side: 'left', buttons: ['dpad_up', 'dpad_down'], labelY: 48, anchor: [124, 51], path: 'M 124,51 L 96,48 L 4,48' }),
  Object.freeze({ id: 'dpad_left', side: 'left', buttons: ['dpad_left'], labelY: 112, anchor: [99, 94], path: 'M 99,94 L 68,112 L 4,112' }),
  Object.freeze({ id: 'back', side: 'left', buttons: ['back'], labelY: 180, anchor: [101, 182], path: 'M 101,182 L 70,180 L 4,180' }),
  Object.freeze({ id: 'home', side: 'left', buttons: ['home'], labelY: 246, anchor: [101, 240], path: 'M 101,240 L 70,246 L 4,246' }),
  Object.freeze({ id: 'youtube', side: 'left', buttons: ['youtube'], labelY: 312, anchor: [101, 298], path: 'M 101,298 L 70,312 L 4,312' }),
  Object.freeze({ id: 'power', side: 'left', buttons: ['power'], labelY: 378, anchor: [101, 356], path: 'M 101,356 L 70,378 L 4,378' }),
  // Right 7 callouts (leader lines terminate at x=292 inside 296x468 center SVG)
  Object.freeze({ id: 'select', side: 'right', buttons: ['select'], labelY: 42, anchor: [163, 79], path: 'M 163,79 L 194,42 L 292,42' }),
  Object.freeze({ id: 'dpad_right', side: 'right', buttons: ['dpad_right'], labelY: 102, anchor: [197, 94], path: 'M 197,94 L 232,102 L 292,102' }),
  Object.freeze({ id: 'voice', side: 'right', buttons: ['voice'], labelY: 162, anchor: [194, 176], path: 'M 194,176 L 222,162 L 292,162' }),
  Object.freeze({ id: 'vol_ud', side: 'right', buttons: ['vol_up', 'vol_down'], labelY: 220, anchor: [222, 212], path: 'M 222,212 L 252,220 L 292,220' }),
  Object.freeze({ id: 'mute', side: 'right', buttons: ['mute'], labelY: 278, anchor: [195, 244], path: 'M 195,244 L 232,278 L 292,278' }),
  Object.freeze({ id: 'netflix', side: 'right', buttons: ['netflix'], labelY: 336, anchor: [195, 298], path: 'M 195,298 L 232,336 L 292,336' }),
  Object.freeze({ id: 'input', side: 'right', buttons: ['input'], labelY: 394, anchor: [195, 356], path: 'M 195,356 L 232,394 L 292,394' }),
])

export const LEFT_GROUPS = Object.freeze(CALLOUT_GROUPS.filter(g => g.side === 'left'))
export const RIGHT_GROUPS = Object.freeze(CALLOUT_GROUPS.filter(g => g.side === 'right'))

export function groupForButton(btnId) {
  return CALLOUT_GROUPS.find(g => g.buttons.includes(btnId)) || CALLOUT_GROUPS[0]
}

function shortActionLabel(action, t) {
  if (!action || action === 'none') return ''
  const key = `tvRemote.short.${action}`
  const localized = t(key)
  if (localized && localized !== key) return localized
  return t(`tvRemote.act.${action}`)
}

function summarizeSingle(id, draft, t) {
  if (draft.voiceButtonId !== 'none' && draft.voiceButtonId === id) {
    return t('tvRemote.callout.voiceSummary')
  }
  const b = draft.bindings?.[id] || DEFAULT_BINDINGS[id] || {}
  const parts = []
  if (b.short && b.short !== 'none') parts.push(shortActionLabel(b.short, t))
  if (b.long && b.long !== 'none') parts.push(t('tvRemote.callout.longPrefix', { action: shortActionLabel(b.long, t) }))
  if (b.double && b.double !== 'none') parts.push(t('tvRemote.callout.doublePrefix', { action: shortActionLabel(b.double, t) }))
  return parts.length ? parts.join(' · ') : t('tvRemote.callout.unbound')
}

export function getCalloutTitle(group, draft, t) {
  if (group.buttons.length === 1) return t(`tvRemote.btn.${group.buttons[0]}`)
  return t(`tvRemote.callout.title.${group.id}`)
}

export function summarizeCallout(group, draft, t) {
  if (group.buttons.length === 1) {
    return summarizeSingle(group.buttons[0], draft, t)
  }
  const [a, b] = group.buttons
  const hasVoice = draft.voiceButtonId === a || draft.voiceButtonId === b
  const ba = draft.bindings?.[a] || {}
  const bb = draft.bindings?.[b] || {}
  if (!hasVoice && group.id === 'dpad_ud'
    && ba.short === 'context.up' && ba.long === 'context.scrollUp' && (ba.double || 'none') === 'none'
    && bb.short === 'context.down' && bb.long === 'context.scrollDown' && (bb.double || 'none') === 'none') {
    return t('tvRemote.callout.dpadUdDefault')
  }
  if (!hasVoice && group.id === 'vol_ud'
    && ba.short === 'session.prev' && ba.long === 'session.repeatPrev' && ba.double === 'workspace.prev'
    && bb.short === 'session.next' && bb.long === 'session.repeatNext' && bb.double === 'workspace.next') {
    return t('tvRemote.callout.volUdDefault')
  }
  const symA = group.id === 'dpad_ud' ? '↑' : '+'
  const symB = group.id === 'dpad_ud' ? '↓' : '−'
  return t('tvRemote.callout.pairSplit', {
    a: symA,
    b: symB,
    sa: summarizeSingle(a, draft, t),
    sb: summarizeSingle(b, draft, t),
  })
}
