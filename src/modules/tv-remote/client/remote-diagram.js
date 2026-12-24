/** Realistic vector Chromecast Remote diagram with non-crossing leader callouts and inline popover editor. */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DEFAULT_BINDINGS, REMOTE_ACTIONS, REMOTE_BUTTON_IDS } from '../contract.js'
import { CALLOUT_GROUPS, LEFT_GROUPS, RIGHT_GROUPS, getCalloutTitle, groupForButton, summarizeCallout } from './callout-model.js'

export { CALLOUT_GROUPS, getCalloutTitle, summarizeCallout }

const h = React.createElement
const NORMAL_ACTIONS = REMOTE_ACTIONS.filter(a => a !== 'voice.ptt')

const DPAD_PATHS = Object.freeze({
  dpad_up: 'M 112.6 58.6 A 50 50 0 0 1 183.4 58.6 L 163.6 78.4 A 22 22 0 0 0 132.4 78.4 Z',
  dpad_right: 'M 183.4 58.6 A 50 50 0 0 1 183.4 129.4 L 163.6 109.6 A 22 22 0 0 0 163.6 78.4 Z',
  dpad_down: 'M 183.4 129.4 A 50 50 0 0 1 112.6 129.4 L 132.4 109.6 A 22 22 0 0 0 163.6 109.6 Z',
  dpad_left: 'M 112.6 129.4 A 50 50 0 0 1 112.6 58.6 L 132.4 78.4 A 22 22 0 0 0 132.4 109.6 Z',
})

