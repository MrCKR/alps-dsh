import React from 'react'
import { Panel } from './panel.jsx'
import { matchPrefix } from './contract.js'

export const inject = ['slots', 'locale', 'uiConversation']
const slot = 'conversation.session.panel.section'
const ns = 'alpsSessionPrompts'
const locales = {
  zh: {
    title: '会话规则', add: '添加', edit: '编辑', save: '保存', cancel: '取消', close: '关闭',
    addRule: '添加规则', editRule: '编辑规则', deleteRule: '删除规则', deleteFavorite: '删除全局收藏',
    confirmRule: '删除本会话的这条规则？', confirmFavorite: '删除这条全局收藏？已添加的规则会保留。',
    system: '系统追加', prefix: '消息前缀', manual: '手写', favorites: '全局收藏', select: '选择收藏',
    favorite: '收藏', stored: '已收藏', starHint: '存为全局收藏', placeholder: '输入规则…',
    generate: '生成', optimize: '优化', aiHint: '结合当前会话的完整对话', accept: '采用',
    failed: '请求失败', retry: '重试', loading: '加载中', conflict: '内容已刷新，请核对后重试。',
    copyConflict: '原规则已变更，草稿已保留为新规则。', tooLong: '超出字数限制',
  },
  en: {
    title: 'Session rules', add: 'Add', edit: 'Edit', save: 'Save', cancel: 'Cancel', close: 'Close',
    addRule: 'Add rule', editRule: 'Edit rule', deleteRule: 'Delete rule', deleteFavorite: 'Delete global favorite',
    confirmRule: 'Delete this rule from this session?', confirmFavorite: 'Delete this global favorite? Existing rules will remain.',
    system: 'System suffix', prefix: 'Message prefix', manual: 'Write', favorites: 'Global favorites', select: 'Select favorite',
    favorite: 'Favorite', stored: 'Favorited', starHint: 'Save to global favorites', placeholder: 'Enter rule…',
    generate: 'Generate', optimize: 'Optimize', aiHint: 'Use the full conversation in this session', accept: 'Apply',
    failed: 'Request failed', retry: 'Retry', loading: 'Loading', conflict: 'Updated. Review the changes and retry.',
    copyConflict: 'The original rule changed. Your draft is now a new rule.', tooLong: 'Character limit exceeded',
  },
}

function Section({ sessionId, t }) {
  return sessionId ? <Panel key={sessionId} sessionId={sessionId} t={t}/> : null
}

function Prefix({ node, interactive, t }) {
  const [open, setOpen] = React.useState(false)
  const text = node.data.text
  if (!interactive) return <span title={text}>[{t('prefix')}] </span>
  return <span><button type="button" aria-expanded={open} title={text} onClick={() => setOpen(!open)}
    style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', background: 'none', border: 0 }}>
    {open ? '▾' : '▸'} {t('prefix')}
  </button>{open && <span style={{ display: 'block', whiteSpace: 'pre-wrap' }}>{text}</span>} </span>
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(ns, locales))
  const t = ctx.locale.bind(ns)
  ctx.effect(() => ctx.uiConversation.userText.register({ id: 'alps-message-prefix', order: -50, match: matchPrefix }))
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: 'alps-message-prefix', locale: ns,
  }, Prefix))
  ctx.slots.inject(slot, () => ctx.slots.register({
    name: slot, id: 'alps-dsh.session-prompts', locale: ns, label: () => t('title'), order: 10,
  }, Section))
}
