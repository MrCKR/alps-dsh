// Owned by the settings view. Do not surface older chat dictation from the
// host status snapshot, or reuse a late final after closing and reopening it.
export function nextVoicePreview(previous, event, foreground = true) {
  if (!foreground) return null
  if (event.reset || event.type === 'input-reset' ||
      (event.type === 'device' && event.device?.connected === false)) return null
  if (event.action === 'voice.doubleTap') return { state: 'preview', text: previous?.text || '' }
  if (event.type !== 'voice') return previous
  const { voiceId, state } = event
  if (state === 'recording') return { voiceId, state, level: 0, text: '' }
  if (!previous || previous.voiceId !== voiceId || !['recording', 'finalizing'].includes(previous.state)) return previous
  switch (state) {
    case 'level': return previous.state === 'recording'
      ? { ...previous, level: Math.min(1, Math.max(0, Number(event.level) || 0) * 2.8) } : previous
    case 'partial': return { ...previous, text: String(event.text || '') }
    case 'finalizing': return { ...previous, state, level: 0 }
    case 'polishing': return { ...previous, state: 'finalizing', text: String(event.text || '').trim() }
    case 'cancelled': return null
    case 'error': case 'unprepared': return { state, error: String(event.error || '') }
    case 'final': return {
      state, text: String(event.text ?? event.lastVoice?.text ?? '').trim(),
      mic: event.mic ?? event.lastVoice?.mic,
      packets: event.audioPackets ?? event.lastVoice?.audioPackets,
    }
    default: return previous
  }
}

export function renderVoicePreview(h, t, preview, sttMode) {
  const { state = 'idle', text, level, mic, packets, error } = preview ?? {}
  const hint = state === 'idle' ? 'voice.testHint'
    : state === 'recording' ? 'hud.recording'
      : state === 'finalizing' ? 'hud.finalizing'
        : state === 'unprepared' ? 'hud.unprepared'
          : state === 'error' ? 'voice.testFailed'
            : state === 'final' && !text ? (packets === 0 ? 'voice.lastNoAudio' : 'hud.noSpeech')
              : 'voice.testOnly'
  return h('section', { className: 'tvr-voice-test', 'data-state': state },
    h('div', { className: 'tvr-voice-test-row' },
      h('strong', null, t('tvRemote.voice.testTitle')),
      state === 'recording' && h('meter', { min: 0, max: 1, value: level, 'aria-label': t('tvRemote.voice.testLevel') }),
      state === 'final' && Number.isFinite(packets) && h('span', { className: 'tvr-muted' },
        t('tvRemote.voice.testSource', { packets, source: t(`tvRemote.voice.${mic === 'remote-atvv' ? 'testRemote' : mic === 'system-mic' ? 'testPC' : 'micSource'}`) })),
    ),
    h('div', { role: 'status' }, error || t(`tvRemote.${hint}`)),
    sttMode === 'openai-http' && h('div', { className: 'tvr-muted' }, t('tvRemote.voice.testHttp')),
    text && h('div', { className: 'tvr-voice-test-text', dir: 'auto', 'aria-live': state === 'final' ? 'polite' : 'off' }, text),
  )
}