function CalloutEditorPopover({
  group,
  editingBtn,
  setEditingBtn,
  draft,
  status,
  disabled,
  t,
  onSaveBinding,
  onSetVoiceButton,
  onResetButton,
  onArmLearn,
  onClose,
}) {
  const ref = useRef(null)
  const learning = status?.learnButtonId === editingBtn
  const isVoice = draft.voiceButtonId !== 'none' && draft.voiceButtonId === editingBtn
  const binding = draft.bindings?.[editingBtn] || DEFAULT_BINDINGS[editingBtn] || {
    mode: 'press', hold: 'none', short: 'none', long: 'none', double: 'none', allowBackground: false, repeat: false,
  }
  const stock = DEFAULT_BINDINGS[editingBtn] || {}
  const canRepeat = !isVoice && binding.long === 'none' && binding.double === 'none'
  const sideClass = group.side === 'left' ? 'anchor-right' : 'anchor-left'

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const first = el.querySelector('select:enabled, button:enabled')
    first?.focus?.({ preventScroll: true })
  }, [editingBtn])

  useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    const onDown = e => {
      if (!ref.current || ref.current.contains(e.target)) return
      if (e.target.closest?.('[data-tvr-interactive="1"]')) return
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onDown, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])

  return h('div', {
    ref,
    className: `tvr-popover ${sideClass}`,
    role: 'dialog',
    'aria-label': t(`tvRemote.btn.${editingBtn}`),
  },
    h('div', { className: 'tvr-popover-head' },
      group.buttons.length > 1
        ? h('div', { className: 'tvr-pair-tabs', role: 'tablist' },
          group.buttons.map(btnId => h('button', {
            key: btnId,
            type: 'button',
            role: 'tab',
            className: `tvr-pair-tab${editingBtn === btnId ? ' active' : ''}`,
            'aria-selected': editingBtn === btnId,
            onClick: () => setEditingBtn(btnId),
          }, t(`tvRemote.btn.${btnId}`))))
        : h('strong', { className: 'tvr-popover-title' }, t(`tvRemote.btn.${editingBtn}`)),
      h('button', {
        type: 'button',
        className: 'tvr-popover-close',
        'aria-label': t('tvRemote.modal.cancel'),
        onClick: onClose,
      }, '×'),
    ),

    h('div', { className: 'tvr-popover-meta' },
      isVoice
        ? h('span', { className: 'tvr-badge ok' }, t('tvRemote.callout.voiceBadge'))
        : h('button', {
          type: 'button',
          className: 'tvr-btn-mini',
          disabled,
          onClick: () => onSetVoiceButton(editingBtn),
        }, t('tvRemote.modal.setAsVoice')),
      h('button', {
        type: 'button',
        className: 'tvr-btn-mini',
        disabled: disabled || (draft.voiceButtonId === editingBtn && editingBtn !== 'voice')
          || (!isVoice && binding.short === stock.short && binding.long === stock.long && binding.double === stock.double
              && binding.allowBackground === stock.allowBackground && binding.repeat === stock.repeat),
        onClick: () => onResetButton(editingBtn),
      }, t('tvRemote.callout.resetOne')),
    ),

    isVoice
      ? h('div', { className: 'tvr-popover-body' },
        h('p', { className: 'tvr-popover-hint' }, t('tvRemote.callout.voiceHint')),
        h('label', { className: 'tvr-check-row' },
          h('input', {
            type: 'checkbox',
            checked: Boolean(binding.allowBackground),
            disabled,
            onChange: e => onSaveBinding(editingBtn, 'allowBackground', e.target.checked),
          }),
          h('span', null, t('tvRemote.map.colBg')),
        ),
      )
      : h('div', { className: 'tvr-popover-body' },
        h('label', { className: 'tvr-popover-field' },
          h('span', null, t('tvRemote.modal.shortPress')),
          h('select', {
            value: binding.short || 'none',
            disabled,
            onChange: e => onSaveBinding(editingBtn, 'short', e.target.value),
          }, NORMAL_ACTIONS.map(act => h('option', { key: act, value: act }, t(`tvRemote.act.${act}`)))),
        ),
        h('label', { className: 'tvr-popover-field' },
          h('span', null, t('tvRemote.modal.longPress')),
          h('select', {
            value: binding.long || 'none',
            disabled,
            onChange: e => onSaveBinding(editingBtn, 'long', e.target.value),
          }, NORMAL_ACTIONS.map(act => h('option', { key: act, value: act }, t(`tvRemote.act.${act}`)))),
        ),
        h('label', { className: 'tvr-popover-field' },
          h('span', null, t('tvRemote.modal.doubleClick')),
          h('select', {
            value: binding.double || 'none',
            disabled,
            onChange: e => onSaveBinding(editingBtn, 'double', e.target.value),
          }, NORMAL_ACTIONS.map(act => h('option', { key: act, value: act }, t(`tvRemote.act.${act}`)))),
        ),
        h('div', { className: 'tvr-popover-checks' },
          h('label', { className: 'tvr-check-row' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(binding.allowBackground),
              disabled,
              onChange: e => onSaveBinding(editingBtn, 'allowBackground', e.target.checked),
            }),
            h('span', null, t('tvRemote.map.colBg')),
          ),
          h('label', { className: 'tvr-check-row' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(binding.repeat),
              disabled: disabled || !canRepeat,
              onChange: e => onSaveBinding(editingBtn, 'repeat', e.target.checked),
            }),
            h('span', null, t('tvRemote.callout.repeatShort')),
          ),
        ),
        h('div', { className: 'tvr-popover-learn' },
          h('button', {
            type: 'button',
            className: `tvr-btn-mini${learning ? ' active' : ''}`,
            disabled,
            onClick: () => onArmLearn(learning ? null : editingBtn),
          }, t(learning ? 'tvRemote.map.cancelLearn' : 'tvRemote.callout.learnSignal')),
          learning && h('span', { className: 'tvr-muted', role: 'status' }, t('tvRemote.map.learning')),
          learning && status?.lastRawKey?.signature && h('span', { className: 'tvr-muted' }, status.lastRawKey.signature),
        ),
      ),

    editingBtn === 'select' && (isVoice || binding.short !== 'context.confirm' || binding.double !== 'context.confirmDouble') &&
      h('p', { className: 'tvr-popover-warn', role: 'status' }, t('tvRemote.callout.okHint')),
  )
}

