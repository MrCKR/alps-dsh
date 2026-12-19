import React from 'react'
import { Panel, RuleCount, RuleTool } from './panel.jsx'
import { createModelPool } from './client/model.js'
import { toolName } from './client/receipts.js'
import { matchPrefix } from './contract.js'

export const inject = ['slots', 'locale', 'uiConversation']
const slot = 'conversation.session.panel.section'
const sectionId = 'alps-dsh.session-prompts'
const ns = 'alpsSessionPrompts'
const locales = {
  zh: {
    title: '会话规则', add: '添加', edit: '编辑', save: '保存', cancel: '取消', close: '关闭',
    mode: 'AI 自动管理', ai: 'AI 创建', autoHint: '仅允许 AI 增删改自己创建的规则',
    undo: '撤销', inspect: '查看调用', declined: '已取消变更', list: '查看会话规则',
    added: 'AI 已添加', updated: 'AI 已修改', deleted: 'AI 已删除',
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
    mode: 'AI auto-management', ai: 'Created by AI', autoHint: 'Allow AI to manage only rules it creates',
    undo: 'Undo', inspect: 'Inspect', declined: 'Change cancelled', list: 'View session rules',
    added: 'AI added', updated: 'AI updated', deleted: 'AI deleted',
    addRule: 'Add rule', editRule: 'Edit rule', deleteRule: 'Delete rule', deleteFavorite: 'Delete global favorite',
    confirmRule: 'Delete this rule from this session?', confirmFavorite: 'Delete this global favorite? Existing rules will remain.',
    system: 'System suffix', prefix: 'Message prefix', manual: 'Write', favorites: 'Global favorites', select: 'Select favorite',
    favorite: 'Favorite', stored: 'Favorited', starHint: 'Save to global favorites', placeholder: 'Enter rule…',
    generate: 'Generate', optimize: 'Optimize', aiHint: 'Use the full conversation in this session', accept: 'Apply',
    failed: 'Request failed', retry: 'Retry', loading: 'Loading', conflict: 'Updated. Review the changes and retry.',
    copyConflict: 'The original rule changed. Your draft is now a new rule.', tooLong: 'Character limit exceeded',
  },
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
  const pool = createModelPool()
  ctx.effect(() => () => pool.dispose())
  ctx.effect(() => ctx.locale.register(ns, locales))
  const t = ctx.locale.bind(ns)
  ctx.effect(() => ctx.uiConversation.userText.register({ id: 'alps-message-prefix', order: -50, match: matchPrefix }))
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: 'alps-message-prefix', locale: ns,
  }, Prefix))
  ctx.slots.inject(slot, () => ctx.slots.register({
    name: slot, id: sectionId, locale: ns, label: () => t('title'), order: 10,
  }, ({ sessionId, t, useChat }) => sessionId ? <Panel key={sessionId} {...{ sessionId, t, useChat, pool }}/> : null))
  // DSH replaces the title suffix with a drag handle on hover. Only display a count here.
  ctx.slots.inject(`${slot}.actions`, () => ctx.slots.register({
    name: `${slot}.actions`, key: sectionId,
  }, ({ sessionId }) => sessionId ? <RuleCount key={sessionId} sessionId={sessionId} pool={pool}/> : null))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: toolName, locale: ns,
  }, props => <RuleTool key={props.sessionId + ':' + props.callId} {...props} pool={pool}/>))
}