function renderVoicePill(preview, t) {
  if (!preview || preview.state === 'idle') return null
  if (preview.state === 'recording') {
    const pct = Math.min(100, Math.round((Number(preview.level) || 0) * 100))
    return h('span', { className: 'tvr-voice-inline recording' },
      h('span', { className: 'tvr-voice-inline-dot' }),
      h('span', null, preview.text ? preview.text.slice(-24) : t('tvRemote.hud.recording')),
      h('span', { className: 'tvr-voice-inline-bar' },
        h('span', { style: { width: `${Math.max(10, pct)}%` } })),
    )
  }
  if (preview.state === 'finalizing') {
    return h('span', { className: 'tvr-voice-inline' }, t('tvRemote.hud.finalizing'))
  }
  if (preview.state === 'error') {
    return h('span', { className: 'tvr-voice-inline error' }, preview.error || t('tvRemote.voice.testFailed'))
  }
  if (preview.state === 'final' && preview.text) {
    return h('span', { className: 'tvr-voice-inline done', dir: 'auto' },
      t('tvRemote.callout.voicePreviewText', { text: preview.text.slice(0, 48) }))
  }
  if (preview.state === 'final' && !preview.text) {
    return h('span', { className: 'tvr-voice-inline' }, t(preview.packets === 0 ? 'tvRemote.voice.lastNoAudio' : 'tvRemote.hud.noSpeech'))
  }
  return null
}

function RemoteSvg({
  draft,
  connected,
  recording,
  recentBtnId,
  hoveredGroupId,
  editingBtn,
  setHoveredGroupId,
  onSelectButton,
  t,
}) {
  const editingGroupId = editingBtn ? groupForButton(editingBtn).id : null
  const recentGroupId = recentBtnId ? groupForButton(recentBtnId).id : null
  const voiceBtnId = draft.voiceButtonId || 'voice'

  const stateClasses = (id, base = '') => {
    const cls = base ? [base] : []
    if (editingBtn === id) cls.push('is-selected')
    if (recentBtnId === id) cls.push('is-live')
    if (recording && voiceBtnId === id) cls.push('is-recording')
    return cls.join(' ')
  }

  const hitProps = (id, groupId) => ({
    role: 'button',
    tabIndex: 0,
    'data-tvr-interactive': '1',
    'data-btn-id': id,
    'aria-label': t(`tvRemote.btn.${id}`),
    'aria-pressed': editingBtn === id,
    onMouseEnter: () => setHoveredGroupId(groupId),
    onMouseLeave: () => setHoveredGroupId(cur => (cur === groupId ? null : cur)),
    onClick: () => onSelectButton(id),
    onKeyDown: e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        onSelectButton(id)
      }
    },
  })

  const renderCalloutLines = group => {
    const active = editingGroupId === group.id || hoveredGroupId === group.id
    const live = recentGroupId === group.id || (recording && group.buttons.includes(voiceBtnId))
    const isVoiceRec = recording && group.buttons.includes(voiceBtnId)
    const [ax, ay] = group.anchor
    const endX = group.side === 'left' ? 4 : 292
    const cls = `tvr-leader${active ? ' is-active' : ''}${live ? ' is-live' : ''}${isVoiceRec ? ' is-recording' : ''}`
    return h('g', { key: group.id, className: cls },
      h('path', { className: 'tvr-leader-path', d: group.path, fill: 'none' }),
      h('circle', { className: 'tvr-leader-halo', cx: ax, cy: ay, r: active || live ? 5.5 : 3.6 }),
      h('circle', { className: 'tvr-leader-dot', cx: ax, cy: ay, r: 1.85 }),
      h('circle', { className: 'tvr-leader-end', cx: endX, cy: group.labelY, r: 2 }),
    )
  }

  const isVoiceCap = id => voiceBtnId === id
  const capFill = id => (isVoiceCap(id) ? 'url(#tvr-black-cap)' : 'url(#tvr-white-cap)')
  const iconStroke = id => (isVoiceCap(id) ? '#f5f6f8' : '#58606d')

  return h('svg', {
    className: 'tvr-remote-svg',
    viewBox: '0 0 296 468',
    role: 'group',
    'aria-label': t('tvRemote.callout.diagramLabel'),
  },
    h('defs', null,
      h('linearGradient', { id: 'tvr-shell-grad', x1: '0%', y1: '0%', x2: '100%', y2: '100%' },
        h('stop', { offset: '0%', stopColor: '#ffffff' }),
        h('stop', { offset: '38%', stopColor: '#f5f6f8' }),
        h('stop', { offset: '78%', stopColor: '#eaedf1' }),
        h('stop', { offset: '100%', stopColor: '#dde1e7' }),
      ),
      h('linearGradient', { id: 'tvr-shell-edge', x1: '0%', y1: '0%', x2: '100%', y2: '0%' },
        h('stop', { offset: '0%', stopColor: '#ffffff', stopOpacity: '0.95' }),
        h('stop', { offset: '50%', stopColor: '#e4e7ec', stopOpacity: '0.45' }),
        h('stop', { offset: '100%', stopColor: '#b9c0cc', stopOpacity: '0.85' }),
      ),
      h('radialGradient', { id: 'tvr-dpad-bowl', cx: '50%', cy: '46%', r: '56%' },
        h('stop', { offset: '0%', stopColor: '#f8f9fb' }),
        h('stop', { offset: '62%', stopColor: '#e8ebf0' }),
        h('stop', { offset: '92%', stopColor: '#d7dbe2' }),
        h('stop', { offset: '100%', stopColor: '#cfd4dc' }),
      ),
      h('linearGradient', { id: 'tvr-ok-cap', x1: '20%', y1: '0%', x2: '80%', y2: '100%' },
        h('stop', { offset: '0%', stopColor: '#ffffff' }),
        h('stop', { offset: '100%', stopColor: '#e4e7ed' }),
      ),
      h('linearGradient', { id: 'tvr-white-cap', x1: '18%', y1: '0%', x2: '82%', y2: '100%' },
        h('stop', { offset: '0%', stopColor: '#ffffff' }),
        h('stop', { offset: '100%', stopColor: '#e7eaef' }),
      ),
      h('linearGradient', { id: 'tvr-black-cap', x1: '20%', y1: '0%', x2: '80%', y2: '100%' },
        h('stop', { offset: '0%', stopColor: '#373b44' }),
        h('stop', { offset: '45%', stopColor: '#20232a' }),
        h('stop', { offset: '100%', stopColor: '#121418' }),
      ),
      h('linearGradient', { id: 'tvr-rocker-grad', x1: '0%', y1: '0%', x2: '100%', y2: '0%' },
        h('stop', { offset: '0%', stopColor: '#d5dae2' }),
        h('stop', { offset: '45%', stopColor: '#f4f6f9' }),
        h('stop', { offset: '100%', stopColor: '#cbd0d8' }),
      ),
      h('radialGradient', { id: 'tvr-stage-glow', cx: '50%', cy: '50%', r: '50%' },
        h('stop', { offset: '0%', stopColor: '#ffffff', stopOpacity: '0.075' }),
        h('stop', { offset: '48%', stopColor: '#60a5fa', stopOpacity: '0.03' }),
        h('stop', { offset: '100%', stopColor: '#000000', stopOpacity: '0' }),
      ),
      h('filter', { id: 'tvr-body-shadow', x: '-34%', y: '-14%', width: '168%', height: '134%' },
        h('feDropShadow', { dx: '0', dy: '20', stdDeviation: '16', floodColor: '#000000', floodOpacity: '0.72' }),
        h('feDropShadow', { dx: '0', dy: '4', stdDeviation: '4', floodColor: '#000000', floodOpacity: '0.46' }),
      ),
      h('filter', { id: 'tvr-cap-shadow', x: '-30%', y: '-30%', width: '160%', height: '170%' },
        h('feDropShadow', { dx: '0', dy: '2', stdDeviation: '1.8', floodColor: '#222834', floodOpacity: '0.18' }),
      ),
      h('filter', { id: 'tvr-led-green', x: '-200%', y: '-200%', width: '500%', height: '500%' },
        h('feGaussianBlur', { stdDeviation: '2.2', result: 'blur' }),
        h('feMerge', null, h('feMergeNode', { in: 'blur' }), h('feMergeNode', { in: 'SourceGraphic' })),
      ),
    ),

    // Subtle studio backlight behind the snow-white body
    h('ellipse', { cx: 148, cy: 234, rx: 126, ry: 222, fill: 'url(#tvr-stage-glow)', pointerEvents: 'none' }),

    // Side volume rocker behind right shell contour
    h('g', { className: 'tvr-svg-rocker' },
      h('rect', { x: 214, y: 176, width: 7.5, height: 72, rx: 3.75, fill: 'url(#tvr-rocker-grad)', stroke: '#b8bec9', strokeWidth: '0.7' }),
      h('rect', {
        ...hitProps('vol_up', 'vol_ud'),
        className: stateClasses('vol_up', 'tvr-svg-btn tvr-rocker-hit'),
        x: 212, y: 175, width: 11, height: 36, rx: 3.5,
      }),
      h('rect', {
        ...hitProps('vol_down', 'vol_ud'),
        className: stateClasses('vol_down', 'tvr-svg-btn tvr-rocker-hit'),
        x: 212, y: 213, width: 11, height: 36, rx: 3.5,
      }),
      h('line', { x1: 214.5, y1: 212, x2: 221, y2: 212, stroke: '#b6bcc6', strokeWidth: '0.8' }),
    ),

    // Main Chromecast Snow White capsule body
    h('g', { filter: 'url(#tvr-body-shadow)' },
      h('rect', {
        x: 80, y: 16, width: 136, height: 436, rx: 68,
        fill: 'url(#tvr-shell-grad)',
        stroke: 'url(#tvr-shell-edge)',
        strokeWidth: '1.2',
      }),
    ),
    // Subtle inner specular rim
    h('rect', {
      x: 83.5, y: 19.5, width: 129, height: 429, rx: 64.5,
      fill: 'none',
      stroke: 'rgba(255,255,255,0.65)',
      strokeWidth: '1',
    }),

    // Concave D-pad dish
    h('circle', { cx: 148, cy: 94, r: 50, fill: 'url(#tvr-dpad-bowl)', stroke: '#d2d6de', strokeWidth: '1' }),
    h('circle', { cx: 148, cy: 94, r: 48.5, fill: 'none', stroke: 'rgba(255,255,255,0.75)', strokeWidth: '0.8' }),
    ['dpad_up', 'dpad_down', 'dpad_left', 'dpad_right'].map(dir => h('path', {
      key: dir,
      ...hitProps(dir, dir === 'dpad_up' || dir === 'dpad_down' ? 'dpad_ud' : dir),
      className: stateClasses(dir, 'tvr-svg-btn tvr-dpad-wedge'),
      d: DPAD_PATHS[dir],
    })),
    // Tactile D-pad micro-dots
    h('circle', { cx: 148, cy: 59, r: 1.8, fill: '#9aa2af', pointerEvents: 'none' }),
    h('circle', { cx: 148, cy: 129, r: 1.8, fill: '#9aa2af', pointerEvents: 'none' }),
    h('circle', { cx: 113, cy: 94, r: 1.8, fill: '#9aa2af', pointerEvents: 'none' }),
    h('circle', { cx: 183, cy: 94, r: 1.8, fill: '#9aa2af', pointerEvents: 'none' }),

    // Center convex OK button
    h('g', { ...hitProps('select', 'select'), className: stateClasses('select', 'tvr-svg-btn') },
      h('circle', { cx: 148, cy: 94, r: 21, fill: isVoiceCap('select') ? 'url(#tvr-black-cap)' : 'url(#tvr-ok-cap)', stroke: isVoiceCap('select') ? '#1c1f25' : '#cfd4dc', strokeWidth: '1', filter: 'url(#tvr-cap-shadow)' }),
      h('circle', { cx: 148, cy: 94, r: 19.5, fill: 'none', stroke: isVoiceCap('select') ? 'rgba(255,255,255,0.12)' : 'rgba(255,255,255,0.85)', strokeWidth: '0.8' }),
      isVoiceCap('select') && h('path', {
        d: 'M148 86 a3 3 0 0 1 3 3 v5 a3 3 0 0 1 -6 0 v-5 a3 3 0 0 1 3 -3 z M142.5 93.5 a5.5 5.5 0 0 0 11 0 M148 99 v3.5',
        fill: 'none', stroke: '#f5f6f8', strokeWidth: '1.5', strokeLinecap: 'round',
      }),
    ),

    // Row 1: Back (left) + Voice (right, obsidian black)
    h('g', { ...hitProps('back', 'back'), className: stateClasses('back', 'tvr-svg-btn') },
      h('circle', { cx: 120, cy: 182, r: 19, fill: capFill('back'), stroke: isVoiceCap('back') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('path', { d: 'M126 182 H114.5 M119 177.5 L114.2 182 L119 186.5', fill: 'none', stroke: iconStroke('back'), strokeWidth: '1.6', strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ),
    h('g', { ...hitProps('voice', 'voice'), className: stateClasses('voice', 'tvr-svg-btn') },
      h('circle', { cx: 176, cy: 182, r: 19, fill: capFill('voice'), stroke: isVoiceCap('voice') ? '#181a20' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('circle', { cx: 176, cy: 182, r: 17.5, fill: 'none', stroke: isVoiceCap('voice') ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.8)', strokeWidth: '0.8' }),
      // Minimal Google Assistant dots / mic mark
      h('path', { d: 'M176 174.5 a2.8 2.8 0 0 1 2.8 2.8 v4.5 a2.8 2.8 0 0 1 -5.6 0 v-4.5 a2.8 2.8 0 0 1 2.8 -2.8 z M170.8 181.2 a5.2 5.2 0 0 0 10.4 0 M176 186.5 v3', fill: 'none', stroke: iconStroke('voice'), strokeWidth: '1.5', strokeLinecap: 'round' }),
    ),

    // Row 2: Home (left) + Mute (right)
    h('g', { ...hitProps('home', 'home'), className: stateClasses('home', 'tvr-svg-btn') },
      h('circle', { cx: 120, cy: 240, r: 19, fill: capFill('home'), stroke: isVoiceCap('home') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('path', { d: 'M113 240.5 L120 234 L127 240.5 M115.2 239.2 V246 H124.8 V239.2', fill: 'none', stroke: iconStroke('home'), strokeWidth: '1.5', strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ),
    h('g', { ...hitProps('mute', 'mute'), className: stateClasses('mute', 'tvr-svg-btn') },
      h('circle', { cx: 176, cy: 240, r: 19, fill: capFill('mute'), stroke: isVoiceCap('mute') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('path', { d: 'M169.5 238 H172.3 L176.2 234.8 V245.2 L172.3 242 H169.5 Z M179.2 237.6 L183.4 242.4 M183.4 237.6 L179.2 242.4', fill: 'none', stroke: iconStroke('mute'), strokeWidth: '1.4', strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ),

    // Row 3: YouTube (left) + Netflix (right) pill buttons
    h('g', { ...hitProps('youtube', 'youtube'), className: stateClasses('youtube', 'tvr-svg-btn') },
      h('circle', { cx: 120, cy: 298, r: 19, fill: capFill('youtube'), stroke: isVoiceCap('youtube') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('rect', { x: 110.5, y: 291.5, width: 19, height: 13, rx: 3.5, fill: isVoiceCap('youtube') ? '#f5f6f8' : '#2a2e35' }),
      h('path', { d: 'M118 294.7 L123.6 298 L118 301.3 Z', fill: isVoiceCap('youtube') ? '#1b1d22' : '#ffffff' }),
    ),
    h('g', { ...hitProps('netflix', 'netflix'), className: stateClasses('netflix', 'tvr-svg-btn') },
      h('circle', { cx: 176, cy: 298, r: 19, fill: capFill('netflix'), stroke: isVoiceCap('netflix') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('path', { d: 'M171.2 304.5 V291.5 H174.1 L178.1 299.6 V291.5 H180.8 V304.5 H178 L173.9 296.4 V304.5 Z', fill: '#d62828' }),
    ),

    // Row 4: Power (left) + Input (right)
    h('g', { ...hitProps('power', 'power'), className: stateClasses('power', 'tvr-svg-btn') },
      h('circle', { cx: 120, cy: 356, r: 19, fill: capFill('power'), stroke: isVoiceCap('power') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('path', { d: 'M120 349.5 V355.5 M115.6 352.2 A 6 6 0 1 0 124.4 352.2', fill: 'none', stroke: iconStroke('power'), strokeWidth: '1.5', strokeLinecap: 'round' }),
    ),
    h('g', { ...hitProps('input', 'input'), className: stateClasses('input', 'tvr-svg-btn') },
      h('circle', { cx: 176, cy: 356, r: 19, fill: capFill('input'), stroke: isVoiceCap('input') ? '#1c1f25' : '#d2d6de', strokeWidth: '0.9', filter: 'url(#tvr-cap-shadow)' }),
      h('rect', { x: 169.5, y: 350.5, width: 13, height: 11, rx: 2, fill: 'none', stroke: iconStroke('input'), strokeWidth: '1.4' }),
      h('path', { d: 'M167.8 356 H175.6 M173.2 353.6 L175.8 356 L173.2 358.4', fill: 'none', stroke: iconStroke('input'), strokeWidth: '1.35', strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ),

    // Subtle Google G mark + status LED pinhole
    h('circle', { cx: 148, cy: 398, r: 3.5, fill: 'none', stroke: '#b9c0cc', strokeWidth: '1.2' }),
    h('line', { x1: 148, y1: 398, x2: 151.6, y2: 398, stroke: '#b9c0cc', strokeWidth: '1.2', strokeLinecap: 'round' }),
    h('circle', {
      cx: 148,
      cy: 422,
      r: 2.3,
      fill: recording ? '#3b82f6' : connected ? '#22c55e' : '#c6ccd6',
      filter: recording || connected ? 'url(#tvr-led-green)' : undefined,
      className: recording ? 'tvr-led-pulse' : undefined,
    }),

    // Non-crossing callout leader lines on top so anchor dots remain crisp
    h('g', { className: 'tvr-leaders', pointerEvents: 'none' },
      CALLOUT_GROUPS.map(renderCalloutLines),
    ),
  )
}

export function RemoteCalloutDiagram({
  draft,
  status,
  preview,
  disabled,
  t,
  onSaveBinding,
  onSetVoiceButton,
  onResetButton,
  onArmLearn,
}) {
  const [editingBtn, setEditingBtn] = useState(null)
  const [hoveredGroupId, setHoveredGroupId] = useState(null)
  const [flashBtnId, setFlashBtnId] = useState(null)
  const seenRawTs = useRef(status?.lastRawKey?.ts ?? null)
  const seenLastBtn = useRef(status?.pairStatus?.last ?? null)
  const lastRawTs = status?.lastRawKey?.ts ?? null
  const lastRawBtn = status?.lastRawKey?.buttonId ?? null
  const pairLast = status?.pairStatus?.last ?? null

  useEffect(() => {
    let nextBtn = null
    if (lastRawTs !== null && lastRawTs !== seenRawTs.current) {
      seenRawTs.current = lastRawTs
      if (REMOTE_BUTTON_IDS.includes(lastRawBtn)) nextBtn = lastRawBtn
    }
    if (pairLast !== seenLastBtn.current) {
      seenLastBtn.current = pairLast
      if (!nextBtn && pairLast && REMOTE_BUTTON_IDS.includes(pairLast)) nextBtn = pairLast
    }
    if (!nextBtn) return
    setFlashBtnId(nextBtn)
    const timer = setTimeout(() => {
      setFlashBtnId(cur => (cur === nextBtn ? null : cur))
    }, 900)
    return () => clearTimeout(timer)
  }, [lastRawTs, lastRawBtn, pairLast])

  const dev = status?.device || {}
  const recording = Boolean(status?.recording || preview?.state === 'recording')
  const recentBtnId = status?.pairStatus?.held || flashBtnId || null
  const voiceBtnId = draft.voiceButtonId || 'voice'
  const editingGroup = editingBtn ? groupForButton(editingBtn) : null

  const openGroup = group => {
    setEditingBtn(cur => {
      if (cur && group.buttons.includes(cur)) return null
      return group.buttons[0]
    })
  }

  const selectButton = btnId => {
    if (!REMOTE_BUTTON_IDS.includes(btnId)) return
    setEditingBtn(cur => (cur === btnId ? null : btnId))
  }

  const closeEditor = () => {
    if (status?.learnButtonId) onArmLearn(null)
    setEditingBtn(null)
  }

  const renderCallout = group => {
    const isEditing = Boolean(editingGroup && editingGroup.id === group.id)
    const isHovered = hoveredGroupId === group.id
    const isLive = recentBtnId && group.buttons.includes(recentBtnId)
    const ownsVoice = group.buttons.includes(voiceBtnId)
    const cls = `tvr-callout ${group.side}${isEditing ? ' is-active' : ''}${isHovered ? ' is-hover' : ''}${isLive ? ' is-live' : ''}${ownsVoice && recording ? ' is-recording' : ''}`
    return h('div', {
      key: group.id,
      className: cls,
      style: { top: `${group.labelY}px` },
    },
      h('button', {
        type: 'button',
        className: 'tvr-callout-btn',
        'data-tvr-interactive': '1',
        'data-callout-id': group.id,
        'aria-expanded': isEditing,
        onMouseEnter: () => setHoveredGroupId(group.id),
        onMouseLeave: () => setHoveredGroupId(cur => (cur === group.id ? null : cur)),
        onClick: () => openGroup(group),
      },
        h('span', { className: 'tvr-callout-title' }, getCalloutTitle(group, draft, t)),
        h('span', { className: 'tvr-callout-desc' }, summarizeCallout(group, draft, t)),
      ),
      ownsVoice && renderVoicePill(preview, t),
    )
  }

  return h('div', { className: `tvr-diagram${disabled ? ' is-disabled' : ''}` },
    h('div', { className: 'tvr-callout-col left' }, LEFT_GROUPS.map(renderCallout)),
    h('div', { className: 'tvr-diagram-center' },
      h(RemoteSvg, {
        draft,
        connected: Boolean(dev.connected),
        recording,
        recentBtnId,
        hoveredGroupId,
        editingBtn,
        setHoveredGroupId,
        onSelectButton: selectButton,
        t,
      }),
    ),
    h('div', { className: 'tvr-callout-col right' }, RIGHT_GROUPS.map(renderCallout)),
    editingBtn && editingGroup && h(CalloutEditorPopover, {
      group: editingGroup,
      editingBtn,
      setEditingBtn,
      draft,
      status,
      disabled,
      t,
      onSaveBinding,
      onSetVoiceButton,
      onResetButton,
      onArmLearn,
      onClose: closeEditor,
    }),
  )
}
